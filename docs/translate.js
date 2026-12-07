// Переклад новин українською через безкоштовну адресу Google Перекладача (без ключа й реєстрації).
// Українську й російську не перекладаємо: першу не треба, другу користувач читає і так.
// Перекладається лише текст новини, і кожна новина лише раз: переклад зберігається в браузері.
// Якщо Google не відповідає, показується оригінал. Без DOM, тож файл перевіряється тестами в Node.

export const TRANSLATE_URL = 'https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&tl=uk';
const BATCH_CHARS = 8000;   // скільки тексту в одному запиті
const BATCH_STRINGS = 50;   // і скільки рядків (заголовок і текст новини — два рядки)
const RETRY_MS = 2 * 60_000;
const TIMEOUT_MS = 20_000;

export const LANG_NAMES = {
  en: 'англійської', de: 'німецької', fr: 'французької', es: 'іспанської', it: 'італійської',
  pl: 'польської', be: 'білоруської', ar: 'арабської', he: 'івриту', tr: 'турецької', ka: 'грузинської', kk: 'казахської',
};

const KEEP = new Set(['uk', 'ru']); // мови, з яких не перекладаємо

// Російська не має і/ї/є/ґ, українська — ы/э/ъ/ё
export const looksUkrainian = (text) => /[іїєґ]/i.test(text) && !/[ыэъё]/i.test(text);
export const looksRussian = (text) => /[ыэъё]/i.test(text);

/** Короткий відбиток тексту: якщо пост відредагували, перекладаємо заново. */
function digest(item) {
  const s = `${item.title}\n${item.text ?? ''}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `${s.length}.${(h >>> 0).toString(36)}`;
}

/** Розбиває новини на запити, кожен не більше BATCH_CHARS символів і BATCH_STRINGS рядків. */
export function batches(items) {
  const out = [];
  let cur = [], chars = 0, strings = 0;
  for (const item of items) {
    const n = item.title.length + (item.text?.length ?? 0);
    const k = item.text ? 2 : 1;
    if (cur.length && (chars + n > BATCH_CHARS || strings + k > BATCH_STRINGS)) {
      out.push(cur);
      cur = []; chars = 0; strings = 0;
    }
    cur.push(item); chars += n; strings += k;
  }
  if (cur.length) out.push(cur);
  return out;
}

export class Translator {
  /**
   * fetch — функція fetch (у тестах підставна); load/save — збереження між запусками;
   * onChange — викликається, коли з'явилися нові переклади або змінився стан.
   */
  constructor({ fetch: doFetch, load, save, onChange }) {
    this.fetch = doFetch;
    this.save = save;
    this.onChange = onChange;
    this.cache = load() ?? {}; // {id: {h, lang, title?, text?}}; title немає, якщо мову не перекладаємо
    this.busy = false;
    this.failedAt = 0;
  }

  /** Переклад новини або null (ще не перекладено, мова не потребує перекладу чи текст змінився). */
  get(item) {
    const c = this.cache[item.id];
    return c && c.h === digest(item) && c.title != null ? c : null;
  }

  /** Чи треба цю новину перекладати. src — її джерело (src.lang — мова видання, якщо відома). */
  needs(item, src) {
    const all = `${item.title} ${item.text ?? ''}`;
    if (KEEP.has(src?.lang) || looksUkrainian(all) || looksRussian(all)) return false;
    return this.cache[item.id]?.h !== digest(item);
  }

  /** Перекладає новини (вже відібрані через needs). Поки йде попередній переклад, нові чекають наступного виклику. */
  async run(items, nowMs = Date.now()) {
    if (this.busy || !items.length || nowMs - this.failedAt < RETRY_MS) return;
    this.busy = true;
    this.onChange();
    try {
      for (const batch of batches(items)) {
        const body = new URLSearchParams();
        for (const item of batch) {
          body.append('q', item.title);
          if (item.text) body.append('q', item.text);
        }
        const res = await this.fetch(TRANSLATE_URL, {
          method: 'POST', body, signal: AbortSignal.timeout?.(TIMEOUT_MS),
          headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        // sl=auto: [[переклад, мова], …]; на всяк випадок приймаємо й просто рядки
        const parts = (Array.isArray(data) ? data : []).map((x) => (Array.isArray(x) ? x : [x, '']));
        if (parts.length !== body.getAll('q').length || parts.some(([t]) => typeof t !== 'string')) {
          throw new Error('незрозуміла відповідь перекладача');
        }
        let i = 0;
        for (const item of batch) {
          const [title, lang] = parts[i++];
          const text = item.text ? parts[i++][0] : '';
          this.cache[item.id] = KEEP.has(lang)
            ? { h: digest(item), lang }
            : { h: digest(item), lang: String(lang ?? ''), title: title.trim(), text: text.trim() };
        }
        this.save(this.cache);
        this.onChange();
      }
      this.failedAt = 0;
    } catch (err) {
      this.failedAt = Date.now();
      console.warn('Переклад новин не вдався', err);
    } finally {
      this.busy = false;
      this.onChange();
    }
  }

  /** Прибирає переклади новин, яких уже немає в стрічці. */
  prune(aliveIds) {
    let removed = false;
    for (const id of Object.keys(this.cache)) {
      if (!aliveIds.has(id)) {
        delete this.cache[id];
        removed = true;
      }
    }
    if (removed) this.save(this.cache);
  }
}
