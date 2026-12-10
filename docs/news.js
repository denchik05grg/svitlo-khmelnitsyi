// Стрічка новин: RSS і публічні Telegram-канали (сторінка t.me/s/<канал>), розбір просто в браузері.
// Текст із чужих сайтів ніколи не вставляється як HTML: лише як текст (див. esc в app.js).

export const NEWS_HOURS = 24;          // скільки годин новин показувати
const STALE_MS = 10 * 60_000;          // джерело перезавантажується, якщо його копії понад 10 хв
const RETRY_MS = 2 * 60_000;           // після помилки пробуємо знову через 2 хв
const KEEP_MS = 36 * 3600_000;         // скільки зберігати в браузері
const PER_SOURCE = 30;
const CONCURRENCY = 3;

export const sourceUrl = (src) => src.rss ?? `https://t.me/s/${src.tg}`;

// Реклама й партнерські пости (в російськомовних каналах їх позначають «Реклама», «erid»).
// Не \b: у JavaScript він знає лише латинські літери, тож «Реклама» з ним ніколи не збігалася.
// «Партнерський» — лише як позначка («партнерський матеріал»), бо «партнерські відносини» — звичайна новина.
export const AD = /(^|[\s#])(реклама|реклами|промо)(?![\p{L}\p{N}])|партн[её]рськ\p{L}* (матеріал|публікац)|партн[её]рск\p{L}* (материал|публикац)|\berid\b/iu;
// Рекламні добірки знижок англомовних техно- та ігрових сайтів («Save 65% Off…», «…for $212 Shipped», «Best Deals»).
// Лише для цих розділів: у світових і українських новинах «знижки» й «угоди» бувають справжніми новинами.
export const SHOPPING_GROUPS = new Set(['tech', 'ai', 'games']);
const SHOP_CATEGORY = /^(deals?|gift guides?|shopping|sponsored|partner content)$/i;
const SHOP_TITLE = new RegExp([
  /\b\d+% off\b/, /\bsave (up to )?(\$\d|\d+%)/, /\$\d[\d,.]*\s+shipped\b/,
  /\$\d[\d,.]*\s+(at|on|from)\s+(amazon|best buy|walmart|target|newegg)\b/, /\bfor (less than|under|only|just) \$\d/,
  /\bbest deals\b/, /\b(black friday|cyber monday|prime day) (price|deal|sale)s?\b/, /\bgifts? under \$\d/,
].map((r) => r.source).join('|'), 'i');

/** Чи це рекламна добірка знижок (за заголовком і рубриками RSS). */
export const isShopping = (title, categories = []) => SHOP_TITLE.test(title) || categories.some((c) => SHOP_CATEGORY.test(c.trim()));

// Службові рядки наприкінці постів
export const FOOTER = /підписатис|подписаться|надіслати новину|прислать новость|наш канал|subscribe|^\s*@\w+\s*$/i;

function safeUrl(url) {
  try {
    const u = new URL(String(url ?? '').trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
  } catch { return ''; }
}

/** Текст без HTML-тегів (в RSS опис часто містить HTML, інколи ще й закодований). */
function plain(value) {
  let s = String(value ?? '');
  for (let i = 0; i < 2 && /<[a-z!/][^>]*>|&[a-z#0-9]+;/i.test(s); i++) {
    // DOMParser створює інертний документ: скрипти не виконуються, картинки не вантажаться
    s = new DOMParser().parseFromString(s, 'text/html').body.textContent ?? '';
  }
  return s.replace(/\s+/g, ' ').trim();
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function rssImage(item, rawDescription) {
  for (const name of ['media:thumbnail', 'media:content', 'enclosure']) {
    for (const el of item.getElementsByTagName(name)) {
      const kind = el.getAttribute('type') ?? el.getAttribute('medium') ?? (name === 'enclosure' ? '' : 'image');
      if (el.getAttribute('url') && /image/.test(kind)) return safeUrl(el.getAttribute('url'));
    }
  }
  const m = /<img[^>]+src=["']([^"']+)/i.exec(rawDescription);
  return m ? safeUrl(m[1].replace(/&amp;/g, '&')) : '';
}

/** RSS 2.0 / RDF / Atom → [{id, src, title, text, link, time, img}]. dropShopping — відкидати добірки знижок. */
export function parseRss(xml, srcId, { dropShopping = false } = {}) {
  const doc = new DOMParser().parseFromString(String(xml).replace(/^﻿/, '').trimStart(), 'text/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('не вдалося прочитати RSS');
  const out = [];
  for (const item of doc.querySelectorAll('item, entry')) {
    const el = (name) => item.getElementsByTagName(name)[0];
    const val = (name) => el(name)?.textContent?.trim() ?? '';
    const title = plain(val('title'));
    const link = safeUrl(el('link')?.getAttribute('href') || val('link') || val('guid'));
    const time = Date.parse(val('pubDate') || val('dc:date') || val('published') || val('updated'));
    const raw = val('description') || val('summary');
    let text = plain(raw);
    if (text.startsWith(title)) text = text.slice(title.length).trim();
    if (!title || !Number.isFinite(time) || AD.test(title)) continue;
    if (dropShopping && isShopping(title, [...item.getElementsByTagName('category')].map((c) => c.getAttribute('term') ?? c.textContent ?? ''))) continue;
    out.push({ id: `${srcId}|${link || title}`, src: srcId, title: cut(title, 300), text: cut(text, 320), link, time, img: rssImage(item, raw) });
  }
  return out;
}

/** Сторінка t.me/s/<канал> → [{id, src, title, text, link, time, img}]. */
export function parseTelegram(html, srcId) {
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  const out = [];
  for (const msg of doc.querySelectorAll('.tgme_widget_message[data-post]')) {
    const body = msg.querySelector('.tgme_widget_message_text');
    const time = Date.parse(msg.querySelector('.tgme_widget_message_date time')?.getAttribute('datetime') ?? '');
    if (!body || !Number.isFinite(time)) continue;
    for (const br of body.querySelectorAll('br')) br.replaceWith('\n');
    const lines = body.textContent.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l && !FOOTER.test(l));
    if (!lines.length || AD.test(lines.join(' '))) continue;
    let title = lines.shift();
    if (title.length < 25 && lines.length) title = `${title} ${lines.shift()}`; // перший рядок буває лише «⚡️Терміново»
    const thumb = msg.querySelector('.tgme_widget_message_photo_wrap, .tgme_widget_message_video_thumb')?.getAttribute('style') ?? '';
    const img = /url\(['"]?(.*?)['"]?\)/.exec(thumb)?.[1];
    out.push({
      id: `${srcId}|${msg.dataset.post}`, src: srcId, title: cut(title, 300), text: cut(lines.join(' '), 320),
      link: safeUrl(`https://t.me/${msg.dataset.post}`), time, img: safeUrl(img),
    });
  }
  return out;
}

/**
 * Копії джерел у браузері та їх оновлення.
 * fetchText(url) завантажує сторінку через посередника; load/save — збереження між запусками.
 */
export class NewsFeed {
  constructor({ fetchText, load, save, onChange }) {
    this.fetchText = fetchText;
    this.save = save;
    this.onChange = onChange;
    this.cache = load() ?? {}; // {id: {at, items, error?}}
    this.busy = false;
  }

  needsRefresh(sources, nowMs = Date.now()) {
    return sources.some((s) => !this.cache[s.id] || nowMs - this.cache[s.id].at > STALE_MS);
  }

  async refresh(sources, { force = false } = {}) {
    if (this.busy) return;
    const started = Date.now();
    const todo = sources.filter((s) => force || !this.cache[s.id] || started - this.cache[s.id].at > STALE_MS);
    if (!todo.length) return;
    this.busy = true;
    this.onChange();
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const src = todo[next++];
        try {
          const body = await this.fetchText(sourceUrl(src));
          const parsed = src.rss ? parseRss(body, src.id, { dropShopping: SHOPPING_GROUPS.has(src.group) }) : parseTelegram(body, src.id);
          if (!parsed.length && !src.rss && !/tgme_widget_message/.test(body)) throw new Error('канал не знайдено або він закритий');
          const now = Date.now();
          const items = parsed.filter((x) => now - x.time < KEEP_MS).sort((a, b) => b.time - a.time).slice(0, PER_SOURCE);
          this.cache[src.id] = { at: now, items };
        } catch (err) {
          const prev = this.cache[src.id];
          this.cache[src.id] = { at: Date.now() - STALE_MS + RETRY_MS, items: prev?.items ?? [], error: String(err?.message ?? err) };
        }
        this.save(this.prune());
        this.onChange();
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    this.busy = false;
    this.onChange();
  }

  prune() {
    const now = Date.now();
    for (const entry of Object.values(this.cache)) entry.items = entry.items.filter((x) => now - x.time < KEEP_MS);
    return this.cache;
  }

  forget(id) {
    delete this.cache[id];
    this.save(this.cache);
  }

  /** Новини вибраних джерел за останні hours годин, найновіші зверху, без повторів. */
  items(sources, nowMs = Date.now(), hours = NEWS_HOURS) {
    const seen = new Set();
    const out = [];
    for (const src of sources) {
      for (const item of this.cache[src.id]?.items ?? []) {
        if (nowMs - item.time > hours * 3600_000) continue;
        const key = item.link || item.title;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
    return out.sort((a, b) => b.time - a.time);
  }

  failed(sources) {
    return sources.filter((s) => this.cache[s.id]?.error);
  }

  updatedAt(sources) {
    return Math.max(0, ...sources.map((s) => (this.cache[s.id]?.error ? 0 : this.cache[s.id]?.at ?? 0)));
  }
}
