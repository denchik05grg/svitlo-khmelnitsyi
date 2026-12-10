// Зведення новин штучним інтелектом: безкоштовний Cloudflare Workers AI (10 000 «нейронів» на добу, без ключів і оплати;
// якщо ліміт вичерпано, ШІ просто відповідає помилкою до півночі за UTC, тобто до 02:00 за Києвом, влітку до 03:00).
//   * POST /digest — зведення одного розділу новин на прохання застосунку (кнопка «Зведення» на вкладці «Новини»);
//   * підсумок дня: сервер кілька разів на день збирає новини з джерел, увімкнених за замовчуванням, о 21:00 складає
//     підсумок і хвилиною пізніше надсилає push тим, хто його ввімкнув. GET /recap віддає останній підсумок.
// Модель Gemma 4 обрано на справжніх новинах: найкраща українська й нічого не вигадувала (грудень 2026).

import * as L from '../../docs/logic.js?v=11';
import { AD, FOOTER, isShopping, SHOPPING_GROUPS, sourceUrl } from '../../docs/news.js?v=11';
import { NEWS_GROUPS, SOURCES } from '../../docs/sources.js?v=11';

export const MODEL = '@cf/google/gemma-4-26b-a4b-it';
export const PERIODS = { '1h': 'за останню годину', '3h': 'за останні 3 години', today: 'за сьогодні' };
const GROUP_NAMES = { ...Object.fromEntries(NEWS_GROUPS), own: 'Мої канали' };
const DIGEST_BUDGET = 8_000; // нейронів на добу для кнопки «Зведення»; решту лишаємо для підсумку дня
const MAX_ITEMS = 400;
const MAX_CHARS = 30_000;    // ≈10 тис. токенів, ≈100 нейронів
const MIN = 60_000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// ------------------------------------------------------------------ текст

const ENTITIES = {
  nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…',
};
const decode = (s) => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) => {
  if (!name) {
    const cp = dec ? Number(dec) : parseInt(hex, 16);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  }
  return ENTITIES[name.toLowerCase()] ?? all;
});

/** HTML чи XML → текст із переносами рядків. В RSS опис часто ще й закодований, тому двічі. */
function plain(value) {
  let s = String(value ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  for (let i = 0; i < 2; i++) s = decode(s.replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6])>/gi, '\n').replace(/<[^>]*>/g, ''));
  return s.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const cut = (s, n) => (n <= 0 ? '' : s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** n елементів, рівномірно взятих зі списку (щоб охопити весь день, а не лише вечір). */
function spread(list, n) {
  if (list.length <= n) return list;
  return Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]);
}

// ------------------------------------------------------------------ джерела без DOM (на сервері його немає)

/**
 * RSS чи Atom → [{title, text, time}]. dropShopping — відкидати добірки знижок (як у застосунку).
 * limit — скільки перших записів читати: свіжі стоять на початку, а стрічка OpenAI, наприклад, має 1400+ записів
 * за всі роки, і розбір її цілком забрав би понад 30 мс процесора.
 */
export function parseRssLite(xml, { dropShopping = false, limit = 80 } = {}) {
  const out = [];
  let read = 0;
  for (const [, , body] of String(xml).matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
    if (++read > limit) break;
    const tag = (name) => new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(body)?.[1] ?? '';
    const title = oneLine(plain(tag('title')));
    const time = Date.parse(plain(tag('pubDate') || tag('dc:date') || tag('published') || tag('updated')));
    let text = oneLine(plain(tag('description') || tag('summary')));
    if (text.startsWith(title)) text = text.slice(title.length).trim();
    if (!title || !Number.isFinite(time) || AD.test(title)) continue;
    if (dropShopping) {
      const categories = [...body.matchAll(/<category\b[^>]*>([\s\S]*?)<\/category>|<category\b[^>]*\bterm="([^"]*)"/g)]
        .map((m) => plain(m[1] ?? m[2]));
      if (isShopping(title, categories)) continue;
    }
    out.push({ title, text, time });
  }
  return out;
}


/** Сторінка t.me/s/<канал> → [{title, text, time}]. */
export function parseTelegramLite(html) {
  const out = [];
  for (const block of String(html).split('tgme_widget_message_wrap').slice(1)) {
    const time = Date.parse(/<time[^>]*\bdatetime="([^"]+)"/.exec(block)?.[1] ?? '');
    const body = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block)?.[1];
    if (!body || !Number.isFinite(time)) continue;
    const lines = plain(body).split('\n').map(oneLine).filter((l) => l && !FOOTER.test(l));
    if (!lines.length || AD.test(lines.join(' '))) continue;
    let title = lines.shift();
    if (title.length < 25 && lines.length) title = `${title} ${lines.shift()}`; // перший рядок буває лише «⚡️Терміново»
    out.push({ title, text: lines.join(' '), time });
  }
  return out;
}

// ------------------------------------------------------------------ ШІ

const RULES = `Пиши лише українською, грамотно й нейтрально. Бери тільки факти з новин нижче, нічого не вигадуй і не додавай від себе.
Однакові новини з різних джерел об'єднуй в один пункт. Англійські новини переказуй українською.
Пропускай дописи, що лише перелічують години відключень світла: застосунок і так показує графік. Без вступу й висновку.`;

const COUNTS = { '1h': '2–4', '3h': '3–6', today: '5–8' };
const TOPICS = {
  khm: 'місцеві новини Хмельницького та області', world: 'світові новини', ua: 'новини України', tech: 'новини техніки',
  ai: 'новини штучного інтелекту', games: 'новини ігор', own: 'новини з каналів, які обрав читач',
};

/** Інструкція для ШІ: зведення розділу group за період period. */
export function digestPrompt(group, period) {
  const format = group === 'all'
    ? `Формат відповіді:
Хмельницький:
- ${period === 'today' ? '2–5' : '1–3'} пункти про місцеві новини. Якщо місцевих новин немає, пропусти цей розділ.
Україна і світ:
- ${COUNTS[period]} найважливіших пунктів.
Техніка, ШІ, ігри:
- 1–3 пункти, якщо є.`
    : `Формат відповіді: ${COUNTS[period]} найважливіших пунктів (якщо новин мало, то менше).`;
  return `Ти редактор коротких новинних зведень для мешканця Хмельницького. Тема: ${group === 'all' ? 'усі новини' : TOPICS[group]} ${PERIODS[period]}.
${RULES}
${format}
Кожен пункт — одне коротке речення з нового рядка, що починається з «- ».`;
}

const RECAP_PROMPT = `Ти редактор вечірнього підсумку дня для мешканця Хмельницького. Пиши лише українською, грамотно й нейтрально.
Бери тільки факти з новин нижче, нічого не вигадуй. Обери справді найважливіше за день.
Формат відповіді:
Хмельницький:
- 3–5 головних місцевих новин дня (без дописів, що лише перелічують години відключень світла).
Україна і світ:
- 5–7 головних подій дня.
Техніка, ШІ, ігри:
- 2–3 пункти.
Кожен пункт — одне-два коротких речення з нового рядка, що починається з «- ». Однакові новини з різних джерел об'єднуй.
Англійські новини переказуй українською. Без вступу й висновку.`;

/** Новини від застосунку ([{src, group, title, text, time}]) → рядки для ШІ, від найстаріших, у межах MAX_CHARS. */
export function digestLines(items, { withGroup = false } = {}) {
  const list = (Array.isArray(items) ? items : [])
    .filter((x) => typeof x?.title === 'string' && x.title.trim())
    .slice(0, MAX_ITEMS)
    .map((x) => ({
      src: cut(oneLine(x.src), 60), group: GROUP_NAMES[x.group] ? x.group : 'own',
      title: cut(oneLine(x.title), 300), text: oneLine(typeof x.text === 'string' ? x.text : ''), time: Number(x.time) || 0,
    }))
    .sort((a, b) => a.time - b.time);
  for (const len of [200, 120, 60, 0]) {
    const lines = list.map((x) => {
      const text = cut(x.text, x.group === 'khm' ? Math.min(320, Math.max(120, len * 2)) : len); // місцевим — більше тексту
      return `[${withGroup ? `${GROUP_NAMES[x.group]} · ${x.src}` : x.src}] ${x.title}${text ? ` — ${text}` : ''}`;
    });
    let total = lines.reduce((n, l) => n + l.length + 1, 0);
    if (total <= MAX_CHARS) return lines;
    if (len === 0) {
      while (lines.length && total > MAX_CHARS) total -= lines.shift().length + 1; // лишаємо найновіші
      return lines;
    }
  }
  return [];
}

/** Відповідь ШІ → [{title, items}]; title порожній, якщо розділів немає. Текст лише як текст: застосунок його екранує. */
export function parseDigest(text) {
  const sections = [];
  let current = null;
  const add = (item) => {
    if (!current) sections.push(current = { title: '', items: [] });
    current.items.push(item);
  };
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\*\*|__/g, '').trim();
    if (!line) continue;
    const bullet = /^(?:[-•*–—]|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet) add(bullet[1].trim());
    else if (/^#+\s/.test(line) || (line.endsWith(':') && line.length <= 60)) {
      sections.push(current = { title: line.replace(/^#+\s*/, '').replace(/:$/, '').trim(), items: [] });
    } else add(line);
  }
  return sections.filter((s) => s.items.length).slice(0, 6)
    .map((s) => ({ title: cut(s.title, 60), items: s.items.slice(0, 10).map((x) => cut(x, 400)) }));
}

export async function runModel(env, system, user, maxTokens) {
  const res = await env.AI.run(MODEL, {
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    max_tokens: maxTokens,
    temperature: 0.3,
    chat_template_kwargs: { enable_thinking: false }, // інакше модель «думає» і витрачає на це всю відповідь
  });
  const usage = res?.usage ?? {};
  return {
    text: res?.choices?.[0]?.message?.content ?? res?.response ?? '',
    neurons: Number(usage.neurons) || ((usage.prompt_tokens ?? 0) * 9091 + (usage.completion_tokens ?? 0) * 27273) / 1e6,
  };
}

// Облік витрат: ліміт Cloudflare оновлюється о 00:00 UTC, тож і лічильник за датою UTC
const budgetKey = (ms) => `ai:${new Date(ms).toISOString().slice(0, 10)}`;
export const neuronsSpent = async (env, ms) => Number(await env.KV.get(budgetKey(ms))) || 0;
async function addSpent(env, ms, neurons) {
  if (!neurons) return;
  await env.KV.put(budgetKey(ms), String(Math.round((await neuronsSpent(env, ms)) + neurons)), { expirationTtl: 3 * 86_400 });
}

/** Зведення просить лише сам застосунок (APP_ORIGIN у wrangler.toml) або його перевірка на компʼютері. */
export function allowedOrigin(request, env) {
  if (!env.APP_ORIGIN) return true;
  const origin = request.headers.get('Origin') ?? '';
  return origin === env.APP_ORIGIN || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

/** POST /digest {group, period, items} → {status, data: {sections, count} | {error}}. */
export async function makeDigest(body, env, nowMs = Date.now()) {
  const { group, period, items } = body ?? {};
  if (!GROUP_NAMES[group] || !PERIODS[period] || !Array.isArray(items)) return { status: 400, data: { error: 'bad request' } };
  if (!env.AI) return { status: 503, data: { error: 'ШІ на сервері не підключено' } };
  const lines = digestLines(items, { withGroup: group === 'all' });
  if (!lines.length) return { status: 200, data: { sections: [], count: 0 } };
  if (await neuronsSpent(env, nowMs) >= DIGEST_BUDGET) {
    return { status: 429, data: { error: 'На сьогодні безкоштовні зведення закінчилися. Спробуй завтра.' } };
  }
  let result;
  try {
    result = await runModel(env, digestPrompt(group, period), `Новини ${PERIODS[period]} (${lines.length}):\n${lines.join('\n')}`,
      period === 'today' ? 900 : 700);
  } catch (err) {
    console.warn('ШІ не відповів:', err?.message ?? err);
    return { status: 503, data: { error: 'ШІ зараз не відповідає. Спробуй трохи згодом.' } };
  }
  await addSpent(env, nowMs, result.neurons);
  const sections = parseDigest(result.text);
  if (!sections.length) return { status: 502, data: { error: 'ШІ не склав зведення. Спробуй ще раз.' } };
  return { status: 200, data: { sections, count: lines.length } };
}

// ------------------------------------------------------------------ підсумок дня

const ROUNDS = [8 * 60, 12 * 60, 16 * 60, 20 * 60 + 20]; // коли збирати новини (хвилини доби за Києвом)
const RECAP_AT = 21 * 60;
const COLLECT_MIN = 40;     // скільки хвилин після початку збору ще дозбирувати
const PER_MINUTE = 2;       // джерел за хвилину: на безкоштовному тарифі кожен запуск має лише ~10 мс процесора
const POOL_PER_SOURCE = 40; // скільки новин джерела памʼятати за день
const RECAP_PER_SOURCE = 25;
const RECAP_CHARS = 54_000; // ≈18 тис. токенів: ≈170 нейронів і до ~15 с роботи ШІ
const RECAP_ORDER = ['khm', 'ua', 'world', 'tech', 'ai', 'games'];

/** Джерела підсумку: увімкнені за замовчуванням (налаштувань кожного телефону сервер не знає), місцеві першими. */
export const recapSources = () => SOURCES.filter((s) => s.on && RECAP_ORDER.includes(s.group))
  .sort((a, b) => RECAP_ORDER.indexOf(a.group) - RECAP_ORDER.indexOf(b.group));

async function fetchSource(src, sinceMs, nowMs) {
  const res = await fetch(sourceUrl(src), { headers: { 'User-Agent': UA, 'Accept-Language': 'uk,en;q=0.8' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.text();
  const parsed = src.rss ? parseRssLite(body, { dropShopping: SHOPPING_GROUPS.has(src.group) }) : parseTelegramLite(body);
  return parsed.filter((x) => x.time >= sinceMs && x.time <= nowMs + 5 * MIN)
    .map((x) => ({ s: src.id, t: cut(x.title, 200), x: cut(x.text, src.group === 'khm' ? 300 : 120), at: x.time }));
}

/** Додає свіжі новини до зібраних за день: без повторів, не більше POOL_PER_SOURCE на джерело, рівномірно за день. */
export function mergePool(items, fresh, sinceMs) {
  const seen = new Set();
  const bySource = new Map();
  for (const x of [...fresh, ...(items ?? [])]) {
    const key = `${x.s}|${x.t}`;
    if (x.at < sinceMs || seen.has(key)) continue;
    seen.add(key);
    if (!bySource.has(x.s)) bySource.set(x.s, []);
    bySource.get(x.s).push(x);
  }
  return [...bySource.values()].flatMap((list) => spread(list.sort((a, b) => a.at - b.at), POOL_PER_SOURCE));
}

/** Зібрані новини → рядки для ШІ: місцеві першими, у межах RECAP_CHARS. */
export function recapLines(pool) {
  const lines = [];
  for (const src of recapSources()) {
    const mine = spread((pool ?? []).filter((x) => x.s === src.id).sort((a, b) => a.at - b.at), RECAP_PER_SOURCE);
    for (const x of mine) {
      const text = src.group === 'khm' ? x.x : cut(x.x, 90);
      lines.push(`[${GROUP_NAMES[src.group]} · ${src.name}] ${x.t}${text ? ` — ${text}` : ''}`);
    }
  }
  const total = lines.reduce((n, l) => n + l.length + 1, 0);
  return total > RECAP_CHARS ? spread(lines, Math.floor((lines.length * RECAP_CHARS) / total)) : lines;
}

/** Push із підсумком: перші три пункти, решта — у застосунку. */
export function recapMessage(recap) {
  const items = recap.sections.flatMap((s) => s.items).slice(0, 3);
  return {
    title: '🌙 Підсумок дня', body: items.map((x) => `• ${cut(x, 110)}`).join('\n'),
    tag: `recap:${recap.date}`, url: './#recap', ttl: 3 * 3600,
  };
}

/**
 * Щохвилини з cron. Стан у KV «recap:pool»: {date, round, cursor, items, tries, made, sent}.
 *   * у години збору (ROUNDS) завантажує по PER_MINUTE джерел за хвилину;
 *   * від 21:00, коли останній збір закінчено, складає підсумок (до трьох спроб) і зберігає в KV «recap»;
 *   * наступної хвилини віддає його в send(recap) для розсилки.
 * busy — хвилина, коли сервер і так завантажує графік: тоді нічого не робимо, щоб не перевищити ліміт процесора.
 */
export async function recapTick(env, tickMs, { busy = false, send = () => {} } = {}) {
  if (!env.AI) return;
  const min = L.kyivMinutes(tickMs), date = L.kyivDate(tickMs);
  const round = ROUNDS.findLastIndex((r) => r <= min);
  if (round < 0) return;
  const recapWindow = min >= RECAP_AT && min < RECAP_AT + 30;
  if (min - ROUNDS[round] >= COLLECT_MIN && !recapWindow) return; // поза вікнами навіть не читаємо KV
  if (busy) return;

  let pool = await env.KV.get('recap:pool', 'json');
  if (pool?.date !== date) pool = { date, round: -1, cursor: 0, items: [], tries: 0, made: false, sent: false };
  if (round > pool.round) Object.assign(pool, { round, cursor: 0 });
  const save = () => env.KV.put('recap:pool', JSON.stringify(pool), { expirationTtl: 2 * 86_400 });

  const sources = recapSources();
  if (pool.cursor < sources.length) {
    const batch = sources.slice(pool.cursor, pool.cursor + PER_MINUTE);
    pool.cursor += batch.length;
    const since = L.kyivTime(date, 0);
    const fresh = await Promise.all(batch.map((src) => fetchSource(src, since, tickMs).catch((err) => {
      console.warn(`Підсумок дня: ${src.name} не завантажено:`, err?.message ?? err);
      return [];
    })));
    pool.items = mergePool(pool.items, fresh.flat(), since);
    await save();
    return;
  }
  if (!recapWindow || round !== ROUNDS.length - 1) return;

  if (!pool.made) {
    if (pool.tries >= 3) return;
    pool.tries++;
    const lines = recapLines(pool.items);
    if (!lines.length) pool.tries = 3; // новин не зібрано: підсумку сьогодні не буде
    else {
      try {
        const { text, neurons } = await runModel(env, RECAP_PROMPT, `Новини за сьогодні (${lines.length}):\n${lines.join('\n')}`, 1000);
        await addSpent(env, tickMs, neurons);
        const sections = parseDigest(text);
        if (sections.length) {
          await env.KV.put('recap', JSON.stringify({ date, at: tickMs, sections, count: lines.length }));
          pool.made = true;
        }
      } catch (err) {
        console.warn('Підсумок дня не складено:', err?.message ?? err);
      }
    }
    await save();
    return;
  }
  if (!pool.sent) {
    pool.sent = true;
    await save(); // спершу позначаємо, щоб не надіслати двічі
    const recap = await env.KV.get('recap', 'json');
    if (recap?.date === date) send(recap);
  }
}
