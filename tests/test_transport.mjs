import assert from 'node:assert/strict';
import { groupPins, recentVehicles, routesOf } from '../docs/transport.js';
import { arrivals, linkStops } from '../docs/arrivals.js';

const now = Date.parse('2026-12-23T12:00:00Z');
const bus = { lat: 49.42, lon: 27, time: now, type: 'bus', route: '15', name: 'Парк – Центр' };
const trolley = { ...bus, type: 'trolleybus', lon: 26.98 };
const late = { ...bus, time: now - 599_999 };
assert.deepEqual(recentVehicles([
  null, bus, late, { ...bus, time: now - 600_000 }, { ...bus, time: now + 60_001 },
  { ...bus, lat: 27 }, { ...bus, lon: null }, { ...bus, type: 'unknown' }, { ...bus, time: NaN },
], now), [bus, late]);
console.log('ok  На карту потрапляють лише коректні GPS-позиції за останні 10 хв');

const routes = routesOf([bus, trolley, late, { ...bus, route: '4/1' }]);
assert.deepEqual(routes.map((r) => [r.id, r.count]), [['bus:4/1', 1], ['bus:15', 2], ['trolleybus:15', 1]]);
console.log('ok  Маршрути з однаковими номерами розрізняються за видом транспорту');

const atScale = (scale) => ([lat, lon]) => ({ x: lon * scale, y: lat * scale });
assert.deepEqual(groupPins([bus, trolley, late], atScale(100)), [[bus, trolley, late]]);
assert.deepEqual(groupPins([bus, trolley, late], atScale(10000)), [[bus, late], [trolley]]);
console.log('ok  Після наближення сусідні позначки розділяються без втрат і дублів');

const stop = { name: 'Ліцей № 13', lat: 49.42, lon: 27 };
const d = { id: 10, ...trolley, weekdays: [1438], weekends: [360],
  stops: [{ name: 'Школа №13', minutes: 5 }, { name: 'Парк', minutes: 15 }] };
const { board } = linkStops([d], [stop, { ...stop, lon: 27.001 }]);
const services = board(stop).services;
assert.equal(board(stop).platforms.length, 2);
assert.equal(linkStops([d], [stop, { ...stop, lon: 26.8 }]).board(stop), undefined);
assert.equal(arrivals(services, Date.parse('2026-12-25T22:01:00Z'))[0].wait, 2);
assert.equal(arrivals(services, Date.parse('2026-12-25T22:04:00Z'))[0].wait, 361);
assert.equal(routesOf([], [d])[0].count, 0);
console.log('ok  Однойменні платформи, нічний рейс, вихідні й маршрут без GPS');

const district = [
  { name: 'Озерна (кінцева)', lat: 49.456891, lon: 27.005708 },
  { name: 'Ліцей № 13', lat: 49.45434, lon: 27.00845 },
  { name: 'Вулиця Кармелюка', lat: 49.45062, lon: 27.01073 },
  { name: 'Гімназія № 28', lat: 49.406525, lon: 26.971197 },
  { name: 'Вулиця Озерна', lat: 49.447855, lon: 26.999604 },
];
const names = ['Озерна', 'Школа № 28', 'Вулиця Кармелюка'];
const trip = names.map((name, minutes) => ({ name, minutes }));
const linked = linkStops([{ id: 120, stops: trip }, { id: 121, stops: [...trip].reverse() }], district);
const expected = district.slice(0, 3).map(s => [s.lat, s.lon]);
assert.deepEqual(linked.paths.get(120), expected);
assert.deepEqual(linked.paths.get(121), expected.reverse());
assert.equal(linked.board(district[3]), undefined);
console.log('ok  №27 в обох напрямках проходить через Ліцей №13 на Озерній');
