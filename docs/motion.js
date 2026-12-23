import { kyivDate, kyivMinutes } from './logic.js?v=15';

export const meters = (a,b) => Math.hypot((a[0]-b[0])*111200, (a[1]-b[1])*72300);
export const trace = s => s.trace || s.lines[0];
export const routeKey = v => v.type + ':' + v.route.toUpperCase().replace('A','А').replace('P','П');
const minute = 60000;
function project(path, fix) {
  let best = { gap: Infinity };
  for (let i=1; i<path.length; i++) {
    const a = path[i-1], b = path[i];
    const x = (b[0]-a[0])*111200, y = (b[1]-a[1])*72300;
    const u = (fix.lat-a[0])*111200, v = (fix.lon-a[1])*72300;
    const t = Math.min(1, Math.max(0,(u*x+v*y)/(x*x+y*y || 1)));
    const gap = Math.hypot(u-x*t,v-y*t);
    if (gap < best.gap) best = { gap, index: i-1+t, point: [a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])] };
  }
  return best;
}
function length(points) {
  let n=0;
  for (let i=1;i<points.length;i++) n+=meters(points[i-1],points[i]);
  return n;
}

// Напрямок визначаємо тільки за двома свіжими точками одного пристрою.
export function movement(v, directions, shapes, now) {
  const a = v.from;
  if (!a || now-v.time > 120000 || now < v.time-10000 || v.time-a.time < 5000 ||
      v.time-a.time > 180000 || meters([a.lat,a.lon],[v.lat,v.lon]) < 24) return null;
  const matches = [];
  for (const d of directions) {
    if (routeKey(d)!==routeKey(v)) continue;
    const shape = shapes[d.id];
    if (!shape?.indexes) continue;
    const path = trace(shape), start = project(path,a), end = project(path,v);
    if (Math.max(start.gap,end.gap)>65 || start.index>=end.index) continue;
    const line = [start.point,...path.slice(Math.floor(start.index)+1, Math.ceil(end.index)),end.point];
    const distance = length(line), speed = distance*1000/(v.time-a.time);
    if (distance < 20 || speed>27 || speed<0.6) continue;
    const next = d.stops.findIndex((s,i)=>shape.indexes[i]>end.index);
    if (next<0) continue;
    matches.push({ d, next, line, distance, speed, end, time:v.time, gap:start.gap+end.gap, shape });
  }
  matches.sort((a,b)=>a.gap-b.gap);
  if (matches.length>1 && matches[1].gap-matches[0].gap<25) return null;
  return matches[0] ?? null;
}

export function position(line, fraction) {
  let left = length(line)*fraction;
  for (let i=1;i<line.length;i++) {
    const size = meters(line[i-1],line[i]);
    if (size && left <= size) return line[i-1].map((x,j)=>x+(line[i][j]-x)*left/size);
    left -= size;
  }
  return line.at(-1);
}

export function traffic(vehicles, directions, shapes, now, store) {
  const history = store.get('gpv.traffic.v1', {}) || {};
  const weekday = new Date(kyivDate(now)).getUTCDay();
  const hour = Math.floor(kyivMinutes(now)/60);
  const tracks = new Map(), byDirection = new Map();
  let changed = false;
  for (const v of vehicles) {
    const m = movement(v,directions,shapes,now);
    if (!m) continue;
    const id = [m.d.id,weekday,hour].join('/');
    const sample = history[id];
    if (!sample || v.time > sample.at) {
      history[id] = { at:v.time, speed:sample ? .85*sample.speed+.15*m.speed : m.speed };
      changed = true;
    }
    const endAt = m.shape.indexes[m.next];
    const remaining = length([m.end.point,...trace(m.shape).slice(Math.ceil(m.end.index),endAt+1)]);
    const current = v.speed > 0 ? .7*m.speed+.3*Math.min(v.speed/3.6,22) : m.speed;
    const pace = Math.max(2,Math.min(14,.6*current+.25*history[id].speed+.15*5));
    m.nextTime = m.time + remaining/pace*1000;
    m.factor = Math.min(1.55,Math.max(.8,5/history[id].speed));
    tracks.set(v,m);
    if (!byDirection.has(m.d.id)) byDirection.set(m.d.id,[]);
    byDirection.get(m.d.id).push(m);
  }
  if (changed) {
    for (const [k,v] of Object.entries(history)) if (now-v.at>28*86400000) delete history[k];
    store.set('gpv.traffic.v1',history);
  }
  function forecast(d,i,at) {
    let best = Infinity;
    for (const m of byDirection.get(d.id) ?? []) {
      if (i<m.next || at-m.time>120000 || !Number.isInteger(d.stops[i].minutes) ||
          !Number.isInteger(d.stops[m.next].minutes)) continue;
      const eta = m.nextTime+(d.stops[i].minutes-d.stops[m.next].minutes)*minute*m.factor;
      if (eta>=at && eta-at<30*minute) best=Math.min(best,eta);
    }
    return Number.isFinite(best) ? best : null;
  }
  return { tracks, forecast };
}
