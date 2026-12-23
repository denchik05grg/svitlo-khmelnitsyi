import { addDays, kyivDate, kyivTime } from './logic.js?v=13';

// Ідентифікатори розкладу й міського реєстру різні. Платформи поруч
// об'єднуємо для табло, явно вказуючи кінцеву кожного рейсу.
const aliases = new Map([
  ['торговийцентр', 'торговельнийцентр'], ['торгівельнийцентр', 'торговельнийцентр'],
  ['гречаникінцеватролейбуса', 'гречани'],
  ['піденнозахіднітепломережі', 'південнозахіднітепломережі'],
  ['залізиничналікарня', 'залізничналікарня'], ['ветиринарналікарня', 'ветеринарналікарня'],
  ['симонапетлюри', 'петлюри'],
]);
function key(name) {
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
  if (key(name) === 'школа28' && [stops[i - 1], stops[i + 1]].some(s => s && key(s.name) === 'кармелюка')) {
    return 'Ліцей № 13';
  }
  return name;
}

export function linkStops(directions, stops) {
  const groups = new Map(), boards = new Map(), paths = new Map();
  for (const stop of stops) {
    const k = key(stop.name);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(stop);
  }
  for (const direction of directions) {
    const path = [];
    for (const [i, stop] of direction.stops.entries()) {
      const k = key(stopName(direction.stops, i)), group = groups.get(k);
      if (!group || group.some(a => group.some(b => distance(a, b) > 400))) continue;
      const lat = group.reduce((sum, p) => sum + p.lat, 0) / group.length;
      const lon = group.reduce((sum, p) => sum + p.lon, 0) / group.length;
      path.push([lat, lon]);
      if (!boards.has(k)) boards.set(k, { platforms: group, services: [], directions: new Set() });
      boards.get(k).directions.add(direction);
      if (i < direction.stops.length - 1 && Number.isInteger(stop.minutes)) {
        boards.get(k).services.push({ direction, stop });
      }
    }
    paths.set(direction.id, path);
  }
  return { paths, board: s => boards.get(key(s.name)) };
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
