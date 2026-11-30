import { TELEGRAM_BOT } from './config.js';
import * as L from './logic.js';

const DATA_URL = 'data/schedule.json';
const REFRESH_MS = 5 * 60_000; // як часто перезавантажувати графік, поки застосунок відкритий
const TICK_MS = 30_000;        // як часто оновлювати статус і перевіряти сповіщення
const LEAD_OPTIONS = [15, 30, 60, 0];

// ------------------------------------------------------------ збереження налаштувань у браузері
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
  data: null,
  offline: false,
  loading: false,
  lastFetch: 0,
  tab: 'today',
  subqueues: store.get('gpv.subqueues', []).filter((sq) => L.SUBQUEUES.includes(sq)),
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
const notifSupported = 'Notification' in window;
const canNotify = () => notifSupported && Notification.permission === 'granted';
const calendarUrl = (sq) => new URL(`calendar/${sq}.ics`, location.href).href;

function dayWord(isoDate, nowMs = Date.now()) {
  const today = L.kyivDate(nowMs);
  if (isoDate === today) return 'сьогодні';
  if (isoDate === L.addDays(today, 1)) return 'завтра';
  return L.fmtDay(isoDate, { capital: false });
}

// ------------------------------------------------------------ шматки розмітки
function timeline(intervals, nowMin, { slim = false } = {}) {
  const segs = intervals.map(([s, e]) => {
    const a = Math.max(0, s), b = Math.min(1440, e);
    return `<span class="seg" style="left:${(a / 14.4).toFixed(3)}%;width:${((b - a) / 14.4).toFixed(3)}%"></span>`;
  }).join('');
  const now = nowMin == null ? '' : `<span class="now" style="left:${(nowMin / 14.4).toFixed(3)}%"></span>`;
  const label = intervals.length ? `Без світла: ${intervals.map(L.fmtInterval).join(', ')}` : 'Відключень не заплановано';
  return `<div class="timeline${slim ? ' slim' : ''}" role="img" aria-label="${esc(label)}">${segs}${now}</div>`;
}

const TICKS = '<div class="ticks" aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>';

function selectedDate(nowMs) {
  const today = L.kyivDate(nowMs);
  return state.tab === 'tomorrow' ? L.addDays(today, 1) : today;
}

// ------------------------------------------------------------ рендер
function renderChips() {
  $('#chips').innerHTML = L.SUBQUEUES.map((sq) =>
    `<button type="button" class="chip" data-sq="${sq}" aria-pressed="${state.subqueues.includes(sq)}">${sq}</button>`,
  ).join('');
}

function renderStatus(nowMs) {
  const box = $('#status');
  if (!state.subqueues.length) {
    box.innerHTML = `<article class="status prompt"><div class="status-dot"></div><div>
      <div class="status-main">Оберіть свою підчергу вище</div>
      <div class="status-sub muted">Тоді тут буде видно, чи є зараз світло, і коли наступне відключення.</div></div></article>`;
    return;
  }
  if (!state.data) {
    box.innerHTML = `<article class="status"><div class="status-dot"></div><div><div class="status-main">Завантаження…</div></div></article>`;
    return;
  }
  box.innerHTML = state.subqueues.map((sq) => {
    const st = L.statusAt(state.data, sq, nowMs);
    let cls = '', main = '', sub = '';
    if (st.kind === 'off') {
      cls = 'off'; main = 'Світла немає';
      sub = `Зʼявиться ${L.when(st.until, nowMs)} · ${L.fmtIn(st.until, nowMs)}`;
    } else if (st.kind === 'on') {
      cls = 'on'; main = 'Світло є';
      sub = st.next ? `Наступне відключення ${L.when(st.next, nowMs)} · ${L.fmtIn(st.next, nowMs)}`
        : 'Більше відключень у графіку немає';
    } else if (st.kind === 'text') {
      main = 'Сьогодні'; sub = esc(st.text);
    } else {
      main = 'Графіка на сьогодні немає'; sub = 'Застосунок покаже його, щойно він зʼявиться на hoe.com.ua.';
    }
    return `<article class="status ${cls}"><div class="status-dot"></div><div>
      <div class="status-sq">Підчерга ${sq}</div><div class="status-main">${main}</div>
      <div class="status-sub">${sub}</div></div></article>`;
  }).join('');
}

function renderDay(nowMs) {
  const today = L.kyivDate(nowMs);
  const tomorrow = L.addDays(today, 1);
  $('#tabs').innerHTML = [['today', 'Сьогодні', today], ['tomorrow', 'Завтра', tomorrow]].map(([id, label, iso]) =>
    `<button type="button" role="tab" data-tab="${id}" aria-selected="${state.tab === id}">${label} <small>${L.fmtDayShort(iso).split(' ')[1]}</small></button>`,
  ).join('');

  const box = $('#day');
  if (!state.data) { box.innerHTML = '<p class="muted">Завантаження…</p>'; return; }
  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data, iso);
  if (!day) {
    box.innerHTML = `<p class="empty">Графік на ${esc(L.fmtDay(iso, { capital: false }))} ще не опубліковано.</p>
      <p class="hint">Застосунок покаже його, щойно він зʼявиться на hoe.com.ua${state.notifyChanges && canNotify() ? ', і надішле сповіщення' : ''}.</p>`;
    return;
  }
  if (!Object.keys(day.queues).length) { box.innerHTML = `<p class="empty">${esc(day.text)}</p>`; return; }
  if (!state.subqueues.length) {
    box.innerHTML = '<p class="empty muted">Оберіть підчергу вище, щоб бачити свій графік. Графік усіх підчерг — нижче.</p>';
    return;
  }
  const nowMin = iso === today ? L.kyivMinutes(nowMs) : null;
  box.innerHTML = state.subqueues.map((sq) => {
    const iv = day.queues[sq] ?? [];
    const head = `<div class="sq-head"><strong>Підчерга ${sq}</strong><span class="muted">${iv.length ? `без світла ${L.fmtDuration(L.totalMinutes(iv))}` : ''}</span></div>`;
    const list = iv.length
      ? `<ul class="intervals">${iv.map((i) => `<li>${L.fmtInterval(i)}</li>`).join('')}</ul>`
      : '<p class="empty">✅ Відключень не заплановано</p>';
    return `<div class="sq-block">${head}${timeline(iv, nowMin)}${TICKS}${list}</div>`;
  }).join('');
}

function renderAll(nowMs) {
  const box = $('#all');
  if (!state.data) { box.innerHTML = '<p class="muted">Завантаження…</p>'; return; }
  const iso = selectedDate(nowMs);
  const day = L.getDay(state.data, iso);
  if (!day || !Object.keys(day.queues).length) {
    box.innerHTML = `<p class="muted">${day ? esc(day.text) : `Графік на ${esc(L.fmtDay(iso, { capital: false }))} ще не опубліковано.`}</p>`;
    return;
  }
  const nowMin = iso === L.kyivDate(nowMs) ? L.kyivMinutes(nowMs) : null;
  const rows = L.SUBQUEUES.filter((sq) => sq in day.queues).map((sq) => {
    const iv = day.queues[sq];
    const mine = state.subqueues.includes(sq) ? ' all-mine' : '';
    return `<div class="all-label${mine}">${sq}</div><div class="${mine}">${timeline(iv, nowMin, { slim: true })}
      <div class="all-row-text">${iv.map(L.fmtInterval).join(', ') || 'без відключень'}</div></div>`;
  }).join('');
  box.innerHTML = `<p class="all-date">${esc(L.fmtDay(iso))}</p><div class="all-grid"><div></div>${TICKS}${rows}</div>`;
}

function renderNotify() {
  let perm;
  if (!notifSupported) {
    perm = `<p class="muted">Цей браузер не підтримує сповіщення.${isIOS
      ? ' На iPhone додайте застосунок на початковий екран («Поділитися» → «На початковий екран») і відкрийте його звідти.' : ''}</p>`;
  } else if (Notification.permission === 'granted') {
    perm = '<div class="row"><span class="ok">✅ Сповіщення увімкнено</span><button type="button" class="btn small" data-action="test">Перевірити</button></div>';
  } else if (Notification.permission === 'denied') {
    perm = '<p class="warn">Сповіщення заборонені. Дозвольте їх у налаштуваннях сайту в браузері.</p>';
  } else {
    perm = '<button type="button" class="btn primary" data-action="enable">🔔 Увімкнути сповіщення</button>';
  }

  const leads = LEAD_OPTIONS.map((n) =>
    `<button type="button" role="radio" data-lead="${n}" aria-checked="${state.leadMin === n}">${n ? L.fmtDuration(n) : 'Вимк.'}</button>`,
  ).join('');

  const tg = TELEGRAM_BOT
    ? ` або підключіть <a href="https://t.me/${esc(TELEGRAM_BOT)}" target="_blank" rel="noopener">Telegram-бота</a>` : '';

  const calendars = state.subqueues.length
    ? state.subqueues.map((sq) => {
      const url = calendarUrl(sq);
      return `<div class="cal-row"><strong>Підчерга ${sq}</strong><div class="cal-actions">
        <a class="btn small" href="${esc(url.replace(/^https?:/, 'webcal:'))}">Підписатися</a>
        <button type="button" class="btn small" data-copy="${esc(url)}" title="Скопіювати посилання на календар">Копіювати</button></div></div>`;
    }).join('')
    : '<p class="muted">Оберіть підчергу, щоб отримати посилання на календар.</p>';

  $('#notify').innerHTML = `${perm}
    <div class="field"><span>Попереджати про відключення</span>
      <div class="segmented" role="radiogroup" aria-label="За скільки попереджати">${leads}</div></div>
    <label class="check"><input type="checkbox" data-pref="notifyOn"${state.notifyOn ? ' checked' : ''}>
      <span>Повідомляти, коли за графіком повертається світло</span></label>
    <label class="check"><input type="checkbox" data-pref="notifyChanges"${state.notifyChanges ? ' checked' : ''}>
      <span>Повідомляти про новий або змінений графік</span></label>
    <p class="hint">Сповіщення приходять, поки застосунок відкритий (його можна згорнути). Щоб отримувати нагадування навіть
      на заблокованому телефоні, підпишіться на календар${tg}.</p>
    <h3>📅 Календар</h3>
    <p class="hint" style="margin-top:0">Відключення зʼявляться в календарі телефона з нагадуванням за 30 хв і оновлюватимуться самі.
      Apple Календар і Outlook перевіряють зміни щогодини, Google Календар — рідше (до доби).</p>
    ${calendars}`;
}

function renderFooter() {
  const el = $('#updated');
  if (!state.data) { el.textContent = state.offline ? 'Не вдалося завантажити графік.' : 'Завантаження графіка…'; return; }
  const ms = Date.parse(state.data.updated_at);
  el.textContent = `Графік змінювався ${L.fmtDayShort(L.kyivDate(ms))} о ${L.kyivHM(ms)}.`;
}

function renderBanner() {
  const el = $('#banner');
  el.hidden = !state.offline;
  el.textContent = state.data ? 'Немає зʼєднання — показано збережений графік.' : 'Немає зʼєднання з інтернетом.';
}

function renderLive() {
  const now = Date.now();
  renderStatus(now);
  renderDay(now);
  renderAll(now);
}

function render() {
  renderChips();
  renderLive();
  renderNotify();
  renderFooter();
  renderBanner();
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
    const title = `${c.kind === 'new' ? '📅 Опубліковано' : '✏️ Змінено'} графік на ${dayWord(c.date)}`;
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
async function load({ manual = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  $('#refresh').classList.add('spinning');
  try {
    const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
    state.offline = false;
    store.set('gpv.data', state.data);
  } catch (err) {
    console.warn('Не вдалося завантажити графік', err);
    state.offline = true;
    state.data ??= store.get('gpv.data', null);
  } finally {
    state.loading = false;
    state.lastFetch = Date.now();
    $('#refresh').classList.remove('spinning');
  }
  checkScheduleChanges();
  render();
  checkReminders(Date.now());
  if (manual) toast(state.offline ? 'Немає зʼєднання' : 'Графік оновлено');
}

function tick() {
  const now = Date.now();
  if (now - state.lastFetch > REFRESH_MS) { load(); return; }
  renderLive();
  checkReminders(now);
}

// ------------------------------------------------------------ події
document.addEventListener('click', async (e) => {
  const t = e.target.closest('button, a');
  if (!t) return;

  if (t.dataset.sq) {
    const sq = t.dataset.sq;
    state.subqueues = state.subqueues.includes(sq)
      ? state.subqueues.filter((x) => x !== sq)
      : L.SUBQUEUES.filter((x) => x === sq || state.subqueues.includes(x));
    store.set('gpv.subqueues', state.subqueues);
    resetChangeBaseline();
    render();
    checkReminders(Date.now());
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
  } else if (t.dataset.action === 'enable') {
    const result = await Notification.requestPermission();
    renderNotify();
    renderDay(Date.now());
    if (result === 'granted') {
      notify('🔔 Сповіщення увімкнено', 'Попереджатиму про відключення вашої підчерги.', 'test');
      checkReminders(Date.now());
    }
  } else if (t.dataset.action === 'test') {
    notify('✅ Сповіщення працюють', 'Так виглядатиме попередження про відключення.', 'test');
  } else if (t.id === 'refresh') {
    load({ manual: true });
  } else if (t.id === 'install' && state.installPrompt) {
    state.installPrompt.prompt();
    await state.installPrompt.userChoice;
    state.installPrompt = null;
    t.hidden = true;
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
  if (Date.now() - state.lastFetch > 60_000) load();
  else tick();
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.installPrompt = e;
  $('#install').hidden = false;
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service worker не зареєстровано', err));
}

render();
load();
setInterval(tick, TICK_MS);
