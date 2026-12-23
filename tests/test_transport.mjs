import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { groupPins, recentVehicles, routesOf } from '../docs/transport.js';
import { arrivals, linkStops } from '../docs/arrivals.js';
import { traffic, movement, position } from '../docs/motion.js';
import { journeys, walkNetwork } from '../docs/journey.js';
import { lookupHome, sameStreet } from '../docs/city.js';
import { homeStatus } from '../docs/power-map.js';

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

const data = name => JSON.parse(readFileSync(new URL(`../docs/data/transit-${name}.json`, import.meta.url)));
const { directions } = data('schedules'), shapes = data('shapes');
const index = linkStops(directions, data('stops').stops.concat(shapes.extraStops));
for (const d of directions) {
  const shape = shapes.directions[d.id];
  assert.equal(shape.route, d.route);
  assert.equal(shape.type ?? 'trolleybus', d.type);
  assert.ok(shape.lines.length && shape.lines.every(line => line.length >= 2));
  if (shape.relation) continue;
  const points = shape.lines[0];
  const groups = index.stations.get(d.id);
  for (const [i, p] of points.entries()) {
    if (!i) continue;
    const q = points[i - 1];
    assert.ok(Math.hypot((p[0] - q[0]) * 111200, (p[1] - q[1]) * 72300) < 26, `Розрив на напрямку ${d.id}`);
  }
  for (const [i, [lat, lon]] of Object.entries(shape.locations)) {
    assert.ok(groups[i]?.some(p => Math.abs(p.lat - lat) < .00001 && Math.abs(p.lon - lon) < .00001));
  }
}
console.log('ok  Для всіх напрямків є лінії, розраховані шляхи без прямих стрибків між зупинками');

const lines=shapes.directions, path=lines[120].lines[0];
const fix={...bus,route:'27',lat:path[12][0],lon:path[12][1],time:now,
  from:{lat:path[3][0],lon:path[3][1],time:now-30000},speed:20};
const mockStore={get:()=>({}),set:()=>{}};
const live=traffic([fix],directions,lines,now,mockStore);
const motion=live.tracks.get(fix);
assert.equal(motion.d.id,120);
assert.equal(motion.next,1);
assert.deepEqual(position(motion.line,0),motion.line[0]);
assert.ok(live.forecast(motion.d,2,now)>now);
assert.equal(live.forecast(motion.d,0,now),null);
assert.equal(live.forecast(motion.d,2,now+125000),null);
assert.equal(movement({...fix,from:null},directions,lines,now),null);
assert.equal(movement({...fix,lat:49.39},directions,lines,now),null);
console.log('ok  GPS №27, відсікання пройдених зупинок, старих та неповних координат');

const network=walkNetwork(JSON.parse(readFileSync(new URL('../docs/data/city-walk.json',import.meta.url))));
const stations=data('stops').stops;
function plan(a,b,mode) {
  return journeys({network,directions,shapes:lines,now:Date.parse('2026-12-24T06:15:00Z'),
    from:stations.find(x=>x.name.includes(a)),to:stations.find(x=>x.name.includes(b)),mode});
}
for (const mode of ['fast','direct','walk','trolley']) {
  const options=plan('Озерна (','Залізничний вокзал',mode);
  assert.ok(options.length);
  if(mode==='direct')assert.ok(options.every(p=>p.legs.length===1));
  if(mode==='trolley')assert.ok(options.every(p=>p.legs.every(l=>l.route.d.type==='trolleybus')));
  if(mode==='walk')assert.ok(options.every(p=>p.walk>=options[0].walk));
  assert.ok(options.every(p=>p.legs.every(l=>l.line.length>1 && l.arrive>l.trip.at)));
}
const transfer=plan('Північна','Ружична','fast').find(p=>p.legs.length===2);
assert.ok(transfer && transfer.legs[1].trip.at>=transfer.legs[0].arrive+120000);
console.log('ok  Чотири режими А → Б, пішохідні шляхи та час на пересадку');

assert.ok(sameStreet('вулиця Панаса Мирного','вул. Мирного П.'));
assert.ok(!sameStreet('вулиця Панаса Мирного','пров. Мирного П.'));
const house={street:'вулиця Панаса Мирного',house:'18'};
assert.deepEqual(await lookupHome(house,async()=>[{name:'вул. Мирного П.'},{name:'вул. Мирного П.'}]),[]);
const schedule={days:[{date:'2026-12-23',queues:{'1.1':[[855,920]]}}]};
assert.equal(homeStatus(schedule,'1.1',now).kind,'soon');
assert.equal(homeStatus(schedule,'1.1',now+16*60000).kind,'off');
assert.equal(homeStatus(schedule,'1.1',now+90*60000).kind,'on');
assert.equal(homeStatus(schedule,'1.2',now).kind,'unknown');
console.log('ok  Перевірка вулиць і чотирьох станів будинку за київським часом');
