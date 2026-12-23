// Карта завантажується лише під час першого відкриття вкладки.
import { kyivHM } from './logic.js?v=15';
import { traffic, position, routeKey } from './motion.js?v=15';
import { setupTrips } from './trip-ui.js?v=15';
import { arrivals, linkStops, stopName } from './arrivals.js?v=15';

const CITY = [49.422, 26.987];
const MIN = 60_000;
const PAGE = 20;
const typeName = { bus: 'Автобус', trolleybus: 'Тролейбус' };
const compare = new Intl.Collator('uk', { numeric: true, sensitivity: 'base' });
const point = (x) => [x.lat, x.lon];
const onMap = (x) => x && Number.isFinite(x.lat) && Number.isFinite(x.lon)
  && x.lat > 49.18 && x.lat < 49.65 && x.lon > 26.6 && x.lon < 27.5;
const stopKey = (s) => `stop:${s.lat}:${s.lon}`;

export function recentVehicles(rows, now) {
  return rows.filter((v) => onMap(v) && Object.hasOwn(typeName, v.type) && typeof v.route === 'string'
    && Number.isFinite(v.time) && now - v.time < 10 * MIN && v.time <= now + MIN);
}

// Групуємо окремо автобус і тролейбус, навіть коли обидва мають номер 15.
export function routesOf(vehicles, directions = []) {
  const routes = new Map();
  for (const d of directions) {
    const id = routeKey(d);
    if (!routes.has(id)) routes.set(id, { id, type: d.type, route: d.route, name: d.name, count: 0 });
  }
  for (const v of vehicles) {
    const id = routeKey(v);
    if (!routes.has(id)) routes.set(id, { id, type: v.type, route: v.route, name: v.name || '', count: 0 });
    routes.get(id).count++;
  }
  return [...routes.values()].sort((a, b) => compare.compare(a.route, b.route) || compare.compare(a.type, b.type));
}

// Поруч розташовані машини не перекривають одна одну на оглядовій карті.
export function groupPins(rows, project) {
  const groups = [];
  for (const v of rows) {
    const { x, y } = project(point(v));
    const near = groups.find((g) => Math.abs(g.x - x) < 40 && Math.abs(g.y - y) < 32);
    if (near) near.items.push(v);
    else groups.push({ x, y, items: [v] });
  }
  return groups.map((g) => g.items);
}

export function createTransport({ store, esc, toast }) {
  const $ = (s) => document.querySelector(s);
  const search = $('#tr-search'), list = $('#tr-list'), reset = $('#tr-reset');
  const select = $('#tr-direction'), pathNote = $('#tr-path');
  let directions = [], shapes = {}, timetable, updated = '', source = '';
  const panel = $('#tr-arrivals'), itinerary = $('#tr-itinerary'), sequence = $('#tr-sequence'), swap = $('#tr-swap');
  let direction, line, openStop, boardMinute, scheduleFailed = false, routeStops = [], extraStops = [];
  const saved = store.get('gpv.transport.favorites', []);
  const favorites = new Set(Array.isArray(saved) ? saved : []);
  const base = document.querySelector('meta[name="transport-api"]')?.content ?? 'https://svitlo-transport.sitessssssss.workers.dev';
  let motion, animation, planning=false;
  const forecast = (d,i,at) => motion?.forecast(d,i,at);
  function updateMovement() {
    motion = traffic(vehicles,directions,shapes,Date.now(),store);
    if (openStop) updateBoard();
  }
  let active = false, mode = 'routes', onlyFavs = false, limit = PAGE, selected = '';
  let map, leaflet, ready, tiles, pins, stations, locationPin, user;
  let vehicles = [], stops = [], gpsFailed = false, stopsFailed = false;
  let timer, loading, stopsAt = 0, searchRows = [], lastList = '', lastPins = '', lastStops = '';
  const awake = () => active && !document.hidden;
  const label = (r) => `${typeName[r.type]} №${r.route}`;
  const message = (text) => { $('#tr-map-error').textContent = text; };
  const trips = setupTrips({
    esc,
    context: () => ({map, directions, shapes, stops:stops.concat(extraStops), forecast}),
    begin() {
      planning=true;
      selected='';
      clearPath();
      map.closePopup();
      $('#view-transport').classList.add('planning');
      stations.clearLayers(); pins.clearLayers();
      lastPins=lastStops='';
      render();
    },
    finish() {
      planning=false;
      $('#view-transport').classList.remove('planning');
      render();
    },
  });

  async function initMap() {
    await import('./vendor/leaflet-1.9.4/leaflet.js');
    leaflet = window.L;
    map = leaflet.map('tr-map', {
      minZoom: 10, maxZoom: 18, zoomControl: false, scrollWheelZoom: false, preferCanvas: true,
      inertia: false, zoomSnap: .5, zoomDelta: 1, markerZoomAnimation: false,
      maxBounds: [[49.1, 26.45], [49.75, 27.6]],
    }).setView(CITY, 12);
    leaflet.control.zoom({ position: 'topright', zoomInTitle: 'Наблизити', zoomOutTitle: 'Віддалити' }).addTo(map);
    map.attributionControl.setPrefix(false);
    tiles = leaflet.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    });
    let tilesOK = false;
    tiles.on('tileload', () => { tilesOK = true; message(''); });
    tiles.on('load', () => {
      message(tilesOK ? '' : 'Карта не завантажилася. Списком нижче можна користуватися.');
      tilesOK = false;
    });
    if (awake()) tiles.addTo(map);
    stations = leaflet.layerGroup().addTo(map);
    pins = leaflet.layerGroup().addTo(map);
    map.on('zoomend', render);
    map.on('click popupopen', closeBoard);
    map.on('click', e => {if(planning)trips.pick(e.latlng);});
    new ResizeObserver(() => { if (awake()) map.invalidateSize({ pan: false }); }).observe($('#tr-map'));
  }

  function drawStops() {
    if (!stations || !awake()) return;
    const items = direction ? routeStops.filter(Boolean)
      : mode === 'stops' ? searchRows : map.getZoom() >= 14 ? stops.concat(extraStops) : [];
    const key = `${map.getZoom()}:${items.map(stopKey).join('|')}`;
    if (key === lastStops) return;
    lastStops = key;
    stations.clearLayers();
    for (const s of items) {
      leaflet.circleMarker(point(s), {
        radius: map.getZoom() >= 15 ? 7 : 5, weight: 2, color: '#264977', bubblingMouseEvents: false,
        fillColor: 'white', fillOpacity: 1,
      }).on('click', () => showBoard(s)).addTo(stations);
    }
  }

  function drawVehicles(live) {
    if (!pins || !awake()) return;
    const shown = mode === 'routes' ? new Set(searchRows.map((r) => r.id)) : null;
    const rows = live.filter((v) => selected ? routeKey(v) === selected : !shown || shown.has(routeKey(v)));
    const late = (v) => Date.now() - v.time >= 5 * MIN;
    const key = JSON.stringify([map.getZoom(), rows, rows.map(late), motion?.tracks.size]);
    if (key === lastPins) return;
    lastPins = key;
    pins.clearLayers();
    cancelAnimationFrame(animation);
    const moving = [];
    for (const group of groupPins(rows, (p) => map.project(p))) {
      const v = group[0], multi = group.length > 1;
      const title = multi ? `Машин поруч — ${group.length}` : label(v);
      const icon = leaflet.divIcon({
        className: `tr-pin tr-${multi ? 'group' : v.type}${group.every(late) ? ' tr-late' : ''}`,
        iconSize: multi ? [30, 30] : [36, 26], html: `<b>${multi ? group.length : esc(v.route)}</b>`,
      });
      const pin = leaflet.marker(point(v), { icon, title }).addTo(pins);
      const track = !multi && motion?.tracks.get(v);
      if (track && Date.now()-v.time < 120000) {
        pin.setLatLng(track.end.point);
        if (!v.animated && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          moving.push([pin,track.line]);
          Object.defineProperty(v,'animated',{ value:true });
        }
      }
      pin.getElement().setAttribute('aria-label', title);
      if (multi && map.getZoom() < map.getMaxZoom()) {
        pin.on('click', () => map.setView(point(v), Math.min(map.getZoom() + 2, map.getMaxZoom())));
      } else {
        pin.bindPopup(() => group.map((item) => {
          const m = Date.now()-item.time < 120000 && motion?.tracks.get(item);
          const next = m ? `<br>Наступна · ${esc(stopName(m.d.stops,m.next))}` : '';
          const speed = Number.isFinite(item.speed) ? ` · ${item.speed} км/год` : '';
          return `<b>${esc(label(item))}</b><br>${esc(m ? m.d.name : item.name)}${next}<br>GPS о ${kyivHM(item.time)}${speed}${late(item) ? ' · із затримкою' : ''}`;
        }).join('<hr>'), { maxHeight: 175, offset: [0, -12] });
      }
    }
    const start = performance.now();
    function tick(time) {
      const f = Math.max(0, Math.min(1,(time-start)/1800));
      for (const [pin,path] of moving) pin.setLatLng(position(path,f));
      if (f<1 && awake()) animation=requestAnimationFrame(tick);
    }
    if (moving.length) tick(start);
  }

  function render() {
    if (!awake()) return;
    const now = Date.now(), live = recentVehicles(vehicles, now);
    const latest = live.reduce((t, v) => Math.max(t, v.time), 0);
    const status = $('#tr-status');
    const delayed = live.some((v) => now - v.time >= 5 * MIN);
    status.classList.toggle('warn', gpsFailed || (!latest && !loading));
    status.textContent = latest
      ? `${gpsFailed ? 'Оновлення не вдалося. ' : ''}GPS-позицій — ${live.length} · Остання о ${kyivHM(latest)}${delayed ? '. Сірим позначено дані 5–10 хв давності.' : ''}`
      : gpsFailed ? 'GPS недоступний. Спробуйте оновити пізніше.'
        : vehicles.length ? 'Свіжих GPS-позицій немає.' : loading ? 'Отримую GPS-дані…' : 'Місто не передало GPS-позицій.';
    const query = search.value.trim().toLocaleLowerCase('uk');
    const routes = routesOf(live, directions);
    if (openStop && boardMinute !== Math.floor(now / MIN)) updateBoard();
    if (!selected && direction) clearPath();
    if (latest && source) status.textContent += source === 'dozor' ? ' · DozoR' : ' · My City';
    const isStop = mode === 'stops';
    const target = routes.find((r) => r.id === selected);
    reset.hidden = !selected;
    reset.textContent = selected ? `${target ? label(target) : 'Маршрут без GPS'}  ×` : '';
    const rows = isStop ? stops.concat(extraStops).map((s) => ({ ...s, id: stopKey(s), distance: user?.distanceTo(point(s)) })) : routes;
    if (isStop) rows.sort((a, b) => (a.distance - b.distance) || compare.compare(a.name, b.name));
    searchRows = rows.filter((r) => (!onlyFavs || favorites.has(r.id))
      && `${r.route || ''} ${r.name}`.toLocaleLowerCase('uk').includes(query));
    $('#tr-note').textContent = isStop && stopsFailed && !stops.length ? 'Не вдалося завантажити зупинки.'
      : !searchRows.length ? (onlyFavs ? 'Немає обраного серед доступних даних.' : query ? 'Нічого не знайдено.'
        : loading ? 'Завантажую…' : isStop ? 'Немає зупинок.' : 'Немає маршрутів зі свіжими координатами.')
        : isStop && user ? 'Спочатку найближчі зупинки. Відстань по прямій.' : '';
    const html = searchRows.slice(0, limit).map((r, i) => {
      const name = isStop ? r.name : label(r);
      const detail = isStop ? (user ? `${Math.round(r.distance)} м` : 'Зупинка') : `${typeName[r.type]} · на карті ${r.count}`;
      const badge = isStop ? '<span class="tr-stop-dot"></span>' : `<b class="tr-badge tr-${r.type}">${esc(r.route)}</b>`;
      return `<div class="tr-row"><button type="button" class="tr-open" data-tr-row="${i}" aria-pressed="${r.id === selected}">
        ${badge}<span>${esc(r.name || name)}<small>${esc(detail)}</small></span></button>
        <button type="button" class="tr-star" data-tr-star="${i}" aria-pressed="${favorites.has(r.id)}" aria-label="Обране · ${esc(name)}">${favorites.has(r.id) ? '★' : '☆'}</button></div>`;
    }).join('');
    if (lastList !== html) { list.innerHTML = html; lastList = html; }
    $('#tr-more').hidden = searchRows.length <= limit;
    if(!planning) {
      drawVehicles(live);
      drawStops();
    }
  }

  async function get(path, key, signal) {
    const response = await fetch(base + path, { signal });
    if (!response.ok) throw new Error(String(response.status));
    const data = await response.json();
    if (!Array.isArray(data[key])) throw new Error('Невідома відповідь');
    if (key === 'vehicles') source = data.source;
    return data[key];
  }

  async function refresh(manual = true) {
    if (!awake() || loading) return;
    const controller = new AbortController();
    loading = controller;
    const timeout = setTimeout(() => controller.abort('timeout'), 15_000);
    if (manual) toast('Оновлюю транспорт…');
    const loadGPS = get('/transport', 'vehicles', controller.signal).then((rows) => {
      vehicles = rows;
      updateMovement();
      gpsFailed = false;
    }).catch(() => { if (loading === controller) gpsFailed = true; });
    const loadStops = async () => {
      if (Date.now() - stopsAt < (stopsFailed ? 5 : 1440) * MIN && !(manual && stopsFailed)) return;
      try {
        const rows = await get('/transport/stops', 'stops', controller.signal);
        stops = rows.filter((s) => onMap(s) && typeof s.name === 'string');
        indexStops();
        stopsFailed = false;
      } catch {
        if (loading !== controller) return;
        stopsFailed = true;
        if (!stops.length) {
          try {
            const res = await fetch('./data/transit-stops.json', { signal: controller.signal });
            if (!res.ok) return;
            const data = await res.json();
            stops = data.stops.filter(s => onMap(s) && typeof s.name === 'string');
            indexStops();
          } catch { /* Наступне оновлення повторить запит. */ }
        }
      }
      if (loading === controller) stopsAt = Date.now();
    };
    await Promise.all([loadGPS.then(render), loadStops().then(render), loadSchedule(controller.signal).then(render)]);
    clearTimeout(timeout);
    if (loading !== controller) return;
    loading = null;
    render();
    if (manual) toast(gpsFailed ? 'GPS не оновився' : 'Дані транспорту отримано');
  }

  function indexStops() {
    timetable = linkStops(directions, stops.concat(extraStops));
    if (openStop) updateBoard();
    if (direction) showItinerary();
  }

  async function loadSchedule(signal) {
    if (directions.length) return;
    const read = async file => {
      const res = await fetch(`./data/transit-${file}.json?v=15`, { signal });
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    };
    try {
      const [schedule, geometry] = await Promise.all([read('schedules'), read('shapes').catch(() => null)]);
      if (signal.aborted || !schedule.directions?.length) throw new Error();
      shapes = geometry?.directions ?? {};
      extraStops = geometry?.extraStops?.filter(onMap) ?? [];
      directions = schedule.directions;
      updated = schedule.updated.slice(0, 10).split('-').reverse().join('.');
      scheduleFailed = false;
      pathNote.textContent = '';
      for (const d of directions) select.add(new Option(`${label(d)} · ${d.name}`, d.id));
      indexStops();
      updateMovement();
    } catch {
      if (!awake()) return;
      scheduleFailed = true;
      pathNote.textContent = 'Не вдалося завантажити розклад. Спробуйте оновити.';
      if (openStop) updateBoard();
    }
  }

  function updateBoard() {
    const now = Date.now(), board = timetable?.board(openStop);
    boardMinute = Math.floor(now / MIN);
    const services = board?.services ?? [];
    const rows = arrivals(services, now);
    for (const { direction:d,stop } of services) {
      const at = forecast(d,d.stops.indexOf(stop),now);
      if (!at) continue;
      const i = rows.findIndex(r => r.direction===d);
      if (i>=0 && rows[i].gps && rows[i].at<=at) continue;
      rows[i<0 ? rows.length : i] = { direction:d, stop, at, gps:true, wait:Math.ceil((at-now)/MIN) };
    }
    rows.sort((a,b)=>a.at-b.at);
    if (direction) rows.sort((a, b) => Number(b.direction === direction) - Number(a.direction === direction));
    const hint = scheduleFailed ? 'Розклад недоступний.' : !directions.length ? 'Отримую розклад…'
      : !board ? 'Для цієї зупинки немає підтвердженого розкладу.'
        : !rows.length ? 'Рейсів на сьогодні й завтра немає.'
          : `Розклад від ${updated}${board.platforms.length > 1 ? '<br>Усі платформи поруч' : ''}`;
    const html = rows.map(({ direction: d, wait, at, tomorrow, gps }) => {
      const duration = wait < 60 ? `${wait} хв` : `${Math.floor(wait / 60)} год ${wait % 60} хв`;
      const time = tomorrow ? 'Завтра' : wait === 0 ? 'Зараз' : duration;
      const destination = esc(stopName(d.stops, d.stops.length - 1));
      return `<div class="tr-arrival"><button type="button" class="tr-badge tr-${d.type}" data-direction="${Number(d.id)}"
          aria-label="Показати на карті · ${esc(label(d))} → ${destination}">${esc(d.route)}</button>
        <span>${destination}
        <small>${typeName[d.type]} · ${kyivHM(at)}<br>${gps ? 'Прогноз GPS' : 'За розкладом'}</small></span><strong>${gps ? '≈ ' : ''}${time}</strong></div>`;
    }).join('');
    const oldScroll = panel.querySelector('.tr-departures')?.scrollTop || 0;
    $('#tr-times').innerHTML = `<div class="tr-board"><b>${esc(openStop.name)}</b><small>${hint}</small><div class="tr-departures">${html}</div></div>`;
    panel.querySelector('.tr-departures').scrollTop = oldScroll;
  }

  function closeBoard() {
    openStop = null;
    panel.hidden = true;
    $('#tr-times').replaceChildren();
    sequence.querySelector('[aria-current]')?.removeAttribute('aria-current');
  }

  function showBoard(stop) {
    map.closePopup();
    closeBoard();
    openStop = stop;
    panel.classList.toggle('tr-top', map.latLngToContainerPoint(point(stop)).y > map.getSize().y / 2);
    panel.hidden = false;
    updateBoard();
    const i = routeStops.indexOf(stop);
    if (i >= 0) sequence.children[i].firstElementChild.setAttribute('aria-current', 'stop');
  }
  $('#tr-dismiss').onclick = closeBoard;
  panel.onclick = event => {
    const button = event.target.closest('button[data-direction]');
    if (button) chooseById(button.dataset.direction);
  };
  $('#tr-map').addEventListener('keydown', e => { if (e.key === 'Escape') closeBoard(); });

  function clearPath() {
    closeBoard();
    itinerary.hidden = swap.hidden = true;
    routeStops = [];
    sequence.replaceChildren();
    line?.remove();
    direction = line = null;
    select.value = '';
    if (!scheduleFailed) pathNote.textContent = '';
  }

  function showItinerary() {
    const groups = timetable.stations.get(direction.id) ?? [];
    const locations = shapes[direction.id]?.locations;
    routeStops = direction.stops.map((_, i) => {
      const group = groups[i];
      if (!group) return null;
      const pin = locations?.[i];
      return pin ? group.reduce((a, b) => map.distance(pin, point(a)) < map.distance(pin, point(b)) ? a : b) : group[0];
    });
    itinerary.hidden = false;
    $('#tr-itinerary-title').textContent = `Зупинки · ${routeStops.length}`;
    const html = direction.stops.map((stop, i) => {
      const title = esc(stopName(direction.stops, i));
      const detail = !routeStops[i] ? 'Без точки' : i === 0 ? 'Старт'
        : Number.isInteger(stop.minutes) ? `+${stop.minutes} хв` : '';
      return `<li><button type="button" data-index="${i}" ${routeStops[i] ? '' : 'disabled'}>
        <b>${i + 1}</b>${title}<small>${detail}</small></button></li>`;
    }).join('');
    const scroll = sequence.scrollTop;
    sequence.innerHTML = html;
    sequence.scrollTop = scroll;
    const reverse = directions.find(d => d.id !== direction.id && routeKey(d) === selected);
    swap.hidden = !reverse;
    swap.onclick = () => choose(reverse);
  }

  function revealMap() {
    const box = $('#tr-map').getBoundingClientRect();
    if (box.top < 58 || box.bottom > window.innerHeight - 65) {
      $('#tr-map').scrollIntoView({ block: 'center', behavior: 'instant' });
    }
  }

  function focusStop(stop) {
    const zoom = Math.max(map.getZoom(), 15);
    const pos = map.project(point(stop), zoom);
    pos.y += map.getSize().y * .25;
    map.setView(map.unproject(pos, zoom), zoom, { animate: false });
    showBoard(stop);
    revealMap();
  }
  sequence.onclick = event => {
    const stop = routeStops[event.target.closest('button')?.dataset.index];
    if (stop) focusStop(stop);
  };
  function fitPath() {
    closeBoard();
    if (line) map.fitBounds(line.getBounds(), { padding: [30, 40], maxZoom: 15, animate: false });
  }
  $('#tr-fit').onclick = () => { fitPath(); revealMap(); };

  function drawPath() {
    line?.remove();
    line = null;
    const shape = shapes[direction.id];
    const points = shape?.route === direction.route && (shape.type ?? 'trolleybus') === direction.type && shape.lines;
    $('#tr-fit').hidden = !points?.length;
    if (!points?.length) {
      pathNote.textContent = 'Шлях недоступний. Зупинки є у списку.';
      return;
    }
    line = leaflet.polyline(points, {
      color: '#3056d3', weight: 5, opacity: .9, interactive: false,
    }).addTo(map).bringToBack();
    fitPath();
    pathNote.textContent = shape.relation ? 'Маршрут OpenStreetMap' : 'Орієнтовний шлях · OpenStreetMap';
  }

  function choose(d) {
    if (!map || !d) { select.value = ''; return; }
    closeBoard();
    if (mode === 'stops') switchMode('routes');
    map.closePopup();
    direction = d;
    selected = routeKey(d);
    select.value = String(d.id);
    showItinerary();
    sequence.scrollTop = 0;
    drawPath();
    render();
  }
  function chooseById(id) {
    const match = directions.find(d => String(d.id) === id);
    if (!match) { center(); return; }
    if (onlyFavs) filterFavs(false);
    search.value = '';
    choose(match);
  }
  select.onchange = () => chooseById(select.value);

  function center() {
    closeBoard();
    selected = '';
    map?.closePopup().setView(CITY, 12);
    render();
  }

  function switchMode(next) {
    closeBoard();
    mode = next;
    selected = '';
    limit = PAGE;
    search.value = '';
    search.placeholder = mode === 'stops' ? 'Назва зупинки' : 'Номер або назва маршруту';
    document.querySelectorAll('[data-tr-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.trView === mode)));
    map?.closePopup();
    render();
  }

  function filterFavs(value) {
    onlyFavs = value;
    $('#tr-favs').setAttribute('aria-pressed', String(value));
    limit = PAGE;
    selected = '';
    render();
  }

  for (const b of document.querySelectorAll('[data-tr-view]')) b.onclick = () => switchMode(b.dataset.trView);
  search.oninput = () => { selected = ''; limit = PAGE; render(); };
  $('#tr-more').onclick = () => { limit += PAGE; render(); };
  $('#tr-favs').onclick = () => filterFavs(!onlyFavs);
  $('#tr-center').onclick = center;
  reset.onclick = center;

  list.onclick = (event) => {
    const b = event.target.closest('button');
    if (!b) return;
    const r = searchRows[b.dataset.trRow ?? b.dataset.trStar];
    if (!r) return;
    if (b.hasAttribute('data-tr-star')) {
      if (!favorites.delete(r.id)) favorites.add(r.id);
      store.set('gpv.transport.favorites', [...favorites]);
      if (onlyFavs && r.id === selected) selected = '';
      render();
      list.querySelector(`[data-tr-star="${b.dataset.trStar}"]`)?.focus({ preventScroll: true });
      return;
    }
    if (!map) { toast('Карта ще не готова'); return; }
    map.closePopup();
    if (mode === 'stops') {
      focusStop(r);
      return;
    } else {
      selected = r.id === selected ? '' : r.id;
      const match = directions.find(d => routeKey(d) === selected);
      if (match) {
        choose(match);
        revealMap();
        return;
      }
      clearPath();
      const points = recentVehicles(vehicles, Date.now()).filter((v) => !selected || selected === routeKey(v)).map(point);
      if (points.length) map.fitBounds(points, { padding: [36, 44], maxZoom: 15 });
      render();
    }
    revealMap();
  };

  $('#tr-near').onclick = () => {
    trips.close();
    if (!navigator.geolocation) { toast('Браузер не підтримує геолокацію'); return; }
    if (!map) { toast('Карта ще не готова'); return; }
    const button = $('#tr-near');
    button.disabled = true;
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      button.disabled = false;
      if (!awake()) return;
      const here = { lat: coords.latitude, lon: coords.longitude };
      if (!onMap(here)) { toast('Пошук поруч доступний у Хмельницькому та околицях'); return; }
      user = leaflet.latLng(point(here));
      if (onlyFavs) filterFavs(false);
      switchMode('stops');
      locationPin?.remove();
      locationPin = leaflet.circleMarker(user, { radius: 8, color: '#fff', weight: 3, fillColor: '#1769ef', fillOpacity: 1 })
        .bindPopup('Ви тут').addTo(map);
      map.setView(user, 15);
    }, (err) => {
      button.disabled = false;
      if (active) toast(err.code === 1 ? 'Дозвольте геолокацію у браузері' : 'Не вдалося визначити місце');
    }, { timeout: 10_000, maximumAge: 60_000 });
  };

  // Поки вкладка прихована, немає запитів до міста. Геолокацію в сховищі не записуємо.
  function sync() {
    clearInterval(timer);
    if (!awake()) {
      loading?.abort();
      loading = null;
      return;
    }
    ready ??= initMap().catch(() => { ready = null; message('Карта недоступна. Спробуйте відкрити вкладку знову.'); });
    ready.then(() => {
      if (!awake() || !map) return;
      map.invalidateSize({ pan: false });
      if (!map.hasLayer(tiles)) tiles.addTo(map);
      render();
    });
    refresh(false);
    timer = setInterval(() => { render(); refresh(false); }, 30_000);
  }
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('online', () => {
    if (awake()) { tiles?.redraw(); refresh(false); }
  });
  return {
    setVisible(show) { if (active !== show) { active = show; sync(); } },
    refresh,
  };
}
