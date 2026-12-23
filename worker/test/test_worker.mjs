// Тести сервера без мережі й без облікового запису Cloudflare. Запуск: npm test (у папці worker/)
//   * шифрування push перевіряє еталонна бібліотека http_ece (її використовує web-push для Node);
//   * щохвилинна перевірка проганяється з підробленими hoe.com.ua, службою push і сховищем KV.
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ece from 'http_ece';
import worker, { PushState, changeMessages, parseAddressQueues } from '../src/index.js';
import { parseDigest, parseRssLite, parseTelegramLite, recapSources } from '../src/digest.js';
import { b64u, encrypt, generateVapidKeys, vapidAuth } from '../src/webpush.js';

const fixture = (name) => readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), 'utf8');
const at = Date.parse;

/** Пристрій-одержувач: ключі підписки й розшифрування. */
function device(endpoint) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    subscription: { endpoint, keys: { p256dh: b64u.encode(ecdh.getPublicKey()), auth: b64u.encode(auth) } },
    decrypt: (body) => ece.decrypt(Buffer.from(body), { version: 'aes128gcm', privateKey: ecdh, authSecret: auth }).toString('utf8'),
  };
}

function memoryKV(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    data,
    writes: 0,
    reads: [],
    async get(key, type) { this.reads.push(key); const v = data.get(key) ?? null; return v != null && type === 'json' ? JSON.parse(v) : v; },
    async put(key, value) { this.writes++; data.set(key, value); },
  };
}

/** Те саме сховище після перезапуску Durable Object, послідовна обробка запитів. */
function memoryPushState(kv) {
  const data = new Map();
  const writes = [];
  let queued = Promise.resolve();
  const ctx = {
    storage: {
      async get(key) { return structuredClone(data.get(key)); },
      async put(key, value) { writes.push(key); data.set(key, structuredClone(value)); },
    },
    blockConcurrencyWhile(fn) {
      const result = queued.then(fn);
      queued = result.catch(() => {});
      return result;
    },
  };
  let state = new PushState(ctx, { KV: kv });
  return {
    writes, data,
    restart() { state = new PushState(ctx, { KV: kv }); },
    getByName(name) {
      assert.equal(name, 'subscriptions');
      return { fetch: (url, init) => state.fetch(new Request(url, init)) };
    },
  };
}

const post = (env, path, body) => worker.fetch(new Request(`https://svitlo.example/${path}`, {
  method: 'POST', body: JSON.stringify(body),
}), env);
const subscribe = (env, subscription, prefs = {}) => post(env, 'subscribe', { subscription, subqueues: ['3.1'], ...prefs });
const cancel = (env, { endpoint }) => post(env, 'unsubscribe', { endpoint });
const countSubs = async (env) => (await (await worker.fetch(new Request('https://svitlo.example/status'), env)).json()).subscriptions;

/** Підроблений Workers AI: записує запити і відповідає заданим текстом (або помилкою). */
function mockAI(reply = '- Пункт.') {
  return {
    calls: [],
    async run(model, input) {
      this.calls.push({ model, input });
      if (reply instanceof Error) throw reply;
      return { choices: [{ message: { content: reply } }], usage: { prompt_tokens: 1000, completion_tokens: 200, neurons: 15.5 } };
    },
  };
}

// Зразки сторінок: RSS і t.me/s/<канал> у тому вигляді, як їх віддають сайти
const rssFeed = (items) => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Стрічка</title>${items.map((i) => `
  <item><title><![CDATA[${i.title}]]></title><link>https://example.com/${encodeURIComponent(i.title)}</link>
  <pubDate>${new Date(i.time).toUTCString()}</pubDate><description>${i.desc ?? ''}</description>${(i.cats ?? []).map((c) => `<category>${c}</category>`).join('')}</item>`).join('')}
</channel></rss>`;
const tgPage = (posts) => `<html><body><section class="tgme_channel_history">${posts.map((p, n) => `
  <div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message js-widget_message" data-post="chan/${n + 1}">
  <div class="tgme_widget_message_bubble">${p.html == null ? '<div class="tgme_widget_message_photo_wrap"></div>'
    : `<div class="tgme_widget_message_text js-message_text" dir="auto">${p.html}</div>`}
  <div class="tgme_widget_message_footer"><a class="tgme_widget_message_date" href="https://t.me/chan/${n + 1}"><time datetime="${new Date(p.time).toISOString().replace('.000Z', '+00:00')}" class="time">10:15</time></a></div>
  </div></div></div>`).join('')}</section></body></html>`;

/** Підробляє fetch: сторінка графіка з фікстури і служба push, що записує отримане. */
function mockNetwork(pageHtml, pushStatus = 201) {
  const pushes = [];
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (href.startsWith('https://hoe.com.ua/')) return new Response(pageHtml, { status: 200 });
    if (href.startsWith('https://web.push.apple.com/') || href.startsWith('https://fcm.googleapis.com/')) {
      pushes.push({ endpoint: href, headers: init.headers, body: init.body });
      return new Response('', { status: pushStatus });
    }
    throw new Error(`неочікуваний запит ${href}`);
  };
  return pushes;
}

async function runTick(env, iso, actual = iso, repeats = 1) {
  const jobs = [];
  const readClock = Date.now;
  Date.now = () => at(actual);
  try {
    for (let i = 0; i < repeats; i++) {
      await worker.scheduled({ scheduledTime: at(iso) }, env, { waitUntil: (p) => jobs.push(p) });
    }
    await Promise.all(jobs);
  } finally {
    Date.now = readClock;
  }
}

const vapid = await generateVapidKeys();
const baseEnv = (kv) => ({ KV: kv, PUSH_STATE: memoryPushState(kv),
  VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_JWK: vapid.privateJwk, VAPID_SUBJECT: 'https://example.github.io/app/' });

const tests = {
  async 'шифрування сумісне з еталонною реалізацією'() {
    const phone = device('https://web.push.apple.com/abc');
    const text = JSON.stringify({ title: '⚠️ Підчерга 3.1', body: 'Без світла з 14:00 до 17:00' });
    const body = await encrypt(text, phone.subscription.keys.p256dh, phone.subscription.keys.auth);
    assert.equal(phone.decrypt(body), text);
  },

  async 'підпис VAPID правильний'() {
    const header = await vapidAuth('https://web.push.apple.com/abc/def', { subject: 'https://example.github.io/app/', ...vapid });
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    assert.equal(key, vapid.publicKey);
    const [h, c, s] = token.split('.');
    const claims = JSON.parse(new TextDecoder().decode(b64u.decode(c)));
    assert.equal(claims.aud, 'https://web.push.apple.com');
    assert.equal(claims.sub, 'https://example.github.io/app/');
    const pub = await crypto.subtle.importKey('raw', b64u.decode(vapid.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64u.decode(s), new TextEncoder().encode(`${h}.${c}`)));
  },

  async 'підписка зберігається, повторна без змін не витрачає запис'() {
    const kv = memoryKV();
    const env = baseEnv(kv);
    const phone = device('https://web.push.apple.com/sub1');
    const req = (body) => new Request('https://svitlo.example/subscribe', { method: 'POST', body: JSON.stringify(body) });
    const body = { subscription: phone.subscription, subqueues: ['3.1', '9.9'], leadMin: 30, notifyOn: true, notifyChanges: true };
    assert.equal((await worker.fetch(req(body), env)).status, 200);
    const writes = env.PUSH_STATE.writes.length;
    assert.equal((await worker.fetch(req(body), env)).status, 200);
    assert.equal(env.PUSH_STATE.writes.length, writes);
    assert.equal(kv.writes, 0);
    const [sub] = Object.values(env.PUSH_STATE.data.get('subs'));
    assert.deepEqual(sub.subqueues, ['3.1']);
    const bad = await worker.fetch(req({ ...body, subscription: { ...phone.subscription, endpoint: 'https://evil.example/x' } }), env);
    assert.equal(bad.status, 400);
    // підсумок дня — лише якщо застосунок явно його ввімкнув (старі версії про нього не знають)
    assert.equal(sub.recap, false);
    await worker.fetch(req({ ...body, notifyRecap: true }), env);
    assert.equal(Object.values(env.PUSH_STATE.data.get('subs'))[0].recap, true);
  },

  async 'підписки: одночасна реєстрація, зміни та відписка не перекривають одна одну'() {
    const env = baseEnv(memoryKV());
    const [a, b, c] = ['a', 'b', 'c'].map((s) => device(`https://web.push.apple.com/${s}`).subscription);
    const added = await Promise.all([subscribe(env, a), subscribe(env, b)]);
    assert.deepEqual(added.map((r) => r.status), [200, 200]);
    assert.equal(await countSubs(env), 2);
    await Promise.all([subscribe(env, a, { leadMin: 60 }), cancel(env, b), subscribe(env, c)]);
    const subs = Object.values(env.PUSH_STATE.data.get('subs'));
    assert.equal(subs.length, 2);
    assert.equal(subs.find((s) => s.endpoint === a.endpoint).leadMin, 60);
    assert.ok(subs.some((s) => s.endpoint === c.endpoint));
    assert.equal(env.KV.writes, 0);
  },

  async 'підписки: стара база імпортується один раз, навіть якщо всі відпишуться'() {
    const phone = device('https://web.push.apple.com/old').subscription;
    const seed = baseEnv(memoryKV());
    await subscribe(seed, phone);
    const old = seed.PUSH_STATE.data.get('subs');
    const kv = memoryKV({ subs: old });
    const env = baseEnv(kv);
    assert.equal(await countSubs(env), 1);
    assert.equal((await cancel(env, phone)).status, 200);
    env.PUSH_STATE.restart();
    assert.equal(await countSubs(env), 0);
    assert.deepEqual(kv.reads.filter((key) => key === 'subs'), ['subs']);
    assert.deepEqual(await kv.get('subs', 'json'), old);
    assert.equal(kv.writes, 0);
  },

  async 'підписки: на останнє місце претендують два пристрої, чинний може змінити налаштування'() {
    const phone = device('https://web.push.apple.com/first').subscription;
    const old = Object.fromEntries(Array.from({ length: 49 }, (_, i) => [i, { ...phone, endpoint: phone.endpoint + i }]));
    const env = baseEnv(memoryKV({ subs: old }));
    const pair = [phone, { ...phone, endpoint: phone.endpoint + '-second' }];
    const added = await Promise.all(pair.map((s) => subscribe(env, s)));
    assert.deepEqual(added.map((r) => r.status).sort(), [200, 429]);
    assert.equal(await countSubs(env), 50);
    const first = added.findIndex((r) => r.status === 200);
    assert.equal((await subscribe(env, pair[first], { leadMin: 15 })).status, 200);
    await cancel(env, pair[first]);
    assert.equal((await subscribe(env, pair[1 - first])).status, 200);
    assert.equal(await countSubs(env), 50);
  },

  async 'історія змін: сервер записує, що змінилося, і віддає застосунку'() {
    const kv = memoryKV({ subs: {} });
    const env = baseEnv(kv);
    mockNetwork(fixture('2026-11-30.html'));
    await runTick(env, '2026-11-30T11:29:00Z'); // перше завантаження: порівнювати нема з чим
    assert.equal(kv.data.has('history'), false);

    const state = await kv.get('state', 'json');
    const day = state.data.days.find((d) => d.date === '2026-11-30');
    const real = day.queues['3.1'];
    day.queues['3.1'] = [[0, 60]]; // ніби раніше графік був інший
    state.data.asOf -= 60_000;
    await kv.put('state', JSON.stringify(state));
    await runTick(env, '2026-11-30T11:35:00Z');

    const res = await worker.fetch(new Request('https://svitlo.example/history'), env);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const { entries } = await res.json();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].at, at('2026-11-30T11:35:00Z'));
    assert.equal(entries[0].kind, 'changed');
    assert.deepEqual(entries[0].queues, { '3.1': { before: [[0, 60]], after: real } });

    await runTick(env, '2026-11-30T11:40:00Z'); // графік той самий — нового запису немає
    assert.equal((await kv.get('history', 'json')).length, 1);
  },

  async 'зведення: запит до ШІ і відповідь застосунку'() {
    const kv = memoryKV();
    const ai = mockAI('Хмельницький:\n- Перший пункт.\n**Україна і світ:**\n- Другий пункт\n* Третій\n');
    const env = { KV: kv, AI: ai, APP_ORIGIN: 'https://example.github.io' };
    const call = (body, origin = 'https://example.github.io') => worker.fetch(new Request('https://svitlo.example/digest', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body),
    }), env);
    const items = [
      { src: 'Суспільне Хмельницький', group: 'khm', title: 'Новий маршрут', text: 'х'.repeat(500), time: 2 },
      { src: 'BBC News', group: 'world', title: 'World news', text: 'y'.repeat(500), time: 1 },
      { src: 'BBC News', group: 'world', title: '  ', time: 3 },
    ];

    const res = await call({ group: 'all', period: '3h', items });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await res.json(), {
      sections: [{ title: 'Хмельницький', items: ['Перший пункт.'] }, { title: 'Україна і світ', items: ['Другий пункт', 'Третій'] }],
      count: 2,
    });
    const { model, input } = ai.calls[0];
    assert.equal(model, '@cf/google/gemma-4-26b-a4b-it');
    assert.deepEqual(input.chat_template_kwargs, { enable_thinking: false });
    assert.match(input.messages[0].content, /Хмельницький:\n- 1–3 пункти/);
    assert.match(input.messages[0].content, /нічого не вигадуй/);
    const [head, ...lines] = input.messages[1].content.split('\n');
    assert.equal(head, 'Новини за останні 3 години (2):');
    assert.match(lines[0], /^\[Світ · BBC News\] World news — y{199}…$/); // від найстаріших
    assert.match(lines[1], /^\[Хмельницький · Суспільне Хмельницький\] Новий маршрут — х{319}…$/); // місцевим більше тексту
    const spentKey = [...kv.data.keys()].find((k) => k.startsWith('ai:'));
    assert.equal(kv.data.get(spentKey), '16');

    // розділ без підрозділів
    await call({ group: 'khm', period: 'today', items });
    assert.match(ai.calls[1].input.messages[0].content, /місцеві новини Хмельницького та області за сьогодні/);
    assert.match(ai.calls[1].input.messages[0].content, /5–8 найважливіших пунктів/);
    assert.match(ai.calls[1].input.messages[1].content, /^Новини за сьогодні \(2\):\n\[BBC News\]/);

    // чужий сайт, запит без Origin, неправильний запит — ШІ не викликається
    assert.equal((await call({ group: 'all', period: '3h', items }, 'https://evil.example')).status, 403);
    assert.equal((await call({ group: 'all', period: '3h', items }, null)).status, 403);
    assert.equal((await call({ group: 'russia', period: '3h', items })).status, 400);
    assert.equal((await call({ group: 'all', period: '5d', items })).status, 400);
    assert.equal((await call({ group: 'all', period: '1h', items: [] })).status, 200);
    assert.equal(ai.calls.length, 2);
    assert.equal((await call({ group: 'ai', period: '1h', items }, 'http://127.0.0.1:8000')).status, 200); // перевірка на компʼютері

    // ліміт на добу
    kv.data.set(spentKey, '8000');
    const limited = await call({ group: 'all', period: '3h', items });
    assert.equal(limited.status, 429);
    assert.match((await limited.json()).error, /закінчилися/);
    kv.data.set(spentKey, '0');

    env.AI = mockAI(new Error('3036: Capacity temporarily exceeded'));
    assert.equal((await call({ group: 'all', period: '3h', items })).status, 503);
    env.AI = mockAI('   ');
    assert.equal((await call({ group: 'all', period: '3h', items })).status, 502);
  },

  async 'зведення: розбір відповіді ШІ'() {
    assert.deepEqual(parseDigest('## Головне\n1. Перше\n2) Друге\nТретє без маркера\n\n- '), [{ title: 'Головне', items: ['Перше', 'Друге', 'Третє без маркера', '-'] }]);
    assert.deepEqual(parseDigest('- **Важливо**: щось сталося\n• ще одне'), [{ title: '', items: ['Важливо: щось сталося', 'ще одне'] }]);
    assert.deepEqual(parseDigest('Порожній розділ:\nТехніка:\n- Пункт'), [{ title: 'Техніка', items: ['Пункт'] }]);
    assert.deepEqual(parseDigest(''), []);
    assert.equal(parseDigest(Array.from({ length: 20 }, (_, i) => `- ${i}`).join('\n'))[0].items.length, 10);
  },

  async 'новини без DOM: RSS, Atom і Telegram'() {
    const t = at('2026-12-10T08:00:00Z');
    const feed = rssFeed([
      { title: 'Tom &amp; Jerry', time: t, desc: '&lt;p&gt;Перший абзац &amp;amp; ще&lt;/p&gt;&lt;img src="x.jpg"&gt;' },
      { title: 'Реклама: знижки тижня', time: t },
      { title: 'Save 65% Off a Charging Station', time: t },
      { title: 'Echo is back down', time: t, cats: ['Deals'] },
      { title: 'Без дати', time: NaN },
    ]).replace('<pubDate>Invalid Date</pubDate>', '');
    const all = parseRssLite(feed);
    assert.deepEqual(all.map((x) => x.title), ['Tom & Jerry', 'Save 65% Off a Charging Station', 'Echo is back down']);
    assert.deepEqual(all[0], { title: 'Tom & Jerry', text: 'Перший абзац & ще', time: t });
    assert.deepEqual(parseRssLite(feed, { dropShopping: true }).map((x) => x.title), ['Tom & Jerry']);

    const atom = '<feed><entry><title type="html">Atom &lt;b&gt;title&lt;/b&gt;</title><published>2026-12-10T08:00:00Z</published><summary>Коротко</summary></entry></feed>';
    assert.deepEqual(parseRssLite(atom), [{ title: 'Atom title', text: 'Коротко', time: t }]);

    const page = tgPage([
      { time: t, html: '⚡️Терміново<br/>У Хмельницькому змінять маршрут тролейбуса №5<br/><br/>Деталі <a href="https://x">за посиланням</a>.<br/>Підписатися на канал' },
      { time: t, html: 'Реклама. Найкращі курси' },
      { time: t, html: null }, // лише фото
      { time: t, html: 'Довгий заголовок, якого вистачає самого по собі<br>&quot;Текст&quot; &#128161;' },
    ]);
    assert.deepEqual(parseTelegramLite(page), [
      { title: '⚡️Терміново У Хмельницькому змінять маршрут тролейбуса №5', text: 'Деталі за посиланням.', time: t },
      { title: 'Довгий заголовок, якого вистачає самого по собі', text: '"Текст" 💡', time: t },
    ]);
  },

  async 'підсумок дня: збір новин, ШІ о 21:00 і розсилка'() {
    const mine = device('https://web.push.apple.com/recap-on');
    const other = device('https://web.push.apple.com/recap-off');
    const kv = memoryKV({ subs: {
      a: { ...mine.subscription, subqueues: [], leadMin: 0, notifyOn: false, notifyChanges: false, recap: true },
      b: { ...other.subscription, subqueues: [], leadMin: 0, notifyOn: false, notifyChanges: false, recap: false },
    } });
    const ai = mockAI('Хмельницький:\n- Змінили маршрут тролейбуса №5.\nУкраїна і світ:\n- Подія дня.\n- Ще подія.\n- Четверта.');
    const env = { ...baseEnv(kv), AI: ai };

    const today = at('2026-12-10T07:00:00Z'), yesterday = at('2026-12-09T20:00:00Z'); // 09:00 сьогодні і 22:00 учора за Києвом
    const fetched = [];
    const pushes = [];
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      if (href.startsWith('https://hoe.com.ua/')) return new Response(fixture('2026-11-30.html'));
      if (href.startsWith('https://web.push.apple.com/')) {
        pushes.push({ endpoint: href, body: init.body });
        return new Response('', { status: 201 });
      }
      fetched.push(href);
      if (href.includes('bbci.co.uk/news/')) return new Response('down', { status: 500 }); // одне джерело не відповідає
      if (href.startsWith('https://t.me/s/')) {
        return new Response(tgPage([{ time: yesterday, html: 'Учорашня новина, яка в підсумок не потрапить' },
          { time: today, html: `Місцева новина з ${href.slice(15)}<br>Подробиці` }]));
      }
      return new Response(rssFeed([{ title: `Новина з ${new URL(href).hostname}`, time: today, desc: 'Опис' }]));
    };

    // 16:50 за Києвом: збір о 16:00 давно закінчився, до 21:00 далеко — сервер навіть не читає стан підсумку
    await runTick(env, '2026-12-10T14:51:00Z');
    assert.equal(kv.reads.includes('recap:pool'), false);

    // збір о 20:20: по два джерела щохвилини, крім хвилин, коли сервер завантажує графік
    for (let m = 20; m < 60; m++) await runTick(env, `2026-12-10T18:${String(m).padStart(2, '0')}:00Z`);
    const sources = recapSources();
    assert.equal(sources.length, new Set(fetched).size);
    assert.equal(fetched.length, sources.length);
    assert.equal(sources[0].group, 'khm');
    assert.equal(ai.calls.length, 0);

    await runTick(env, '2026-12-10T19:00:00Z'); // 21:00 — хвилина графіка, чекаємо
    assert.equal(ai.calls.length, 0);
    await runTick(env, '2026-12-10T19:01:00Z'); // складає підсумок
    assert.equal(ai.calls.length, 1);
    assert.equal(pushes.length, 0);
    const { input } = ai.calls[0];
    assert.match(input.messages[0].content, /вечірнього підсумку дня/);
    const [head, first] = input.messages[1].content.split('\n');
    assert.match(head, /^Новини за сьогодні \(\d+\):$/);
    assert.equal(first, '[Хмельницький · Суспільне Хмельницький] Місцева новина з suspilnekhmelnytskyi — Подробиці');
    assert.doesNotMatch(input.messages[1].content, /Учорашня/);
    assert.doesNotMatch(input.messages[1].content, /\[Світ · BBC News\]/); // те, що не відповіло, просто пропущено
    assert.match(input.messages[1].content, /\[Світ · BBC News Україна\]/);

    await runTick(env, '2026-12-10T19:02:00Z'); // розсилає лише тим, хто ввімкнув
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].endpoint, mine.subscription.endpoint);
    const msg = JSON.parse(mine.decrypt(pushes[0].body));
    assert.equal(msg.title, '🌙 Підсумок дня');
    assert.equal(msg.body, '• Змінили маршрут тролейбуса №5.\n• Подія дня.\n• Ще подія.');
    assert.equal(msg.url, './#recap');
    assert.equal(msg.tag, 'recap:2026-12-10');

    await runTick(env, '2026-12-10T19:03:00Z'); // більше нічого
    await runTick(env, '2026-12-10T19:04:00Z');
    assert.equal(pushes.length, 1);
    assert.equal(ai.calls.length, 1);

    const recap = await (await worker.fetch(new Request('https://svitlo.example/recap'), env)).json();
    assert.equal(recap.date, '2026-12-10');
    assert.equal(recap.at, at('2026-12-10T19:01:00Z'));
    assert.deepEqual(recap.sections[0], { title: 'Хмельницький', items: ['Змінили маршрут тролейбуса №5.'] });
  },

  async 'щохвилинна перевірка: попередження за 30 хв і про увімкнення'() {
    const phone = device('https://web.push.apple.com/sub1');
    const kv = memoryKV({ subs: { a: { ...phone.subscription, subqueues: ['3.1'], leadMin: 30, notifyOn: true, notifyChanges: true } } });
    const env = baseEnv(kv);
    const pushes = mockNetwork(fixture('2026-11-30.html'));

    await runTick(env, '2026-11-30T11:29:00Z'); // 13:29 — графік завантажено (стану ще не було), попереджати рано
    assert.equal(pushes.length, 0);
    assert.ok((await kv.get('state', 'json')).data.days.length > 0);

    await runTick(env, '2026-11-30T11:30:00Z'); // 13:30 — за 30 хв до відключення о 14:00
    assert.equal(pushes.length, 1);
    const warn = JSON.parse(phone.decrypt(pushes[0].body));
    assert.equal(warn.title, '⚠️ Підчерга 3.1: через 30 хв відключення');
    assert.equal(warn.body, 'Без світла з 14:00 до 17:00');
    assert.equal(pushes[0].headers.TTL, '1800');
    assert.equal(pushes[0].headers['Content-Encoding'], 'aes128gcm');
    assert.match(pushes[0].headers.Authorization, /^vapid t=.+, k=/);

    await runTick(env, '2026-11-30T11:31:00Z'); // наступна хвилина — без повтору
    assert.equal(pushes.length, 1);

    await runTick(env, '2026-11-30T14:55:00Z'); // 16:55 — за 5 хв до увімкнення
    assert.equal(JSON.parse(phone.decrypt(pushes[1].body)).title, '🟢 Підчерга 3.1: світло зʼявиться о 17:00');
  },

  async 'пропущені хвилини: один пакет на всі пристрої, точний залишок часу, без повтору'() {
    const first = device('https://web.push.apple.com/first');
    const second = device('https://web.push.apple.com/second');
    const env = baseEnv(memoryKV());
    await Promise.all([first, second].map((phone) => subscribe(env, phone.subscription, { notifyOn: true })));
    const pushes = mockNetwork(fixture('2026-11-30.html'));
    await runTick(env, '2026-11-30T11:29:00Z');
    const writes = env.PUSH_STATE.writes.length, kvWrites = env.KV.writes;
    await runTick(env, '2026-11-30T11:31:00Z', '2026-11-30T11:32:00Z', 2);
    assert.equal(pushes.length, 2);
    const mine = pushes.find((p) => p.endpoint === first.subscription.endpoint);
    assert.equal(JSON.parse(first.decrypt(mine.body)).title, '⚠️ Підчерга 3.1: через 28 хв відключення');
    assert.equal(mine.headers.TTL, '1680');
    env.PUSH_STATE.restart();
    await runTick(env, '2026-11-30T11:33:00Z');
    assert.equal(pushes.length, 2);
    assert.equal(env.PUSH_STATE.writes.length, writes + 1);
    assert.equal(env.KV.writes, kvWrites);
    await runTick(env, '2026-11-30T14:56:00Z');
    await runTick(env, '2026-11-30T14:57:00Z');
    assert.equal(pushes.length, 4);
    assert.equal(pushes[2].headers.TTL, '240');
  },

  async 'нагадування: новий сервер без старої бази може надолужити пропуск з першого запуску'() {
    const phone = device('https://web.push.apple.com/new');
    const env = baseEnv(memoryKV());
    await subscribe(env, phone.subscription);
    const pushes = mockNetwork(fixture('2026-11-30.html'));
    await runTick(env, '2026-11-30T11:31:00Z');
    assert.equal(pushes.length, 1);
    assert.equal(JSON.parse(phone.decrypt(pushes[0].body)).title, '⚠️ Підчерга 3.1: через 29 хв відключення');
  },

  async 'нагадування: не надсилати прострочене попередження або нагадування після перенесення з KV'() {
    const phone = device('https://web.push.apple.com/migrate');
    const env = baseEnv(memoryKV({ subs: { a: { ...phone.subscription, subqueues: ['3.1'], leadMin: 30, notifyOn: true } } }));
    const pushes = mockNetwork(fixture('2026-11-30.html'));
    await runTick(env, '2026-11-30T11:31:00Z');
    await runTick(env, '2026-11-30T11:32:00Z');
    await runTick(env, '2026-11-30T14:55:00Z', '2026-11-30T15:00:00Z');
    assert.equal(pushes.length, 0);
  },

  async 'зміна графіка: повідомлення лише тим, кого вона стосується'() {
    const old = { days: [{ date: '2026-11-30', queues: { '3.1': [[840, 1020]], '1.1': [[0, 60]] }, text: '' }], asOf: 1 };
    const fresh = structuredClone(old);
    fresh.days[0].queues['3.1'] = [[840, 1080]];
    fresh.days.push({ date: '2026-12-01', queues: { '3.1': [[480, 600]], '1.1': [] }, text: '' });
    const now = at('2026-11-30T10:00:00Z');
    const mine = changeMessages(old, fresh, { subqueues: ['3.1'], notifyChanges: true }, now);
    assert.deepEqual(mine.map((m) => m.title), ['✏️ Змінено графік на сьогодні', '📅 Опубліковано графік на завтра']);
    assert.equal(mine[0].body, '3.1: 14:00–18:00');
    assert.deepEqual(changeMessages(old, fresh, { subqueues: ['1.1'], notifyChanges: true }, now).map((m) => m.title), ['📅 Опубліковано графік на завтра']);
    assert.equal(changeMessages(old, fresh, { subqueues: ['3.1'], notifyChanges: false }, now).length, 0);
    assert.equal(changeMessages(null, fresh, { subqueues: ['3.1'], notifyChanges: true }, now).length, 0);
  },

  async 'підписка, якої більше немає (410), видаляється'() {
    const phone = device('https://fcm.googleapis.com/fcm/send/xyz');
    const kv = memoryKV({ subs: { a: { ...phone.subscription, subqueues: ['3.1'], leadMin: 30, notifyOn: false, notifyChanges: true } } });
    const pushes = mockNetwork(fixture('2026-11-30.html'), 410);
    const env = baseEnv(kv);
    await runTick(env, '2026-11-30T11:30:00Z');
    assert.equal(pushes.length, 1);
    assert.equal(await countSubs(env), 0);
  },

  async 'запізніла відповідь 410 не скасовує оновлену підписку'() {
    const env = baseEnv(memoryKV());
    const { subscription } = device('https://web.push.apple.com/refresh');
    await subscribe(env, subscription);
    const pushes = mockNetwork(fixture('2026-11-30.html'), 410);
    const network = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === subscription.endpoint) await subscribe(env, subscription, { leadMin: 60 });
      return network(url, init);
    };
    await runTick(env, '2026-11-30T11:30:00Z');
    assert.equal(pushes.length, 1);
    assert.equal(await countSubs(env), 1);
    assert.equal(Object.values(env.PUSH_STATE.data.get('subs'))[0].leadMin, 60);
  },

  async 'посередник пускає лише дозволені сайти'() {
    globalThis.fetch = async (url) => new Response(`ok ${url}`, { status: 200, headers: { 'content-type': 'text/html' } });
    const call = (u) => worker.fetch(new Request(`https://svitlo.example/proxy?url=${encodeURIComponent(u)}`), {});
    const ok = await call('https://t.me/s/suspilnenews');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), '*');
    assert.equal((await call('https://www.theverge.com/rss/index.xml')).status, 200);
    assert.equal((await call('https://t.me/joinchat/abc')).status, 403);
    assert.equal((await call('https://evil.example/')).status, 403);
    assert.equal((await call('http://hoe.com.ua/')).status, 403);
  },

  async 'адреса: розбір відповіді форми hoe.com.ua'() {
    // справжня відповідь сайту (грудень 2026): будинок з кількома приєднаннями
    const page = `
    <div class="alert alert-info"> У разі застосування графіка погодинних відключень (ГПВ) ваша адреса відноситься до підчерги: <strong>1.1, 3.1, 4.1, 6.1, 6.2</strong></div>
        <div class="alert alert-info">У разі застосування графіка аварійних відключень (ГАВ) ваша адреса відноситься до черги: <strong>8, 3, 3</strong></div>`;
    const res = parseAddressQueues(page);
    assert.deepEqual(res.subqueues, ['1.1', '3.1', '4.1', '6.1', '6.2']);
    assert.match(res.text, /підчерги: 1\.1, 3\.1/);
    assert.deepEqual(parseAddressQueues('<div class="alert alert-info">(ГПВ) ваша адреса відноситься до підчерги: <strong>3.2</strong></div>').subqueues, ['3.2']);
    // сторінка помилки замість відповіді: нічого не вигадуємо і не показуємо її текст
    assert.deepEqual(parseAddressQueues('<!DOCTYPE html><title>Помилка</title><p>Сталася помилка</p>'), { subqueues: [], text: '' });
    assert.deepEqual(parseAddressQueues('<div class="alert alert-warning">Адресу не знайдено</div>'), { subqueues: [], text: 'Адресу не знайдено' });
  },

  async 'адреса: пошук іде на hoe.com.ua з потрібними параметрами'() {
    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(String(url));
      seen.push({ path: u.pathname, term: u.searchParams.get('term'), init });
      if (u.pathname === '/settlements/') {
        const t = u.searchParams.get('term');
        if (t === "Кам'янець") return Response.json([{ id: 25601, text: "м. Кам'янець-Подільський (Кам’янець-Подільська громада)" }]);
        if (t === 'Хмельн') return Response.json([{ id: 26499, text: 'м. Хмельницький (Хмельницька громада)' }, { id: 'x', text: 'зіпсований' }]);
        return Response.json([]);
      }
      if (u.pathname === '/streets/26499') return Response.json([{ id: 280957, text: ' вул. Проскурівська' }]);
      if (u.pathname === '/houses/280957') return Response.json(['10', '2', '3А', '1', '3', '2']);
      if (u.pathname === '/shutdown-queues') {
        return new Response('<div class="alert alert-info">(ГПВ) підчерги: <strong>3.1</strong></div>', { headers: { 'content-type': 'text/html' } });
      }
      return new Response('not found', { status: 404 });
    };
    const get = async (path) => {
      const res = await worker.fetch(new Request(`https://svitlo.example/address/${path}`), {});
      return { status: res.status, cors: res.headers.get('access-control-allow-origin'), body: await res.json() };
    };

    const town = await get(`settlements?q=${encodeURIComponent('Хмельн')}`);
    assert.equal(town.cors, '*');
    assert.deepEqual(town.body, [{ id: 26499, name: 'м. Хмельницький (Хмельницька громада)' }]);
    assert.equal(seen.at(-1).init.headers['X-Requested-With'], 'XMLHttpRequest');
    // «м.» прибираємо, бо сайт шукає лише в назві
    assert.deepEqual((await get(`settlements?q=${encodeURIComponent('м. Хмельн')}`)).body.map((x) => x.id), [26499]);
    // апостроф з клавіатури iPhone (ʼ або ’) замінюємо на той, що в базі сайту
    for (const typed of ['Камʼянець', 'Кам’янець', "Кам'янець"]) {
      assert.deepEqual((await get(`settlements?q=${encodeURIComponent(typed)}`)).body.map((x) => x.id), [25601], typed);
    }

    const streets = await get(`streets?settlement=26499&q=${encodeURIComponent('вул. Проск')}`);
    assert.deepEqual(streets.body, [{ id: 280957, name: 'вул. Проскурівська' }]);
    assert.equal(seen.at(-1).term, 'Проск');

    assert.deepEqual((await get('houses?street=280957')).body, ['1', '2', '3', '3А', '10']);

    const result = await get(`queues?street=280957&house=${encodeURIComponent('3А')}`);
    assert.deepEqual(result.body.subqueues, ['3.1']);
    const post = seen.at(-1).init;
    assert.equal(post.method, 'POST');
    assert.equal(String(post.body), 'streetId=280957&house=3%D0%90');

    // неправильні запити до сайту не доходять
    const before = seen.length;
    for (const path of ['settlements?q=Х', 'settlements', `streets?settlement=abc&q=${encodeURIComponent('Прос')}`, 'houses?street=1;drop',
      'queues?street=280957', `queues?street=280957&house=${'1'.repeat(31)}`]) {
      assert.equal((await get(path)).status, 400, path);
    }
    assert.equal((await get('nothing')).status, 404);
    assert.equal(seen.length, before);
  },

  async 'адреса: якщо hoe.com.ua недоступний, сервер так і каже'() {
    globalThis.fetch = async () => { throw new Error('connection refused'); };
    const res = await worker.fetch(new Request(`https://svitlo.example/address/settlements?q=${encodeURIComponent('Хмельн')}`), {});
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'hoe.com.ua не відповідає');
    globalThis.fetch = async () => new Response('<html>502</html>', { status: 502 });
    const res2 = await worker.fetch(new Request('https://svitlo.example/address/houses?street=1'), {});
    assert.equal(res2.status, 502);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  await fn();
  console.log('ok ', name);
}
