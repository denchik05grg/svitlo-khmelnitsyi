// Погода (docs/weather.js). Запуск: node tests/test_weather.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../docs/logic.js';
import * as W from '../docs/weather.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
// Справжні відповіді (9 грудня 2026, 23:45 за Києвом): прогноз для Хмельницького, пошук «Хмельн» і «Бахматівці»
const json = fixture('open-meteo.json');
const kyiv = (date, hm) => L.kyivTime(date, Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3)));
const NOW = kyiv('2026-12-09', '23:45');
const f = W.parseForecast(json, NOW, 'om:706369');
const NBSP = String.fromCharCode(0xa0);

const tests = {
  'розбір прогнозу Open-Meteo'() {
    assert.equal(f.placeId, 'om:706369');
    assert.deepEqual(f.current, {
      temp: -2.5, feels: -7.2, humidity: 89, dew: -4, code: 71, day: false,
      wind: 3.98, windDir: 288, gusts: 8.4, pressure: 1011.5, visibility: 9860, uv: 0,
    });
    assert.equal(f.hours.length, 48);
    assert.equal(f.hours[0].at, kyiv('2026-12-09', '23:00'));
    assert.equal(f.days.length, 10);
    assert.deepEqual(f.days[0], {
      date: '2026-12-09', code: 85, min: -2.6, max: -0.5, precip: 4.2, rain: 100,
      sunrise: kyiv('2026-12-09', '07:55'), sunset: kyiv('2026-12-09', '16:12'), uv: 1.3, gusts: 17.1,
    });
  },

  'чужа відповідь не стає прогнозом'() {
    for (const bad of [null, {}, { error: true, reason: 'limit' }, { current: { temperature_2m: 'x' }, hourly: { time: [] }, daily: { time: [] } }]) {
      assert.throws(() => W.parseForecast(bad, 0, 'x'), /незрозуміла відповідь/);
    }
  },

  'пошук місць Open-Meteo: лише населені пункти, своя область першою'() {
    const places = W.parsePlaces(fixture('open-meteo-geocoding.json'));
    assert.deepEqual(places[0], { id: 'om:706369', name: 'Хмельницький', region: 'Хмельницький р-н, Хмельницька обл.', lat: 49.41835, lon: 26.97936 });
    assert.ok(!places.some((p) => p.id === 'om:7730188'), 'аеропорт не населений пункт');
    assert.ok(places.every((p) => !/[a-z]/i.test(p.region)), 'без латиниці в назвах районів');
    assert.deepEqual(W.parsePlaces({}), []);
    assert.deepEqual(W.parsePlaces({ results: [{ id: 1, name: 'Х', latitude: 'x', longitude: 1, feature_code: 'PPL' }] }), []);
    // два записи про ту саму Шепетівку за 2 км — один рядок; однойменне село в іншому районі лишається
    const twins = W.parsePlaces({ results: [
      { id: 694216, name: 'Шепетівка', latitude: 50.18118, longitude: 27.06517, feature_code: 'PPLA2', admin1: 'Хмельницька область', admin2: 'Шепетівський район' },
      { id: 793655, name: 'Шепетівка', latitude: 50.2, longitude: 27.08333, feature_code: 'PPL', admin1: 'Хмельницька область', admin2: 'Шепетівський район' },
      { id: 5, name: 'Шепетівка', latitude: 48.9, longitude: 31.2, feature_code: 'PPL', admin1: 'Черкаська область', admin2: 'Уманський район' },
    ] });
    assert.deepEqual(twins.map((p) => p.id), ['om:694216', 'om:5']);
  },

  'пошук сіл OpenStreetMap'() {
    assert.deepEqual(W.parseOsmPlaces(fixture('nominatim.json')), [
      { id: 'osm:n337559800', name: 'Бахматівці', region: 'Хмельницький р-н, Хмельницька обл.', lat: 49.42028, lon: 27.20318 },
    ]);
    assert.deepEqual(W.parseOsmPlaces([{ name: 'вул. Шевченка', addresstype: 'road', lat: '49', lon: '27' }]), []);
    assert.deepEqual(W.parseOsmPlaces({ error: 'x' }), []);
  },

  'збережене місце перевіряється'() {
    assert.ok(W.validPlace(W.DEFAULT_PLACE));
    assert.ok(!W.validPlace({ id: 'x', name: 'y', lat: 'a', lon: 1 }));
    assert.ok(!W.validPlace({ id: 'x', name: 'y', lat: 200, lon: 1 }));
    assert.ok(!W.validPlace(null));
  },

  'температура: справжній мінус, без «−0°»'() {
    assert.equal(W.fmtTemp(-2.4), '−2°');
    assert.equal(W.fmtTemp(-0.4), '0°');
    assert.equal(W.fmtTemp(2.6), '+3°');
    assert.equal(W.fmtTempPlain(2.6), '3°');
    assert.equal(W.fmtRange(-5.2, -2.6), `від${NBSP}−5° до${NBSP}−3°`);
    assert.equal(W.fmtRange(-2.6, -3.4), '−3°');
    assert.equal(W.fmtMm(4.24), `4,2${NBSP}мм`);
  },

  'опис, значок і тло'() {
    assert.deepEqual(W.describeWeather(0, true), { text: 'Ясно', icon: '☀️' });
    assert.deepEqual(W.describeWeather(0, false), { text: 'Ясно', icon: '🌙' });
    assert.equal(W.skyOf(71, false), 'snow-night');
    assert.equal(W.skyOf(2, true), 'cloudy-day');
    assert.equal(W.skyOf(95, true), 'storm');
    assert.equal(W.skyOf(1234, true), 'cloudy-day');
  },

  'дні тижня'() {
    assert.equal(W.dayLabel('2026-12-09', '2026-12-09'), 'Сьогодні');
    assert.equal(W.dayLabel('2026-12-11', '2026-12-09'), 'Пт');
    assert.equal(W.dayLong('2026-12-10', '2026-12-09'), 'завтра');
    assert.equal(W.dayLong('2026-12-12', '2026-12-09'), 'субота');
  },

  'вітер, тиск, УФ, видимість'() {
    assert.deepEqual(W.windDir(288), { short: 'Зх', long: 'західний' });
    assert.equal(W.windDir(315).short, 'Пн-Зх');
    assert.equal(W.windDir(359).short, 'Пн');
    assert.equal(W.windDir(-45).short, 'Пн-Зх');
    assert.equal(W.mmHg(1011.5), 759);
    assert.equal(W.pressureNote(745), 'Знижений');
    assert.equal(W.pressureNote(759), 'Нормальний');
    assert.equal(W.uvLevel(1.3).text, 'Низький');
    assert.equal(W.uvLevel(8).text, 'Дуже високий');
    assert.deepEqual(W.visibilityInfo(9860), { value: '10', unit: 'км', note: 'Легкий серпанок' });
    assert.equal(W.visibilityInfo(24140).value, '20+');
    assert.deepEqual(W.visibilityInfo(400), { value: '400', unit: 'м', note: 'Туман' });
    assert.equal(W.feelsNote(-2.5, -7.2), 'Через вітер здається холодніше');
  },

  'погодинний прогноз зі сходом сонця'() {
    const items = W.hourlyItems(f, NOW, 24);
    assert.equal(items.filter((x) => x.kind === 'hour').length, 24);
    assert.equal(items[0].at, kyiv('2026-12-09', '23:00'));
    const sunrise = items.findIndex((x) => x.kind === 'sunrise');
    assert.equal(items[sunrise].at, kyiv('2026-12-10', '07:56'));
    assert.equal(items[sunrise - 1].at, kyiv('2026-12-10', '07:00')); // між 07:00 і 08:00
    assert.equal(items[sunrise + 1].at, kyiv('2026-12-10', '08:00'));
    assert.equal(items.filter((x) => x.kind === 'sunset').length, 1);
  },

  'поточна година — зі свіжої поточної погоди'() {
    const mixed = { ...f, current: { ...f.current, code: 2, temp: -3.4 } }; // зараз хмарно, а погодинний каже «сніг»
    assert.deepEqual([W.upcomingHours(mixed, NOW)[0].code, W.upcomingHours(mixed, NOW)[0].temp], [2, -3.4]);
    assert.equal(W.upcomingHours(mixed, NOW)[1].code, f.hours[1].code);
    assert.ok(!W.hourlySummary({ ...mixed, hours: mixed.hours.map((h, i) => (i === 0 ? h : { ...h, code: 1 })) }, NOW).startsWith('Сніг'));
    const old = { ...mixed, asOf: NOW - 4 * 3_600_000 }; // копія старша за 3 години: беремо погодинний
    assert.equal(W.upcomingHours(old, NOW)[0].code, f.hours[0].code);
    assert.ok(W.isFresh(f, NOW) && !W.isFresh(old, NOW) && !W.isFresh(undefined, NOW));
  },

  'речення над погодинним прогнозом'() {
    const s = W.hourlySummary(f, NOW);
    assert.match(s, /^(Невеликий сніг|Снігопад|Сніг) (до \d\d:00|протягом доби)\./);
    assert.ok(s.endsWith(`Пориви вітру до 17${NBSP}м/с.`), s); // сьогоднішній максимум 17,1 м/с
    const dry = { ...f, current: { ...f.current, gusts: 3, code: 1 }, days: [], hours: f.hours.map((h) => ({ ...h, code: 1 })) };
    assert.equal(W.hourlySummary(dry, NOW), 'Найближчу добу без опадів.');
    const later = { ...dry, hours: dry.hours.map((h, i) => (i === 5 ? { ...h, code: 61 } : h)) };
    assert.equal(W.hourlySummary(later, NOW), `Невеликий дощ близько ${L.kyivHM(f.hours[5].at)}.`);
  },

  'шкала й колір температури'() {
    assert.deepEqual(W.tempScale([{ min: -6, max: -1 }, { min: -9, max: 2 }]), { lo: -9, hi: 2 });
    assert.deepEqual(W.tempScale([{ min: 3, max: 3 }]), { lo: 3, hi: 4 });
    assert.equal(W.tempColor(0), 'rgb(226 230 236)');
    assert.equal(W.tempColor(-25), 'rgb(125 182 255)');
    assert.equal(W.tempColor(-40), 'rgb(125 182 255)');
    assert.equal(W.tempColor(25), 'rgb(255 128 92)');
  },

  'положення сонця'() {
    const d = f.days[1];
    assert.equal(W.sunProgress(kyiv('2026-12-10', '03:00'), d.sunrise, d.sunset), null);
    const noon = W.sunProgress(kyiv('2026-12-10', '12:04'), d.sunrise, d.sunset);
    assert.ok(noon > 0.49 && noon < 0.51, String(noon));
  },

  'години з відключенням і температура під час нього'() {
    const outages = [[kyiv('2026-12-10', '01:00'), kyiv('2026-12-10', '03:30')], [kyiv('2026-12-10', '18:00'), kyiv('2026-12-10', '22:00')]];
    assert.equal(W.hourOut(kyiv('2026-12-10', '00:00'), outages), false);
    assert.equal(W.hourOut(kyiv('2026-12-10', '03:00'), outages), true); // 03:00–03:30 без світла
    assert.equal(W.hourOut(kyiv('2026-12-10', '04:00'), outages), false);
    const temps = (from, to) => f.hours.filter((h) => h.at >= kyiv('2026-12-10', from) && h.at < kyiv('2026-12-10', to)).map((h) => h.temp);
    const next = W.outageWeather(f, outages, NOW);
    assert.deepEqual(next, { start: outages[0][0], end: outages[0][1], now: false, min: Math.min(...temps('01:00', '04:00')), max: Math.max(...temps('01:00', '04:00')) });
    const during = W.outageWeather(f, outages, kyiv('2026-12-10', '19:20'));
    assert.equal(during.now, true);
    assert.equal(during.min, Math.min(...temps('19:00', '22:00')));
    assert.equal(W.outageWeather(f, outages, kyiv('2026-12-10', '23:00')), null);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  fn();
  console.log('ok ', name);
}
