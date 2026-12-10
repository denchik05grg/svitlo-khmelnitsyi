// Сервер застосунку на Cloudflare Workers (безкоштовний тариф).
//
// Щохвилини (cron):
//   * раз на 5 хв завантажує графік з hoe.com.ua і, якщо він змінився, повідомляє про це підписників;
//   * надсилає push-попередження за 15 / 30 / 60 хв до відключення і (за бажанням) за 5 хв до увімкнення;
//   * записує, що саме змінилося в графіку (історія змін за тиждень);
//   * збирає новини для підсумку дня і о 21:00 надсилає його (digest.js).
// HTTP:
//   GET  /status        чи працює сервер: дні графіка, кількість підписок
//   GET  /proxy?url=…   сторінка hoe.com.ua, новинного сайту зі списку docs/sources.js або публічного Telegram-каналу
//   GET  /history       історія змін графіка за тиждень: {entries: [{at, date, kind, queues, text?}]} (docs/logic.js: scheduleDiff)
//   POST /digest        зведення розділу новин від ШІ                {group, period, items} → {sections, count}
//   GET  /recap         останній підсумок дня                        {date, at, sections, count}
//   POST /subscribe     зберегти підписку на push і налаштування   {subscription, subqueues, leadMin, notifyOn, notifyChanges, notifyRecap}
//   POST /unsubscribe   видалити підписку                          {endpoint}
//   POST /test          надіслати пробне сповіщення                {endpoint}
//   GET  /address/…     пошук підчерги за адресою (ті самі запити, що робить форма https://hoe.com.ua/shutdown/queue):
//        settlements?q=Хмельн            → [{id, name}]   населені пункти
//        streets?settlement=26499&q=Прос → [{id, name}]   вулиці
//        houses?street=280957            → ["1", "2", "3А", …]
//        queues?street=280957&house=3А   → {subqueues: ["3.1"], text}
//
// Сховище — Workers KV (привʼязка KV): "subs" (усі підписки), "state" (останній графік), "history" (зміни графіка),
// "recap" і "recap:pool" (підсумок дня і новини, зібрані для нього), "ai:<дата>" (скільки ШІ витрачено за добу).
// ШІ — Workers AI (привʼязка AI), безкоштовний ліміт; APP_ORIGIN — адреса застосунку, якому дозволено просити зведення.
// Ключі VAPID: VAPID_PUBLIC_KEY (змінна у wrangler.toml) і VAPID_PRIVATE_JWK (секрет: npx wrangler secret put).

import * as L from '../../docs/logic.js?v=11';
import { parseSchedule } from '../../docs/parser.js?v=11';
import { PROXY_HOSTS } from '../../docs/sources.js?v=11';
import { sendPush } from './webpush.js';
import { allowedOrigin, makeDigest, recapMessage, recapTick } from './digest.js';

const SCHEDULE_URL = 'https://hoe.com.ua/page/pogodinni-vidkljuchennja';
const BOT_UA = 'Mozilla/5.0 (compatible; GPV-notify-bot)';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const LEADS = [0, 15, 30, 60];
const MAX_SUBS = 50; // застосунок для себе й близьких: більше підписок не приймаємо
const MIN = 60_000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Max-Age': '86400',
};

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...CORS } });

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    try {
      switch (`${request.method} ${url.pathname}`) {
        case 'GET /': return json({ ok: true, service: 'svitlo' });
        case 'GET /status': return await status(env);
        case 'GET /proxy': return await proxy(url.searchParams.get('url'));
        case 'GET /history': return json({ entries: (await env.KV.get('history', 'json')) ?? [] });
        case 'GET /recap': return json((await env.KV.get('recap', 'json')) ?? {});
        case 'POST /digest': {
          if (!allowedOrigin(request, env)) return json({ error: 'forbidden' }, 403);
          const { status, data } = await makeDigest(await request.json().catch(() => null), env);
          return json(data, status);
        }
        case 'POST /subscribe': return await subscribe(await request.json(), env);
        case 'POST /unsubscribe': return await unsubscribe(await request.json(), env);
        case 'POST /test': return await testPush(await request.json(), env);
        case 'GET /address/settlements':
        case 'GET /address/streets':
        case 'GET /address/houses':
        case 'GET /address/queues': return await address(url.pathname.slice('/address/'.length), url.searchParams);
        default: return json({ error: 'not found' }, 404);
      }
    } catch (err) {
      console.error(err);
      return json({ error: String(err?.message ?? err) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, event.scheduledTime));
  },
};

/** Для перевірки, що сервер працює: які дні графіка він знає і скільки підписок (без самих підписок). */
async function status(env) {
  const [subs, state] = await Promise.all([loadSubs(env), env.KV.get('state', 'json')]);
  return json({
    ok: true,
    scheduleDays: state?.data?.days?.map((d) => d.date) ?? [],
    scheduleChangedAt: state?.changedAt ? new Date(state.changedAt).toISOString() : null,
    subscriptions: Object.keys(subs).length,
    vapid: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK),
  });
}

// ------------------------------------------------------------------ посередник для застосунку

async function proxy(target) {
  let u;
  try { u = new URL(target); } catch { return json({ error: 'bad url' }, 400); }
  const allowed = u.protocol === 'https:' && PROXY_HOSTS.includes(u.hostname)
    && (u.hostname !== 't.me' || /^\/s\/[A-Za-z][A-Za-z0-9_]{3,31}\/?$/.test(u.pathname));
  if (!allowed) return json({ error: 'host not allowed' }, 403);
  const res = await fetch(u.href, {
    headers: { 'User-Agent': u.hostname === 'hoe.com.ua' ? BOT_UA : BROWSER_UA, 'Accept-Language': 'uk,en;q=0.8' },
    cf: { cacheTtl: u.hostname === 'hoe.com.ua' ? 30 : 120, cacheEverything: true },
  });
  return new Response(res.body, {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') ?? 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

// ------------------------------------------------------------------ пошук підчерги за адресою

const HOE = 'https://hoe.com.ua';
const AJAX = { 'User-Agent': BOT_UA, 'X-Requested-With': 'XMLHttpRequest' };
const APOSTROPHES = /['’ʼ`´]/g;
// Сайт шукає лише в самій назві: «вул. Прос» не знаходить нічого, а «Прос» знаходить. Тож тип прибираємо.
const NAME_PREFIX = /^(м|с|смт|сел|селище|місто|село|вул|вулиця|пров|провулок|просп|проспект|пр-т|пл|площа|бул|бульв|бульвар|проїзд|туп|тупик|шосе|майдан)\.?(\s+|(?<=\.))/i;
const byNumber = new Intl.Collator('uk', { numeric: true });

class SiteError extends Error {}

/** JSON з hoe.com.ua. Населені пункти, вулиці й будинки змінюються рідко, тому Cloudflare тримає копію добу. */
async function hoeJson(path) {
  let res;
  try {
    res = await fetch(HOE + path, { headers: AJAX, cf: { cacheTtl: 86400, cacheEverything: true } });
  } catch {
    throw new SiteError('hoe.com.ua не відповідає');
  }
  if (!res.ok) throw new SiteError(`hoe.com.ua відповів помилкою ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new SiteError('hoe.com.ua відповів не так, як очікувалося');
  }
}

const termQuery = (q) => `term=${encodeURIComponent(q)}&q=${encodeURIComponent(q)}&_type=query`;

/** Пошук за частиною назви. Сайт розрізняє апострофи («Кам'янець» є лише з ', «Кам’янецький» лише з ’), тож пробуємо обидва. */
async function searchNames(path, q) {
  const variants = [...new Set(["'", '’'].map((a) => q.replace(APOSTROPHES, a)))];
  const lists = await Promise.all(variants.map((v) => hoeJson(`${path}?${termQuery(v)}`)));
  const seen = new Set();
  return lists.flatMap((list) => (Array.isArray(list) ? list : [])).flatMap((x) => {
    const id = Number(x?.id), name = String(x?.text ?? '').trim();
    if (!Number.isSafeInteger(id) || id <= 0 || !name || seen.has(id)) return [];
    seen.add(id);
    return [{ id, name }];
  }).slice(0, 30);
}

const ENTITIES = { nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', laquo: '«', raquo: '»', rsquo: '’', ndash: '–', mdash: '—' };
const plainText = (html) => html.replace(/<[^>]+>/g, ' ')
  .replace(/&(?:#(\d+)|([a-z]+));/gi, (all, code, name) => (code ? String.fromCodePoint(Number(code)) : ENTITIES[name.toLowerCase()] ?? all))
  .replace(/\s+/g, ' ').trim();

/** Підчерги ГПВ з відповіді форми: <div class="alert …">… (ГПВ) … підчерги: <strong>1.1, 3.1</strong></div>. */
export function parseAddressQueues(page) {
  const alerts = [...String(page).matchAll(/<div[^>]*class="[^"]*\balert\b[^"]*"[^>]*>([\s\S]*?)<\/div>/gi)].map((m) => m[1]);
  const gpv = alerts.find((a) => a.includes('ГПВ'));
  const found = (gpv && /<strong[^>]*>([\s\S]*?)<\/strong>/i.exec(gpv)?.[1].match(/\d+\.\d+/g)) || [];
  return {
    subqueues: L.SUBQUEUES.filter((sq) => found.includes(sq)),
    text: alerts.map(plainText).join(' ').slice(0, 400), // що саме написав сайт: показуємо, якщо підчерг не знайшлося
  };
}

async function address(step, params) {
  const id = (name) => { const v = params.get(name) ?? ''; return /^\d{1,10}$/.test(v) ? v : null; };
  const q = (params.get('q') ?? '').trim().replace(NAME_PREFIX, '').trim();
  const bad = () => json({ error: 'bad query' }, 400);
  try {
    switch (step) {
      case 'settlements':
        if (q.length < 2 || q.length > 60) return bad();
        return json(await searchNames('/settlements/', q));
      case 'streets':
        if (!id('settlement') || q.length < 2 || q.length > 60) return bad();
        return json(await searchNames(`/streets/${id('settlement')}`, q));
      case 'houses': {
        if (!id('street')) return bad();
        const list = await hoeJson(`/houses/${id('street')}`);
        const houses = [...new Set((Array.isArray(list) ? list : []).map((h) => String(h).trim()).filter(Boolean))];
        return json(houses.sort(byNumber.compare).slice(0, 3000));
      }
      case 'queues': {
        const house = (params.get('house') ?? '').trim();
        if (!id('street') || !house || house.length > 30) return bad();
        let res;
        try {
          res = await fetch(`${HOE}/shutdown-queues`, {
            method: 'POST',
            headers: { ...AJAX, 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: new URLSearchParams({ streetId: id('street'), house }),
          });
        } catch {
          throw new SiteError('hoe.com.ua не відповідає');
        }
        if (!res.ok) throw new SiteError(`hoe.com.ua відповів помилкою ${res.status}`);
        return json(parseAddressQueues(await res.text()));
      }
      default:
        return json({ error: 'not found' }, 404);
    }
  } catch (err) {
    if (err instanceof SiteError) return json({ error: err.message }, 502);
    throw err;
  }
}

// ------------------------------------------------------------------ підписки

async function subId(endpoint) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return [...new Uint8Array(hash).slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const loadSubs = async (env) => (await env.KV.get('subs', 'json')) ?? {};

function validEndpoint(endpoint, env) {
  try {
    const u = new URL(endpoint);
    if (env.DEV_ALLOW_LOCAL_PUSH === '1' && u.hostname === 'localhost') return true; // лише для тестів
    return u.protocol === 'https:' && PUSH_HOSTS.test(u.hostname);
  } catch { return false; }
}

async function subscribe(body, env) {
  const s = body?.subscription;
  if (!validEndpoint(s?.endpoint, env) || typeof s?.keys?.p256dh !== 'string' || typeof s?.keys?.auth !== 'string') {
    return json({ error: 'bad subscription' }, 400);
  }
  const id = await subId(s.endpoint);
  const subs = await loadSubs(env);
  if (!subs[id] && Object.keys(subs).length >= MAX_SUBS) return json({ error: 'too many subscriptions' }, 429);
  const entry = {
    endpoint: s.endpoint,
    keys: { p256dh: s.keys.p256dh, auth: s.keys.auth },
    subqueues: L.SUBQUEUES.filter((sq) => (body.subqueues ?? []).includes(sq)),
    leadMin: LEADS.includes(body.leadMin) ? body.leadMin : 30,
    notifyOn: Boolean(body.notifyOn),
    notifyChanges: body.notifyChanges !== false,
    recap: body.notifyRecap === true, // старі версії застосунку про підсумок не знають: лише якщо ввімкнено явно
  };
  if (JSON.stringify(subs[id]) !== JSON.stringify(entry)) { // не витрачаємо ліміт записів KV, якщо нічого не змінилося
    subs[id] = entry;
    await env.KV.put('subs', JSON.stringify(subs));
  }
  return json({ ok: true, id });
}

async function unsubscribe(body, env) {
  const id = await subId(String(body?.endpoint ?? ''));
  const subs = await loadSubs(env);
  if (subs[id]) {
    delete subs[id];
    await env.KV.put('subs', JSON.stringify(subs));
  }
  return json({ ok: true });
}

const vapidOf = (env) => ({ subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateJwk: env.VAPID_PRIVATE_JWK });

async function testPush(body, env) {
  const sub = (await loadSubs(env))[await subId(String(body?.endpoint ?? ''))];
  if (!sub) return json({ error: 'підписку не знайдено, увімкніть сповіщення ще раз' }, 404);
  const status = await sendPush(sub, {
    title: 'Сповіщення працюють', body: 'Так виглядатиме попередження про відключення.', tag: 'test',
  }, vapidOf(env), { ttl: 300 });
  return json({ ok: status < 300, status }, status < 300 ? 200 : 502);
}

// ------------------------------------------------------------------ щохвилинна перевірка

async function fetchSchedule(nowMs) {
  const attempts = [
    () => fetch(SCHEDULE_URL, { headers: { 'User-Agent': BOT_UA } }),
    // запасний шлях, якщо сайт не відповідає серверам Cloudflare
    () => fetch(`https://r.jina.ai/${SCHEDULE_URL}`, { headers: { 'x-return-format': 'html', 'x-no-cache': 'true' } }),
  ];
  let lastError;
  for (const attempt of attempts) {
    try {
      const res = await attempt();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const days = parseSchedule(await res.text(), L.kyivDate(nowMs));
      if (days.length) return { days, asOf: nowMs };
      lastError = new Error('на сторінці не знайдено графіка');
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** Повідомлення про зміни графіка для однієї підписки. */
export function changeMessages(oldData, newData, sub, nowMs) {
  if (!oldData || !sub.notifyChanges || !sub.subqueues.length) return [];
  const today = L.kyivDate(nowMs);
  const before = L.scheduleChanges(null, oldData, sub.subqueues, today).hashes;
  return L.scheduleChanges(before, newData, sub.subqueues, today).changes.map((c) => ({
    title: `${c.kind === 'new' ? '📅 Опубліковано' : '✏️ Змінено'} графік на ${L.dayWord(c.date, nowMs)}`,
    body: L.describeDay(L.getDay(newData, c.date), c.subqueues),
    tag: `schedule:${c.date}`,
    ttl: 6 * 3600,
  }));
}

/** Попередження, які треба надіслати саме цієї хвилини. */
export function reminderMessages(data, sub, tickMs) {
  return L.notificationsAt(data, sub.subqueues, { leadMin: sub.leadMin, notifyOn: sub.notifyOn }, tickMs)
    .map((n) => ({ title: n.title, body: n.body, tag: n.key, ttl: Math.max(60, (n.expires - tickMs) / 1000) }));
}

/** Дописує в історію, що саме змінилося (перший запуск, коли порівнювати нема з чим, пропускаємо). */
async function recordHistory(env, oldData, newData, tickMs) {
  const diff = L.scheduleDiff(oldData, newData, L.kyivDate(tickMs));
  if (!diff.length) return;
  const log = L.addHistory(await env.KV.get('history', 'json'), diff.map((d) => ({ at: tickMs, ...d })), tickMs);
  await env.KV.put('history', JSON.stringify(log));
}

async function tick(env, tickMs) {
  const [subs, state] = await Promise.all([loadSubs(env), env.KV.get('state', 'json')]);
  const outbox = []; // [id, message]
  let data = state?.data ?? null;

  const scheduleMinute = !data || Math.floor(tickMs / MIN) % 5 === 0;
  if (scheduleMinute) {
    try {
      const fresh = await fetchSchedule(tickMs);
      const merged = L.mergeSources([data, fresh], L.kyivDate(tickMs));
      if (JSON.stringify(merged?.days) !== JSON.stringify(data?.days)) {
        for (const [id, sub] of Object.entries(subs)) for (const m of changeMessages(data, merged, sub, tickMs)) outbox.push([id, m]);
        await env.KV.put('state', JSON.stringify({ data: merged, changedAt: tickMs }));
        await recordHistory(env, data, merged, tickMs);
      }
      data = merged;
    } catch (err) {
      console.warn('Графік не завантажено:', err?.message ?? err);
    }
  }

  if (data) {
    for (const [id, sub] of Object.entries(subs)) for (const m of reminderMessages(data, sub, tickMs)) outbox.push([id, m]);
  }
  try {
    await recapTick(env, tickMs, {
      busy: scheduleMinute,
      send: (recap) => { for (const [id, sub] of Object.entries(subs)) if (sub.recap) outbox.push([id, recapMessage(recap)]); },
    });
  } catch (err) {
    console.warn('Підсумок дня:', err?.message ?? err);
  }
  if (!outbox.length) return;

  const gone = new Set();
  await Promise.all(outbox.map(async ([id, { ttl, ...message }]) => {
    try {
      const status = await sendPush(subs[id], message, vapidOf(env), { ttl });
      if (status === 404 || status === 410) gone.add(id); // користувач вимкнув сповіщення або видалив застосунок
    } catch (err) {
      console.warn('push не надіслано:', err?.message ?? err);
    }
  }));
  if (gone.size) {
    const latest = await loadSubs(env);
    for (const id of gone) delete latest[id];
    await env.KV.put('subs', JSON.stringify(latest));
  }
}
