// Погода для вкладки «Погода».
// Прогноз: Open-Meteo (https://open-meteo.com, дані CC BY 4.0) — безкоштовно, без ключа; телефон питає напряму
// і передає лише координати обраного населеного пункту.
// Пошук місць: Open-Meteo Geocoding (міста й більші села, підказки під час набору) і OpenStreetMap Nominatim
// (дрібні села). Правила Nominatim забороняють підказки на кожну літеру, тож його питаємо лише кнопкою.
import * as L from './logic.js?v=11';

export const DEFAULT_PLACE = { id: 'om:706369', name: 'Хмельницький', region: 'Хмельницька обл.', lat: 49.41835, lon: 26.97936 };

const HOUR = 3_600_000;
const enc = encodeURIComponent;

export const forecastUrl = ({ lat, lon }) => `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}`
  + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,dew_point_2m,weather_code,is_day,'
  + 'wind_speed_10m,wind_direction_10m,wind_gusts_10m,pressure_msl,visibility,uv_index'
  + '&hourly=temperature_2m,weather_code,precipitation_probability,is_day'
  + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,'
  + 'sunrise,sunset,uv_index_max,wind_gusts_10m_max'
  + '&timezone=Europe%2FKyiv&forecast_days=10&forecast_hours=48&wind_speed_unit=ms';

export const geocodeUrl = (q) => `https://geocoding-api.open-meteo.com/v1/search?name=${enc(q.trim())}&count=10&language=uk&countryCode=UA&format=json`;
export const osmUrl = (q) => `https://nominatim.openstreetmap.org/search?q=${enc(q.trim())}`
  + '&format=jsonv2&countrycodes=ua&accept-language=uk&limit=8&addressdetails=1&layer=address';

// ------------------------------------------------------------ пошук місць

/** «Хмельницька область» → «Хмельницька обл.», «Хмельницький Район» → «Хмельницький р-н». Латиницю (буває в базі) не показуємо. */
function tidyRegion(...parts) {
  return [...new Set(parts.filter((p) => p && /[а-яіїєґ]/i.test(p) && !/^місто /i.test(p)).map((p) => p
    .replace(/\s+(область|Область)$/, ' обл.')
    .replace(/\s+(район|Район)$/, ' р-н')))].join(', ');
}

const OBLAST = 'Хмельницька обл.';
/** Свою область — першою: застосунок для Хмельниччини. */
const ownFirst = (list) => [...list.filter((p) => p.region.includes(OBLAST)), ...list.filter((p) => !p.region.includes(OBLAST))];

// Населені пункти GeoNames: PPL* без районів міст (PPLX), історичних, покинутих і зруйнованих
const BAD_FEATURES = new Set(['PPLX', 'PPLH', 'PPLQ', 'PPLW', 'PPLCH']);

/** Відповідь Open-Meteo Geocoding → [{id, name, region, lat, lon}]. */
export function parsePlaces(json) {
  const kept = [];
  for (const x of json?.results ?? []) {
    const lat = Number(x?.latitude), lon = Number(x?.longitude);
    if (!x?.name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (!String(x.feature_code ?? '').startsWith('PPL') || BAD_FEATURES.has(x.feature_code)) continue;
    const place = { id: `om:${x.id}`, name: String(x.name), region: tidyRegion(x.admin2, x.admin1), lat, lon };
    // У базі буває кілька записів про те саме місто за кілька кілометрів (Шепетівка): лишаємо перший, він точніший
    const twin = kept.some((p) => p.name === place.name && p.region === place.region
      && Math.abs(p.lat - lat) < 0.1 && Math.abs(p.lon - lon) < 0.1);
    if (!twin) kept.push(place);
  }
  return ownFirst(kept);
}

const OSM_TYPES = new Set(['city', 'town', 'village', 'hamlet', 'municipality', 'suburb', 'isolated_dwelling']);

/** Відповідь OpenStreetMap Nominatim → [{id, name, region, lat, lon}]. */
export function parseOsmPlaces(json) {
  return ownFirst((Array.isArray(json) ? json : []).flatMap((x) => {
    const lat = Number(x?.lat), lon = Number(x?.lon);
    if (!x?.name || !OSM_TYPES.has(x.addresstype) || !Number.isFinite(lat) || !Number.isFinite(lon)) return [];
    const a = x.address ?? {};
    return [{ id: `osm:${String(x.osm_type ?? '').slice(0, 1)}${x.osm_id}`, name: String(x.name), region: tidyRegion(a.district, a.state), lat, lon }];
  }));
}

/** Збережене місце з localStorage або пошуку: перевіряємо, бо дані могли зіпсуватися. */
export const validPlace = (p) => Boolean(p && typeof p.id === 'string' && typeof p.name === 'string'
  && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180);

// ------------------------------------------------------------ прогноз

/** '2026-12-09T23:00' (київський час) → мітка часу. */
const localMs = (s) => L.kyivTime(s.slice(0, 10), Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const timeOrNull = (s) => (typeof s === 'string' && s.length >= 16 ? localMs(s) : null);

/** Відповідь Open-Meteo → компактний прогноз для збереження в браузері. Кидає помилку, якщо відповідь не та. */
export function parseForecast(json, asOf, placeId) {
  const c = json?.current, h = json?.hourly, d = json?.daily;
  if (!c || num(c.temperature_2m) == null || !Array.isArray(h?.time) || !Array.isArray(d?.time)) {
    throw new Error('незрозуміла відповідь сервісу погоди');
  }
  return {
    asOf,
    placeId,
    current: {
      temp: c.temperature_2m,
      feels: num(c.apparent_temperature),
      humidity: num(c.relative_humidity_2m),
      dew: num(c.dew_point_2m),
      code: num(c.weather_code),
      day: c.is_day !== 0,
      wind: num(c.wind_speed_10m),
      windDir: num(c.wind_direction_10m),
      gusts: num(c.wind_gusts_10m),
      pressure: num(c.pressure_msl),
      visibility: num(c.visibility),
      uv: num(c.uv_index),
    },
    hours: h.time.map((time, i) => ({
      at: localMs(time),
      temp: num(h.temperature_2m?.[i]),
      code: num(h.weather_code?.[i]),
      rain: num(h.precipitation_probability?.[i]),
      day: h.is_day?.[i] !== 0,
    })).filter((x) => x.temp != null),
    days: d.time.map((date, i) => ({
      date,
      code: num(d.weather_code?.[i]),
      min: num(d.temperature_2m_min?.[i]),
      max: num(d.temperature_2m_max?.[i]),
      precip: num(d.precipitation_sum?.[i]),
      rain: num(d.precipitation_probability_max?.[i]),
      sunrise: timeOrNull(d.sunrise?.[i]),
      sunset: timeOrNull(d.sunset?.[i]),
      uv: num(d.uv_index_max?.[i]),
      gusts: num(d.wind_gusts_10m_max?.[i]),
    })).filter((x) => x.min != null && x.max != null),
  };
}

// ------------------------------------------------------------ опис погоди

// Коди погоди WMO: [коди, опис, значок вдень, значок уночі, небо]
const CODES = [
  [[0], 'Ясно', '☀️', '🌙', 'clear'],
  [[1], 'Переважно ясно', '🌤️', '🌙', 'clear'],
  [[2], 'Мінлива хмарність', '⛅', '☁️', 'cloudy'],
  [[3], 'Хмарно', '☁️', '☁️', 'cloudy'],
  [[45, 48], 'Туман', '🌫️', '🌫️', 'cloudy'],
  [[51, 53, 55], 'Мряка', '🌦️', '🌧️', 'rain'],
  [[56, 57], 'Крижана мряка', '🌧️', '🌧️', 'rain'],
  [[61], 'Невеликий дощ', '🌧️', '🌧️', 'rain'],
  [[63], 'Дощ', '🌧️', '🌧️', 'rain'],
  [[65], 'Сильний дощ', '🌧️', '🌧️', 'rain'],
  [[66, 67], 'Крижаний дощ', '🌧️', '🌧️', 'rain'],
  [[71], 'Невеликий сніг', '🌨️', '🌨️', 'snow'],
  [[73], 'Сніг', '🌨️', '🌨️', 'snow'],
  [[75], 'Сильний сніг', '🌨️', '🌨️', 'snow'],
  [[77], 'Снігова крупа', '🌨️', '🌨️', 'snow'],
  [[80, 81], 'Злива', '🌦️', '🌧️', 'rain'],
  [[82], 'Сильна злива', '🌧️', '🌧️', 'rain'],
  [[85], 'Снігопад', '🌨️', '🌨️', 'snow'],
  [[86], 'Сильний снігопад', '🌨️', '🌨️', 'snow'],
  [[95], 'Гроза', '⛈️', '⛈️', 'storm'],
  [[96, 99], 'Гроза з градом', '⛈️', '⛈️', 'storm'],
];
const codeRow = (code) => CODES.find(([codes]) => codes.includes(code));

/** Опис і значок для коду погоди. */
export function describeWeather(code, isDay = true) {
  const row = codeRow(code);
  if (!row) return { text: '', icon: '🌡️' };
  return { text: row[1], icon: isDay ? row[2] : row[3] };
}

/** Тло вкладки: 'clear-day', 'snow-night', 'storm' тощо. */
export function skyOf(code, isDay = true) {
  const kind = codeRow(code)?.[4] ?? 'cloudy';
  return kind === 'storm' ? 'storm' : `${kind}-${isDay ? 'day' : 'night'}`;
}

/** Опади (дощ, сніг, гроза), а не просто хмари чи туман. */
const isWet = (code) => ['rain', 'snow', 'storm'].includes(codeRow(code)?.[4]);

// ------------------------------------------------------------ форматування

/** «−3°», «+2°», «0°» (справжній мінус, без «−0°»). */
export function fmtTemp(t) {
  const n = Math.round(t);
  if (n === 0) return '0°';
  return `${n > 0 ? '+' : '−'}${Math.abs(n)}°`;
}

/** Температура без «+», як у великих цифрах прогнозу: «−3°», «2°». */
export const fmtTempPlain = (t) => fmtTemp(t).replace('+', '');

/** «від −5° до −3°», або одне число, якщо вони однакові після округлення. Нерозривні пробіли не дають числу відірватися. */
export function fmtRange(min, max) {
  return Math.round(min) === Math.round(max) ? fmtTemp(min) : `від\u00a0${fmtTemp(min)} до\u00a0${fmtTemp(max)}`;
}

/** «4,2 мм», «0,1 мм», «0 мм». */
export const fmtMm = (mm) => `${(Math.round(mm * 10) / 10).toLocaleString('uk-UA')}\u00a0мм`;

const WEEKDAYS = ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const WEEKDAYS_LONG = ['неділя', 'понеділок', 'вівторок', 'середа', 'четвер', 'пʼятниця', 'субота'];
const weekday = (iso) => new Date(`${iso}T12:00:00Z`).getUTCDay();

/** «Сьогодні», «Пт», «Сб»… */
export const dayLabel = (iso, todayIso) => (iso === todayIso ? 'Сьогодні' : WEEKDAYS[weekday(iso)]);
/** «сьогодні», «завтра», «субота»… */
export const dayLong = (iso, todayIso) => (iso === todayIso ? 'сьогодні' : iso === L.addDays(todayIso, 1) ? 'завтра' : WEEKDAYS_LONG[weekday(iso)]);

const DIRS = [
  ['Пн', 'північний'], ['Пн-Сх', 'північно-східний'], ['Сх', 'східний'], ['Пд-Сх', 'південно-східний'],
  ['Пд', 'південний'], ['Пд-Зх', 'південно-західний'], ['Зх', 'західний'], ['Пн-Зх', 'північно-західний'],
];
/** Звідки дме вітер: 288° → {short: 'Зх', long: 'західний'}. */
export function windDir(deg) {
  const [short, long] = DIRS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
  return { short, long };
}

/** гПа (на рівні моря) → мм рт. ст., як звикли в Україні. */
export const mmHg = (hpa) => Math.round(hpa * 0.750062);
export const pressureNote = (mm) => (mm < 750 ? 'Знижений' : mm > 770 ? 'Підвищений' : 'Нормальний');

export function uvLevel(uv) {
  const n = Math.round(uv);
  if (n <= 2) return { text: 'Низький', note: 'Захист від сонця не потрібен' };
  if (n <= 5) return { text: 'Помірний', note: 'Опівдні краще в тіні' };
  if (n <= 7) return { text: 'Високий', note: 'Потрібен крем від засмаги' };
  if (n <= 10) return { text: 'Дуже високий', note: 'Уникайте сонця опівдні' };
  return { text: 'Екстремальний', note: 'Краще не виходити на сонце' };
}

/** Видимість у метрах → {value: '10 км', note}. Open-Meteo обмежує її ~24 км. */
export function visibilityInfo(m) {
  const km = m / 1000;
  const [value, unit] = km >= 20 ? ['20+', 'км'] : km >= 1 ? [String(Math.round(km)), 'км'] : [String(Math.round(m / 10) * 10), 'м'];
  const note = km >= 10 ? 'Добра видимість' : km >= 4 ? 'Легкий серпанок' : km >= 1 ? 'Погана видимість' : 'Туман';
  return { value, unit, note };
}

export function feelsNote(temp, feels) {
  if (feels <= temp - 2) return 'Через вітер здається холодніше';
  if (feels >= temp + 2) return 'Через вологість здається тепліше';
  return 'Майже як насправді';
}

// ------------------------------------------------------------ розрахунки для екрана

/** Поточна погода в збереженій копії ще свіжа (до 3 годин), тож її можна показувати як «зараз». */
export const isFresh = (forecast, nowMs) => Boolean(forecast?.current) && nowMs - forecast.asOf < 3 * HOUR;

/** Години прогнозу, починаючи з поточної. Поточну годину беремо зі свіжої поточної погоди: тоді верх екрана,
 *  «Зараз» у стрічці й речення над нею не суперечать одне одному (Open-Meteo рахує їх окремо). */
export function upcomingHours(forecast, nowMs, count = 24) {
  const hours = (forecast?.hours ?? []).filter((x) => x.at + HOUR > nowMs).slice(0, count);
  const c = forecast?.current;
  if (hours[0]?.at <= nowMs && isFresh(forecast, nowMs) && c.code != null && c.temp != null) {
    hours[0] = { ...hours[0], code: c.code, temp: c.temp, day: c.day ?? hours[0].day };
  }
  return hours;
}

/** Години на добу вперед разом зі сходом і заходом сонця, як у погодинному прогнозі на телефоні. */
export function hourlyItems(forecast, nowMs, count = 24) {
  const hours = upcomingHours(forecast, nowMs, count);
  if (!hours.length) return [];
  const until = hours.at(-1).at + HOUR;
  const sun = (forecast.days ?? []).flatMap((d) => [['sunrise', d.sunrise], ['sunset', d.sunset]])
    .filter(([, at]) => at != null && at > nowMs && at < until)
    .map(([kind, at]) => ({ kind, at }));
  return [...hours.map((h) => ({ kind: 'hour', ...h })), ...sun].sort((a, b) => a.at - b.at || (a.kind === 'hour' ? -1 : 1));
}

/** Речення над погодинним прогнозом: коли почнуться або скінчаться опади, пориви вітру. */
export function hourlySummary(forecast, nowMs) {
  const hours = upcomingHours(forecast, nowMs, 24);
  if (!hours.length) return '';
  const parts = [];
  if (isWet(hours[0].code)) {
    const end = hours.find((h) => !isWet(h.code));
    const what = describeWeather(hours[0].code).text;
    parts.push(end ? `${what} до ${L.kyivHM(end.at)}.` : `${what} протягом доби.`);
  } else {
    const start = hours.find((h) => isWet(h.code));
    parts.push(start ? `${describeWeather(start.code).text} близько ${L.kyivHM(start.at)}.` : 'Найближчу добу без опадів.');
  }
  const today = forecast.days?.find((d) => d.date === L.kyivDate(nowMs));
  const gusts = Math.max(forecast.current?.gusts ?? 0, today?.gusts ?? 0);
  if (gusts >= 10) parts.push(`Пориви вітру до ${Math.round(gusts)}\u00a0м/с.`);
  return parts.join(' ');
}

/** Межі температур для смужок прогнозу на 10 днів. */
export function tempScale(days) {
  const lo = Math.min(...days.map((d) => d.min)), hi = Math.max(...days.map((d) => d.max));
  return { lo, hi: hi - lo < 1 ? lo + 1 : hi };
}

// Колір температури: розбіжна шкала навколо 0 °C — холод синім, тепло червоно-помаранчевим, нуль нейтрально-сірим.
// Кольори світлі, бо смужки лежать на темнуватій напівпрозорій доріжці.
const COLD = [125, 182, 255], ZERO = [226, 230, 236], WARM = [255, 128, 92];
export function tempColor(t) {
  const k = Math.max(-1, Math.min(1, t / 25));
  const to = k < 0 ? COLD : WARM, a = Math.abs(k);
  return `rgb(${ZERO.map((v, i) => Math.round(v + (to[i] - v) * a)).join(' ')})`;
}

/** Де зараз сонце між сходом і заходом: 0…1, або null вночі. */
export function sunProgress(nowMs, sunrise, sunset) {
  if (sunrise == null || sunset == null || nowMs < sunrise || nowMs > sunset) return null;
  return (nowMs - sunrise) / (sunset - sunrise);
}

/** Чи припадає на цю годину відключення (хоч частково). */
export const hourOut = (at, outages) => outages.some(([s, e]) => s < at + HOUR && e > at);

/**
 * Температура під час поточного або наступного відключення, якщо прогноз його охоплює.
 * outages — [[початок, кінець], ...] з L.mergedOutages.
 */
export function outageWeather(forecast, outages, nowMs) {
  const next = outages.find(([, e]) => e > nowMs);
  if (!next) return null;
  const [s, e] = next;
  const temps = (forecast?.hours ?? []).filter((x) => x.at < e && x.at + HOUR > Math.max(s, nowMs)).map((x) => x.temp);
  if (!temps.length) return null;
  return { start: s, end: e, now: s <= nowMs, min: Math.min(...temps), max: Math.max(...temps) };
}
