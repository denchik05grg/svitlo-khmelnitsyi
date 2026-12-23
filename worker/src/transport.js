// На міській карті DozoR є посилання «Дані». My City публікує резервну таблицю.
// Зупинки — окремий набір громади, без привʼязки до маршрутів і прогнозу прибуття.
import { kyivTime } from '../../docs/logic.js?v=15';

const DOZOR_URL = 'https://city.dozor.tech/khmelnyckyi/devices.json';
const MYCITY_URL = 'https://mycity.khm.gov.ua/OpenData/GetDataFromDozor';
const STOPS_URL = 'https://data.gov.ua/dataset/afd15354-1255-4117-a0a3-0dc0a3f14dd7/resource/a99ec2f3-a2cc-45b3-bc69-dfc87c7eccde/download/stops.csv';
const MAX_BYTES = 2 * 1024 * 1024;
const MIN = 60_000;

// Межі з запасом для приміських зупинок. Відкидаємо нулі та переплутані широту і довготу.
const nearby = (lat, lon) => lat > 49.18 && lat < 49.65 && lon > 26.6 && lon < 27.5;
const clean = (s) => s.replace(/\s+/g, ' ').trim();
const entities = { nbsp: ' ', quot: '"', amp: '&', apos: "'", '#39': "'", ndash: '–', mdash: '—' };
const cell = (s) => clean(s.replace(/<[^>]*>/g, ' ').replace(/&([a-z]+|#39);/gi, (m, key) => entities[key.toLowerCase()] ?? m));

// У таблиці місцевий час без часового поясу. Зберігаємо секунди заміру, навіть якщо GPS запізнюється.
function gpsTime(value) {
  const parts = /^(\d{4}-\d{2}-\d{2}) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/.exec(value);
  if (!parts) return NaN;
  const [, date, h, m, s] = parts;
  const day = Date.parse(date);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) return NaN;
  return kyivTime(date, Number(h) * 60 + Number(m)) + Number(s) * 1000;
}

// Обидва джерела містять номери машин та ідентифікатори GPS-пристроїв.
// Назовні повертаємо лише дані про маршрут і рух.
function vehicle(route, rawName, code, stamp, x, y, velocity) {
  const type = code === '11' ? 'trolleybus' : code === '3' ? 'bus' : null;
  const lat = Number(y), lon = Number(x), time = gpsTime(stamp);
  if (!type || !/^\d{1,3}(?:[/-]\d{1,2})?[а-яіїєґa-z]?$/i.test(route) ||
    !nearby(lat, lon) || !Number.isFinite(time)) return null;
  const name = rawName.replace(/^[АТAT]-[\dа-яіїєґa-z/]+[_ ]+/i, '').replace(/\s*-\s+|\s+-/g, ' – ').trim().slice(0, 150);
  const speed = velocity !== '' && Number(velocity) >= 0 && Number(velocity) <= 160 ? Number(velocity) : null;
  return { route, name, type, lat, lon, speed, time };
}

// Зіставляємо два сусідні заміри тільки на сервері.
const devices = new WeakMap();
export function parseDozor(text) {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error('Невідомий формат DozoR');
  const vehicles = [];
  for (const v of rows) {
    if (!v || typeof v.route_long_name !== 'string' || typeof v.time !== 'string') continue;
    const item = vehicle(String(v.route_short_name ?? '').trim(), clean(v.route_long_name),
      String(v.route_type), v.time, v.longitude, v.latitude, v.speed ?? '');
    if (item) {
      if (v.imei || v.gov_number) devices.set(item, String(v.imei || v.gov_number));
      vehicles.push(item);
    }
  }
  if (rows.length && !vehicles.length) throw new Error('Не вдалося розібрати GPS DozoR');
  return vehicles;
}

export function parseVehicles(html) {
  const table = /<table\b[^>]*\bid=["']tabledata["'][^>]*>([\s\S]*?)<\/table>/i.exec(html)?.[1] ?? '';
  const header = [...table.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cell(m[1]));
  const body = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i.exec(table)?.[1];
  // Перевіряємо схему перед вибором стовпчиків. Перші три з ідентифікаторами у відповідь не входять.
  if (body == null || header.length !== 11 ||
    header.slice(1, 6).join(',') !== 'gov_number,route_id,route_short_name,route_long_name,route_type' ||
    header[9] !== 'satellites') throw new Error('Невідомий формат таблиці GPS');

  const vehicles = [];
  for (const row of body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const fields = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
    if (fields.length !== 11) continue;
    const [route, rawName, code, stamp, x, y, , velocity] = fields.slice(3).map((m) => cell(m[1]));
    const item = vehicle(route, rawName, code, stamp, x, y, velocity);
    if (item) {
      const device = cell(fields[0][1]) || cell(fields[1][1]);
      if (device) devices.set(item, device);
      vehicles.push(item);
    }
  }
  if (body.trim() && !vehicles.length) throw new Error('Не вдалося розібрати координати');
  return vehicles;
}

// CSV порталу містить коми, подвійні лапки та розриви рядків усередині полів.
function* csvRows(text) {
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n?|\n|$)/y;
  let row = [];
  while (field.lastIndex < text.length) {
    const m = field.exec(text);
    if (!m) throw new Error('Неправильний формат CSV');
    row.push(m[1] == null ? m[2] : m[1].replace(/""/g, '"'));
    if (m[3] !== ',') {
      yield row;
      row = [];
    }
  }
}

export function parseStops(text) {
  const rows = csvRows(text.replace(/^\uFEFF/, ''));
  const header = rows.next().value ?? [];
  const [label, y, x] = ['label', 'lat', 'lon'].map((key) => header.indexOf(key));
  if (Math.min(label, y, x) < 0) throw new Error('Невідомий формат зупинок');
  const stops = [];
  for (const row of rows) {
    const lat = Number(row[y]), lon = Number(row[x]);
    const name = clean(row[label] ?? '').slice(0, 150);
    if (name && nearby(lat, lon)) stops.push({ name, lat, lon });
  }
  if (!stops.length) throw new Error('Немає координат зупинок');
  return stops;
}

async function download(url, timeout = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'manual',
      headers: { 'User-Agent': 'Svitlo-Khmelnytskyi/1.0 (public transit map)' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await readBody(res);
  } finally { clearTimeout(timer); }
}

async function readBody(res) {
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error('Джерело недоступне');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, text = '';
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error('Файл завеликий');
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

async function loadVehicles() {
  let best;
  // При затримці від 5 хв перевіряємо дзеркало. Дві копії не зливаємо,
  // бо тоді одна машина може з'явитися на мапі двічі в різних місцях.
  for (const [source, url, parse] of [['dozor', DOZOR_URL, parseDozor], ['mycity', MYCITY_URL, parseVehicles]]) {
    try {
      const rows = parse(await download(url, 6_000));
      const now = Date.now();
      const vehicles = rows.filter((v) => now - v.time < 10 * MIN && v.time <= now + MIN);
      const latest = vehicles.reduce((t, v) => Math.max(t, v.time), 0);
      if (!best || latest > best.latest) best = { source, vehicles, latest };
      if (latest > now - 5 * MIN) break;
    } catch { /* Перевіримо резервне джерело. */ }
  }
  if (!best) throw new Error('GPS недоступний');
  const at = Date.now();
  return { at, source: best.source, vehicles: best.vehicles.filter((v) => at - v.time < 10 * MIN) };
}

// Короткочасний ключ у внутрішньому кеші. Браузер отримує лише попередню точку.
async function attachPrevious(data, cache, key) {
  if (!data.vehicles.length) return;
  const old = await (await cache.match(key))?.json();
  const secret = old?.secret ?? crypto.randomUUID();
  const enc = new TextEncoder();
  const signing = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const fixes = {};
  await Promise.all(data.vehicles.map(async v => {
    const device = devices.get(v);
    if (!device) return;
    const raw = enc.encode(JSON.stringify([data.source, device, v.type, v.route]));
    const id = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', signing, raw))));
    const last = old?.fixes[id];
    const point = { lat: v.lat, lon: v.lon, time: v.time };
    const previous = last?.time === v.time ? last.from : last;
    if (previous && v.time > previous.time && v.time - previous.time <= 180000) {
      const { lat, lon, time } = previous;
      point.from = v.from = { lat, lon, time };
    }
    fixes[id] = point;
  }));
  await cache.put(key, Response.json({ secret, fixes }, { headers: { 'cache-control': 'max-age=180' } }));
}

// Один кеш на кожне джерело в дата-центрі Cloudflare. Параметри запиту не змінюють джерело чи ключ кешу.
export async function transport(request, ctx) {
  const { origin, pathname } = new URL(request.url);
  const stops = pathname === '/transport/stops';
  const cache = globalThis.caches?.default;
  const key = origin + pathname;
  const hit = await cache?.match(key).catch(() => null);
  if (hit) return hit;

  let status = 200, ttl = stops ? 86_400 : 30, data;
  try {
    if (stops) {
      const rows = parseStops(await download(STOPS_URL));
      data = { at: Date.now(), stops: rows };
    } else {
      data = await loadVehicles();
      if (cache) await attachPrevious(data, cache, origin + '/internal/positions').catch(() => {});
    }
  } catch {
    status = 503;
    ttl = 15;
    data = { error: stops ? 'Не вдалося завантажити зупинки' : 'Координати транспорту тимчасово недоступні' };
  }
  const result = Response.json(data, { status, headers: {
    'access-control-allow-origin': '*',
    'cache-control': `public, max-age=${ttl}`,
  } });
  if (cache) {
    const save = cache.put(key, result.clone()).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(save);
    else await save;
  }
  return result;
}
