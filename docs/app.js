import { LIVE_RELAY, SERVER_URL, TELEGRAM_BOT } from './config.js?v=8';
import * as L from './logic.js?v=8';
import { NewsFeed, NEWS_HOURS } from './news.js?v=8';
import { parseSchedule } from './parser.js?v=8';
import * as Push from './push.js?v=8';
import { NEWS_GROUPS, SOURCES, telegramName } from './sources.js?v=8';
import { LANG_NAMES, Translator } from './translate.js?v=8';
import * as W from './weather.js?v=8';

const SOURCE_URL = 'https://hoe.com.ua/page/pogodinni-vidkljuchennja';
const SAVED_URL = 'data/schedule.json';
const REFRESH_MS = 5 * 60_000; // як часто звіряти графік, поки застосунок відкритий
const RETRY_MS = 2 * 60_000;   // коли пробувати ще раз, якщо звірити не вдалося
const TICK_MS = 15_000;        // як часто оновлювати відлік і перевіряти сповіщення
const WEATHER_MS = 30 * 60_000;      // як часто оновлювати погоду
const WEATHER_RETRY_MS = 5 * 60_000; // коли пробувати ще раз, якщо погода не завантажилася
const LEAD_OPTIONS = [15, 30, 60, 0];
const VIEWS = ['power', 'news', 'settings'];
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
  installPrompt: null,
  push: { status: 'unknown', sub: null, error: '' }, // unknown (ще не перевірено) | off | on | busy | error
  newsGroup: store.get('gpv.newsGroup', 'all'),
  newsLimit: NEWS_PAGE,
  sourcesOn: store.get('gpv.sources', {}),
  ownChannels: store.get('gpv.ownChannels', []),
  translate: store.get('gpv.translate', true),
  weather: store.get('gpv.weather', true),
  nudgeHidden: store.get('gpv.nudgeHidden', false),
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
const canNotify = () => notifSupported && Notification.permission === 'granted';
const pushActive = () => state.push.status === 'on';
const hasQueues = (day) => Object.keys(day?.queues ?? {}).length > 0;
const prefs = () => ({ subqueues: state.subqueues, leadMin: state.leadMin, notifyOn: state.notifyOn, notifyChanges: state.notifyChanges });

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
    if (st.kind === 'unknown') {
      html = message('Графіка на сьогодні немає', 'На hoe.com.ua його ще не опублікували, або відключень не планують.');
    } else if (st.kind === 'text') {
      html = message('Сьогодні без графіка підчерг', st.text);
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
      const todayIso = L.kyivDate(nowMs);
      const intervals = L.getDay(state.data, todayIso).queues[sq] ?? [];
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
  if (!state.nudgeHidden && state.subqueues.length) {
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

function slot([s, e], dayIso, nowMs, isToday, isNext) {
  const start = L.kyivTime(dayIso, s), end = L.kyivTime(dayIso, e);
  let cls = '', note = '';
  if (isToday && end <= nowMs) { cls = 'past'; note = 'минуло'; }
  else if (isToday && start <= nowMs) { cls = 'current'; note = `зараз · ще ${L.fmtDuration(Math.ceil((end - nowMs) / 60_000))}`; }
  else if (isToday) { cls = isNext ? 'soon' : ''; note = L.fmtIn(start, nowMs); }
  return `<li class="${cls}"><span class="slot-dot" aria-hidden="true"></span><div class="slot-time"><b>${L.fmtInterval([s, e])}</b><small>${L.fmtDuration(e - s)}</small></div>${note ? `<span class="slot-note">${note}</span>` : ''}</li>`;
}

function renderDay(nowMs) {
  const today = L.kyivDate(nowMs);
  put('#tabs', [['today', 'Сьогодні'], ['tomorrow', 'Завтра']].map(([id, label]) =>
    `<button type="button" data-tab="${id}" aria-pressed="${state.tab === id}">${label}</button>`).join(''));

  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data, iso);
  if (!hasQueues(day)) {
    const missing = `Графік на ${L.fmtDay(iso, { capital: false })} ще не опублікували на hoe.com.ua.`;
    put('#day', `<p class="empty">${!state.data && state.loading ? 'Завантажую…' : esc(day ? day.text : missing)}</p>`);
    return;
  }
  if (!state.subqueues.length) {
    put('#day', '<p class="empty">Оберіть підчергу, щоб побачити свої відключення.</p>');
    return;
  }
  const isToday = iso === today;
  const nowMin = isToday ? L.kyivMinutes(nowMs) : null;
  put('#day', state.subqueues.map((sq) => {
    const intervals = day.queues[sq] ?? [];
    const summary = intervals.length
      ? `${intervals.length} ${outagesWord(intervals.length)} · ${L.fmtDuration(L.totalMinutes(intervals))}` : 'Відключень немає';
    const next = intervals.findIndex(([s]) => L.kyivTime(iso, s) > nowMs);
    const list = intervals.length
      ? `<ul class="slots">${intervals.map((i, n) => slot(i, iso, nowMs, isToday, n === next)).join('')}</ul>` : '';
    return `<div class="queue"><div class="queue-head"><strong>Підчерга ${sq}</strong><span>${summary}</span></div>${timeline(intervals, nowMin)}${TICKS}${list}</div>`;
  }).join('') + LEGEND);
}

function renderAll(nowMs) {
  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data, iso);
  put('#all-date', esc(L.fmtDay(iso)));
  if (!hasQueues(day)) {
    put('#all', `<p class="empty">${!state.data && state.loading ? 'Завантажую…' : 'Графіка на цей день поки немає.'}</p>`);
    return;
  }
  const nowMin = iso === L.kyivDate(nowMs) ? L.kyivMinutes(nowMs) : null;
  const rows = L.SUBQUEUES.filter((sq) => sq in day.queues).map((sq) => {
    const intervals = day.queues[sq];
    return `<div class="all-row${state.subqueues.includes(sq) ? ' mine-row' : ''}"><b>${sq}</b><div>${timeline(intervals, nowMin, true)}
      <small>${intervals.map((i) => `<span>${L.fmtInterval(i)}</span>`).join(', ') || 'без відключень'}</small></div></div>`;
  }).join('');
  put('#all', `<div class="all-row head"><span></span>${TICKS}</div>${rows}${LEGEND}`);
}

// ------------------------------------------------------------ погода
// Open-Meteo дозволяє запити з інших сайтів, тож телефон питає його напряму, без сервера. Остання копія
// зберігається, щоб погода була видна й без інтернету.
let forecast = store.get('gpv.forecast', null);
let weatherLoading = false, weatherFailed = false, weatherTriedAt = 0;

async function loadWeather() {
  weatherLoading = true;
  weatherTriedAt = Date.now();
  try {
    const res = await fetch(W.WEATHER_URL, { signal: AbortSignal.timeout?.(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    forecast = W.parseForecast(await res.json(), Date.now());
    store.set('gpv.forecast', forecast);
    weatherFailed = false;
  } catch (err) {
    console.warn('Погода не завантажилася', err);
    weatherFailed = true;
  }
  weatherLoading = false;
  renderWeather(Date.now());
}

/** Оновлює погоду, якщо копія старіша за пів години (і не пробували щойно). */
function maybeLoadWeather(now = Date.now()) {
  if (state.weather && !weatherLoading && now - (forecast?.asOf ?? 0) > WEATHER_MS && now - weatherTriedAt > WEATHER_RETRY_MS) loadWeather();
}

function renderWeather(nowMs) {
  $('#weather-card').hidden = !state.weather;
  if (!state.weather) return;
  put('#weather-place', esc(W.WEATHER_PLACE));
  const hours = W.upcomingHours(forecast, nowMs, 24);
  if (!hours.length) { // ще не завантажено або збережена копія зовсім застаріла
    put('#weather', `<p class="empty">${weatherFailed && !weatherLoading ? 'Погода не завантажилася. Спробую ще раз за кілька хвилин.' : 'Завантажую погоду…'}</p>`);
    return;
  }

  // «Зараз»: свіжі дані поточної погоди, а якщо копія старша за 3 години, то прогноз на цю годину
  const fresh = nowMs - forecast.asOf < 3 * 3_600_000;
  const now = fresh ? forecast.current : { ...hours[0], feels: null, wind: null };
  const desc = W.describeWeather(now.code, now.day);
  const today = forecast.days.find((d) => d.date === L.kyivDate(nowMs));
  const tomorrow = forecast.days.find((d) => d.date === L.addDays(L.kyivDate(nowMs), 1));
  const meta = [
    now.feels != null && `Відчувається як ${W.fmtTemp(now.feels)}`,
    now.wind != null && `Вітер ${Math.round(now.wind)} м/с`,
    today && `Сьогодні ${W.fmtRange(today.min, today.max)}`,
  ].filter(Boolean);

  // Відключення поруч із погодою: скільки буде на вулиці, коли не буде світла
  const sq = state.active;
  const outages = sq && state.data ? L.mergedOutages(state.data, sq) : [];
  const ow = W.outageWeather(forecast, outages, nowMs);
  const whose = state.subqueues.length > 1 ? ` (підчерга ${sq})` : '';
  let outLine = '';
  if (ow?.now) {
    outLine = `Зараз без світла до ${spanText(ow.start, ow.end).split('–')[1]}${whose}: на вулиці\u00a0${W.fmtRange(ow.min, ow.max)}`;
  } else if (ow) {
    const day = L.dayWord(L.kyivDate(ow.start), nowMs);
    outLine = `Відключення ${day} ${spanText(ow.start, ow.end)}${whose}: на вулиці\u00a0${W.fmtRange(ow.min, ow.max)}`;
  }

  let anyOut = false;
  const strip = hours.map((h, i) => {
    const out = W.hourOut(h.at, outages);
    anyOut ||= out;
    const d = W.describeWeather(h.code, h.day);
    const time = L.kyivHM(h.at);
    const label = `${i === 0 ? 'Зараз' : time}: ${W.fmtTemp(h.temp)}${d.text ? `, ${d.text.toLowerCase()}` : ''}${h.rain >= 30 ? `, опади ${h.rain}%` : ''}${out ? ', без світла' : ''}`;
    return `<li class="wx-hour${out ? ' out' : ''}${time === '00:00' && i ? ' midnight' : ''}" aria-label="${esc(label)}">
      <span>${i === 0 ? 'Зараз' : time}</span><i aria-hidden="true">${d.icon}</i><b>${W.fmtTemp(h.temp)}</b><small>${h.rain >= 30 ? `${h.rain}%` : ''}</small></li>`;
  }).join('');

  const updated = `${L.dayWord(L.kyivDate(forecast.asOf), nowMs)} ${L.atTime(L.kyivHM(forecast.asOf))}`;
  const oldStrip = $('#weather .wx-hours'), scrolled = oldStrip?.scrollLeft ?? 0; // не скидати прокрутку годин при оновленні
  put('#weather', `
    <div class="wx-now">
      <span class="wx-icon" aria-hidden="true">${desc.icon}</span>
      <div class="wx-main"><b>${W.fmtTemp(now.temp)}</b><span>${esc(desc.text)}</span></div>
      <ul class="wx-meta">${meta.map((m) => `<li>${m}</li>`).join('')}</ul>
    </div>
    ${outLine ? `<p class="wx-out"><i aria-hidden="true"></i>${outLine}</p>` : ''}
    <ul class="wx-hours" aria-label="Погода по годинах">${strip}</ul>
    ${anyOut ? `<div class="legend"><span><i class="out"></i>без світла${whose}</span></div>` : ''}
    ${tomorrow ? `<p class="wx-tomorrow">Завтра ${W.fmtRange(tomorrow.min, tomorrow.max)}${W.describeWeather(tomorrow.code).text ? `, ${W.describeWeather(tomorrow.code).text.toLowerCase()}` : ''}</p>` : ''}
    <p class="wx-source">Прогноз <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a> · оновлено ${updated}${weatherFailed ? ' · зараз не оновлюється' : ''}</p>`);
  const newStrip = $('#weather .wx-hours');
  if (newStrip && newStrip !== oldStrip && scrolled) newStrip.scrollLeft = scrolled;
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
  } else if (Notification.permission === 'default') {
    perm = '<button type="button" class="btn primary" data-action="enable">Увімкнути сповіщення</button>';
  } else if (Push.pushSupported()) {
    const { status, error } = state.push;
    if (status === 'on') {
      perm = `<div class="perm-row"><div><strong class="ok-dot">Увімкнено</strong><small>Приходять, навіть коли застосунок закрито</small></div>
        <div class="row-btns"><button type="button" class="btn small" data-action="test">Перевірити</button>
        <button type="button" class="btn small ghost" data-action="push-off">Вимкнути</button></div></div>`;
    } else if (status === 'busy' || status === 'unknown') {
      perm = `<p class="muted">${status === 'busy' ? 'Підключаю сповіщення…' : 'Перевіряю сповіщення…'}</p>`;
    } else {
      perm = `${status === 'error' ? `<p class="warn">Не вдалося підключити сповіщення: ${esc(error)}</p>` : ''}
        <button type="button" class="btn primary" data-action="push-on">Увімкнути сповіщення</button>`;
    }
  } else {
    perm = '<div class="perm-row"><div><strong class="ok-dot">Увімкнено</strong><small>Поки застосунок відкритий або згорнутий</small></div><button type="button" class="btn small" data-action="test">Перевірити</button></div>';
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
  put('#notify-hint', hint);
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

function renderNews(nowMs) {
  for (const s of allSources()) sourceById.set(s.id, s);
  const groups = NEWS_GROUPS.filter(([id]) => id !== 'own' || state.ownChannels.length);
  if (!groups.some(([id]) => id === state.newsGroup)) state.newsGroup = 'all';
  put('#news-groups', groups.map(([id, label]) =>
    `<button type="button" data-group="${id}" aria-pressed="${state.newsGroup === id}">${label}</button>`).join(''));

  const enabled = enabledSources();
  const visible = state.newsGroup === 'all' ? enabled : enabled.filter((s) => s.group === state.newsGroup);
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
    renderWeather(now);
    renderAll(now);
  } else if (state.view === 'news') {
    renderNews(now);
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

function showView(view) {
  state.view = VIEWS.includes(view) ? view : 'power';
  for (const el of document.querySelectorAll('main > .view')) el.hidden = el.dataset.view !== state.view;
  for (const a of document.querySelectorAll('[data-nav]')) {
    if (a.dataset.nav === state.view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  document.body.dataset.page = state.view; // не data-view: інакше рядок вище сховав би й саму сторінку
  render();
  if (state.view === 'news') refreshNews();
}

// #address (посилання «Знайдіть за адресою») відкриває пошук у «Налаштуваннях»
function route() {
  const hash = location.hash.slice(1);
  if (hash === 'address') {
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
    if (state.notifyChanges && !pushActive()) notify(title, L.describeDay(L.getDay(state.data, c.date), c.subqueues), `schedule:${c.date}`);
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
  if (!pushActive() || !state.push.sub) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => Push.sync(state.push.sub, prefs()).catch((err) => console.warn('Push: налаштування не збережено', err)), 700);
}

async function enablePush() {
  state.push = { status: 'busy', sub: null, error: '' };
  renderNotify();
  try {
    const sub = await Push.subscribe(prefs());
    state.push = { status: 'on', sub, error: '' };
    toast('Сповіщення увімкнено');
  } catch (err) {
    console.warn('Push не підключено', err);
    state.push = { status: 'error', sub: null, error: String(err?.message ?? err) };
  }
  renderNotify();
  renderNudge();
}

async function initPush() {
  if (!Push.pushSupported() || Notification.permission !== 'granted') return;
  try {
    const sub = await Push.getSubscription();
    // Без підписки показуємо кнопку: iPhone дозволяє підписатися лише після натискання
    state.push = { status: sub ? 'on' : 'off', sub, error: '' };
    renderNotify();
    renderNudge();
    if (sub) await Push.sync(sub, prefs()); // на випадок, якщо сервер забув підписку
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
  if (manual) toast(state.check === 'ok' ? 'Графік звірено з hoe.com.ua' : 'Не вдалося звірити графік');
}

function tick() {
  const now = Date.now();
  if (now >= state.nextLoad) load();
  else renderLive();
  if (state.view === 'news') refreshNews();
  checkReminders(now);
  maybeLoadWeather(now);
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
      notify('Сповіщення увімкнено', 'Попереджатиму про відключення вашої підчерги.', 'test');
      checkReminders(Date.now());
    }
    renderNotify();
    renderNudge();
  } else if (t.dataset.action === 'push-off') {
    await Push.unsubscribe(state.push.sub).catch(() => {});
    state.push = { status: 'off', sub: null, error: '' };
    renderNotify();
    toast('Сповіщення вимкнено');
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
    if (pref === 'weather') {
      renderWeather(Date.now());
      maybeLoadWeather();
    }
    // переклад і погода — справа лише цього пристрою, серверу про них знати не треба
    if (pref !== 'translate' && pref !== 'weather') syncPush();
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
});
window.addEventListener('online', () => {
  load();
  if (state.view === 'news') refreshNews();
  weatherTriedAt = 0; // інтернет зʼявився: можна пробувати одразу
  maybeLoadWeather();
});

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
}

route();
load();
maybeLoadWeather();
initPush();
setInterval(tick, TICK_MS);
