// node scripts/build-shapes.mjs [roads.json] — одноразовий розрахунок, без запитів з телефона.
import { readFile, writeFile } from 'node:fs/promises';
import { linkStops } from '../docs/arrivals.js';

const file = name => new URL('../docs/data/transit-' + name + '.json', import.meta.url);
const read = async name => JSON.parse(await readFile(file(name), 'utf8'));
const { directions } = await read('schedules');
const { stops } = await read('stops');
const original = await read('shapes');
const shapes = Object.fromEntries(Object.entries(original.directions).filter(([, s]) => s.relation));

// Додаткові точки з публічних схем «Транспорт Хмельницького».
const extraStops = [
  ['Вулиця Вокзальна', 49.44269, 26.94018],
  ['Вулиця Георгія Гонгадзе', 49.43827, 26.95167],
  ['Вулиця Георгія Гонгадзе', 49.43880, 26.95051],
  ['Вулиця Будівельників', 49.42589, 26.96543],
  ['Вулиця Староміська', 49.42979, 26.98058],
  ['Інститут економіки і підприємництва', 49.41418, 26.94640],
  ['Кладовище Ракове', 49.38573, 27.05520],
  ['Вулиця Пілотська', 49.40915, 27.01169],
  ['Школа № 13', 49.42702, 27.04760],
  ['Вулиця Трудова', 49.41250, 27.01443],
  ['Перший Парковий', 49.44626, 27.02042],
].map(([name, lat, lon]) => ({ name, lat, lon }));
const { stations } = linkStops(directions, stops.concat(extraStops));
const query = '[out:json][timeout:100];way["highway"~"^(primary|secondary|tertiary|trunk|motorway)(_link)?$|^(unclassified|residential|living_street|service|busway)$"](49.34,26.855,49.50,27.115);out geom;';
const roads = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8'))
  : await (await fetch('https://overpass-api.de/api/interpreter', {
    headers: { 'User-Agent': 'Svitlo-Khmelnytskyi/1.0 (local public transit map; one-time route import)' },
    method: 'POST', body: new URLSearchParams({ data: query }),
  })).json();
const dist = (a, b) => Math.hypot((a.lat - b.lat) * 111200, (a.lon - b.lon) * 72300);
const nodes = new Map(), grid = new Map();
function vertex(id, point) {
  if (nodes.has(id)) return nodes.get(id);
  const v = { ...point, edges: [] };
  nodes.set(id, v);
  const cell = Math.floor(v.lat * 500) * 100000 + Math.floor(v.lon * 500);
  if (!grid.has(cell)) grid.set(cell, []);
  grid.get(cell).push(v);
  return v;
}
let serial = 0;
for (const { tags: t, nodes: ids, geometry } of roads.elements) {
  const bus = ['yes', 'designated'].includes(t.bus || t.psv);
  if (!bus && (['private', 'no', 'customers'].includes(t.motor_vehicle || t.vehicle || t.access)
    || ['driveway', 'parking_aisle'].includes(t.service))) continue;
  const weight = bus ? 1 : ({ service: 3, living_street: 2.5, residential: 1.6, unclassified: 1.35 })[t.highway] || 1;
  const one = t['oneway:bus'] || t.oneway || (t.junction === 'roundabout' ? 'yes' : 'no');
  let prev = vertex(ids[0], geometry[0]);
  for (let i = 1; i < ids.length; i++) {
    const a = geometry[i - 1], b = geometry[i];
    const count = Math.max(1, Math.ceil(dist(a, b) / 25));
    const cost = dist(a, b) * weight / count;
    for (let j = 1; j <= count; j++) {
      const next = j === count ? vertex(ids[i], b) : vertex(--serial, {
        lat: a.lat + (b.lat - a.lat) * j / count, lon: a.lon + (b.lon - a.lon) * j / count,
      });
      if (one !== '-1') prev.edges.push([next, cost]);
      if (!['yes', '1', 'true'].includes(one)) next.edges.push([prev, cost]);
      prev = next;
    }
  }
}

function nearby(p) {
  const points = [], cell = Math.floor(p.lat * 500) * 100000 + Math.floor(p.lon * 500);
  for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) {
    for (const v of grid.get(cell + 100000 * y + x) || []) {
      const gap = dist(v, p);
      if (gap <= 90 && v.edges.length) points.push({ v, gap, p });
    }
  }
  return points.sort((a, b) => a.gap - b.gap).slice(0, 10);
}

// Мінімізуємо вартість усього шляху через зупинки. Так зберігається
// напрямок на односторонніх вулицях і біля розділювальних смуг.
function advance(start, targets) {
  const queue = [], best = new Map(), pending = new Set(targets.map(t => t.v));
  function push(state) {
    if (best.has(state.v) && best.get(state.v).cost <= state.cost) return;
    best.set(state.v, state);
    let lo = 0, hi = queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (queue[mid].cost > state.cost) lo = mid + 1;
      else hi = mid;
    }
    queue.splice(lo, 0, state);
  }
  start.forEach(push);
  let limit = Infinity;
  while (queue.length && pending.size) {
    const state = queue.pop();
    if (state.cost > limit) break;
    if (best.get(state.v) !== state) continue;
    if (pending.delete(state.v)) limit = Math.min(limit, state.cost + 900);
    for (const [v, cost] of state.v.edges) {
      if (best.has(v) && best.get(v).cost <= state.cost + cost) continue;
      push({ v, cost: state.cost + cost, prev: state });
    }
  }
  return targets.filter(t => !pending.has(t.v)).map(({ v, gap, p }) => {
    const state = best.get(v);
    return { v, prev: state, platform: p, cost: state.cost + gap * 5 };
  });
}

const coords = p => [+p.lat.toFixed(6), +p.lon.toFixed(6)];
for (const d of directions) {
  const platforms = stations.get(d.id);
  let states = [], indices = [];
  for (const [i, group] of platforms.entries()) {
    if (!group) continue;
    const targets = group.flatMap(nearby);
    const next = states.length ? advance(states, targets) :
      targets.map(({ v, gap, p }) => ({ v, cost: gap * 5, platform: p }));
    if (next.length) {
      states = next;
      indices.push(i);
    }
  }
  if (indices.length < 2) throw Error('Недостатньо точок ' + d.id);
  const line = [], locations = {}, indexes = {};
  let state = states.reduce((a, b) => a.cost < b.cost ? a : b);
  while (state) {
    if (state.platform) {
      const i = indices.pop();
      locations[i] = coords(state.platform);
      indexes[i] = line.length;
    }
    if (state.v !== state.prev?.v) line.push(coords(state.v));
    state = state.prev;
  }
  if (indices.length || line.length < 2) throw Error('Неповний шлях ' + d.id);
  for (const i in indexes) indexes[i] = line.length - 1 - indexes[i];
  line.reverse();
  shapes[d.id] = shapes[d.id]?.relation ? { ...shapes[d.id], trace: line, locations, indexes }
    : { type: d.type, route: d.route, lines: [line], locations, indexes };
}
await writeFile(file('shapes'), JSON.stringify({
  source: original.source, updated: roads.osm3s.timestamp_osm_base, stopsSource: 'https://khmtrans.pp.ua/',
  extraStops, directions: shapes,
}) + '\n');
console.log('Напрямків', Object.keys(shapes).length);
