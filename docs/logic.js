// Логіка без DOM: час за Києвом, інтервали відключень, статуси, сповіщення.
// Використовується в app.js і на сервері (worker/); можна тестувати в Node.

export const SUBQUEUES = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];
export const POWER_ON_LEAD_MIN = 5;
const MIN = 60_000;
const DAY = 86_400_000;

// Старі браузери знають лише давню назву часового поясу
const TZ = (() => {
  try { new Intl.DateTimeFormat('en', { timeZone: 'Europe/Kyiv' }); return 'Europe/Kyiv'; }
  catch { return 'Europe/Kiev'; }
})();

const partsFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

export const pad = (n) => String(n).padStart(2, '0');

function kyivParts(ms) {
  const p = {};
  for (const { type, value } of partsFormat.formatToParts(new Date(ms))) p[type] = Number(value);
  return p;
}

function offsetMs(ms) {
  const p = kyivParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** Момент часу (мс) для київського «дата + хвилини від початку доби». */
export function kyivTime(isoDate, minutes) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  let t = wall - offsetMs(wall);
  t = wall - offsetMs(t); // друге наближення — коректно поруч із переходом на літній/зимовий час
  return t;
}

/** Київська дата 'YYYY-MM-DD' для моменту часу. */
export function kyivDate(ms) {
  const p = kyivParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function kyivHM(ms) {
  const p = kyivParts(ms);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function kyivMinutes(ms) {
  const p = kyivParts(ms);
  return p.hour * 60 + p.minute;
}

export function addDays(isoDate, n) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- форматування

export function fmtMin(m) {
  if (m === 1440) return '24:00';
  const x = ((m % 1440) + 1440) % 1440;
  return `${pad(Math.floor(x / 60))}:${pad(x % 60)}`;
}

export const fmtInterval = ([s, e]) => `${fmtMin(s)}–${fmtMin(e)}`;

export function fmtDuration(min) {
  const h = Math.floor(min / 60), m = min % 60;
  if (!h) return `${m} хв`;
  return m ? `${h} год ${m} хв` : `${h} год`;
}

/** 259 -> [[4, 'год'], [19, 'хв']], щоб показати числа більшими за одиниці. */
export function durationParts(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return [...(h ? [[h, 'год']] : []), ...(m || !h ? [[m, 'хв']] : [])];
}

const WEEKDAYS = ['неділя', 'понеділок', 'вівторок', 'середа', 'четвер', 'пʼятниця', 'субота'];
const WEEKDAYS_SHORT = ['нд', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function weekdayIndex(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function fmtDay(isoDate, { capital = true } = {}) {
  const wd = WEEKDAYS[weekdayIndex(isoDate)];
  const [, m, d] = isoDate.split('-');
  return `${capital ? wd[0].toUpperCase() + wd.slice(1) : wd}, ${d}.${m}`;
}

export function fmtDayShort(isoDate) {
  const [, m, d] = isoDate.split('-');
  return `${WEEKDAYS_SHORT[weekdayIndex(isoDate)]} ${d}.${m}`;
}

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** «о 14:00», але «об 11:00» (об одинадцятій). */
export const atTime = (hm) => `${hm.startsWith('11') ? 'об' : 'о'} ${hm}`;

/** «о 14:00» / «завтра о 06:00» / «о 24:00» відносно моменту ref. */
export function when(ms, refMs) {
  const diff = daysBetween(kyivDate(refMs), kyivDate(ms));
  const hm = kyivHM(ms);
  if (diff === 0) return atTime(hm);
  if (diff === 1 && hm === '00:00') return 'о 24:00';
  if (diff === 1) return `завтра ${atTime(hm)}`;
  return `${fmtDayShort(kyivDate(ms))} ${atTime(hm)}`;
}

export function fmtIn(ms, nowMs) {
  return `через ${fmtDuration(Math.max(1, Math.ceil((ms - nowMs) / MIN)))}`;
}

// ---------------------------------------------------------------- графік

/**
 * Зводить кілька копій графіка ({days, asOf}) в одну. Головна найновіша копія (більший asOf, мс).
 * Зі старіших беруться лише дні, раніші за неї: сайт прибирає їх знизу сторінки, а сьогоднішній ще потрібен.
 */
export function mergeSources(sources, todayIso) {
  const usable = sources.filter((s) => s?.days?.length && Number.isFinite(s.asOf)).sort((a, b) => a.asOf - b.asOf);
  if (!usable.length) return null;
  const yesterday = addDays(todayIso, -1);
  let days = [];
  for (const { days: fresh } of usable) {
    const first = fresh.reduce((min, d) => (d.date < min ? d.date : min), fresh[0].date);
    days = [...days.filter((d) => d.date < first), ...fresh];
  }
  days = days.filter((d) => d.date >= yesterday).sort((a, b) => (a.date < b.date ? -1 : 1));
  return { days, asOf: usable.at(-1).asOf };
}

export const getDay = (data, isoDate) => data?.days?.find((d) => d.date === isoDate) ?? null;

export const totalMinutes = (intervals) => intervals.reduce((sum, [s, e]) => sum + (e - s), 0);

function mergeRanges(items) {
  items.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of items) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

/** Відрізки доби за київським часом. Навіть без графіка на цю дату може бути відомий кінець нічного відключення. */
export function dayIntervals(data, isoDate, sq, { clipEnd = true } = {}) {
  const current = getDay(data, isoDate)?.queues?.[sq];
  const previous = getDay(data, addDays(isoDate, -1))?.queues?.[sq] ?? [];
  const ranges = previous.filter(([, e]) => e > 1440).map(([, e]) => [0, e - 1440]);
  for (const [s, e] of current ?? []) ranges.push([s, clipEnd ? Math.min(1440, e) : e]);
  return { known: Array.isArray(current), intervals: mergeRanges(ranges) };
}

/** Усі відключення підчерги як [початок, кінець] у мс; сусідні (через північ) зливаються. */
export function mergedOutages(data, sq) {
  const items = [];
  for (const day of data?.days ?? []) {
    for (const [s, e] of day.queues?.[sq] ?? []) items.push([kyivTime(day.date, s), kyivTime(day.date, e)]);
  }
  return mergeRanges(items);
}

/**
 * Стан підчерги зараз:
 *   {kind:'off', until}         — світла немає до until
 *   {kind:'on', next, nextEnd}  — світло є, наступне відключення next (або null)
 *   {kind:'text', text}         — на сьогодні є лише текстове повідомлення без підчерг
 *   {kind:'unknown'}            — графіка на сьогодні або даних про цю підчергу немає
 */
export function statusAt(data, sq, nowMs) {
  const today = getDay(data, kyivDate(nowMs));
  for (const [s, e] of mergedOutages(data, sq)) {
    if (s <= nowMs && nowMs < e) return { kind: 'off', until: e };
    if (s > nowMs && Array.isArray(today?.queues?.[sq])) return { kind: 'on', next: s, nextEnd: e };
  }
  if (today?.text && !Object.keys(today.queues ?? {}).length) return { kind: 'text', text: today.text };
  if (!Array.isArray(today?.queues?.[sq])) return { kind: 'unknown' };
  return { kind: 'on', next: null };
}

const warnNotice = (sq, s, e, nowMs) => ({
  key: `warn:${sq}:${s}`,
  title: `⚠️ Підчерга ${sq}: ${fmtIn(s, nowMs)} відключення`,
  body: `Без світла з ${kyivHM(s)} до ${when(e, s).replace(/^об? /, '')}`,
  expires: s,
});

const onNotice = (sq, e, nowMs) => ({
  key: `on:${sq}:${e}`,
  title: `🟢 Підчерга ${sq}: світло зʼявиться ${when(e, nowMs)}`,
  body: 'За графіком погодинних відключень',
  expires: e,
});

/** Сповіщення, які треба показати зараз: попередження перед відключенням і (за бажанням) про увімкнення. */
export function dueNotifications(data, subqueues, { leadMin = 30, notifyOn = false } = {}, nowMs = Date.now()) {
  const result = [];
  for (const sq of subqueues) {
    for (const [s, e] of mergedOutages(data, sq)) {
      if (leadMin > 0 && s - leadMin * MIN <= nowMs && nowMs < s) result.push(warnNotice(sq, s, e, nowMs));
      if (notifyOn && e - POWER_ON_LEAD_MIN * MIN <= nowMs && nowMs < e) result.push(onNotice(sq, e, nowMs));
    }
  }
  return result;
}

/**
 * Для сервера, який перевіряє графік щохвилини: сповіщення, чий момент надсилання (за leadMin хв до відключення,
 * за 5 хв до увімкнення) припадає на проміжок (tickMs − windowMs, tickMs]. Так кожне надсилається рівно один раз
 * і серверу не треба памʼятати, що вже надіслано.
 */
export function notificationsAt(data, subqueues, { leadMin = 30, notifyOn = false } = {}, tickMs, windowMs = MIN) {
  const inWindow = (t) => t <= tickMs && t > tickMs - windowMs;
  const result = [];
  for (const sq of subqueues) {
    for (const [s, e] of mergedOutages(data, sq)) {
      if (leadMin > 0 && inWindow(s - leadMin * MIN)) result.push(warnNotice(sq, s, e, s - leadMin * MIN));
      if (notifyOn && inWindow(e - POWER_ON_LEAD_MIN * MIN)) result.push(onNotice(sq, e, e - POWER_ON_LEAD_MIN * MIN));
    }
  }
  return result;
}

/** «сьогодні» / «завтра» / «середа, 09.12». */
export function dayWord(isoDate, nowMs = Date.now()) {
  const today = kyivDate(nowMs);
  if (isoDate === today) return 'сьогодні';
  if (isoDate === addDays(today, 1)) return 'завтра';
  return fmtDay(isoDate, { capital: false });
}

/** «щойно» / «12 хв тому» / «3 год тому» / «вчора о 21:30» / «пн 07.12 о 09:00». */
export function ago(ms, nowMs = Date.now()) {
  const min = Math.floor((nowMs - ms) / MIN);
  if (min < 1) return 'щойно';
  if (min < 60) return `${min} хв тому`;
  if (min < 6 * 60) return `${Math.floor(min / 60)} год тому`;
  const diff = daysBetween(kyivDate(ms), kyivDate(nowMs));
  if (diff === 0) return `сьогодні ${atTime(kyivHM(ms))}`;
  if (diff === 1) return `вчора ${atTime(kyivHM(ms))}`;
  return `${fmtDayShort(kyivDate(ms))} ${atTime(kyivHM(ms))}`;
}

const dayHash = (day, sq) => JSON.stringify(Object.keys(day.queues ?? {}).length ? day.queues[sq] ?? null : day.text);

/**
 * Порівнює графік із попередньо баченим (prev — результат минулого виклику або null при першому запуску).
 * Повертає нові відбитки та повідомлення: опубліковано графік на нову дату / змінено графік.
 */
export function scheduleChanges(prev, data, subqueues, todayIso) {
  const hashes = {};
  const changes = [];
  const prevDates = new Set(Object.keys(prev ?? {}).map((k) => k.split('|')[0]));
  for (const day of data?.days ?? []) {
    if (day.date < todayIso) continue;
    const changed = [];
    for (const sq of subqueues) {
      const key = `${day.date}|${sq}`;
      hashes[key] = dayHash(day, sq);
      if (prev && key in prev && prev[key] !== hashes[key]) changed.push(sq);
    }
    if (prev && subqueues.length && !prevDates.has(day.date)) changes.push({ kind: 'new', date: day.date, subqueues });
    else if (changed.length) changes.push({ kind: 'changed', date: day.date, subqueues: changed });
  }
  return { hashes, changes };
}

/** Короткий опис графіка підчерг на день для тексту сповіщення. */
export function describeDay(day, subqueues, data = { days: [day] }) {
  const text = !Object.keys(day.queues ?? {}).length && day.text;
  const lines = text ? [text] : [];
  for (const sq of subqueues) {
    const { known, intervals } = dayIntervals(data, day.date, sq, { clipEnd: false });
    const times = intervals.map(fmtInterval).join(', ');
    if (known) lines.push(`${sq}: ${times || 'без відключень'}`);
    else if (times) lines.push(`${sq}: ${times} за графіком попереднього дня, далі немає даних`);
    else if (!text) lines.push(`${sq}: немає даних`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- історія змін графіка

const HISTORY_DAYS = 7;  // скільки днів памʼятати зміни
const HISTORY_MAX = 80;

/**
 * Що саме змінилося в графіку (для історії змін): [{date, kind, queues, text?}].
 *   kind 'new' — графік на цю дату зʼявився вперше (або замість текстового повідомлення), 'changed' — змінився;
 *   queues — {підчерга: {before, after, missing?}}: before = null, коли раніше даних не було;
 *   missing позначає зниклу підчергу. Для старих версій застосунку after завжди масив.
 *   text — повідомлення сайту для дня без підчерг (напр. «відключень не прогнозується»).
 * Минулі дні не порівнюються: сайт просто прибирає їх зі сторінки.
 */
export function scheduleDiff(oldData, newData, todayIso) {
  if (!oldData?.days) return [];
  const out = [];
  for (const day of newData?.days ?? []) {
    if (day.date < todayIso) continue;
    const prev = getDay(oldData, day.date);
    const had = Boolean(prev && Object.keys(prev.queues ?? {}).length);
    if (!Object.keys(day.queues ?? {}).length) {
      if (!prev || had || prev.text !== day.text) out.push({ date: day.date, kind: prev ? 'changed' : 'new', queues: {}, text: day.text });
      continue;
    }
    const queues = {};
    for (const sq of SUBQUEUES) {
      const before = prev?.queues?.[sq] ?? null;
      const after = day.queues[sq] ?? null;
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      queues[sq] = after === null ? { before, after: [], missing: true } : { before, after };
    }
    if (Object.keys(queues).length) out.push({ date: day.date, kind: had ? 'changed' : 'new', queues });
  }
  return out;
}

/** Додає нові записи історії ({at, date, kind, queues, text?}) на початок і забуває старіші за тиждень. */
export function addHistory(log, entries, nowMs) {
  return [...entries, ...(Array.isArray(log) ? log : [])]
    .filter((e) => Number.isFinite(e?.at) && nowMs - e.at < HISTORY_DAYS * DAY)
    .slice(0, HISTORY_MAX);
}

/** Записи, що стосуються обраних підчерг (у кожному лише ці підчерги). Без обраних підчерг — усі. */
export function historyFor(log, subqueues) {
  if (!subqueues.length) return log;
  return log.flatMap((e) => {
    if (!Object.keys(e.queues ?? {}).length) return [e]; // текстове повідомлення сайту стосується всіх
    const queues = Object.fromEntries(subqueues.filter((sq) => e.queues[sq]).map((sq) => [sq, e.queues[sq]]));
    return Object.keys(queues).length ? [{ ...e, queues }] : [];
  });
}

/** «на 1 год більше без світла» / «на 30 хв менше без світла» / «стільки ж, але в інший час». */
export function deltaText(before, after) {
  const diff = totalMinutes(after ?? []) - totalMinutes(before ?? []);
  if (!diff) return 'стільки ж, але в інший час';
  return `на ${fmtDuration(Math.abs(diff))} ${diff > 0 ? 'більше' : 'менше'} без світла`;
}

/** Текст sw.js → { version, notes }: номер версії застосунку (CACHE = 'gpv-vN') і що нового (NOTES), або null. */
export function parseRelease(text) {
  const version = Number(/\bCACHE\s*=\s*'gpv-v(\d+)'/.exec(text ?? '')?.[1]);
  if (!version) return null;
  const notes = /\bNOTES\s*=\s*'([^'\n]*)'/.exec(text)?.[1].trim() ?? '';
  return { version, notes };
}
