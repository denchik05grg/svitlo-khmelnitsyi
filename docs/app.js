import { LIVE_RELAY, SERVER_URL, TELEGRAM_BOT } from './config.js?v=15';
import * as L from './logic.js?v=15';
import { NewsFeed, NEWS_HOURS } from './news.js?v=15';
import { parseSchedule } from './parser.js?v=15';
import * as Push from './push.js?v=15';
import { NEWS_GROUPS, SOURCES, telegramName } from './sources.js?v=15';
import { LANG_NAMES, Translator } from './translate.js?v=15';
import * as W from './weather.js?v=15';
import { createTransport } from './transport.js?v=15';
import { setupPowerMap } from './power-map.js?v=15';

const SOURCE_URL = 'https://hoe.com.ua/page/pogodinni-vidkljuchennja';
const SAVED_URL = 'data/schedule.json';
const REFRESH_MS = 5 * 60_000; // як часто звіряти графік, поки застосунок відкритий
const RETRY_MS = 2 * 60_000;   // коли пробувати ще раз, якщо звірити не вдалося
const TICK_MS = 15_000;        // як часто оновлювати відлік і перевіряти сповіщення
const WEATHER_MS = 30 * 60_000;      // як часто оновлювати погоду
const WEATHER_RETRY_MS = 5 * 60_000; // коли пробувати ще раз, якщо погода не завантажилася
const LEAD_OPTIONS = [15, 30, 60, 0];
const VIEWS = ['power', 'news', 'weather', 'transport', 'settings'];
const NEWS_PAGE = 60;
const GROUP_NAMES = Object.fromEntries(NEWS_GROUPS);

// ------------------------------------------------------------ збереження в браузері
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* приватний режим, переповнення тощо */ }
  },
};

const state = {
  view: 'power',
  data: L.mergeSources([store.get('gpv.data', null)], L.kyivDate(Date.now())), // {days, asOf} або null
  check: 'running', // звірка з hoe.com.ua: running | ok | failed
  loading: false,
  nextLoad: 0,
  tab: 'today',
  editing: false,
  subqueues: store.get('gpv.subqueues', []).filter((sq) => L.SUBQUEUES.includes(sq)),
  active: store.get('gpv.active', null),
  leadMin: store.get('gpv.leadMin', 30),
  notifyOn: store.get('gpv.notifyOn', false),
  notifyChanges: store.get('gpv.notifyChanges', true),
  notifyRecap: store.get('gpv.notifyRecap', true),
  history: store.get('gpv.history', null), // зміни графіка з сервера [{at, date, kind, queues, text?}]; null — ще не завантажено
  historyAll: false,  // показувати зміни всіх підчерг, а не лише своїх
  historyMore: false,
  digestPeriod: store.get('gpv.digestPeriod', '3h'),
  recap: store.get('gpv.recap', null), // підсумок дня {date, at, sections, count}
  recapHidden: store.get('gpv.recapHidden', ''),
  installPrompt: null,
  push: { status: 'unknown', sub: null, error: '' }, // unknown (ще не перевірено) | off | on | busy | error
  newsGroup: store.get('gpv.newsGroup', 'all'),
  newsLimit: NEWS_PAGE,
  sourcesOn: store.get('gpv.sources', {}),
  ownChannels: store.get('gpv.ownChannels', []),
  translate: store.get('gpv.translate', true),
  nudgeHidden: store.get('gpv.nudgeHidden', false),
  muted: store.get('gpv.muted', false),
};

// Посилання виду ?q=3.1 або ?q=2.2,3.1 одразу обирає підчерги (зручно, щоб поділитися)
const fromUrl = (new URLSearchParams(location.search).get('q') ?? '').split(',').filter((sq) => L.SUBQUEUES.includes(sq));
if (fromUrl.length) {
  state.subqueues = L.SUBQUEUES.filter((sq) => fromUrl.includes(sq));
  store.set('gpv.subqueues', state.subqueues);
  history.replaceState(null, '', location.pathname + location.hash);
}

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () => navigator.standalone === true
  || ['standalone', 'minimal-ui', 'fullscreen'].some((mode) => matchMedia(`(display-mode: ${mode})`).matches);
const notifSupported = 'Notification' in window;
const canNotify = () => !state.muted && notifSupported && Notification.permission === 'granted'
  && !(Push.pushSupported() && ['unknown', 'busy'].includes(state.push.status));
const pushActive = () => state.push.status === 'on';
const hasQueues = (day) => Object.keys(day?.queues ?? {}).length > 0;
const prefs = () => ({
  subqueues: state.subqueues, leadMin: state.leadMin, notifyOn: state.notifyOn, notifyChanges: state.notifyChanges, notifyRecap: state.notifyRecap,
});
const serverUrl = (path) => `${SERVER_URL.replace(/\/$/, '')}${path}`;

// Перемальовує блок лише тоді, коли він змінився, щоб не збивати фокус і читання з екрана
const painted = new Map();
function put(sel, html) {
  if (painted.get(sel) === html) return;
  painted.set(sel, html);
  $(sel).innerHTML = html;
}

/** «11:00–18:00», а для інтервалу, що закінчується опівночі, «22:00–24:00». */
function spanText(s, e) {
  const end = L.kyivHM(e);
  return `${L.kyivHM(s)}–${end === '00:00' && L.kyivDate(e) !== L.kyivDate(s) ? '24:00' : end}`;
}

// ------------------------------------------------------------ шкали доби
/** Ділить добу на відрізки [початок, кінець, чи немає світла]. */
function segments(intervals) {
  const result = [];
  let pos = 0;
  for (const [s, e] of intervals) {
    const end = Math.min(1440, e);
    if (s > pos) result.push([pos, s, false]);
    if (end > s) result.push([s, end, true]);
    pos = Math.max(pos, end);
  }
  if (pos < 1440) result.push([pos, 1440, false]);
  return result;
}

const barLabel = (intervals) => (intervals.length ? `Без світла: ${intervals.map(L.fmtInterval).join(', ')}` : 'Відключень немає');
const pct = (min) => `${(min / 14.4).toFixed(3)}%`;

function timeline(intervals, nowMin, slim = false) {
  const outs = intervals.map(([s, e]) => {
    const end = Math.min(1440, e);
    return `<i style="left:${pct(s)};width:${pct(end - s)}" title="${L.fmtInterval([s, end])} без світла"></i>`;
  }).join('');
  const now = nowMin == null ? '' : `<span class="tl-now" style="left:${pct(nowMin)}">${slim ? '' : `<em>${L.fmtMin(nowMin)}</em>`}</span>`;
  return `<div class="tl${slim ? ' slim' : ''}" role="img" aria-label="${esc(barLabel(intervals))}"><div class="tl-track">${outs}</div>${now}</div>`;
}

const TICKS = `<div class="ticks" aria-hidden="true">${[0, 6, 12, 18, 24].map((h) => `<span style="left:${h / 0.24}%">${h}</span>`).join('')}</div>`;
const LEGEND = '<div class="legend"><span><i></i>світло є</span><span><i class="out"></i>без світла</span></div>';

/** Циферблат на 24 години: північ угорі, полудень унизу. */
function dial(intervals, nowMin) {
  const C = 180, R = 134;
  const point = (min, r) => {
    const a = (min / 1440) * 2 * Math.PI - Math.PI / 2;
    return [C + r * Math.cos(a), C + r * Math.sin(a)].map((v) => v.toFixed(2));
  };
  const parts = segments(intervals);
  const arc = ([s, e, out]) => {
    if (parts.length === 1) return `<circle class="${out ? 'out' : 'lit'}" cx="${C}" cy="${C}" r="${R}"/>`;
    const a = s + 3, b = e - 3; // невеликий проміжок між відрізками
    if (b <= a) return '';
    return `<path class="${out ? 'out' : 'lit'}" d="M${point(a, R)} A${R} ${R} 0 ${b - a > 720 ? 1 : 0} 1 ${point(b, R)}"/>`;
  };
  const ticks = Array.from({ length: 24 }, (_, h) => {
    const major = h % 6 === 0;
    const [x1, y1] = point(h * 60, major ? 152 : 154), [x2, y2] = point(h * 60, 160);
    return `<line class="${major ? 'major' : ''}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
  }).join('');
  const labels = [0, 6, 12, 18].map((h) => {
    const [x, y] = point(h * 60, 172);
    return `<text x="${x}" y="${y}">${h}</text>`;
  }).join('');
  const [mx, my] = point(nowMin, R);
  return `<svg viewBox="0 0 360 360" role="img" aria-label="${esc(barLabel(intervals))}">
    <defs><filter id="glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="7" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>
    <circle class="track" cx="${C}" cy="${C}" r="${R}"/>
    <g class="ticks-g">${ticks}</g>${labels}
    <g class="outs">${parts.filter((p) => p[2]).map(arc).join('')}</g>
    <g class="lits">${parts.filter((p) => !p[2]).map(arc).join('')}</g>
    <circle class="halo" cx="${mx}" cy="${my}" r="15"/><circle class="marker" cx="${mx}" cy="${my}" r="11"/></svg>`;
}

// ------------------------------------------------------------ вибір підчерги
const chipsHtml = (list = L.SUBQUEUES, label = 'Підчерги') => `<div class="chips" role="group" aria-label="${label}">${list.map((sq) =>
  `<button type="button" class="chip" data-sq="${sq}" aria-pressed="${state.subqueues.includes(sq)}">${sq}</button>`).join('')}</div>`;

function renderPickers() {
  const showHero = !state.subqueues.length || state.editing;
  const find = addressOn ? '<a href="#address">Знайдіть за адресою</a>' : `<a href="${ADDRESS_SITE}" target="_blank" rel="noopener">Знайдіть за адресою</a>`;
  $('#hero-picker').hidden = !showHero;
  put('#hero-picker', !showHero ? '' : `<div class="hero-picker-head"><h1>${state.subqueues.length ? 'Мої підчерги' : 'Оберіть свою підчергу'}</h1>
    ${state.subqueues.length ? '<button type="button" class="pill-btn strong" data-action="done">Готово</button>' : ''}</div>${chipsHtml()}
    <p class="hero-hint">Не знаєте свою? ${find}</p>`);
  put('#settings-picker', chipsHtml());
}

/** Зберігає обрані підчерги й оновлює все, що від них залежить: екран, сповіщення, підписку на сервері. */
function saveSubqueues(list, active = state.active) {
  state.subqueues = L.SUBQUEUES.filter((sq) => list.includes(sq));
  state.active = active;
  store.set('gpv.subqueues', state.subqueues);
  store.set('gpv.active', state.active);
  resetChangeBaseline();
  render();
  checkReminders(Date.now());
  syncPush();
}

// ------------------------------------------------------------ пошук підчерги за адресою
// Ті самі кроки, що у формі на hoe.com.ua: населений пункт → вулиця → будинок. Застосунок не може питати сайт напряму
// (немає CORS), тому запити йдуть через свій сервер (worker/). Без сервера лишається посилання на hoe.com.ua.
const ADDRESS_SITE = 'https://hoe.com.ua/shutdown/queue';
const OPERATOR_BOT = 'https://hoe.com.ua/post/chat-boti-mesendzher.html';
const addressOn = Boolean(SERVER_URL);
const MAX_OPTIONS = 12;
const addr = { town: null, street: null, house: '', result: null }; // town і street: {id, name}

class AddressError extends Error {}

async function addressApi(path) {
  let res;
  try {
    res = await fetch(`${SERVER_URL.replace(/\/$/, '')}/address/${path}`, { signal: AbortSignal.timeout?.(20_000) });
  } catch {
    throw new AddressError('немає звʼязку із сервером');
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || body == null) throw Object.assign(new AddressError(body?.error || `сервер відповів помилкою ${res.status}`), { status: res.status });
  return body;
}

const addrField = (name) => $(`#address [data-field="${name}"]`);

/** «м. Хмельницький (Хмельницька громада)» → назва жирним, громада дрібно. */
function placeHtml(name) {
  const m = /^(.*?)\s*\(([^()]*)\)$/.exec(name);
  return m ? `${esc(m[1])} <small>${esc(m[2])}</small>` : esc(name);
}

function addressStatus(html = '', error = false) {
  const el = $('#addr-status');
  el.classList.toggle('warn', error);
  el.innerHTML = html;
}

const addressFailed = (err) => addressStatus(`Не вдалося: ${esc(err instanceof AddressError ? err.message : 'немає звʼязку із сервером')}.
  Спробуйте ще раз або <a href="${ADDRESS_SITE}" target="_blank" rel="noopener">знайдіть на hoe.com.ua</a>.`, true);

/** Показує крок, на якому зараз користувач: що вже обрано, яке поле заповнювати далі. */
function syncAddress() {
  for (const name of ['town', 'street']) {
    const box = addrField(name), item = addr[name];
    box.querySelector('.addr-chosen').hidden = !item;
    box.querySelector('.addr-chosen b').innerHTML = item ? placeHtml(item.name) : '';
    box.querySelector('input').hidden = Boolean(item);
    if (item) box.querySelector('.addr-options').innerHTML = '';
  }
  addrField('street').hidden = !addr.town;
  addrField('house').hidden = !addr.street;
  renderAddressResult();
}

/** Поле з підказками: населений пункт або вулиця. Шукаємо, коли людина на мить перестала друкувати. */
function addressSearch(name, path) {
  const box = addrField(name), input = box.querySelector('input'), options = box.querySelector('.addr-options');
  let timer, seq = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim(), my = ++seq;
    if (q.length < 2) {
      options.innerHTML = '';
      addressStatus();
      return;
    }
    timer = setTimeout(async () => {
      const town = addr.town;
      const stale = () => my !== seq || addr.town !== town; // уже надруковано інше або обрано інший населений пункт
      addressStatus('Шукаю…');
      try {
        const list = await addressApi(path(q));
        if (stale()) return;
        options.innerHTML = list.slice(0, MAX_OPTIONS).map((x) =>
          `<button type="button" class="addr-option" data-addr-pick="${name}" data-id="${x.id}" data-name="${esc(x.name)}">${placeHtml(x.name)}</button>`).join('');
        addressStatus(!list.length ? `Нічого не знайдено. Спробуйте частину назви, напр. «${name === 'town' ? 'Хмельн' : 'Проскур'}».`
          : list.length > MAX_OPTIONS ? 'Є й інші варіанти: допишіть назву.' : '');
      } catch (err) {
        if (stale()) return;
        options.innerHTML = '';
        if (err.status === 400) addressStatus(); // напр. «м. Х»: після «м.» лишилася одна літера
        else addressFailed(err);
      }
    }, 350);
  });
  // Enter на клавіатурі обирає перший варіант
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    options.querySelector('button')?.click();
  });
}

async function loadHouses() {
  const select = $('#addr-house'), street = addr.street;
  select.innerHTML = '<option value="">Завантажую…</option>';
  select.disabled = true;
  try {
    const houses = await addressApi(`houses?street=${street.id}`);
    if (addr.street !== street) return; // поки чекали, обрали іншу вулицю
    select.innerHTML = `<option value="">${houses.length ? 'Оберіть номер' : 'Будинків не знайдено'}</option>`
      + houses.map((h) => `<option>${esc(h)}</option>`).join('');
    select.disabled = !houses.length;
    addressStatus(houses.length ? '' : `Для цієї вулиці на hoe.com.ua немає списку будинків. Спробуйте
      <a href="${ADDRESS_SITE}" target="_blank" rel="noopener">на сайті</a> або зверніться до Хмельницькобленерго.`);
  } catch (err) {
    if (addr.street !== street) return;
    select.innerHTML = '<option value="">Не завантажилося</option>';
    addressFailed(err);
  }
}

async function loadQueues(house) {
  const street = addr.street;
  addr.house = house;
  addr.result = null;
  renderAddressResult();
  if (!house) return addressStatus();
  addressStatus('Шукаю підчергу…');
  try {
    const result = await addressApi(`queues?street=${street.id}&house=${encodeURIComponent(house)}`);
    if (addr.street !== street || addr.house !== house) return;
    addr.result = result;
    addressStatus();
  } catch (err) {
    if (addr.street !== street || addr.house !== house) return;
    addressFailed(err);
  }
  renderAddressResult();
}

function renderAddressResult() {
  if (!addressOn) return;
  const r = addr.result;
  const where = r && `${addr.street.name}, ${addr.house}`;
  const toSchedule = '<a class="btn small" href="#power">Показати графік</a>';
  let html = '';
  if (r && !r.subqueues.length) {
    html = `<div class="addr-result"><p><b>Сайт не знайшов підчерги для цієї адреси.</b></p>
      ${r.text ? `<p class="muted small">Відповідь hoe.com.ua: «${esc(r.text)}»</p>` : ''}
      <p class="small">Перевірте <a href="${ADDRESS_SITE}" target="_blank" rel="noopener">на hoe.com.ua</a> або зверніться до Хмельницькобленерго.</p></div>`;
  } else if (r?.subqueues.length === 1) {
    const [sq] = r.subqueues;
    const mine = state.subqueues.includes(sq);
    const buttons = mine
      ? `<p class="ok-dot">Підчергу ${sq} обрано</p>${toSchedule}`
      : state.subqueues.length
        ? `<button type="button" class="btn primary-solid" data-addr-set="${sq}">Обрати лише ${sq}</button>
           <button type="button" class="btn ghost" data-addr-add="${sq}">Додати до моїх</button>`
        : `<button type="button" class="btn primary" data-addr-set="${sq}">Обрати підчергу ${sq}</button>`;
    html = `<div class="addr-result"><p class="small muted">${esc(where)}</p><p class="addr-answer">Підчерга <b>${sq}</b></p>
      <div class="row-btns">${buttons}</div></div>`;
  } else if (r) {
    const anyMine = r.subqueues.some((sq) => state.subqueues.includes(sq));
    html = `<div class="addr-result"><p class="small muted">${esc(where)}</p>
      <p class="addr-answer">Підчерги <b>${r.subqueues.join(', ')}</b></p>
      <p class="small">Будинок має кілька приєднань до мережі, тому належить до кількох підчерг. Натисніть свою (можна кілька).
        Яка саме у вашій квартирі, підкаже <a href="${OPERATOR_BOT}" target="_blank" rel="noopener">чат-бот Хмельницькобленерго</a>.</p>
      ${chipsHtml(r.subqueues, 'Підчерги цієї адреси')}${anyMine ? `<div class="row-btns">${toSchedule}</div>` : ''}</div>`;
  }
  put('#addr-result', html);
}

if (addressOn) {
  $('#address').hidden = false;
  $('#addr-fallback').hidden = true;
  addressSearch('town', (q) => `settlements?q=${encodeURIComponent(q)}`);
  addressSearch('street', (q) => `streets?settlement=${addr.town.id}&q=${encodeURIComponent(q)}`);
  $('#addr-house').addEventListener('change', (e) => loadQueues(e.target.value));

  $('#address').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.addrPick) {
      const item = { id: Number(b.dataset.id), name: b.dataset.name };
      if (b.dataset.addrPick === 'town') {
        Object.assign(addr, { town: item, street: null, house: '', result: null });
        $('#addr-street').value = '';
        addrField('street').querySelector('.addr-options').innerHTML = ''; // вулиці попереднього населеного пункту
        syncAddress();
        $('#addr-street').focus();
      } else {
        Object.assign(addr, { street: item, house: '', result: null });
        syncAddress();
        loadHouses();
      }
      addressStatus();
    } else if (b.dataset.addrChange) {
      const name = b.dataset.addrChange;
      Object.assign(addr, name === 'town' ? { town: null, street: null } : { street: null }, { house: '', result: null });
      syncAddress();
      addressStatus();
      const input = $(`#addr-${name}`);
      input.focus();
      input.dispatchEvent(new Event('input')); // знову показати варіанти для вже введеного тексту
    } else if (b.dataset.addrSet || b.dataset.addrAdd) {
      const sq = b.dataset.addrSet || b.dataset.addrAdd;
      saveSubqueues(b.dataset.addrSet ? [sq] : [...state.subqueues, sq], sq);
      toast(`Підчергу ${sq} обрано`);
    }
  });
}

// ------------------------------------------------------------ верх екрана «Світло»
function renderStage(nowMs) {
  const sqs = state.subqueues;
  if (!sqs.includes(state.active)) state.active = sqs[0] ?? null;
  const sq = state.active;
  const edit = `<button type="button" class="pill-btn ghost" data-action="edit" aria-expanded="${state.editing}">${state.editing ? 'Сховати' : 'Змінити'}</button>`;
  put('#mine', !sq ? '' : (sqs.length === 1
    ? `<span class="pill-label">Підчерга <b>${sq}</b></span>`
    : sqs.map((x) => `<button type="button" class="pill-btn" data-active="${x}" aria-pressed="${x === sq}" aria-label="Підчерга ${x}">${x}</button>`).join('')) + edit);

  let mode = 'none', html = '', spoken = '';
  if (!sq) {
    html = '';
  } else if (!state.data) {
    html = state.loading
      ? message('Завантажую графік…', '')
      : message('Графік не завантажився', 'Перевірте інтернет і натисніть кнопку оновлення вгорі.');
  } else {
    const st = L.statusAt(state.data, sq, nowMs);
    const todayIso = L.kyivDate(nowMs);
    const { known, intervals } = L.dayIntervals(state.data, todayIso, sq);
    if (st.kind === 'unknown') {
      spoken = hasQueues(L.getDay(state.data, todayIso)) ? `Немає даних про підчергу ${sq}` : 'Немає даних на сьогодні';
      html = message(spoken, state.loading ? 'Звіряю графік…' : 'Перевірте графік на hoe.com.ua або оновіть його пізніше.');
    } else if (st.kind === 'text') {
      html = message('Сьогодні без графіка підчерг', st.text);
    } else if (!known) {
      // До завершення вчорашнього інтервалу відключення відоме, решта доби — ні.
      mode = 'off';
      spoken = `За графіком світла немає до ${L.kyivHM(st.until)}`;
      html = message(spoken, `Залишилося ${L.fmtDuration(Math.ceil((st.until - nowMs) / 60_000))}. Далі даних немає.`);
    } else {
      mode = st.kind;
      const target = st.kind === 'off' ? st.until : st.next;
      const title = st.kind === 'off' ? 'Світла немає' : 'Світло є';
      const action = st.kind === 'off' ? 'увімкнуть' : 'вимкнуть';
      let count = '', sub = 'більше відключень у графіку немає';
      if (target) {
        const left = Math.max(1, Math.ceil((target - nowMs) / 60_000));
        count = `<div class="dial-sub">${action} через</div><div class="dial-count">${L.durationParts(left).map(([n, unit]) => `<b>${n}</b><span>${unit}</span>`).join('')}</div>`;
        sub = L.when(target, nowMs);
      }
      const outages = L.mergedOutages(state.data, sq);
      const after = outages.find(([s]) => s > (st.kind === 'off' ? st.until : nowMs));
      const total = L.totalMinutes(intervals);
      const afterDay = after && L.dayWord(L.kyivDate(after[0]), nowMs);
      const stats = `<div class="hero-stats">
        <div><span>${st.kind === 'off' ? 'Потім без світла' : 'Далі без світла'}</span><b>${after
          ? `${afterDay === 'сьогодні' ? '' : `<span class="nw">${afterDay}</span> `}<span class="nw">${spanText(after[0], after[1])}</span>` : 'не заплановано'}</b></div>
        <div><span>Сьогодні без світла</span><b>${total ? L.fmtDuration(total) : 'жодного разу'}</b></div></div>`;
      html = `<div class="dial">${dial(intervals, L.kyivMinutes(nowMs))}<div class="dial-text">
        <div class="state-pill"><i></i>${title}</div>${count}<div class="dial-sub strong">${sub}</div></div></div>${stats}`;
      spoken = `Підчерга ${sq}. ${title}. ${target ? `${action} ${sub}` : sub}.`;
    }
  }
  put('#dial', html);
  put('#live', spoken);
  const stage = $('#stage');
  if (stage.dataset.state !== mode) stage.dataset.state = mode;
}

const message = (title, text) => `<div class="stage-message"><h1>${esc(title)}</h1>${text ? `<p>${esc(text)}</p>` : ''}</div>`;

function renderFresh(nowMs) {
  let text = '';
  const saved = state.data && `${L.dayWord(L.kyivDate(state.data.asOf), nowMs)} ${L.atTime(L.kyivHM(state.data.asOf))}`;
  if (!state.active) text = '';
  else if (state.check === 'running') text = state.data ? 'Звіряю з hoe.com.ua…' : '';
  else if (state.check === 'ok') text = `За графіком. Звірено з hoe.com.ua ${saved}`;
  else if (state.data) text = `${navigator.onLine ? 'Не вдалося звірити з hoe.com.ua.' : 'Немає інтернету.'} Графік збережено ${saved}`;
  put('#fresh', esc(text));
}

function renderNudge() {
  let html = '';
  if (!state.muted && !state.nudgeHidden && state.subqueues.length) {
    const close = '<button type="button" class="nudge-close" data-action="hide-nudge" aria-label="Сховати">×</button>';
    if (isIOS && !isInstalled()) {
      html = `<div class="nudge"><div><b>Сповіщення на iPhone</b><p>Додайте застосунок на початковий екран: «Поділитися» → «На початковий екран», і відкрийте його з іконки.</p></div>${close}</div>`;
    } else if (notifSupported && (Notification.permission === 'default'
      || (Notification.permission === 'granted' && Push.pushSupported() && state.push.status === 'off'))) {
      html = `<div class="nudge"><div><b>Попереджати про відключення?</b><p>Надішлю сповіщення за ${L.fmtDuration(state.leadMin || 30)} до відключення${Push.pushConfigured ? ', навіть коли застосунок закрито' : ''}.</p>
        <button type="button" class="btn small primary-solid" data-action="enable">Увімкнути</button></div>${close}</div>`;
    }
  }
  put('#nudge', html);
}

// ------------------------------------------------------------ картки «Світло»
function selectedDate(nowMs) {
  const today = L.kyivDate(nowMs);
  return state.tab === 'tomorrow' ? L.addDays(today, 1) : today;
}

const outagesWord = (n) => (n >= 1 && n <= 4 ? 'відключення' : 'відключень');

function slot([s, e], dayIso, nowMs, isToday, isNext, until) {
  const start = L.kyivTime(dayIso, s), end = L.kyivTime(dayIso, e);
  let cls = '', note = '';
  if (isToday && end <= nowMs) { cls = 'past'; note = 'минуло'; }
  else if (isToday && start <= nowMs) { cls = 'current'; note = `зараз · ще ${L.fmtDuration(Math.ceil(((until ?? end) - nowMs) / 60_000))}`; }
  else if (isToday) { cls = isNext ? 'soon' : ''; note = L.fmtIn(start, nowMs); }
  return `<li class="${cls}"><span class="slot-dot" aria-hidden="true"></span><div class="slot-time"><b>${L.fmtInterval([s, e])}</b><small>${L.fmtDuration(e - s)}</small></div>${note ? `<span class="slot-note">${note}</span>` : ''}</li>`;
}

function missingDay(day, iso) {
  if (day?.text) return esc(day.text);
  if (state.loading) return 'Завантажую…';
  return `Немає даних на ${L.fmtDayShort(iso)}.`;
}

const partialSchedule = (intervals) => intervals.length
  ? `${intervals.map(L.fmtInterval).join(', ')} за графіком попереднього дня. Далі немає даних.`
  : 'Немає даних';

function renderDay(nowMs) {
  const today = L.kyivDate(nowMs);
  put('#tabs', [['today', 'Сьогодні'], ['tomorrow', 'Завтра']].map(([id, label]) =>
    `<button type="button" data-tab="${id}" aria-pressed="${state.tab === id}">${label}</button>`).join(''));

  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data, iso);
  const rows = state.subqueues.map((sq) => ({ sq, ...L.dayIntervals(state.data, iso, sq) }));
  if (!hasQueues(day) && !rows.some((row) => row.intervals.length)) {
    put('#day', `<p class="empty">${missingDay(day, iso)}</p>`);
    return;
  }
  if (!state.subqueues.length) {
    put('#day', '<p class="empty">Оберіть підчергу, щоб побачити свої відключення.</p>');
    return;
  }
  const isToday = iso === today;
  const nowMin = isToday ? L.kyivMinutes(nowMs) : null;
  const legend = rows.some((row) => row.known) ? LEGEND : '';
  const note = !hasQueues(day) && day?.text ? `<p class="empty">${esc(day.text)}</p>` : '';
  put('#day', note + rows.map(({ sq, known, intervals }) => {
    if (!known) return `<div class="queue"><div class="queue-head"><strong>Підчерга ${sq}</strong><span>${partialSchedule(intervals)}</span></div></div>`;
    const summary = intervals.length
      ? `${intervals.length} ${outagesWord(intervals.length)} · ${L.fmtDuration(L.totalMinutes(intervals))}` : 'Відключень немає';
    const next = intervals.findIndex(([s]) => L.kyivTime(iso, s) > nowMs);
    const until = isToday && intervals.at(-1)?.[1] === 1440 ? L.statusAt(state.data, sq, nowMs).until : null;
    const list = intervals.length
      ? `<ul class="slots">${intervals.map((i, n) => slot(i, iso, nowMs, isToday, n === next, until)).join('')}</ul>` : '';
    return `<div class="queue"><div class="queue-head"><strong>Підчерга ${sq}</strong><span>${summary}</span></div>${timeline(intervals, nowMin)}${TICKS}${list}</div>`;
  }).join('') + legend);
}

function renderAll(nowMs) {
  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data, iso);
  put('#all-date', esc(L.fmtDay(iso)));
  const queues = L.SUBQUEUES.map((sq) => ({ sq, ...L.dayIntervals(state.data, iso, sq) }));
  if (!hasQueues(day) && !queues.some((row) => row.intervals.length)) {
    put('#all', `<p class="empty">${missingDay(day, iso)}</p>`);
    return;
  }
  const nowMin = iso === L.kyivDate(nowMs) ? L.kyivMinutes(nowMs) : null;
  const rows = queues.filter((row) => hasQueues(day) || row.intervals.length).map(({ sq, known, intervals }) => {
    const times = known ? intervals.map((i) => `<span>${L.fmtInterval(i)}</span>`).join(', ') || 'без відключень' : partialSchedule(intervals);
    return `<div class="all-row${state.subqueues.includes(sq) ? ' mine-row' : ''}"><b>${sq}</b><div>${known ? timeline(intervals, nowMin, true) : ''}
      <small>${times}</small></div></div>`;
  }).join('');
  put('#all', hasQueues(day) ? `<div class="all-row head"><span></span>${TICKS}</div>${rows}${LEGEND}` : rows);
}

// ------------------------------------------------------------ зміни графіка
// Сервер записує кожну зміну графіка (worker/: GET /history), тож видно й те, що змінилося, поки застосунок був закритий.
const HISTORY_SHOWN = 3;
let historyAt = 0;

async function loadHistory() {
  if (!SERVER_URL || Date.now() - historyAt < 60_000) return;
  historyAt = Date.now();
  try {
    const { entries } = await (await request(serverUrl('/history'))).json();
    if (!Array.isArray(entries)) return;
    state.history = entries;
    store.set('gpv.history', entries);
    if (state.view === 'power') renderHistory(Date.now());
  } catch (err) {
    console.warn('Історія змін графіка:', err);
  }
}

const intervalsText = (list) => (list.length ? list.map(L.fmtInterval).join(', ') : 'без відключень');
/** «сьогодні» / «завтра» / «ср 09.12». */
const onDay = (iso, nowMs) => (iso === L.kyivDate(nowMs) || iso === L.addDays(L.kyivDate(nowMs), 1) ? L.dayWord(iso, nowMs) : L.fmtDayShort(iso));

/** Шкала доби «було → стало»: відключення, що лишилися, нові (смуги) і скасовані (контур). */
function diffBar(before, after) {
  const inside = (list, m) => list.some(([s, e]) => s <= m && m < e);
  const points = [...new Set([0, 1440, ...before.flat(), ...after.flat()].map((m) => Math.min(1440, m)))].sort((a, b) => a - b);
  let marks = '';
  for (let i = 0; i < points.length - 1; i++) {
    const [s, e] = [points[i], points[i + 1]];
    const was = inside(before, s), now = inside(after, s);
    if (was || now) marks += `<i${was && now ? '' : ` class="${now ? 'added' : 'removed'}"`} style="left:${pct(s)};width:${pct(e - s)}"></i>`;
  }
  return `<div class="tl slim" aria-hidden="true"><div class="tl-track">${marks}</div></div>`;
}

function historyChange({ before, after, missing }, kind) {
  if (missing) return `<p><s>${esc(intervalsText(before))}</s> → немає даних</p>`;
  if (before == null) return `<p>${kind === 'changed' ? 'Дані з’явилися · ' : ''}${esc(intervalsText(after))}</p>`;
  return `${diffBar(before, after)}<p><s>${esc(intervalsText(before))}</s> → ${esc(intervalsText(after))}</p><small>${esc(L.deltaText(before, after))}</small>`;
}

function historyEntry(e, nowMs) {
  const head = `${e.kind === 'new' ? 'Опубліковано' : 'Змінено'} графік на ${onDay(e.date, nowMs)}`;
  const queues = Object.entries(e.queues ?? {});
  const body = queues.length
    ? queues.map(([sq, change]) => `<div class="hist-q"><b>${sq}</b><div>${historyChange(change, e.kind)}</div></div>`).join('')
    : `<p class="hist-text">${esc(e.text || 'Графік прибрали з сайту.')}</p>`;
  return `<article class="hist"><div class="hist-head"><strong>${esc(head)}</strong><time>${esc(L.ago(e.at, nowMs))}</time></div>${body}</article>`;
}

function renderHistory(nowMs) {
  const card = $('#history-card');
  card.hidden = !SERVER_URL || !Array.isArray(state.history);
  if (card.hidden) return;
  const mineOnly = state.subqueues.length > 0 && !state.historyAll;
  put('#history-scope', state.subqueues.length
    ? [['mine', 'Мої'], ['all', 'Усі']].map(([id, label]) => `<button type="button" data-hist="${id}" aria-pressed="${(id === 'mine') === mineOnly}">${label}</button>`).join('')
    : '');
  const list = mineOnly ? L.historyFor(state.history, state.subqueues) : state.history;
  if (!list.length) {
    put('#history', `<p class="empty">${state.history.length
      ? `Твоїх підчерг за останній тиждень зміни не торкалися.`
      : 'За останній тиждень графік не змінювали. Коли hoe.com.ua його оновить, тут буде видно, що саме змінилося і коли.'}</p>`);
    return;
  }
  const shown = state.historyMore ? list : list.slice(0, HISTORY_SHOWN);
  const legend = shown.some((e) => Object.values(e.queues ?? {}).some((q) => q.before != null && !q.missing))
    ? '<div class="legend"><span><i class="out"></i>без світла</span><span><i class="added"></i>додали</span><span><i class="removed"></i>скасували</span></div>' : '';
  const more = list.length > shown.length
    ? `<button type="button" class="btn more" data-action="history-more">Показати ще ${list.length - shown.length}</button>` : '';
  put('#history', shown.map((e) => historyEntry(e, nowMs)).join('') + legend + more);
}

// ------------------------------------------------------------ погода (вкладка)
// Прогноз і пошук місць ідуть з телефона напряму: Open-Meteo та OpenStreetMap дозволяють запити з інших сайтів.
// Обрані місця й останні прогнози зберігаються, тож вкладка відкривається одразу, зокрема без інтернету.
const MAX_PLACES = 8;
const wx = {
  places: (() => {
    const saved = store.get('gpv.wxPlaces', null);
    const list = Array.isArray(saved) ? saved.filter(W.validPlace) : [];
    return list.length ? list : [W.DEFAULT_PLACE];
  })(),
  active: store.get('gpv.wxActive', W.DEFAULT_PLACE.id),
  forecasts: store.get('gpv.wxForecasts', null) ?? {},
  loading: null, // id місця, прогноз якого зараз завантажується
  failed: {},    // id → останнє завантаження не вдалося
  triedAt: {},   // id → коли пробували востаннє
  picker: false, // відкрито вибір населеного пункту
};
for (const key of ['gpv.forecast', 'gpv.weather']) { // від колишньої картки погоди на вкладці «Світло»
  try { localStorage.removeItem(key); } catch { /* приватний режим */ }
}

const activePlace = () => wx.places.find((p) => p.id === wx.active) ?? wx.places[0];
const inOblast = (place) => place.id === W.DEFAULT_PLACE.id || place.region.includes('Хмельницька обл.');

function savePlaces() {
  for (const id of Object.keys(wx.forecasts)) if (!wx.places.some((p) => p.id === id)) delete wx.forecasts[id];
  store.set('gpv.wxPlaces', wx.places);
  store.set('gpv.wxActive', wx.active);
  store.set('gpv.wxForecasts', wx.forecasts);
}

async function loadForecast(place) {
  wx.loading = place.id;
  wx.triedAt[place.id] = Date.now();
  renderWeatherView(Date.now());
  try {
    const res = await fetch(W.forecastUrl(place), { signal: AbortSignal.timeout?.(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    wx.forecasts[place.id] = W.parseForecast(await res.json(), Date.now(), place.id);
    wx.failed[place.id] = false;
    savePlaces();
  } catch (err) {
    console.warn('Прогноз не завантажився', err);
    wx.failed[place.id] = true;
  }
  wx.loading = null;
  renderWeatherView(Date.now());
}

/** Оновлює прогноз обраного місця, якщо він старший за пів години. Лише поки відкрита вкладка «Погода». */
function maybeLoadWeather(now = Date.now(), force = false) {
  if (state.view !== 'weather' || wx.loading) return;
  const place = activePlace(), f = wx.forecasts[place.id];
  const stale = !f || now - f.asOf > WEATHER_MS;
  const waited = now - (wx.triedAt[place.id] ?? 0) > (f ? WEATHER_RETRY_MS : 30_000);
  if (force || (stale && waited)) loadForecast(place);
}

function selectPlace(place) {
  if (!wx.places.some((p) => p.id === place.id)) {
    wx.places = [place, ...wx.places];
    // понад MAX_PLACES прибираємо найстаріше з доданих (воно в кінці списку)
    if (wx.places.length > MAX_PLACES) wx.places = wx.places.slice(0, MAX_PLACES);
  }
  wx.active = place.id;
  wx.picker = false;
  $('#wx-search').value = '';
  put('#wx-results', '');
  wxStatus('');
  $('#wx-osm').hidden = true;
  savePlaces();
  window.scrollTo({ top: 0 });
  renderWeatherView(Date.now());
  maybeLoadWeather(Date.now(), !wx.forecasts[place.id] || Date.now() - wx.forecasts[place.id].asOf > WEATHER_MS);
}

// ---- пошук населеного пункту
let wxSeq = 0, wxTimer = null, osmReadyAt = 0;
const wxStatus = (text) => { $('#wx-search-status').textContent = text; };
const placeButton = (p) => `<button type="button" class="wx-pick" data-wx-add="${esc(JSON.stringify(p))}">
  <b>${esc(p.name)}</b>${p.region ? `<small>${esc(p.region)}</small>` : ''}</button>`;

async function searchPlaces(q, osm = false) {
  const my = ++wxSeq;
  wxStatus(osm ? 'Шукаю серед сіл…' : 'Шукаю…');
  try {
    const res = await fetch(osm ? W.osmUrl(q) : W.geocodeUrl(q), { signal: AbortSignal.timeout?.(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const found = (osm ? W.parseOsmPlaces : W.parsePlaces)(await res.json());
    if (my !== wxSeq) return; // уже надруковано інше
    put('#wx-results', found.map(placeButton).join(''));
    wxStatus(found.length ? '' : osm ? 'І серед сіл нічого. Перевірте назву.' : 'Нічого не знайдено. Спробуйте пошук сіл нижче.');
  } catch (err) {
    if (my !== wxSeq) return;
    console.warn('Пошук місця не вдався', err);
    wxStatus('Не вдалося знайти: немає звʼязку. Спробуйте ще раз.');
  }
}

$('#wx-search').addEventListener('input', (e) => {
  clearTimeout(wxTimer);
  const q = e.target.value.trim();
  $('#wx-osm').hidden = q.length < 3;
  if (q.length < 2) {
    wxSeq++;
    put('#wx-results', '');
    wxStatus('');
    return;
  }
  wxTimer = setTimeout(() => searchPlaces(q), 300);
});
$('#wx-search').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  $('#wx-results button')?.click();
});
$('#wx-osm').addEventListener('click', () => {
  const q = $('#wx-search').value.trim();
  if (q.length < 3 || Date.now() < osmReadyAt) return;
  osmReadyAt = Date.now() + 1500; // правила OpenStreetMap: не частіше ніж раз на секунду
  clearTimeout(wxTimer);
  searchPlaces(q, true);
});

$('#view-weather').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.wxToggle != null) {
    wx.picker = !wx.picker;
    renderWeatherView(Date.now());
    window.scrollTo({ top: 0 });
    if (wx.picker) $('#wx-search').focus({ preventScroll: true });
  } else if (b.dataset.wxAdd) {
    let place;
    try { place = JSON.parse(b.dataset.wxAdd); } catch { return; }
    if (W.validPlace(place)) selectPlace(place);
  } else if (b.dataset.wxPick) {
    const place = wx.places.find((p) => p.id === b.dataset.wxPick);
    if (place) selectPlace(place);
  } else if (b.dataset.wxRemove) {
    wx.places = wx.places.filter((p) => p.id !== b.dataset.wxRemove);
    if (!wx.places.length) wx.places = [W.DEFAULT_PLACE];
    if (!wx.places.some((p) => p.id === wx.active)) wx.active = wx.places[0].id;
    savePlaces();
    renderWeatherView(Date.now());
    maybeLoadWeather();
  } else if (b.dataset.wxRetry != null) {
    loadForecast(activePlace());
  }
});

// ---- малювання
const CHEVRON = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>';
const SUN_ICON = { sunrise: '🌅', sunset: '🌇' };
const daysWord = (n) => (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'дні' : 'днів');

function hourlyCard(f, nowMs, place) {
  const outages = inOblast(place) && state.active && state.data ? L.mergedOutages(state.data, state.active) : [];
  const whose = state.subqueues.length > 1 ? ` (підчерга ${state.active})` : '';
  let anyOut = false;
  const strip = W.hourlyItems(f, nowMs, 24).map((it, i) => {
    const hm = L.kyivHM(it.at);
    if (it.kind !== 'hour') {
      const what = it.kind === 'sunrise' ? 'Схід' : 'Захід';
      return `<li class="wx-h sun" aria-label="${what} сонця о ${hm}"><span>${hm}</span><i aria-hidden="true">${SUN_ICON[it.kind]}</i><b>${what}</b></li>`;
    }
    const out = outages.length > 0 && W.hourOut(it.at, outages);
    anyOut ||= out;
    const d = W.describeWeather(it.code, it.day);
    const label = `${i === 0 ? 'Зараз' : hm}: ${W.fmtTemp(it.temp)}${d.text ? `, ${d.text.toLowerCase()}` : ''}`
      + `${it.rain >= 30 ? `, ймовірність опадів ${it.rain}%` : ''}${out ? ', без світла' : ''}`;
    return `<li class="wx-h${out ? ' out' : ''}" aria-label="${esc(label)}"><span>${i === 0 ? 'Зараз' : hm.slice(0, 2)}</span>
      <i aria-hidden="true">${d.icon}${it.rain >= 30 ? `<small>${it.rain}%</small>` : ''}</i><b>${W.fmtTempPlain(it.temp)}</b></li>`;
  }).join('');

  const ow = W.outageWeather(f, outages, nowMs);
  let outLine = '';
  if (ow?.now) outLine = `Зараз без світла до ${spanText(ow.start, ow.end).split('–')[1]}${whose}: на вулиці\u00a0${W.fmtRange(ow.min, ow.max)}`;
  else if (ow) outLine = `Без світла ${L.dayWord(L.kyivDate(ow.start), nowMs)} ${spanText(ow.start, ow.end)}${whose}: на вулиці\u00a0${W.fmtRange(ow.min, ow.max)}`;

  return `<p class="wx-summary">${esc(W.hourlySummary(f, nowMs))}</p>
    <ul class="wx-hours">${strip}</ul>
    ${anyOut || outLine ? `<p class="wx-outline"><i aria-hidden="true"></i>${outLine || `без світла${whose}`}</p>` : ''}`;
}

function dailyCard(f, nowMs, fresh) {
  const todayIso = L.kyivDate(nowMs);
  const days = f.days.filter((d) => d.date >= todayIso).slice(0, 10);
  if (!days.length) return '';
  const { lo, hi } = W.tempScale(days);
  const pos = (t) => Math.max(0, Math.min(100, ((t - lo) / (hi - lo)) * 100));
  const rows = days.map((d) => {
    const desc = W.describeWeather(d.code, true);
    const rain = d.rain >= 30 ? `<small>${d.rain}%</small>` : '';
    const dot = d.date === todayIso && fresh ? `<span class="wx-now-dot" style="left:${pos(f.current.temp).toFixed(1)}%"></span>` : '';
    const label = `${W.dayLong(d.date, todayIso)}: ${desc.text.toLowerCase()}, ${W.fmtRange(d.min, d.max)}`
      + `${d.rain >= 30 ? `, ймовірність опадів ${d.rain}%` : ''}`;
    return `<li class="wx-day" aria-label="${esc(label)}"><b aria-hidden="true">${W.dayLabel(d.date, todayIso)}</b>
      <i aria-hidden="true">${desc.icon}${rain}</i><span class="wx-lo" aria-hidden="true">${W.fmtTempPlain(d.min)}</span>
      <span class="wx-bar" aria-hidden="true"><span style="left:${pos(d.min).toFixed(1)}%;width:${(pos(d.max) - pos(d.min)).toFixed(1)}%;`
      + `background:linear-gradient(90deg,${W.tempColor(d.min)},${W.tempColor(d.max)})"></span>${dot}</span>
      <span class="wx-hi" aria-hidden="true">${W.fmtTempPlain(d.max)}</span></li>`;
  }).join('');
  return `<h2 class="wx-label">Прогноз на ${days.length} ${daysWord(days.length)}</h2><ul class="wx-days">${rows}</ul>`;
}

function sunArc(progress) {
  // Півколо від сходу (зліва) до заходу (справа); крапка — де сонце зараз
  const x = (p) => (10 + 100 * p).toFixed(1), y = (p) => (52 - 168 * p * (1 - p)).toFixed(1); // точки тієї ж кривої, що й дуга
  const dot = progress == null ? '' : `<circle class="sun" cx="${x(progress)}" cy="${y(progress)}" r="5"/>`;
  return `<svg class="wx-arc" viewBox="0 0 120 60" aria-hidden="true"><path class="track" d="M10 52 Q60 -32 110 52"/><line x1="4" y1="52" x2="116" y2="52"/>${dot}</svg>`;
}

function compass(deg) {
  return `<svg class="wx-compass" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="27"/>
    <text x="32" y="15">Пн</text><g transform="rotate(${(deg + 180) % 360} 32 32)"><path d="M32 47V20"/><path d="m26 25 6-7 6 7"/></g></svg>`;
}

function tilesHtml(f, nowMs) {
  const c = f.current, todayIso = L.kyivDate(nowMs);
  const today = f.days.find((d) => d.date === todayIso);
  const unit = (text) => `<small>${text}</small>`;
  const tile = (label, value, note, extra = '', kind = '') => `<section class="wx-glass wx-tile${kind ? ` ${kind}` : ''}">
    <h3 class="wx-label">${label}</h3><div class="wx-tile-body"><p class="wx-big">${value}</p>${extra}</div>
    ${note ? `<p class="wx-note">${note}</p>` : ''}</section>`;
  const tiles = [];
  if (c.feels != null) tiles.push(tile('Відчувається як', W.fmtTempPlain(c.feels), W.feelsNote(c.temp, c.feels)));
  if (c.wind != null) {
    const dir = c.windDir != null ? W.windDir(c.windDir) : null;
    tiles.push(tile('Вітер', `${Math.round(c.wind)}${unit('м/с')}`,
      [dir && `${dir.long[0].toUpperCase()}${dir.long.slice(1)}`, c.gusts != null && `пориви до ${Math.round(c.gusts)}\u00a0м/с`].filter(Boolean).join(', '),
      dir ? compass(c.windDir) : '', 'wind'));
  }
  if (today?.precip != null) {
    const next = f.days.find((d) => d.date > todayIso && d.precip >= 0.5);
    tiles.push(tile('Опади', W.fmtMm(today.precip), next ? `за сьогодні. Далі ${W.fmtMm(next.precip)} — ${W.dayLong(next.date, todayIso)}` : 'за сьогодні. Далі найближчими днями сухо'));
  }
  if (c.humidity != null) tiles.push(tile('Вологість', `${Math.round(c.humidity)}%`, c.dew != null ? `Точка роси ${W.fmtTemp(c.dew)}` : ''));
  if (today?.sunrise != null && today?.sunset != null) {
    // як на iPhone: велика — найближча подія (схід або захід), дуга — де сонце зараз
    const dayLen = (d) => L.fmtDuration(Math.round((d.sunset - d.sunrise) / 60_000));
    const tomorrow = f.days.find((d) => d.date > todayIso);
    let label, at, note;
    if (nowMs < today.sunrise) [label, at, note] = ['Схід сонця', today.sunrise, `Захід о ${L.kyivHM(today.sunset)}. Світловий день ${dayLen(today)}`];
    else if (nowMs < today.sunset) [label, at, note] = ['Захід сонця', today.sunset, `Схід був о ${L.kyivHM(today.sunrise)}. Світловий день ${dayLen(today)}`];
    else if (tomorrow?.sunrise != null) [label, at, note] = ['Схід сонця', tomorrow.sunrise, `Завтра. Світловий день ${dayLen(tomorrow)}`];
    if (label) tiles.push(tile(label, L.kyivHM(at), note, sunArc(W.sunProgress(nowMs, today.sunrise, today.sunset))));
  }
  if (c.pressure != null) {
    const mm = W.mmHg(c.pressure);
    tiles.push(tile('Тиск', `${mm}${unit('мм рт. ст.')}`, W.pressureNote(mm)));
  }
  if (today?.uv != null) {
    const uv = W.uvLevel(today.uv);
    tiles.push(tile('УФ-індекс', `${Math.round(today.uv)}${unit(uv.text.toLowerCase())}`, `Сьогодні найбільше. ${uv.note}`,
      `<span class="wx-uv" aria-hidden="true"><span style="left:${Math.min(100, (today.uv / 11) * 100).toFixed(1)}%"></span></span>`));
  }
  if (c.visibility != null) {
    const v = W.visibilityInfo(c.visibility);
    tiles.push(tile('Видимість', `${v.value}${unit(v.unit)}`, v.note));
  }
  return tiles.join('');
}

// Колір смуги стану телефона: на «Погоді» — колір верху неба (--sky-top у style.css), деінде — звичайний
const themeMetas = [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => [m, m.content]);
function syncThemeColor() {
  const sky = state.view === 'weather' && getComputedStyle(document.body).getPropertyValue('--sky-top').trim();
  for (const [m, base] of themeMetas) if (m.content !== (sky || base)) m.content = sky || base;
}

function renderWeatherView(nowMs) {
  if (state.view !== 'weather') return;
  const place = activePlace();
  const f = wx.forecasts[place.id];
  const hours = W.upcomingHours(f, nowMs, 24);
  const fresh = W.isFresh(f, nowMs);
  // «Зараз»: свіжа поточна погода, а якщо копія старша за 3 години — прогноз на цю годину
  const cur = fresh ? f.current : hours[0] ?? null;
  document.body.dataset.sky = cur ? W.skyOf(cur.code, cur.day) : 'cloudy-day';
  syncThemeColor();

  const placeBtn = `<button type="button" class="wx-place${place.name.length > 13 ? ' long' : ''}" data-wx-toggle aria-expanded="${wx.picker}" aria-controls="wx-picker"
    aria-label="${esc(place.name)}. Змінити населений пункт"><span>${esc(place.name)}</span>${CHEVRON}</button>`;
  const today = f?.days.find((d) => d.date === L.kyivDate(nowMs));
  let hero;
  if (cur) {
    const d = W.describeWeather(cur.code, cur.day);
    hero = `${placeBtn}<p class="wx-temp">${W.fmtTempPlain(cur.temp)}</p><p class="wx-cond">${esc(d.text)}</p>
      ${today ? `<p class="wx-hl">Макс.: ${W.fmtTempPlain(today.max)}&ensp;Мін.: ${W.fmtTempPlain(today.min)}</p>` : ''}`;
  } else {
    const failed = wx.failed[place.id] && wx.loading !== place.id;
    hero = `${placeBtn}<p class="wx-cond">${failed ? 'Прогноз не завантажився' : 'Завантажую прогноз…'}</p>
      ${failed ? '<button type="button" class="wx-retry" data-wx-retry>Спробувати ще раз</button>' : ''}`;
  }
  put('#wx-hero', hero);

  $('#wx-picker').hidden = !wx.picker;
  $('#view-weather').classList.toggle('picking', wx.picker); // під час пошуку — лише поле й список, як на iPhone
  put('#wx-saved', wx.places.map((p) => {
    const pf = wx.forecasts[p.id];
    const temp = W.isFresh(pf, nowMs) ? `<em>${W.fmtTempPlain(pf.current.temp)}</em>` : '';
    return `<div class="wx-row"><button type="button" class="wx-pick" data-wx-pick="${esc(p.id)}" aria-pressed="${p.id === place.id}">
      <b>${esc(p.name)}</b>${p.region ? `<small>${esc(p.region)}</small>` : ''}${temp}</button>
      ${wx.places.length > 1 ? `<button type="button" class="wx-remove" data-wx-remove="${esc(p.id)}" aria-label="Прибрати ${esc(p.name)}">×</button>` : ''}</div>`;
  }).join(''));

  if (!cur) {
    for (const sel of ['#wx-hourly', '#wx-daily', '#wx-tiles', '#wx-foot']) put(sel, '');
    return;
  }
  const strip = $('#wx-hourly .wx-hours'), scrolled = strip?.scrollLeft ?? 0; // не скидати прокрутку годин при оновленні
  put('#wx-hourly', hourlyCard(f, nowMs, place));
  const newStrip = $('#wx-hourly .wx-hours');
  if (newStrip && newStrip !== strip && scrolled) newStrip.scrollLeft = scrolled;
  put('#wx-daily', dailyCard(f, nowMs, fresh));
  put('#wx-tiles', tilesHtml(f, nowMs));
  const updated = `${L.dayWord(L.kyivDate(f.asOf), nowMs)} ${L.atTime(L.kyivHM(f.asOf))}`;
  put('#wx-foot', `Прогноз <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a> · оновлено ${updated}`
    + `${wx.loading === place.id ? ' · оновлюю…' : wx.failed[place.id] ? ' · зараз не оновлюється' : ''}`);
}

// ------------------------------------------------------------ «Налаштування»
function renderNotify() {
  let perm;
  if (!notifSupported) {
    perm = isIOS && !isInstalled()
      ? `<div class="steps"><p><b>На iPhone сповіщення працюють лише у встановленому застосунку:</b></p>
          <ol><li>Натисніть «Поділитися» <span aria-hidden="true">⎋</span> внизу Safari.</li><li>Оберіть «На початковий екран».</li>
          <li>Відкрийте застосунок з іконки й увімкніть сповіщення тут.</li></ol></div>`
      : '<p class="muted">Цей браузер не підтримує сповіщення.</p>';
  } else if (Notification.permission === 'denied') {
    perm = `<p class="warn">Сповіщення заборонені. Дозвольте їх у налаштуваннях ${isIOS ? 'iPhone: Параметри → Сповіщення → Графік світла' : 'сайту в браузері'}.</p>`;
  } else if (state.muted && state.push.status === 'busy') {
    perm = '<p class="muted">Змінюю підписку…</p>';
  } else if (state.muted && state.push.status === 'error') {
    perm = '<p class="warn">Не вдалося відключити підписку на цьому пристрої.</p><button type="button" class="btn small" data-action="push-off">Повторити</button>';
  } else if (state.muted || Notification.permission === 'default') {
    perm = (state.push.error ? `<p class="warn">${esc(state.push.error)}</p>` : '')
      + '<button type="button" class="btn primary" data-action="enable">Увімкнути сповіщення</button>';
  } else if (Push.pushSupported()) {
    const { status, error } = state.push;
    if (status === 'on') {
      perm = `<div class="perm-row"><div><strong class="ok-dot">Увімкнено</strong><small>${error ? esc(error) : 'Приходять, навіть коли застосунок закрито'}</small></div>
        <div class="row-btns"><button type="button" class="btn small" data-action="test">Перевірити</button>
        <button type="button" class="btn small ghost" data-action="push-off">Вимкнути</button></div></div>`;
    } else if (status === 'busy' || status === 'unknown') {
      perm = `<p class="muted">${status === 'busy' ? 'Підключаю сповіщення…' : 'Перевіряю сповіщення…'}</p>`;
    } else {
      perm = `${status === 'error' ? `<p class="warn">Не вдалося підключити сповіщення: ${esc(error)}</p>` : ''}
        <button type="button" class="btn primary" data-action="push-on">Увімкнути сповіщення</button>`;
    }
  } else {
    perm = '<div class="perm-row"><div><strong class="ok-dot">Увімкнено</strong><small>Поки застосунок відкритий або згорнутий</small></div><div class="row-btns"><button type="button" class="btn small" data-action="test">Перевірити</button><button type="button" class="btn small ghost" data-action="push-off">Вимкнути</button></div></div>';
  }
  put('#perm', perm);
  put('#leads', LEAD_OPTIONS.map((n) =>
    `<button type="button" data-lead="${n}" aria-pressed="${state.leadMin === n}">${n ? L.fmtDuration(n) : 'Ні'}</button>`).join(''));
  for (const input of document.querySelectorAll('[data-pref]')) input.checked = state[input.dataset.pref];

  const bot = TELEGRAM_BOT
    ? ` Ще можна підписатися на <a href="https://t.me/${esc(TELEGRAM_BOT)}" target="_blank" rel="noopener">Telegram-бота</a>.` : '';
  const hint = Push.pushSupported() || (Push.pushConfigured && isIOS && !isInstalled())
    ? `Сервер стежить за графіком і надсилає попередження сам, тож застосунок можна закривати.${bot}`
    : `Сповіщення приходять, поки застосунок відкритий або згорнутий. Якщо його закрити, вони не надійдуть: тоді нагадає лише календар нижче.${bot}`;
  put('#notify-hint', state.muted
    ? (state.push.sub ? 'Локальні нагадування вимкнено.' : 'Сповіщення застосунку на цьому пристрої вимкнено. Налаштування збережено.')
    : hint);
}

function renderCalendar() {
  const rows = state.subqueues.map((sq) => {
    const url = new URL(`calendar/${sq}.ics`, location.href).href;
    return `<div class="cal-row"><strong>Підчерга ${sq}</strong><div class="row-btns">
      <a class="btn small" href="${esc(url.replace(/^https?:/, 'webcal:'))}">Підписатися</a>
      <button type="button" class="btn small ghost" data-copy="${esc(url)}" title="Скопіювати посилання на календар">Копіювати</button></div></div>`;
  }).join('') || '<p class="muted">Спершу оберіть підчергу.</p>';
  put('#calendar', `<p class="hint first">Календар на телефоні нагадає за 30 хв, навіть коли застосунок закрито. Але зміни графіка потрапляють у нього
    із затримкою, іноді до доби, тому точний час звіряйте тут.</p>${rows}`);
}

// ------------------------------------------------------------ новини: джерела
const allSources = () => [...SOURCES, ...state.ownChannels];
const sourceById = new Map();
const isOn = (src) => src.group === 'own' || (state.sourcesOn[src.id] ?? src.on);
const enabledSources = () => allSources().filter(isOn);

function hue(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function renderSources() {
  const groups = NEWS_GROUPS.filter(([id]) => id !== 'all' && (id !== 'own' || state.ownChannels.length));
  put('#sources', groups.map(([group, title]) => `<div class="src-group"><h3>${esc(title)}</h3>${allSources().filter((s) => s.group === group).map((s) => `
    <label class="switch src"><span class="src-name"><i class="src-badge" style="--h:${hue(s.id)}">${esc(s.name.replace(/^(The |@)/, '')[0])}</i>${esc(s.name)}<small>${s.tg ? 'Telegram' : 'RSS'}</small></span>
    ${s.group === 'own'
      ? `<button type="button" class="btn small ghost" data-remove="${esc(s.id)}" aria-label="Прибрати ${esc(s.name)}">Прибрати</button>`
      : `<input type="checkbox" role="switch" data-source="${esc(s.id)}"${isOn(s) ? ' checked' : ''}>`}</label>`).join('')}</div>`).join(''));
}

// ------------------------------------------------------------ новини: стрічка
async function fetchText(url) {
  let serverError = null;
  if (SERVER_URL) {
    try {
      return await (await request(`${SERVER_URL.replace(/\/$/, '')}/proxy?url=${encodeURIComponent(url)}`)).text();
    } catch (err) {
      serverError = err; // деякі сайти (як ITC.ua) не пускають сервери Cloudflare, тоді пробуємо Jina
    }
  }
  if (!LIVE_RELAY) throw serverError ?? new Error('немає посередника');
  try {
    return await (await request(LIVE_RELAY + url, { 'x-return-format': 'html', 'x-no-cache': 'true' })).text();
  } catch (err) {
    throw serverError ?? err;
  }
}

const feed = new NewsFeed({
  fetchText,
  load: () => store.get('gpv.news', null),
  save: (cache) => store.set('gpv.news', cache),
  onChange: () => { if (state.view === 'news') renderNews(Date.now()); },
});

const translator = new Translator({
  fetch: (url, options) => fetch(url, options), // не передавати fetch напряму: без window він падає з «Illegal invocation»
  load: () => store.get('gpv.tr', null),
  save: (cache) => store.set('gpv.tr', cache),
  onChange: () => { if (state.view === 'news') renderNews(Date.now()); },
});
// Джерела, яких більше немає у списку (як прибраний розділ «Росія»), не тримаємо в памʼяті
for (const id of Object.keys(feed.cache)) if (!allSources().some((s) => s.id === id)) feed.forget(id);
// Переклади новин, що випали зі стрічки, більше не потрібні
translator.prune(new Set(Object.values(feed.prune()).flatMap((entry) => entry.items.map((x) => x.id))));

const openNews = new Set();
const showOriginal = new Set(); // новини, в яких зараз показано оригінал замість перекладу

function newsItem(item, nowMs) {
  const src = sourceById.get(item.src);
  if (!src) return '';
  const open = openNews.has(item.id) ? ' open' : '';
  const tr = state.translate ? translator.get(item) : null;
  const original = !tr || showOriginal.has(item.id);
  const title = original ? item.title : tr.title;
  const text = original ? item.text : tr.text;
  const lang = original && tr?.lang ? ` lang="${esc(tr.lang)}"` : '';
  const link = item.link ? `<a class="news-link" href="${esc(item.link)}" target="_blank" rel="noopener">Відкрити в ${src.tg ? 'Telegram' : 'джерелі'} ↗</a>` : '';
  const toggle = tr ? `<button type="button" class="tr-toggle" data-original="${esc(item.id)}">${original
    ? 'Показати переклад' : `Перекладено з ${esc(LANG_NAMES[tr.lang] ?? 'іншої мови')} · оригінал`}</button>` : '';
  return `<details class="news-item" data-id="${esc(item.id)}"${open}><summary>
    <div class="news-meta"><i class="src-badge" style="--h:${hue(src.id)}">${esc(src.name.replace(/^(The |@)/, '')[0])}</i><b>${esc(src.name)}</b><time>${esc(L.ago(item.time, nowMs))}</time></div>
    <div class="news-main"><div${lang}><h3>${esc(title)}</h3>${text ? `<p>${esc(text)}</p>` : ''}</div>
    ${item.img ? `<img src="${esc(item.img)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : ''}</div>
  </summary>${link || toggle ? `<div class="news-foot">${link}${toggle}</div>` : ''}</details>`;
}

// ------------------------------------------------------------ новини: зведення від ШІ
// Кнопка «Зведення» надсилає серверу новини поточного розділу за обраний час, а він просить безкоштовний
// Workers AI скласти короткий перелік головного (worker/src/digest.js). Готове зведення зберігається на телефоні.
const DIGEST_PERIODS = [['1h', '1 год', 'за годину'], ['3h', '3 год', 'за 3 години'], ['today', 'Сьогодні', 'за сьогодні']];
const SPARK = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M11 3.5l1.8 5.2 5.2 1.8-5.2 1.8L11 17.5l-1.8-5.2L4 10.5l5.2-1.8z"/><path d="M18.5 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/></svg>';
const MOON = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M20 14.6A8.2 8.2 0 0 1 9.4 4a8.2 8.2 0 1 0 10.6 10.6z"/></svg>';
const digests = store.get('gpv.digests', {}); // {"розділ|період": {at, sig, sections, count, empty?}}
const dg = { busy: '', error: '', errorKey: '' };
const digestKey = () => `${state.newsGroup}|${state.digestPeriod}`;
const newsWord = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'новини' : 'новин'); // «з 21 новини», «з 24 новин»

function saveDigests() {
  for (const [key, d] of Object.entries(digests)) if (Date.now() - d.at > 24 * 3600_000) delete digests[key];
  store.set('gpv.digests', digests);
}

function digestItems(visible, period, nowMs) {
  const since = period === 'today' ? L.kyivTime(L.kyivDate(nowMs), 0) : nowMs - (period === '1h' ? 1 : 3) * 3600_000;
  return feed.items(visible, nowMs).filter((x) => x.time >= since);
}

/** Відбиток набору новин: якщо нових не зʼявилося, ШІ вдруге не питаємо. */
function signature(items) {
  let h = 0;
  for (const x of items) for (let i = 0; i < x.id.length; i++) h = (h * 31 + x.id.charCodeAt(i)) | 0;
  return `${items.length}:${h}`;
}

const sectionsHtml = (sections) => sections.map((s) => `${s.title ? `<h3>${esc(s.title)}</h3>` : ''}<ul>${s.items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`).join('');

function renderDigest(nowMs) {
  if (!SERVER_URL) { put('#digest', ''); return; }
  const key = digestKey();
  const [, , long] = DIGEST_PERIODS.find(([id]) => id === state.digestPeriod);
  const title = `${state.newsGroup === 'all' ? 'Усі новини' : GROUP_NAMES[state.newsGroup] ?? 'Мої'} · ${long}`;
  const saved = digests[key];
  // зведення за годину чи три старіє швидко; «за сьогодні» — до кінця дня
  const fresh = saved && (state.digestPeriod === 'today' ? L.kyivDate(saved.at) === L.kyivDate(nowMs) : nowMs - saved.at < 3 * 3600_000);
  let card = '';
  if (dg.busy === key) {
    card = `<div class="digest-card" aria-busy="true"><div class="digest-head"><p class="digest-title">${esc(title)}</p></div>
      <p class="digest-wait">ШІ читає новини і складає зведення. Зазвичай це 5–20 секунд.</p><i class="sk"></i><i class="sk"></i><i class="sk short"></i></div>`;
  } else if (dg.errorKey === key && dg.error) {
    card = `<div class="digest-card"><p class="warn">${esc(dg.error)}</p></div>`;
  } else if (fresh) {
    const foot = saved.count
      ? `Склав ШІ з ${saved.count} ${newsWord(saved.count)} ${L.atTime(L.kyivHM(saved.at))}. Може помилятися, тож важливе перевір у новинах нижче.` : '';
    card = `<section class="digest-card" aria-label="Зведення новин"><div class="digest-head"><p class="digest-title">${esc(title)}</p>
      <button type="button" class="digest-close" data-action="digest-close" aria-label="Сховати зведення" title="Сховати">×</button></div>
      ${saved.sections.length ? sectionsHtml(saved.sections) : `<p class="muted">${esc(saved.empty ?? 'За цей час новин немає.')}</p>`}
      ${foot ? `<p class="digest-foot">${esc(foot)}</p>` : ''}</section>`;
  }
  put('#digest', `<div class="digest-bar">
    <button type="button" class="btn digest-go" data-action="digest"${dg.busy ? ' disabled' : ''}>${SPARK}<span>${dg.busy === key ? 'Складаю…' : 'Зведення'}</span></button>
    <div class="segmented" role="group" aria-label="Зведення за який час">${DIGEST_PERIODS.map(([id, label]) =>
    `<button type="button" data-period="${id}" aria-pressed="${state.digestPeriod === id}">${label}</button>`).join('')}</div>
  </div>${card}`);
}

async function makeDigest() {
  if (dg.busy || !SERVER_URL) return;
  const key = digestKey(), group = state.newsGroup, period = state.digestPeriod;
  const now = Date.now();
  const items = digestItems(visibleSources(), period, now);
  dg.error = '';
  dg.errorKey = '';
  if (!items.length) {
    digests[key] = { at: now, sig: '', sections: [], count: 0, empty: feed.busy ? 'Новини ще завантажуються, спробуй за хвилину.' : 'За цей час новин немає.' };
    saveDigests();
    renderNews(now);
    return;
  }
  const sig = signature(items);
  if (digests[key]?.sig === sig && now - digests[key].at < 3 * 3600_000) {
    toast('Нових новин не було, зведення те саме');
    renderNews(now);
    return;
  }
  dg.busy = key;
  renderNews(now);
  try {
    const res = await fetch(serverUrl('/digest'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        group, period, items: items.slice(0, 400).map((x) => {
          const src = sourceById.get(x.src);
          return { src: src?.name ?? '', group: src?.group ?? 'own', title: x.title, text: x.text, time: x.time };
        }),
      }),
      signal: AbortSignal.timeout?.(90_000), // зазвичай 5–15 с, але безкоштовний ШІ буває перевантажений
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `сервер відповів ${res.status}`);
    digests[key] = { at: Date.now(), sig, sections: data.sections ?? [], count: data.count ?? items.length };
    saveDigests();
  } catch (err) {
    dg.error = err?.name === 'TimeoutError' ? 'ШІ не встиг відповісти. Спробуй ще раз.'
      : err instanceof TypeError ? 'Немає звʼязку із сервером. Перевір інтернет і спробуй ще раз.' : String(err?.message ?? err);
    dg.errorKey = key;
  }
  dg.busy = '';
  if (state.view === 'news') renderNews(Date.now());
}

// ------------------------------------------------------------ новини: підсумок дня
// О 21:00 сервер складає підсумок дня і надсилає push тим, хто його ввімкнув; тут він видно до наступного полудня.
const RECAP_MIN = 21 * 60 + 2; // коли за київським часом уже варто питати сервер про сьогоднішній підсумок
let recapAt = 0;

async function loadRecap(force = false) {
  if (!SERVER_URL) return;
  const now = Date.now();
  const due = force || !state.recap || (state.recap.date !== L.kyivDate(now) && L.kyivMinutes(now) >= RECAP_MIN);
  if (!due || (!force && now - recapAt < 10 * 60_000)) return;
  recapAt = now;
  try {
    const data = await (await request(serverUrl('/recap'))).json();
    if (!data?.date || !Array.isArray(data.sections)) return;
    state.recap = data;
    store.set('gpv.recap', data);
    if (state.view === 'news') renderNews(Date.now());
  } catch (err) {
    console.warn('Підсумок дня:', err);
  }
}

function renderRecap(nowMs) {
  const r = state.recap;
  if (!SERVER_URL || !r?.sections?.length || nowMs - r.at > 15 * 3600_000 || state.recapHidden === r.date) {
    put('#recap', '');
    return;
  }
  put('#recap', `<details class="recap-card" data-id="recap"${openNews.has('recap') ? ' open' : ''}><summary>
      <span class="recap-icon">${MOON}</span><span class="recap-name"><b>Підсумок дня</b><small>${esc(L.fmtDay(r.date))} · головне за день від ШІ</small></span>${CHEVRON}
    </summary><div class="recap-body">${sectionsHtml(r.sections)}
      <div class="recap-foot"><p>Склав ШІ з ${r.count} ${newsWord(r.count)} ${L.atTime(L.kyivHM(r.at))}. Може помилятися.</p>
      <button type="button" class="btn small ghost" data-action="recap-hide">Сховати</button></div></div></details>`);
}

const visibleSources = () => {
  const enabled = enabledSources();
  return state.newsGroup === 'all' ? enabled : enabled.filter((s) => s.group === state.newsGroup);
};

function renderNews(nowMs) {
  for (const s of allSources()) sourceById.set(s.id, s);
  const groups = NEWS_GROUPS.filter(([id]) => id !== 'own' || state.ownChannels.length);
  if (!groups.some(([id]) => id === state.newsGroup)) state.newsGroup = 'all';
  put('#news-groups', groups.map(([id, label]) =>
    `<button type="button" data-group="${id}" aria-pressed="${state.newsGroup === id}">${label}</button>`).join(''));
  renderRecap(nowMs);
  renderDigest(nowMs);

  const visible = visibleSources();
  const items = feed.items(visible, nowMs);
  const failed = feed.failed(visible);
  const updated = feed.updatedAt(visible);

  let status = feed.busy ? 'Оновлюю…' : '';
  if (!feed.busy && updated) status = `${items.length} за ${NEWS_HOURS} год · оновлено ${L.atTime(L.kyivHM(updated))}`;
  if (translator.busy) status += `${status ? ' · ' : ''}перекладаю…`;
  if (failed.length) status += `${status ? ' · ' : ''}не відповіли: ${failed.map((s) => s.name).join(', ')}`;
  put('#news-status', esc(status));

  if (!visible.length) {
    put('#news-list', '<p class="empty">Усі джерела цього розділу вимкнено. Увімкніть їх у <a href="#settings">налаштуваннях</a>.</p>');
    return;
  }
  if (!items.length) {
    put('#news-list', `<p class="empty">${feed.busy ? 'Завантажую новини…' : 'Новин поки немає. Натисніть оновлення вгорі.'}</p>`);
    return;
  }
  const shown = items.slice(0, state.newsLimit);
  // Перекладаємо лише те, що на екрані; решту — коли натиснуть «Показати ще»
  if (state.translate) translator.run(shown.filter((x) => translator.needs(x, sourceById.get(x.src))));
  let html = '', lastDay = '';
  for (const item of shown) {
    const day = L.kyivDate(item.time);
    if (day !== lastDay) {
      const word = L.dayWord(day, nowMs);
      const yesterday = day === L.addDays(L.kyivDate(nowMs), -1);
      html += `<h2 class="news-day">${yesterday ? 'Вчора' : word[0].toUpperCase() + word.slice(1)}</h2>`;
      lastDay = day;
    }
    html += newsItem(item, nowMs);
  }
  if (items.length > state.newsLimit) html += `<button type="button" class="btn more" data-action="more-news">Показати ще ${Math.min(NEWS_PAGE, items.length - state.newsLimit)}</button>`;
  put('#news-list', html);
}

function refreshNews(force = false) {
  const enabled = enabledSources();
  if (force || feed.needsRefresh(enabled)) feed.refresh(enabled, { force });
}

// ------------------------------------------------------------ відображення
function renderLive() {
  const now = Date.now();
  if (state.view === 'power') {
    renderStage(now);
    renderFresh(now);
    renderDay(now);
    renderAll(now);
    renderHistory(now);
  } else if (state.view === 'news') {
    renderNews(now);
  } else if (state.view === 'weather') {
    renderWeatherView(now);
  }
}

function render() {
  renderPickers();
  renderNudge();
  renderLive();
  renderNotify();
  renderCalendar();
  renderSources();
  renderAddressResult(); // кнопки «Обрати» залежать від уже обраних підчерг
}

const transit = createTransport({ store, esc, toast });
setupPowerMap({ store, esc, api: addressApi, schedule: () => state.data });

function showView(view) {
  state.view = VIEWS.includes(view) ? view : 'power';
  for (const el of document.querySelectorAll('main > .view')) el.hidden = el.dataset.view !== state.view;
  for (const a of document.querySelectorAll('[data-nav]')) {
    if (a.dataset.nav === state.view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  document.body.dataset.page = state.view; // не data-view: інакше рядок вище сховав би й саму сторінку
  transit.setVisible(state.view === 'transport');
  render();
  syncThemeColor();
  if (state.view === 'news') {
    refreshNews();
    loadRecap();
  }
  if (state.view === 'weather') maybeLoadWeather();
}

// #address (посилання «Знайдіть за адресою») відкриває пошук у «Налаштуваннях»,
// #recap (push «Підсумок дня») — розгорнутий підсумок на вкладці «Новини»
function route() {
  const hash = location.hash.slice(1);
  if (hash === 'recap') {
    history.replaceState(null, '', '#news');
    openNews.add('recap');
    state.recapHidden = '';
    showView('news');
    loadRecap(true);
  } else if (hash === 'address') {
    history.replaceState(null, '', '#settings');
    showView('settings');
    if (addressOn) {
      $('#address').scrollIntoView({ block: 'start' });
      if (!addr.town) $('#addr-town').focus({ preventScroll: true });
      return;
    }
  } else {
    showView(hash);
  }
  window.scrollTo({ top: 0 });
}
window.addEventListener('hashchange', route);

// ------------------------------------------------------------ сповіщення
async function notify(title, body, tag) {
  if (!canNotify()) return;
  const options = { body, tag, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', lang: 'uk' };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (!canNotify()) return;
    if (reg) await reg.showNotification(title, options);
    else new Notification(title, options);
  } catch (err) {
    console.warn('Не вдалося показати сповіщення', err);
  }
}

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

/** Запамʼятовує поточний графік як «бачений», не надсилаючи сповіщень (напр. після зміни підчерг). */
function resetChangeBaseline() {
  if (!state.data) return;
  store.set('gpv.hashes', L.scheduleChanges(null, state.data, state.subqueues, L.kyivDate(Date.now())).hashes);
}

function checkScheduleChanges() {
  if (!state.data) return;
  const prev = store.get('gpv.hashes', null);
  const { hashes, changes } = L.scheduleChanges(prev, state.data, state.subqueues, L.kyivDate(Date.now()));
  store.set('gpv.hashes', hashes);
  for (const c of changes) {
    const title = `${c.kind === 'new' ? 'Опубліковано' : 'Змінено'} графік на ${L.dayWord(c.date)}`;
    toast(title);
    // Якщо працюють push-сповіщення, про зміни повідомляє сервер
    if (state.notifyChanges && !pushActive()) notify(title, L.describeDay(L.getDay(state.data, c.date), c.subqueues, state.data), `schedule:${c.date}`);
  }
}

function checkReminders(nowMs) {
  if (!state.data || !state.subqueues.length || !canNotify() || pushActive()) return;
  const sent = store.get('gpv.notified', {});
  for (const n of L.dueNotifications(state.data, state.subqueues, { leadMin: state.leadMin, notifyOn: state.notifyOn }, nowMs)) {
    if (sent[n.key]) continue;
    sent[n.key] = nowMs;
    notify(n.title, n.body, n.key);
  }
  for (const [key, ts] of Object.entries(sent)) if (nowMs - ts > 3 * 86_400_000) delete sent[key];
  store.set('gpv.notified', sent);
}

// Налаштування сповіщень зберігаються й на сервері: передаємо їх після кожної зміни
let syncTimer;
function syncPush() {
  if (state.muted || !pushActive() || !state.push.sub) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => savePushPrefs(state.push.sub), 700);
}

async function savePushPrefs(sub) {
  if (!sub || state.muted) return;
  let error = '';
  try {
    await Push.sync(sub, prefs());
  } catch {
    // Телефон і далі має підписку, тож залишаємо доступною кнопку відписки.
    error = 'Сервер не підтвердив налаштування. Перевірте з’єднання.';
  }
  if (state.push.sub === sub && !state.muted) {
    state.push.error = error;
    renderNotify();
  }
}

// Відписка від push не скасовує дозвіл браузера. Зберігаємо вибір і для локальних нагадувань.
function setMuted(value) {
  state.muted = value;
  store.set('gpv.muted', value);
  clearTimeout(syncTimer);
}

// Повернення до другої вкладки не має відновлювати вимкнену підписку.
window.addEventListener('storage', (event) => {
  if (event.key !== 'gpv.muted') return;
  clearTimeout(syncTimer);
  state.muted = event.newValue === 'true';
  state.push = { status: state.muted ? 'off' : 'unknown', sub: null, error: '' };
  if (!state.muted) initPush();
  renderNotify();
  renderNudge();
});

async function disableNotifications(sub = state.push.sub, silent = false) {
  setMuted(true);
  state.push = { status: 'busy', sub, error: '' };
  renderNotify();
  renderNudge();
  try {
    await Push.unsubscribe(sub);
    state.push = { status: 'off', sub: null, error: '' };
    if (!silent) toast('Сповіщення вимкнено');
  } catch (err) {
    state.push = { status: 'error', sub, error: String(err?.message ?? err) };
  }
  renderNotify();
}

async function enablePush() {
  state.push = { status: 'busy', sub: null, error: '' };
  renderNotify();
  try {
    const sub = await Push.subscribe(prefs());
    setMuted(false);
    state.push = { status: 'on', sub, error: '' };
    toast('Сповіщення увімкнено');
  } catch (err) {
    console.warn('Push не підключено', err);
    state.push = { status: state.muted ? 'off' : 'error', sub: null, error: String(err?.message ?? err) };
  }
  renderNotify();
  renderNudge();
}

async function initPush() {
  if (!Push.pushSupported() || Notification.permission !== 'granted') return;
  try {
    const sub = await Push.getSubscription();
    if (state.muted) {
      if (sub) await disableNotifications(sub, true);
      return;
    }
    // Без підписки показуємо кнопку: iPhone дозволяє підписатися лише після натискання
    state.push = { status: sub ? 'on' : 'off', sub, error: '' };
    renderNotify();
    renderNudge();
    if (sub) await savePushPrefs(sub);
  } catch (err) {
    console.warn('Push: не вдалося перевірити підписку', err);
    state.push = { status: 'off', sub: null, error: '' };
    renderNotify();
  }
}

// ------------------------------------------------------------ дані графіка
async function request(url, headers) {
  const res = await fetch(url, { cache: 'no-store', headers, signal: AbortSignal.timeout?.(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

/** Копія графіка, яку зберігає GitHub Actions: є завжди, але може відставати на години. */
async function fetchSaved() {
  const json = await (await request(`${SAVED_URL}?t=${Date.now()}`)).json();
  return { days: json.days, asOf: Date.parse(json.updated_at) };
}

/** Поточна сторінка hoe.com.ua через сервер або посередника. */
async function fetchFromSource() {
  if (!SERVER_URL && !LIVE_RELAY) throw new Error('посередника вимкнено в config.js');
  const asOf = Date.now();
  const days = parseSchedule(await fetchText(SOURCE_URL), L.kyivDate(asOf));
  if (!days.length) throw new Error('на сторінці не знайдено графіка');
  return { days, asOf };
}

async function load({ manual = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  if (manual || state.check !== 'ok') state.check = 'running';
  $('#refresh').classList.add('spinning');
  renderLive();

  const use = (source) => {
    state.data = L.mergeSources([state.data, source], L.kyivDate(Date.now()));
    renderLive();
  };
  const [saved, live] = await Promise.allSettled([fetchSaved().then(use), fetchFromSource().then(use)]);
  if (saved.status === 'rejected') console.warn('Збережена копія графіка:', saved.reason);
  if (live.status === 'rejected') console.warn('Звірка з hoe.com.ua:', live.reason);

  state.check = live.status === 'fulfilled' ? 'ok' : 'failed';
  state.loading = false;
  state.nextLoad = Date.now() + (state.check === 'ok' ? REFRESH_MS : RETRY_MS);
  $('#refresh').classList.remove('spinning');
  if (state.data) store.set('gpv.data', state.data);

  // Лише після обох відповідей, щоб стара копія з GitHub не виглядала як «змінений графік»
  checkScheduleChanges();
  renderLive();
  checkReminders(Date.now());
  loadHistory();
  if (manual) toast(state.check === 'ok' ? 'Графік звірено з hoe.com.ua' : 'Не вдалося звірити графік');
}

function tick() {
  const now = Date.now();
  if (now >= state.nextLoad) load();
  else renderLive();
  if (state.view === 'news') {
    refreshNews();
    loadRecap();
  }
  checkReminders(now);
  maybeLoadWeather(now);
  if (now - upd.checkedAt > UPDATE_CHECK_MS) checkForUpdate();
}

// ------------------------------------------------------------ події
document.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;

  if (t.dataset.sq) {
    const sq = t.dataset.sq;
    const adding = !state.subqueues.includes(sq);
    if (state.view === 'power') state.editing = true; // не ховати вибір, доки не натиснуто «Готово»
    saveSubqueues(adding ? [...state.subqueues, sq] : state.subqueues.filter((x) => x !== sq), adding ? sq : state.active);
  } else if (t.dataset.active) {
    state.active = t.dataset.active;
    store.set('gpv.active', state.active);
    renderLive();
  } else if (t.dataset.tab) {
    state.tab = t.dataset.tab;
    renderLive();
  } else if (t.dataset.group) {
    state.newsGroup = t.dataset.group;
    state.newsLimit = NEWS_PAGE;
    store.set('gpv.newsGroup', state.newsGroup);
    renderNews(Date.now());
  } else if (t.dataset.period) {
    state.digestPeriod = t.dataset.period;
    store.set('gpv.digestPeriod', state.digestPeriod);
    renderNews(Date.now());
  } else if (t.dataset.action === 'digest') {
    makeDigest();
  } else if (t.dataset.action === 'digest-close') {
    delete digests[digestKey()];
    saveDigests();
    renderNews(Date.now());
  } else if (t.dataset.action === 'recap-hide') {
    state.recapHidden = state.recap?.date ?? '';
    store.set('gpv.recapHidden', state.recapHidden);
    renderNews(Date.now());
  } else if (t.dataset.hist) {
    state.historyAll = t.dataset.hist === 'all';
    state.historyMore = false;
    renderHistory(Date.now());
  } else if (t.dataset.action === 'history-more') {
    state.historyMore = true;
    renderHistory(Date.now());
  } else if (t.dataset.lead) {
    state.leadMin = Number(t.dataset.lead);
    store.set('gpv.leadMin', state.leadMin);
    renderNotify();
    checkReminders(Date.now());
    syncPush();
  } else if (t.dataset.copy) {
    try {
      await navigator.clipboard.writeText(t.dataset.copy);
      toast('Посилання скопійовано');
    } catch {
      prompt('Скопіюйте посилання:', t.dataset.copy);
    }
  } else if (t.dataset.remove) {
    state.ownChannels = state.ownChannels.filter((s) => s.id !== t.dataset.remove);
    store.set('gpv.ownChannels', state.ownChannels);
    feed.forget(t.dataset.remove);
    renderSources();
  } else if (t.dataset.action === 'edit' || t.dataset.action === 'done') {
    state.editing = t.dataset.action === 'edit' && !state.editing;
    render();
  } else if (t.dataset.action === 'hide-nudge') {
    state.nudgeHidden = true;
    store.set('gpv.nudgeHidden', true);
    renderNudge();
  } else if (t.dataset.action === 'enable' || t.dataset.action === 'push-on') {
    const result = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (result === 'granted' && Push.pushSupported()) await enablePush();
    else if (result === 'granted') {
      setMuted(false);
      notify('Сповіщення увімкнено', 'Попереджатиму про відключення вашої підчерги.', 'test');
      checkReminders(Date.now());
    }
    renderNotify();
    renderNudge();
  } else if (t.dataset.action === 'push-off') {
    await disableNotifications();
  } else if (t.dataset.action === 'test') {
    if (pushActive()) {
      try {
        await Push.sendTest(state.push.sub);
        toast('Надіслано. Сповіщення прийде за кілька секунд');
      } catch (err) {
        toast(`Сервер не надіслав сповіщення: ${err.message}`);
      }
    } else {
      notify('Сповіщення працюють', 'Так виглядатиме попередження про відключення.', 'test');
    }
  } else if (t.dataset.original) {
    if (!showOriginal.delete(t.dataset.original)) showOriginal.add(t.dataset.original);
    renderNews(Date.now());
  } else if (t.dataset.action === 'more-news') {
    state.newsLimit += NEWS_PAGE;
    renderNews(Date.now());
  } else if (t.id === 'refresh') {
    if (state.view === 'news') refreshNews(true);
    else if (state.view === 'transport') transit.refresh();
    else if (state.view === 'weather') maybeLoadWeather(Date.now(), true);
    else load({ manual: true });
  } else if (t.id === 'install' && state.installPrompt) {
    const promptEvent = state.installPrompt;
    state.installPrompt = null; // запит можна показати лише раз
    renderInstall();
    promptEvent.prompt();
  }
});

document.addEventListener('change', (e) => {
  const { pref, source } = e.target.dataset ?? {};
  if (pref) {
    state[pref] = e.target.checked;
    store.set(`gpv.${pref}`, state[pref]);
    if (pref === 'notifyOn') checkReminders(Date.now());
    if (pref !== 'translate') syncPush(); // переклад — справа лише цього пристрою, серверу про нього знати не треба
  } else if (source) {
    state.sourcesOn = { ...state.sourcesOn, [source]: e.target.checked };
    store.set('gpv.sources', state.sourcesOn);
    if (e.target.checked) refreshNews();
  }
});

// Стан розгорнутих новин зберігаємо, щоб оновлення стрічки їх не згортало (toggle не спливає, тому capture)
document.addEventListener('toggle', (e) => {
  const id = e.target.dataset?.id;
  if (!id) return;
  if (e.target.open) openNews.add(id);
  else openNews.delete(id);
}, true);

$('#add-channel').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#channel-input');
  const name = telegramName(input.value);
  if (!name) {
    toast('Вкажіть канал як @назва або t.me/назва');
    return;
  }
  const id = `tg-${name.toLowerCase()}`;
  if (!allSources().some((s) => s.id === id || s.tg?.toLowerCase() === name.toLowerCase())) {
    state.ownChannels = [...state.ownChannels, { id, name: `@${name}`, group: 'own', tg: name }];
    store.set('gpv.ownChannels', state.ownChannels);
  }
  input.value = '';
  renderSources();
  toast(`Канал @${name} додано в розділ «Мої»`);
  refreshNews();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() > state.nextLoad - REFRESH_MS + 60_000) load(); // звіряли понад хвилину тому
  else tick();
  maybeLoadWeather();
  checkForUpdate(); // повернулися в застосунок: чи не вийшла нова версія
});
window.addEventListener('online', () => {
  load();
  if (pushActive() && state.push.error) syncPush();
  if (state.view === 'news') refreshNews();
  wx.triedAt = {}; // інтернет зʼявився: можна пробувати одразу
  maybeLoadWeather();
  checkForUpdate();
});

// ------------------------------------------------------------ оновлення застосунку
// Відкритий застосунок сам не перезавантажується, а на iPhone він може тижнями «спати» у фоні.
// Тож час від часу питаємо sw.js, чи не вийшла новіша версія, і пропонуємо оновитися одним дотиком.
const APP_VERSION = Number(new URL(import.meta.url).searchParams.get('v')) || 0;
const UPDATE_CHECK_MS = 30 * 60_000;  // як часто перевіряти, поки застосунок відкритий
const UPDATE_RECHECK_MS = 5 * 60_000; // не частіше, ніж раз на 5 хв (напр. при кожному поверненні з фону)
const upd = { checkedAt: Date.now(), checking: false, version: 0, notes: '', dismissed: 0 };

async function checkForUpdate({ force = false } = {}) {
  const now = Date.now();
  if (!APP_VERSION || upd.checking || !navigator.onLine || document.visibilityState !== 'visible') return;
  if (!force && now - upd.checkedAt < UPDATE_RECHECK_MS) return;
  upd.checking = true;
  upd.checkedAt = now;
  try {
    const res = await fetch(`sw.js?check=${now}`, { cache: 'no-store', signal: AbortSignal.timeout?.(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const release = L.parseRelease(await res.text());
    if (release && release.version > APP_VERSION) Object.assign(upd, { version: release.version, notes: release.notes });
  } catch (err) {
    console.warn('Не вдалося перевірити оновлення', err);
  }
  upd.checking = false;
  renderUpdate();
}

function renderUpdate() {
  const show = upd.version > APP_VERSION && upd.dismissed !== upd.version;
  $('#update').hidden = !show;
  if (show) $('#update-notes').textContent = upd.notes || 'Оновлення займе кілька секунд.';
}

$('#update-go').addEventListener('click', async (e) => {
  e.currentTarget.disabled = true;
  e.currentTarget.textContent = 'Оновлюю…';
  try { sessionStorage.setItem('gpv.updatingTo', String(upd.version)); } catch { /* приватний режим */ }
  // Спершу свіжа сторінка в кеш браузера, щоб перезавантаження не взяло стару копію
  try { await fetch(location.href.split('#')[0], { cache: 'reload' }); } catch { /* перезавантажимо як є */ }
  location.reload();
});
$('#update-close').addEventListener('click', () => {
  upd.dismissed = upd.version; // до наступного відкриття застосунку
  renderUpdate();
});

// Після оновлення: сказати, що вийшло, або (якщо сервер ще віддає стару версію) спробувати трохи згодом
{
  let target = 0;
  try { target = Number(sessionStorage.getItem('gpv.updatingTo')) || 0; sessionStorage.removeItem('gpv.updatingTo'); } catch { /* приватний режим */ }
  if (target && target <= APP_VERSION) toast('Застосунок оновлено');
  else if (target) {
    toast('Нова версія ще публікується. Спробуйте за кілька хвилин');
    upd.checkedAt = Date.now() - UPDATE_CHECK_MS + UPDATE_RECHECK_MS; // перевірити знову за 5 хв
  }
}

// ------------------------------------------------------------ встановлення
// Браузер надсилає beforeinstallprompt лише тоді, коли застосунок ще не встановлено
function renderInstall() {
  $('#install').hidden = !state.installPrompt || isInstalled();
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.installPrompt = e;
  renderInstall();
});
window.addEventListener('appinstalled', () => {
  state.installPrompt = null;
  renderInstall();
});
matchMedia('(display-mode: standalone)').addEventListener('change', renderInstall);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service worker не зареєстровано', err));
  // Дотик до push, коли застосунок уже відкритий: sw.js просить перейти куди треба (напр. #recap — до підсумку дня)
  navigator.serviceWorker.addEventListener('message', (e) => {
    const hash = e.data?.type === 'open' ? String(e.data.hash ?? '') : '';
    if (!/^#[a-z]+$/.test(hash)) return;
    if (location.hash === hash) route();
    else location.hash = hash;
  });
}

route();
load();
maybeLoadWeather();
initPush();
setInterval(tick, TICK_MS);
