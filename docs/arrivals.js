import { addDays, kyivDate, kyivTime } from './logic.js?v=15';

// Ідентифікатори розкладу й міського реєстру різні. Платформи поруч
// об'єднуємо для табло, явно вказуючи кінцеву кожного рейсу.
const aliases = new Map([
  ['торговийцентр', 'торговельнийцентр'], ['торгівельнийцентр', 'торговельнийцентр'],
  ['гречаникінцеватролейбуса', 'гречани'],
  ['піденнозахіднітепломережі', 'південнозахіднітепломережі'],
  ['залізиничналікарня', 'залізничналікарня'], ['ветиринарналікарня', 'ветеринарналікарня'],
  ['симонапетлюри', 'петлюри'],
  ['інститутекономікиіпідприємства', 'інститутекономікиіпідприємництва'],
  ['іванафранка', 'франка'], ['короленко', 'короленка'], ['орлика', 'пилипаорлика'],
  ['вулмцякнязясхороброго', 'князясхороброго'], ['майбородського', 'майборського'],
]);
function key(name) {
  if (/^вулиця героїв чорн[ои]биля$/i.test(name)) return 'вулицягероївчорнобиля';
  if (/^вул(?:иця|\.)\s+озерна$/i.test(name)) return 'вулицяозерна';
  const k = name.toLowerCase().replace(/^c/, 'с').replace(/^(вулиця |вул\. |м\/н )/, '')
    .replace(/\s*\((кінцева|тролейбусна|автобусна)\)$/, '')
    .replace(/[^а-яіїєґ0-9]/g, '').replace(/^(ліцей|гімназія|школа)(?=(7|9|13|19)$)/, 'школа');
  return aliases.get(k) ?? k;
}
const distance = (a, b) => Math.hypot((a.lat - b.lat) * 111200, (a.lon - b.lon) * 72300);

// У розкладі на Озерній збереглася стара назва. Гімназія №28 розташована в іншому районі.
export function stopName(stops, i) {
  const name = stops[i].name;
  if (name === 'Вулиця Героїв Чорнобиля' && stops[i - 1]?.name === 'Вулиця Нижня Берегова') return 'Героїв Чорнобиля';
  if (key(name) === 'школа28' && [stops[i - 1], stops[i + 1]].some(s => s && key(s.name) === 'кармелюка')) {
    return 'Ліцей № 13';
  }
  return name;
}

export function linkStops(directions, stops) {
  const groups = new Map(), boards = new Map(), paths = new Map(), stations = new Map();
  const platformKey = s => `${s.lat}:${s.lon}`;
  for (const stop of stops) {
    const k = key(stop.name);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(stop);
  }
  for (const direction of directions) {
    const path = [], points = [];
    stations.set(direction.id, points);
    const candidates = direction.stops.map((s, i) => {
      // Однойменні зупинки Лезневого і Гречан не належать до Озерної й Ракового.
      if (/^Школа №\s*13$/.test(s.name) && direction.stops.some(t => t.name === 'Вулиця Профспілкова')) {
        return (groups.get('школа13') || []).filter(p => p.name === 'Школа № 13');
      }
      if (s.name === 'Вулиця Східна' && direction.route === '39А') return [];
      if (s.name === 'Вулиця Романа Шухевича') return [];
      return groups.get(key(stopName(direction.stops, i))) || [];
    });
    const single = candidates.map(g => g.length && g.every(p => distance(p, g[0]) <= 400) ? g[0] : null);
    for (const [i, stop] of direction.stops.entries()) {
      let group = candidates[i];
      if (!group.length) continue;
      if (!single[i]) {
        const near = [single.slice(0, i).reverse().find(Boolean), single.slice(i + 1).find(Boolean)].filter(Boolean);
        if (!near.length) continue;
        const score = p => near.reduce((sum, n) => sum + distance(p, n), 0);
        const best = group.reduce((a, b) => score(a) < score(b) ? a : b);
        if (score(best) > near.length * 1800) continue;
        group = group.filter(p => distance(p, best) <= 350);
      }
      const lat = group.reduce((sum, p) => sum + p.lat, 0) / group.length;
      const lon = group.reduce((sum, p) => sum + p.lon, 0) / group.length;
      path.push([lat, lon]);
      points[i] = group;
      for (const p of group) {
        const k = platformKey(p);
        if (!boards.has(k)) boards.set(k, { platforms: group, services: [], directions: new Set() });
        boards.get(k).directions.add(direction);
        if (i < direction.stops.length - 1 && Number.isInteger(stop.minutes)) {
          boards.get(k).services.push({ direction, stop });
        }
      }
    }
    paths.set(direction.id, path);
  }
  return { paths, stations, board: s => boards.get(platformKey(s)) };
}

export function arrivals(services, now) {
  const today = kyivDate(now), rows = new Map();
  const minute = Math.floor(now / 60000);
  for (const offset of [-1, 0, 1]) {
    const date = addDays(today, offset);
    const day = new Date(date).getUTCDay();
    for (const { direction, stop } of services) {
      const starts = day === 6 || day === 0 ? direction.weekends : direction.weekdays;
      const last = starts.at(-1);
      if (last == null || (offset === -1 && last + stop.minutes < 1440)) continue;
      const existing = rows.get(direction.id);
      if (existing && offset === 1 && existing.at < kyivTime(date, 0)) continue;
      let lo = 0, hi = starts.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (kyivTime(date, starts[mid] + stop.minutes) < minute * 60000) lo = mid + 1;
        else hi = mid;
      }
      if (lo === starts.length) continue;
      const at = kyivTime(date, starts[lo] + stop.minutes);
      if (!existing || existing.at > at) {
        rows.set(direction.id, { direction, stop, at, wait: at / 60000 - minute, tomorrow: kyivDate(at) !== today });
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.at - b.at);
}
