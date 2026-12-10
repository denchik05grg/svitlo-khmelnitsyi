// Розбір сторінки графіка ГПВ з hoe.com.ua просто в браузері.
// Це той самий алгоритм, що й у hoe.py. Зміни вносьте в обидва файли:
// tests/test_hoe.py і tests/test_parser.mjs звіряють їх на однакових сторінках (tests/fixtures).

import { SUBQUEUES } from './logic.js?v=11';

const MONTHS = ['січня', 'лютого', 'березня', 'квітня', 'травня', 'червня',
  'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня'];

const DATE_NUM = /\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/;
const DATE_WORD = new RegExp(`\\b(\\d{1,2})\\s+(${MONTHS.join('|')})(?:\\s+(\\d{4}))?`, 'i');
const SUBQ_LINE = /^\s*Підчерга\s+(\d)\s*\.\s*(\d)\s*[–—:-]?\s*(.*)$/i;
const RANGE = /(\d{1,2})[:.](\d{2})\s*[–—-]\s*(\d{1,2})[:.](\d{2})/g;
const EXTRA_HOURS = /додатков[а-яіїєґ]*\s+годин/i;

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", laquo: '«', raquo: '»', ndash: '–', mdash: '—', rsquo: '’' };

const decode = (s) => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) => {
  const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : null;
  if (code != null) return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  return ENTITIES[name.toLowerCase()] ?? all;
});

function htmlToLines(fragment) {
  const text = decode(fragment
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/h\d>|<hr\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')).replace(/ /g, ' ');
  return text.split(/\r\n|\r|\n/).map((line) => line.replace(/[ \t\r]+/g, ' ').trim()).filter(Boolean);
}

/** Лише блок із графіком, щоб не чіпляти дати з новин збоку сторінки. */
function mainContent(page) {
  let start = page.indexOf('<div class="post"');
  if (start === -1) start = Math.max(0, page.indexOf('<h1'));
  let end = page.length;
  for (const marker of ['/shutdown/queue', 'Файли співставлення', 'class="btn-bubble-icon"', '</main>']) {
    const pos = page.indexOf(marker, start);
    if (pos !== -1) end = Math.min(end, pos);
  }
  return page.slice(start, end);
}

function isoDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  const valid = dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  return valid ? dt.toISOString().slice(0, 10) : null;
}

function findDate(line, todayIso) {
  let m = DATE_NUM.exec(line);
  if (m) return isoDate(Number(m[3]), Number(m[2]), Number(m[1]));
  m = DATE_WORD.exec(line);
  if (!m || !/граф|гпв/i.test(line)) return null;
  const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
  const [year, currentMonth] = todayIso.split('-').map(Number);
  return isoDate(m[3] ? Number(m[3]) : year + (month === 1 && currentMonth === 12 ? 1 : 0), month, Number(m[1]));
}

function parseIntervals(text) {
  return [...text.matchAll(RANGE)].map(([, h1, m1, h2, m2]) => {
    const start = Number(h1) * 60 + Number(m1);
    const end = Number(h2) * 60 + Number(m2);
    return [start, end <= start ? end + 1440 : end]; // 22:00-02:00 переходить через північ
  });
}

function mergeIntervals(items) {
  const merged = [];
  for (const [s, e] of [...items].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged.at(-1);
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

/**
 * Повертає [{date, queues, text}] у тому ж форматі, що й data/schedule.json.
 * На одну дату буває кілька блоків (новіші зверху): «Додаткові години» доповнюють основний графік,
 * а з решти блоків для кожної підчерги діє найновіший.
 */
export function parseSchedule(page, todayIso) {
  const blocks = [];
  for (const line of htmlToLines(mainContent(page))) {
    const sq = SUBQ_LINE.exec(line);
    if (sq) {
      const block = blocks.at(-1);
      if (block) {
        block.queues[`${sq[1]}.${sq[2]}`] ??= parseIntervals(sq[3]);
        block.lines.push(line);
      }
      continue;
    }
    const date = findDate(line, todayIso);
    if (date) blocks.push({ date, queues: {}, lines: [line] });
    else blocks.at(-1)?.lines.push(line);
  }

  const byDate = new Map();
  for (const { date, queues, lines } of blocks) {
    if (!byDate.has(date)) byDate.set(date, { base: {}, extra: {}, texts: [] });
    const acc = byDate.get(date);
    const text = lines.join('\n');
    acc.texts.push(text);
    const additional = EXTRA_HOURS.test(text);
    for (const [sq, intervals] of Object.entries(queues)) {
      if (additional) (acc.extra[sq] ??= []).push(...intervals);
      else acc.base[sq] ??= intervals;
    }
  }

  return [...byDate].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, { base, extra, texts }]) => {
    const queues = {};
    for (const sq of SUBQUEUES) {
      if (sq in base || sq in extra) queues[sq] = mergeIntervals([...(base[sq] ?? []), ...(extra[sq] ?? [])]);
    }
    return { date, queues, text: Object.keys(queues).length ? '' : texts.join('\n\n') };
  });
}
