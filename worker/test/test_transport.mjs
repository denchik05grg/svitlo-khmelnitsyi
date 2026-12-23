// Запуск без мережі: node worker/test/test_transport.mjs
import assert from 'node:assert/strict';
import { parseDozor, parseVehicles, parseStops, transport } from '../src/transport.js';

const columns = ['Ідентифікатор', 'gov_number', 'route_id', 'route_short_name', 'route_long_name', 'route_type',
  'Дата і час заміру даних', 'Географічні координати', 'Географічні координати', 'satellites', 'Моментальна швидкість руху'];
const frame = (rows) => `<table class="table" id="tabledata">
  <thead><tr>${columns.map((c) => `<th> ${c} </th>`).join('')}</tr></thead>
  <tbody>${rows.map((row) => `<tr>${row.map((s) => `<td>\n ${s} </td>`).join('')}</tr>`).join('')}</tbody>
</table>`;
const bus = ['device', 'plate', 'uid', '4/1', 'А-04/1_Парк -&nbsp;Центр', '3', '2026-12-23 13:39:57', '27.01', '49.42', '9', '0'];
const dozor = { imei: 'device', gov_number: 'plate', route_id: 'uid', route_short_name: '4/1', route_long_name: 'А-04/1_Парк - Центр',
  route_type: 3, time: bus[6], longitude: 27.01, latitude: 49.42, speed: 0, spec: 'internal' };
const trolley = ['device2', 'plate2', 'uid2', '7А', 'Т-07А Лікарня - Вокзал', '11', '2026-07-23 10:30:01', '26.96', '49.45', '7', '18'];
const csv = '\uFEFFuid,code,label,description,lat,lon,address\r\n' +
  '1,,"ДЕПО ""Парк""","Лавка, навіс",49.41,27.01,"вул. Площа, 8"\r\n' +
  '2,, Пошта ,"Тест",49.39,26.95,-\r\n' +
  '3,,Центр,"Опис\nу два рядки",49.49,27.02,-\r\n' +
  '4,,Нуль,,0,0,-\r\n5,,Переплутано,,27,49,-\r\n6,,,,49.42,27.01,-';

assert.deepEqual(parseVehicles(frame([bus, trolley])), [
  { route: '4/1', name: 'Парк – Центр', type: 'bus', lat: 49.42, lon: 27.01, speed: 0, time: Date.parse('2026-12-23T11:39:57Z') },
  { route: '7А', name: 'Лікарня – Вокзал', type: 'trolleybus', lat: 49.45, lon: 26.96, speed: 18, time: Date.parse('2026-07-23T07:30:01Z') },
]);
const badRows = [[3,''], [3,'123456789'], [5,'6'], [6,'2026-02-31 00:00:00'], [6,'2026-12-23 25:69:00'], [7,'0'], [8,'0']]
  .map(([i, value]) => bus.with(i, value));
assert.equal(parseVehicles(frame([...badRows, bus.slice(1), bus.with(10, '')]))[0].speed, null);
assert.throws(() => parseVehicles(frame(badRows)));
assert.throws(() => parseVehicles(frame([bus]).replace('route_short_name','other')));
assert.throws(() => parseVehicles('<html>no data</html>'));
assert.deepEqual(parseVehicles(frame([])), []);
console.log('ok  Транспорт: зимовий і літній час, координати, типи та приватність GPS');

assert.deepEqual(parseDozor(JSON.stringify([dozor])), parseVehicles(frame([bus])));
assert.deepEqual(parseDozor(JSON.stringify([null, { ...dozor, route_type: 11, speed: null, route_short_name: '7А' }])),
  [{ ...parseVehicles(frame([bus]))[0], type: 'trolleybus', speed: null, route: '7А' }]);
assert.deepEqual(parseDozor('[]'), []);
for (const raw of ['{}', 'no', '[null]', JSON.stringify([{ ...dozor, latitude: 0 }, { ...dozor, time: '??' }])]) {
  assert.throws(() => parseDozor(raw));
}
console.log('ok  DozoR: GPS без номерів, службових полів та ідентифікаторів пристрою');

assert.deepEqual(parseStops(csv), [
  { name: 'ДЕПО "Парк"', lat: 49.41, lon: 27.01 },
  { name: 'Пошта', lat: 49.39, lon: 26.95 },
  { name: 'Центр', lat: 49.49, lon: 27.02 },
]);
assert.throws(() => parseStops('label,lat,lon\n"невірні лапки,49.41,27.01'));
assert.throws(() => parseStops('label,lat,lon\nА,0,0'));
assert.throws(() => parseStops('<html>not csv</html>'));
console.log('ok  Транспорт: CSV зупинок із лапками, комами та перенесеннями рядків');

const originalFetch = globalThis.fetch;
const originalCache = globalThis.caches;
const originalNow = Date.now;
const store = new Map(), requests = [], pending = [];
const get = (path, ctx = { waitUntil: (p) => pending.push(p) }) => transport(new Request('https://svitlo.example' + path), ctx);
try {
  Date.now = () => Date.parse('2026-12-23T11:40:00Z');
  globalThis.caches = { default: {
    async match(key) { return store.get(key)?.clone(); },
    async put(key, res) { store.set(key, res); },
  } };
  globalThis.fetch = async (url) => {
    requests.push(url);
    return new Response(url.endsWith('.csv') ? csv : JSON.stringify([dozor]), { headers: { 'content-type': 'application/octet-stream' } });
  };
  const gps = await get('/transport?t=1');
  assert.equal(gps.status, 200);
  assert.equal(gps.headers.get('access-control-allow-origin'), '*');
  assert.equal(gps.headers.get('cache-control'), 'public, max-age=30');
  const result = await gps.json();
  assert.ok(Number.isFinite(result.at));
  assert.equal(result.source, 'dozor');
  assert.deepEqual(result.vehicles, parseVehicles(frame([bus])));
  const stops = await get('/transport/stops');
  assert.equal(stops.headers.get('cache-control'), 'public, max-age=86400');
  assert.deepEqual((await stops.json()).stops, parseStops(csv));
  await Promise.all(pending);
  assert.equal(pending.length, 2);
  assert.deepEqual(await (await get('/transport?t=2')).json(), result);
  assert.deepEqual((await (await get('/transport/stops?refresh=1')).json()).stops, parseStops(csv));
  assert.equal(requests.length, 2);
  store.delete('https://svitlo.example/transport');
  globalThis.fetch = async () => Response.json([{ ...dozor, time: '2026-12-23 13:40:00', longitude: 27.011 }]);
  const next = await (await get('/transport')).json();
  assert.deepEqual(next.vehicles[0].from, { lat: 49.42, lon: 27.01, time: result.vehicles[0].time });
  assert.doesNotMatch(JSON.stringify(next), /device|plate|imei|secret/);
  assert.equal(requests[0], 'https://city.dozor.tech/khmelnyckyi/devices.json');
  assert.match(requests[1], /^https:\/\/data\.gov\.ua\/dataset\/.+\/download\/stops\.csv$/);
  console.log('ok  Транспорт: CORS і два окремі кеші, незалежно від параметрів запиту');

  const old = { ...dozor, time: '2026-12-23 13:30:00' };
  const late = { ...dozor, time: '2026-12-23 13:34:00' };
  const future = { ...dozor, time: '2026-12-23 13:41:01' };
  async function checkGPS(first, mirror, source, expected) {
    store.clear();
    const called = [];
    globalThis.fetch = async (url) => {
      called.push(url);
      if (url === requests[0]) return first instanceof Response ? first : Response.json(first);
      return new Response(frame(mirror));
    };
    const reply = await (await get('/transport', null)).json();
    assert.deepEqual(called, [requests[0], ...(mirror == null ? [] : ['https://mycity.khm.gov.ua/OpenData/GetDataFromDozor'])]);
    assert.deepEqual(reply, { source, vehicles: expected, at: Date.now() });
  }
  await checkGPS([dozor, old, future], null, 'dozor', result.vehicles);
  for (const first of [new Response('', { status: 403 }), {}, [], [future, old], [late]]) {
    await checkGPS(first, [bus], 'mycity', result.vehicles);
  }
  await checkGPS([late], [bus.with(6, '2026-12-23 13:33:00')], 'dozor', parseDozor(JSON.stringify([late])));
  await checkGPS([old], [bus.with(6, old.time)], 'dozor', []);
  console.log('ok  Транспорт: резервне джерело при затримці або помилці, без дублів, майбутніх та застарілих даних');

  const failures = [
    async () => new Response('plate', { status: 403 }),
    async () => new Response('plate'),
    async () => new Response(csv, { headers: { 'content-length': '5000000' } }),
    async () => { throw new Error('plate'); },
  ];
  for (const fail of failures) {
    store.clear();
    globalThis.fetch = fail;
    const error = await get('/transport/stops', null);
    assert.equal(error.status, 503);
    assert.equal(error.headers.get('cache-control'), 'public, max-age=15');
    assert.deepEqual(await error.json(), { error: 'Не вдалося завантажити зупинки' });
  }
  assert.equal((await get('/transport')).status, 503);
  console.log('ok  Транспорт: недоступність і зміна формату джерела без витоку вмісту');
} finally {
  Date.now = originalNow;
  globalThis.fetch = originalFetch;
  if (originalCache === undefined) delete globalThis.caches;
  else globalThis.caches = originalCache;
}
