// Погода в Хмельницькому від Open-Meteo (https://open-meteo.com, дані CC BY 4.0): безкоштовно, без ключа,
// і сайт дозволяє запити з інших доменів, тож телефон питає його напряму. Передаються лише координати міста.
import * as L from './logic.js?v=8';

export const WEATHER_PLACE = 'Хмельницький';
export const WEATHER_URL = 'https://api.open-meteo.com/v1/forecast?latitude=49.4229&longitude=26.9871'
  + '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,is_day'
  + '&hourly=temperature_2m,weather_code,precipitation_probability,is_day'
  + '&daily=temperature_2m_max,temperature_2m_min,weather_code'
  + '&timezone=Europe%2FKyiv&forecast_days=3&wind_speed_unit=ms';

const HOUR = 3_600_000;

// Коди погоди WMO: [коди, опис, значок вдень, значок уночі]
const CODES = [
  [[0], 'Ясно', '☀️', '🌙'],
  [[1], 'Переважно ясно', '🌤️', '🌙'],
  [[2], 'Мінлива хмарність', '⛅', '☁️'],
  [[3], 'Хмарно', '☁️'],
  [[45, 48], 'Туман', '🌫️'],
  [[51, 53, 55], 'Мряка', '🌦️', '🌧️'],
  [[56, 57], 'Крижана мряка', '🌧️'],
  [[61], 'Невеликий дощ', '🌧️'],
  [[63], 'Дощ', '🌧️'],
  [[65], 'Сильний дощ', '🌧️'],
  [[66, 67], 'Крижаний дощ', '🌧️'],
  [[71], 'Невеликий сніг', '🌨️'],
  [[73], 'Сніг', '🌨️'],
  [[75], 'Сильний сніг', '🌨️'],
  [[77], 'Снігова крупа', '🌨️'],
  [[80, 81], 'Злива', '🌦️', '🌧️'],
  [[82], 'Сильна злива', '🌧️'],
  [[85], 'Снігопад', '🌨️'],
  [[86], 'Сильний снігопад', '🌨️'],
  [[95], 'Гроза', '⛈️'],
  [[96, 99], 'Гроза з градом', '⛈️'],
];

/** Опис і значок для коду погоди. */
export function describeWeather(code, isDay = true) {
  const row = CODES.find(([codes]) => codes.includes(code));
  if (!row) return { text: '', icon: '🌡️' };
  const [, text, day, night = day] = row;
  return { text, icon: isDay ? day : night };
}

/** «−3°», «+2°», «0°» (справжній мінус, без «−0°»). */
export function fmtTemp(t) {
  const n = Math.round(t);
  if (n === 0) return '0°';
  return `${n > 0 ? '+' : '−'}${Math.abs(n)}°`;
}

/** «від −5° до −3°», або одне число, якщо вони однакові після округлення. Нерозривні пробіли не дають числу відірватися. */
export function fmtRange(min, max) {
  return Math.round(min) === Math.round(max) ? fmtTemp(min) : `від\u00a0${fmtTemp(min)} до\u00a0${fmtTemp(max)}`;
}

/** '2026-12-09T23:00' (київський час) → мітка часу. */
const localMs = (s) => L.kyivTime(s.slice(0, 10), Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Відповідь Open-Meteo → компактний прогноз для збереження в браузері. Кидає помилку, якщо відповідь не та. */
export function parseForecast(json, asOf) {
  const c = json?.current, h = json?.hourly, d = json?.daily;
  if (!c || num(c.temperature_2m) == null || !Array.isArray(h?.time) || !Array.isArray(d?.time)) {
    throw new Error('незрозуміла відповідь сервісу погоди');
  }
  const hours = h.time.map((time, i) => ({
    at: localMs(time),
    temp: num(h.temperature_2m?.[i]),
    code: num(h.weather_code?.[i]),
    rain: num(h.precipitation_probability?.[i]),
    day: h.is_day?.[i] !== 0,
  })).filter((x) => x.temp != null);
  const days = d.time.map((date, i) => ({
    date,
    min: num(d.temperature_2m_min?.[i]),
    max: num(d.temperature_2m_max?.[i]),
    code: num(d.weather_code?.[i]),
  })).filter((x) => x.min != null && x.max != null);
  return {
    asOf,
    current: {
      temp: c.temperature_2m,
      feels: num(c.apparent_temperature),
      code: num(c.weather_code),
      wind: num(c.wind_speed_10m),
      day: c.is_day !== 0,
    },
    hours,
    days,
  };
}

/** Години прогнозу, починаючи з поточної. */
export const upcomingHours = (forecast, nowMs, count = 24) =>
  (forecast?.hours ?? []).filter((x) => x.at + HOUR > nowMs).slice(0, count);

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
