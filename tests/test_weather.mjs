// Погода (docs/weather.js). Запуск: node tests/test_weather.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../docs/logic.js';
import * as W from '../docs/weather.js';

// Справжня відповідь Open-Meteo (9 грудня 2026, 23:30 за Києвом)
const json = JSON.parse(readFileSync(new URL('./fixtures/open-meteo.json', import.meta.url), 'utf8'));
const at = (iso) => Date.parse(iso);
const kyiv = (date, hm) => L.kyivTime(date, Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3)));

const tests = {
  'розбір відповіді Open-Meteo'() {
    const f = W.parseForecast(json, 123);
    assert.equal(f.asOf, 123);
    assert.deepEqual(f.current, { temp: -2.4, feels: -7, code: 71, wind: 3.74, day: false });
    assert.equal(f.hours.length, 48);
    assert.equal(f.hours[0].at, kyiv('2026-12-09', '00:00'));
    assert.equal(f.hours[0].at, at('2026-12-08T22:00:00Z'));
    assert.deepEqual(f.hours[18], { at: kyiv('2026-12-09', '18:00'), temp: -1.2, code: f.hours[18].code, rain: f.hours[18].rain, day: false });
    assert.deepEqual(f.days, [
      { date: '2026-12-09', min: -2.5, max: -0.4, code: 85 },
      { date: '2026-12-10', min: -6, max: -1.5, code: 71 },
    ]);
  },

  'чужа відповідь не стає прогнозом'() {
    for (const bad of [null, {}, { error: true, reason: 'limit' }, { current: { temperature_2m: 'x' }, hourly: { time: [] }, daily: { time: [] } }]) {
      assert.throws(() => W.parseForecast(bad, 0), /незрозуміла відповідь/);
    }
  },

  'температура: справжній мінус, без «−0°»'() {
    assert.equal(W.fmtTemp(-2.4), '−2°');
    assert.equal(W.fmtTemp(-0.4), '0°');
    assert.equal(W.fmtTemp(0.4), '0°');
    assert.equal(W.fmtTemp(2.6), '+3°');
    assert.equal(W.fmtRange(-5.2, -2.6), 'від\u00a0−5° до\u00a0−3°'); // нерозривні пробіли
    assert.equal(W.fmtRange(-2.6, -3.4), '−3°');
  },

  'опис і значок погоди'() {
    assert.deepEqual(W.describeWeather(0, true), { text: 'Ясно', icon: '☀️' });
    assert.deepEqual(W.describeWeather(0, false), { text: 'Ясно', icon: '🌙' });
    assert.deepEqual(W.describeWeather(71, false), { text: 'Невеликий сніг', icon: '🌨️' });
    assert.equal(W.describeWeather(1234).text, '');
  },

  'години прогнозу від поточної'() {
    const f = W.parseForecast(json, 0);
    const hours = W.upcomingHours(f, at('2026-12-09T21:30:00Z'), 5); // 23:30 за Києвом
    assert.equal(hours.length, 5);
    assert.equal(hours[0].at, kyiv('2026-12-09', '23:00'));
    assert.equal(hours[1].at, kyiv('2026-12-10', '00:00'));
  },

  'години з відключенням'() {
    const outages = [[kyiv('2026-12-09', '18:00'), kyiv('2026-12-09', '20:30')]];
    assert.equal(W.hourOut(kyiv('2026-12-09', '17:00'), outages), false);
    assert.equal(W.hourOut(kyiv('2026-12-09', '18:00'), outages), true);
    assert.equal(W.hourOut(kyiv('2026-12-09', '20:00'), outages), true); // 20:00–20:30 без світла
    assert.equal(W.hourOut(kyiv('2026-12-09', '20:30') + 1, outages), false);
  },

  'температура під час відключення'() {
    const f = W.parseForecast(json, 0);
    const outages = [[kyiv('2026-12-09', '10:00'), kyiv('2026-12-09', '12:00')], [kyiv('2026-12-09', '18:00'), kyiv('2026-12-09', '22:00')]];
    // до відключення: береться наступне, 18:00–22:00 (18…21 год: −1.2, −1.5, −1.6, −1.8)
    const before = W.outageWeather(f, outages, kyiv('2026-12-09', '14:00'));
    assert.deepEqual(before, { start: outages[1][0], end: outages[1][1], now: false, min: -1.8, max: -1.2 });
    // під час відключення: лише години, що залишилися (20…21 год)
    const during = W.outageWeather(f, outages, kyiv('2026-12-09', '20:15'));
    assert.deepEqual(during, { start: outages[1][0], end: outages[1][1], now: true, min: -1.8, max: -1.6 });
    // після всіх відключень або коли прогноз не охоплює відключення
    assert.equal(W.outageWeather(f, outages, kyiv('2026-12-09', '23:00')), null);
    assert.equal(W.outageWeather(f, [[kyiv('2026-12-15', '10:00'), kyiv('2026-12-15', '12:00')]], kyiv('2026-12-09', '23:00')), null);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  fn();
  console.log('ok ', name);
}
