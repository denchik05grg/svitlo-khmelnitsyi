// node scripts/build-schedules.mjs — плановий розклад громадського транспорту Хмельницького.
// Дані https://khm.rozklad.in.ua/. Зберігаємо розклад стартової зупинки й сумарні хвилини
// від неї. Це не прогноз за GPS. Для винятків і приміток є оригінал /home/schedule/<напрям>/<зупинка>.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const source = 'https://khm.rozklad.in.ua/';
const output = new URL('../docs/data/transit-schedules.json', import.meta.url);
const cache = join(tmpdir(), 'svitlo-khm-rozklad-v1');
const cacheAge = 24 * 60 * 60 * 1000;
const offline = process.argv.includes('--offline');
let lastRequest = 0;

async function page(id) {
  const file = join(cache, (id || 'index') + '.html');
  const info = await stat(file).catch(() => null);
  if (info && Date.now() - info.mtimeMs < cacheAge) return readFile(file, 'utf8');
  if (offline) throw new Error('Немає свіжої копії ' + file);
  if (lastRequest) await sleep(Math.max(0, lastRequest + 1000 - Date.now()));
  const url = source + (id ? 'home/schedule/' + id : '');
  lastRequest = Date.now();
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
  if (!response.ok) throw new Error(url + ' HTTP ' + response.status);
  const html = await response.text();
  if (!html.includes(id ? 'chosen-route active' : 'route js-route')) throw new Error('Немає розкладу ' + url);
  await writeFile(file, html, 'utf8');
  return html;
}

const entities = { nbsp: ' ', quot: '"', amp: '&', apos: "'", ndash: '–', rsquo: '’', laquo: '«', raquo: '»' };
const plain = (s) => s.replace(/<[^>]*>/g, ' ')
  .replace(/&(?:#x([\da-f]+)|#(\d+)|([a-z]+));/gi, (all, hex, dec, key) =>
    key ? entities[key] ?? all : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)))
  .replace(/\s+/g, ' ').trim();

function routes(html) {
  const list = [];
  for (const section of html.split('class="route js-route js-').slice(1)) {
    const type = section.split('"')[0];
    if (!['trolleybus', 'bus'].includes(type)) continue;
    for (const m of section.matchAll(/href="\/home\/schedule\/(\d+)">\s*<span>([^<]+)<\/span>/gi)) {
      list.push({ type, id: Number(m[1]), route: plain(m[2]) });
    }
  }
  if (!list.some((r) => r.type === 'bus') || !list.some((r) => r.type === 'trolleybus')) throw new Error('Неповний список маршрутів');
  return list;
}

function stopsOf(html, id) {
  const stops = [];
  for (const m of html.matchAll(/<li\b[^>]*GetSchedule\((\d+),\s*(\d+)\)[^>]*>\s*<span>(.*?)<\/span>\s*<p>(.*?)<\/p>/gi)) {
    if (Number(m[1]) !== id) throw new Error('Інший напрямок у списку зупинок');
    const minutes = /^(\d+)/.exec(plain(m[3]))?.[1];
    stops.push({ id: Number(m[2]), name: plain(m[4]), minutes: stops.length === 0 ? 0 : minutes ? Number(minutes) : null });
  }
  if (stops.length < 2 || stops.some((s) => !s.name)) throw new Error('Немає списку зупинок');
  return stops;
}

function departures(html, column) {
  // Сайт дублює таблиці для телефону й ПК. Перша комірка — година, далі хвилини.
  const part = html.split('class="column ' + column)[1]?.match(/<table\b[^>]*>([\s\S]*?)<\/table>/i)?.[1];
  if (!part) throw new Error('Немає таблиці ' + column);
  const times = new Set();
  for (const row of part.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const [hour, ...values] = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => plain(m[1]));
    if (!/^\d{1,2}$/.test(hour) || Number(hour) > 23) continue;
    for (const value of values) {
      const minutes = /^(\d{1,2})\b/.exec(value)?.[1];
      if (minutes && Number(minutes) < 60) times.add(Number(hour) * 60 + Number(minutes));
    }
  }
  if (!times.size && !/не працює|немає|відсутн/i.test(plain(part))) throw new Error('Не розпізнано час ' + column);
  return [...times].sort((a, b) => a - b);
}

async function collect({ id, type, route }) {
  const html = await page(id);
  const name = plain(html.match(/class="name-route">([^<]*)</i)?.[1] ?? '');
  const number = plain(html.match(/class="number">([^<]*)</i)?.[1] ?? '');
  if (!name || route !== number) throw new Error('Отримано інший маршрут ' + number);
  const stops = stopsOf(html, id);
  const weekdays = departures(html, 'working-days'), weekends = departures(html, 'weekend');
  const reverse = Number(/GetSchedule\((\d+),\s*null\)/.exec(html)?.[1]);
  return { direction: { id, type, route, name, stops, weekdays, weekends }, reverse };
}

await mkdir(cache, { recursive: true });
const list = routes(await page());
const directions = [], failures = [];
for (const item of list) {
  try {
    const { direction, reverse } = await collect(item);
    directions.push(direction);
    if (reverse && reverse !== item.id) directions.push((await collect({ ...item, id: reverse })).direction);
    console.log(item.type, item.route, item.id, reverse || '—');
  } catch (err) {
    console.error(item.type, item.route, err.message);
    failures.push(item.route);
    if (/HTTP (403|429)/.test(err.message)) break;
  }
}
if (failures.length || new Set(directions.map((d) => d.id)).size !== directions.length) {
  throw new Error('Неповний розклад або повтори напрямків. Попередній файл залишено без змін.');
}
const old = JSON.parse(await readFile(output, 'utf8').catch(() => 'null'));
if (JSON.stringify(old?.directions) !== JSON.stringify(directions)) {
  await writeFile(output, JSON.stringify({ source, updated: new Date().toISOString(), directions }) + '\n', 'utf8');
}
console.log('Маршрутів', list.length, 'напрямків', directions.length);
