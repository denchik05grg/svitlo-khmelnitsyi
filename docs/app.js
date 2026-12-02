import { LIVE_RELAY, TELEGRAM_BOT } from './config.js?v=2';
import * as L from './logic.js?v=2';
import { parseSchedule } from './parser.js?v=2';

const SOURCE_URL = 'https://hoe.com.ua/page/pogodinni-vidkljuchennja';
const SAVED_URL = 'data/schedule.json';
const REFRESH_MS = 5 * 60_000; // як часто звіряти графік, поки застосунок відкритий
const RETRY_MS = 2 * 60_000;   // коли пробувати ще раз, якщо звірити не вдалося
const TICK_MS = 15_000;        // як часто оновлювати відлік і перевіряти сповіщення
const LEAD_OPTIONS = [15, 30, 60, 0];

// ------------------------------------------------------------ збереження в браузері
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* приватний режим тощо */ }
  },
};

const state = {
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
};

// Посилання виду ?q=3.1 або ?q=2.2,3.1 одразу обирає підчерги (зручно, щоб поділитися)
const fromUrl = (new URLSearchParams(location.search).get('q') ?? '').split(',').filter((sq) => L.SUBQUEUES.includes(sq));
if (fromUrl.length) {
  state.subqueues = L.SUBQUEUES.filter((sq) => fromUrl.includes(sq));
  store.set('gpv.subqueues', state.subqueues);
  history.replaceState(null, '', location.pathname);
}

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () => navigator.standalone === true
  || ['standalone', 'minimal-ui', 'fullscreen'].some((mode) => matchMedia(`(display-mode: ${mode})`).matches);
const notifSupported = 'Notification' in window;
const canNotify = () => notifSupported && Notification.permission === 'granted';
const hasQueues = (day) => Object.keys(day?.queues ?? {}).length > 0;

// Перемальовує блок лише тоді, коли він змінився, щоб не збивати фокус і читання з екрана
const painted = new Map();
function put(sel, html) {
  if (painted.get(sel) === html) return;
  painted.set(sel, html);
  $(sel).innerHTML = html;
}

function dayWord(isoDate, nowMs = Date.now()) {
  const today = L.kyivDate(nowMs);
  if (isoDate === today) return 'сьогодні';
  if (isoDate === L.addDays(today, 1)) return 'завтра';
  return L.fmtDay(isoDate, { capital: false });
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

function bar(intervals, nowMin, slim = false) {
  const parts = segments(intervals).map(([s, e, out]) =>
    `<i${out ? ' class="out"' : ''} style="left:calc(${(s / 14.4).toFixed(3)}% + 1px);width:calc(${((e - s) / 14.4).toFixed(3)}% - 2px)" title="${L.fmtInterval([s, e])} ${out ? 'без світла' : 'світло є'}"></i>`).join('');
  const now = nowMin == null ? '' : `<span class="now" style="left:${(nowMin / 14.4).toFixed(3)}%"></span>`;
  return `<div class="bar${slim ? ' slim' : ''}" role="img" aria-label="${esc(barLabel(intervals))}">${parts}${now}</div>`;
}

const TICKS = `<div class="ticks" aria-hidden="true">${[0, 6, 12, 18, 24].map((h) => `<span style="left:${h / 0.24}%">${h}</span>`).join('')}</div>`;
const LEGEND = '<div class="legend"><span><i></i>світло є</span><span><i class="out"></i>без світла</span></div>';

/** Циферблат на 24 години: північ угорі, полудень унизу. */
function dial(intervals, nowMin) {
  const C = 180, R = 138;
  const point = (min, r) => {
    const a = (min / 1440) * 2 * Math.PI - Math.PI / 2;
    return [C + r * Math.cos(a), C + r * Math.sin(a)].map((v) => v.toFixed(2));
  };
  const parts = segments(intervals);
  const ring = parts.length === 1
    ? `<circle class="full ${parts[0][2] ? 'out' : 'lit'}" cx="${C}" cy="${C}" r="${R}"/>`
    : parts.map(([s, e, out]) => {
      const a = s + 2, b = e - 2; // проміжок між відрізками
      return `<path class="${out ? 'out' : 'lit'}" d="M${point(a, R)} A${R} ${R} 0 ${b - a > 720 ? 1 : 0} 1 ${point(b, R)}"/>`;
    }).join('');
  const labels = [0, 6, 12, 18].map((h) => {
    const [x, y] = point(h * 60, 166);
    return `<text x="${x}" y="${y}">${h}</text>`;
  }).join('');
  const [mx, my] = point(nowMin, R);
  return `<svg viewBox="0 0 360 360" role="img" aria-label="${esc(barLabel(intervals))}">${ring}${labels}<circle class="marker" cx="${mx}" cy="${my}" r="12"/></svg>`;
}

// ------------------------------------------------------------ верх екрана
function renderStage(nowMs) {
  const sqs = state.subqueues;
  if (!sqs.includes(state.active)) state.active = sqs[0] ?? null;
  const sq = state.active;
  const edit = `<button type="button" class="stage-btn edit" data-action="edit" aria-expanded="${state.editing}">Змінити</button>`;
  put('#mine', !sq ? '' : sqs.length === 1
    ? `<strong>Підчерга ${sq}</strong>${edit}`
    : sqs.map((x) => `<button type="button" class="stage-btn" data-active="${x}" aria-pressed="${x === sq}" aria-label="Підчерга ${x}">${x}</button>`).join('') + edit);

  let mode = 'none', html, spoken = '';
  if (!sq) {
    html = message('Коли вимкнуть світло?', 'Оберіть свою підчергу, і тут буде відлік до наступного відключення.');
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
      let count = '', sub = 'Більше відключень у графіку немає';
      if (target) {
        const left = Math.max(1, Math.ceil((target - nowMs) / 60_000));
        count = `<div class="dial-count">${L.durationParts(left).map(([n, unit]) => `<b>${n}</b><span>${unit}</span>`).join('')}</div>`;
        sub = `${st.kind === 'off' ? 'до увімкнення' : 'до відключення'} ${L.when(target, nowMs)}`;
      }
      const intervals = L.getDay(state.data, L.kyivDate(nowMs)).queues[sq] ?? [];
      html = `<div class="dial">${dial(intervals, L.kyivMinutes(nowMs))}<div class="dial-text">
        <div class="dial-state">${title}</div>${count}<div class="dial-sub">${sub}</div></div></div>`;
      spoken = `Підчерга ${sq}. ${title}. ${target ? `${st.kind === 'off' ? 'Увімкнення' : 'Відключення'} ${L.when(target, nowMs)}` : sub}.`;
    }
  }
  put('#dial', html);
  put('#live', spoken);
  const stage = $('#stage');
  if (stage.dataset.state !== mode) stage.dataset.state = mode;
  $('meta[name="theme-color"]').content = getComputedStyle(stage).getPropertyValue('--stage-edge').trim();
}

const message = (title, text) => `<div class="stage-message"><h1>${esc(title)}</h1><p>${esc(text)}</p></div>`;

function renderFresh(nowMs) {
  let text = '';
  const saved = state.data && `${dayWord(L.kyivDate(state.data.asOf), nowMs)} о ${L.kyivHM(state.data.asOf)}`;
  if (state.check === 'running') text = state.data ? 'Звіряю з hoe.com.ua…' : '';
  else if (state.check === 'ok') text = `${state.active ? 'За графіком. ' : ''}Звірено з hoe.com.ua ${saved}`;
  else if (state.data) text = `${navigator.onLine ? 'Не вдалося звірити з hoe.com.ua.' : 'Немає інтернету.'} Графік збережено ${saved}`;
  put('#fresh', esc(text));
}

// ------------------------------------------------------------ картки
function renderPicker() {
  const empty = !state.subqueues.length;
  $('#picker').hidden = !empty && !state.editing;
  $('#pick-done').hidden = empty;
  const chips = $('#chips');
  if (!chips.children.length) {
    chips.innerHTML = L.SUBQUEUES.map((sq) => `<button type="button" class="chip" data-sq="${sq}">${sq}</button>`).join('');
  }
  for (const chip of chips.children) chip.setAttribute('aria-pressed', state.subqueues.includes(chip.dataset.sq));
}

function selectedDate(nowMs) {
  const today = L.kyivDate(nowMs);
  return state.tab === 'tomorrow' ? L.addDays(today, 1) : today;
}

const outagesWord = (n) => (n >= 1 && n <= 4 ? 'відключення' : 'відключень');

function slot([s, e], dayIso, nowMs, isToday, isNext) {
  const start = L.kyivTime(dayIso, s), end = L.kyivTime(dayIso, e);
  let cls = '', note = '';
  if (isToday && end <= nowMs) { cls = 'past'; note = 'минуло'; }
  else if (isToday && start <= nowMs) { cls = 'current'; note = `ще ${L.fmtDuration(Math.ceil((end - nowMs) / 60_000))}`; }
  else if (isToday) { cls = isNext ? 'soon' : ''; note = L.fmtIn(start, nowMs); }
  return `<li class="${cls}"><div><b>${L.fmtInterval([s, e])}</b><small>${L.fmtDuration(e - s)}</small></div><span>${note}</span></li>`;
}

function renderDay(nowMs) {
  const today = L.kyivDate(nowMs);
  put('#tabs', [['today', 'Сьогодні'], ['tomorrow', 'Завтра']].map(([id, label]) =>
    `<button type="button" data-tab="${id}" aria-pressed="${state.tab === id}">${label}</button>`).join(''));

  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data, iso);
  if (!hasQueues(day)) {
    const missing = `Графік на ${L.fmtDay(iso, { capital: false })} ще не опублікували на hoe.com.ua.`;
    put('#day', `<p class="muted">${!state.data && state.loading ? 'Завантажую…' : esc(day ? day.text : missing)}</p>`);
    return;
  }
  if (!state.subqueues.length) {
    put('#day', '<p class="muted">Оберіть підчергу, щоб побачити свої відключення.</p>');
    return;
  }
  const isToday = iso === today;
  const nowMin = isToday ? L.kyivMinutes(nowMs) : null;
  put('#day', state.subqueues.map((sq) => {
    const intervals = day.queues[sq] ?? [];
    const summary = intervals.length
      ? `${intervals.length} ${outagesWord(intervals.length)}, разом ${L.fmtDuration(L.totalMinutes(intervals))}` : 'Відключень немає';
    const next = intervals.findIndex(([s]) => L.kyivTime(iso, s) > nowMs);
    const list = intervals.length
      ? `<ul class="slots">${intervals.map((i, n) => slot(i, iso, nowMs, isToday, n === next)).join('')}</ul>` : '';
    return `<div class="queue"><div class="queue-head"><strong>Підчерга ${sq}</strong><span>${summary}</span></div>${bar(intervals, nowMin)}${TICKS}${list}</div>`;
  }).join('') + LEGEND);
}

function renderAll(nowMs) {
  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data, iso);
  put('#all-date', esc(L.fmtDay(iso)));
  if (!hasQueues(day)) {
    put('#all', `<p class="muted">${!state.data && state.loading ? 'Завантажую…' : 'Графіка на цей день поки немає.'}</p>`);
    return;
  }
  const nowMin = iso === L.kyivDate(nowMs) ? L.kyivMinutes(nowMs) : null;
  const rows = L.SUBQUEUES.filter((sq) => sq in day.queues).map((sq) => {
    const intervals = day.queues[sq];
    return `<div class="all-row${state.subqueues.includes(sq) ? ' mine-row' : ''}"><b>${sq}</b><div>${bar(intervals, nowMin, true)}
      <small>${intervals.map((i) => `<span>${L.fmtInterval(i)}</span>`).join(', ') || 'без відключень'}</small></div></div>`;
  }).join('');
  put('#all', `<div class="all-row head"><span></span>${TICKS}</div>${rows}${LEGEND}`);
}

function renderNotify() {
  let perm;
  if (!notifSupported) {
    perm = `<p class="muted">${isIOS && !isInstalled()
      ? 'На iPhone сповіщення працюють лише у встановленому застосунку: «Поділитися» → «На початковий екран», потім відкрийте його звідти.'
      : 'Цей браузер не підтримує сповіщення.'}</p>`;
  } else if (Notification.permission === 'granted') {
    perm = '<div class="perm-row"><strong>Увімкнено</strong><button type="button" class="btn small" data-action="test">Перевірити</button></div>';
  } else if (Notification.permission === 'denied') {
    perm = '<p class="warn">Сповіщення заборонені. Дозвольте їх у налаштуваннях сайту в браузері.</p>';
  } else {
    perm = '<button type="button" class="btn primary" data-action="enable">Увімкнути сповіщення</button>';
  }
  put('#perm', perm);
  put('#leads', LEAD_OPTIONS.map((n) =>
    `<button type="button" data-lead="${n}" aria-pressed="${state.leadMin === n}">${n ? L.fmtDuration(n) : 'Ні'}</button>`).join(''));
  for (const input of document.querySelectorAll('[data-pref]')) input.checked = state[input.dataset.pref];

  const bot = TELEGRAM_BOT
    ? ` На заблокований телефон попередження надсилає <a href="https://t.me/${esc(TELEGRAM_BOT)}" target="_blank" rel="noopener">Telegram-бот</a>.` : '';
  put('#notify-hint', `Сповіщення приходять, поки застосунок відкритий або згорнутий. Якщо його закрити, вони не надійдуть.${bot}`);

  const rows = state.subqueues.map((sq) => {
    const url = new URL(`calendar/${sq}.ics`, location.href).href;
    return `<div class="cal-row"><strong>Підчерга ${sq}</strong><div>
      <a class="btn small" href="${esc(url.replace(/^https?:/, 'webcal:'))}">Підписатися</a>
      <button type="button" class="btn small" data-copy="${esc(url)}" title="Скопіювати посилання на календар">Копіювати</button></div></div>`;
  }).join('') || '<p class="muted">Спершу оберіть підчергу.</p>';
  put('#calendar', `<p class="hint">Календар нагадає за 30 хв, навіть коли застосунок закрито. Але зміни графіка потрапляють у нього
    із затримкою, іноді до доби, тому точний час звіряйте тут.</p>${rows}`);
}

function renderLive() {
  const now = Date.now();
  renderStage(now);
  renderFresh(now);
  renderDay(now);
  renderAll(now);
}

function render() {
  renderPicker();
  renderLive();
  renderNotify();
}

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
    const title = `${c.kind === 'new' ? 'Опубліковано' : 'Змінено'} графік на ${dayWord(c.date)}`;
    toast(title);
    if (state.notifyChanges) notify(title, L.describeDay(L.getDay(state.data, c.date), c.subqueues), `schedule:${c.date}`);
  }
}

function checkReminders(nowMs) {
  if (!state.data || !state.subqueues.length || !canNotify()) return;
  const sent = store.get('gpv.notified', {});
  for (const n of L.dueNotifications(state.data, state.subqueues, { leadMin: state.leadMin, notifyOn: state.notifyOn }, nowMs)) {
    if (sent[n.key]) continue;
    sent[n.key] = nowMs;
    notify(n.title, n.body, n.key);
  }
  for (const [key, ts] of Object.entries(sent)) if (nowMs - ts > 3 * 86_400_000) delete sent[key];
  store.set('gpv.notified', sent);
}

// ------------------------------------------------------------ дані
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

/** Поточна сторінка hoe.com.ua через посередника. */
async function fetchFromSource() {
  if (!LIVE_RELAY) throw new Error('посередника вимкнено в config.js');
  const asOf = Date.now();
  const res = await request(LIVE_RELAY + SOURCE_URL, { 'x-no-cache': 'true', 'x-return-format': 'html' });
  const days = parseSchedule(await res.text(), L.kyivDate(asOf));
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
  checkReminders(now);
}

// ------------------------------------------------------------ події
document.addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t) return;

  if (t.dataset.sq) {
    const sq = t.dataset.sq;
    const adding = !state.subqueues.includes(sq);
    state.subqueues = L.SUBQUEUES.filter((x) => (x === sq ? adding : state.subqueues.includes(x)));
    state.editing = true; // не ховати вибір, доки не натиснуто «Готово»
    if (adding) state.active = sq;
    store.set('gpv.subqueues', state.subqueues);
    store.set('gpv.active', state.active);
    resetChangeBaseline();
    render();
    checkReminders(Date.now());
  } else if (t.dataset.active) {
    state.active = t.dataset.active;
    store.set('gpv.active', state.active);
    renderLive();
  } else if (t.dataset.tab) {
    state.tab = t.dataset.tab;
    renderLive();
  } else if (t.dataset.lead) {
    state.leadMin = Number(t.dataset.lead);
    store.set('gpv.leadMin', state.leadMin);
    renderNotify();
    checkReminders(Date.now());
  } else if (t.dataset.copy) {
    try {
      await navigator.clipboard.writeText(t.dataset.copy);
      toast('Посилання скопійовано');
    } catch {
      prompt('Скопіюйте посилання:', t.dataset.copy);
    }
  } else if (t.dataset.action === 'edit' || t.dataset.action === 'done') {
    state.editing = t.dataset.action === 'edit' && !state.editing;
    render();
    if (state.editing) $('#picker').scrollIntoView({ block: 'nearest' });
  } else if (t.dataset.action === 'enable') {
    const result = await Notification.requestPermission();
    renderNotify();
    if (result === 'granted') {
      notify('Сповіщення увімкнено', 'Попереджатиму про відключення вашої підчерги.', 'test');
      checkReminders(Date.now());
    }
  } else if (t.dataset.action === 'test') {
    notify('Сповіщення працюють', 'Так виглядатиме попередження про відключення.', 'test');
  } else if (t.id === 'refresh') {
    load({ manual: true });
  } else if (t.id === 'install' && state.installPrompt) {
    const promptEvent = state.installPrompt;
    state.installPrompt = null; // запит можна показати лише раз
    renderInstall();
    promptEvent.prompt();
  }
});

document.addEventListener('change', (e) => {
  const pref = e.target.dataset?.pref;
  if (!pref) return;
  state[pref] = e.target.checked;
  store.set(`gpv.${pref}`, state[pref]);
  if (pref === 'notifyOn') checkReminders(Date.now());
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() > state.nextLoad - REFRESH_MS + 60_000) load(); // звіряли понад хвилину тому
  else tick();
});
window.addEventListener('online', () => load());
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', renderLive);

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

render();
load();
setInterval(tick, TICK_MS);
