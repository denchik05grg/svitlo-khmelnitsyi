import * as L from './logic.js?v=15';
import { addresses, search, lookupHome } from './city.js?v=15';

const colors={ on:'#078258',off:'#c63a44',soon:'#f3a900',unknown:'#788599' };
export function homeStatus(data,sq,at) {
  const status=L.statusAt(data,sq,at);
  if (status.kind==='off') return { kind:'off', title:'Відключення', change:status.until };
  if (status.kind!=='on') return { kind:'unknown', title:'Графік невідомий' };
  const soon=status.next && status.next-at<=1800000;
  return { kind:soon?'soon':'on', title:soon?'Скоро відключення':'Світло є за графіком', change:status.next };
}

export function setupPowerMap({store,esc,api,schedule}) {
  const $=id=>document.getElementById(id);
  const dialog=$('power-map'), day=$('map-day'), minute=$('map-minute'), query=$('map-query');
  const info=$('map-house'), results=$('map-results'), favs=$('map-favorites');
  const saved=new Set(store.get('gpv.buildings',[]));
  const cache=store.get('gpv.buildingQueues',{}) || {};
  let map, layer, homes=[], selected, matches=[], live=true, timer, busy=false, failed=false, request=0;
  const pos=h=>[h.lat,h.lon];
  const id=h=>pos(h).join(',');
  const cached=h=>{
    const item=cache[id(h)];
    return item?.name===h.name && Date.now()-item.time<86400000 ? item.queues : null;
  };
  function render() {
    if (!map || !dialog.open) return;
    const now=Date.now();
    if (live) { day.value='0'; minute.value=L.kyivMinutes(now); }
    const iso=L.addDays(L.kyivDate(now),Number(day.value));
    const at=live?now:L.kyivTime(iso,Number(minute.value));
    $('map-hour').textContent=L.kyivHM(at);
    const statuses=new Map(L.SUBQUEUES.map(sq=>[sq,homeStatus(schedule(),sq,at)]));
    layer.clearLayers();
    const bounds=map.getBounds(), zoom=map.getZoom();
    for (const h of homes) {
      const isSelected=h===selected, favorite=saved.has(id(h)), queues=cached(h);
      if (!isSelected && !favorite && !queues && zoom<16) continue;
      if (!bounds.contains(pos(h))) continue;
      const kinds=new Set(queues?.map(sq=>statuses.get(sq)?.kind));
      const kind=kinds.size===1?[...kinds][0]:'unknown';
      window.L.circleMarker(pos(h),{radius:isSelected?10:favorite?8:zoom>=17?6:4,
        color:isSelected?'#142e77':'white', weight:isSelected?3:1, fillColor:colors[kind],fillOpacity:.94,
        bubblingMouseEvents:false}).bindTooltip(esc(h.name)).on('click',()=>select(h,false)).addTo(layer);
    }
    const h=selected;
    if (!h) {
      info.textContent=zoom<16?'Знайдіть адресу або наблизьте карту до будинків.':'Натисніть будинок, щоб перевірити підчергу в обленерго.';
      return;
    }
    const queues=cached(h);
    const lines=(queues||[]).map(sq=>{
      const s=statuses.get(sq), { intervals,known }=L.dayIntervals(schedule(),iso,sq);
      const when=s.change ? ' · '+(s.kind==='off'?'увімкнення':'відключення')+' через '+L.fmtDuration(Math.ceil((s.change-at)/60000)) : '';
      const hours=intervals.length?'Відключення · '+intervals.map(L.fmtInterval).join(', '):known?'Відключень не заплановано':'';
      return `<p><b>${sq} · ${s.title}</b>${when}</p><small>${hours}</small>`;
    }).join('');
    info.innerHTML=`<div class="map-top"><b>${esc(h.name)}</b><button type="button" id="house-save" aria-pressed="${saved.has(id(h))}">${saved.has(id(h))?'★ Збережено':'☆ Зберегти'}</button></div>
      ${busy?'Перевіряю підчергу…':failed?'Обленерго не відповіло. <button type="button" id="house-retry">Повторити</button>':lines||'Не вдалося однозначно визначити підчергу. <a target="_blank" rel="noopener" href="https://hoe.com.ua/shutdown/queue">Перевірити адресу</a>'}
      ${queues?.length>1?'<p class="small">Будинок має кілька підчерг. Уточніть свою за особовим рахунком.</p>':''}`;
  }
  function favorites() {
    favs.innerHTML=homes.filter(h=>saved.has(id(h))).map(h=>`<button type="button" data-home="${id(h)}">★ ${esc(h.name)}</button>`).join('');
  }
  async function select(h,center) {
    const seq=++request;
    selected=h; failed=false; busy=!cached(h);
    query.value=h.name; results.replaceChildren(); query.blur();
    if (center) map.setView(pos(h),17,{animate:false});
    render();
    if (!busy) return;
    try {
      const queues=(await lookupHome(h,api)).filter(sq=>L.SUBQUEUES.includes(sq));
      if (seq!==request) return;
      cache[id(h)]={ name:h.name, queues, time:Date.now() };
      for (const k in cache) if (Date.now()-cache[k].time>=86400000) delete cache[k];
      store.set('gpv.buildingQueues',cache);
    } catch { if (seq===request) failed=true; }
    if (seq===request) { busy=false; render(); }
  }
  function find() {
    matches=search(homes,query.value);
    results.innerHTML=matches.map((h,i)=>`<button type="button" data-i="${i}">${esc(h.name)}</button>`).join('') ||
      (query.value.trim()?'Адреси немає на карті':'');
  }
  query.oninput=find;
  query.onkeydown=e=>{if(e.key==='Enter' && matches[0]) select(matches[0],true);};
  results.onclick=e=>{const h=matches[e.target.dataset.i];if(h)select(h,true);};
  favs.onclick=e=>{const h=homes.find(h=>id(h)===e.target.dataset.home);if(h)select(h,true);};
  info.onclick=e=>{
    if(e.target.id==='house-retry') select(selected,false);
    if(e.target.id!=='house-save') return;
    const k=id(selected);
    if(!saved.delete(k))saved.add(k);
    store.set('gpv.buildings',[...saved]);favorites();render();
  };
  day.onchange=minute.oninput=()=>{live=false;render();};
  $('map-now').onclick=()=>{live=true;render();};
  $('map-close').onclick=()=>dialog.close();
  dialog.onclose=()=>{clearInterval(timer);results.replaceChildren();};
  $('power-map-open').onclick=async()=>{
    dialog.showModal();
    info.textContent='Завантажую будинки…';
    try {
      const [items]=await Promise.all([addresses(), import('./vendor/leaflet-1.9.4/leaflet.js')]);
      if (!dialog.open) return;
      homes=items;
      if (!map) {
        const leaf=window.L;
        map=leaf.map('buildings',{preferCanvas:true,minZoom:12,maxZoom:18,scrollWheelZoom:false}).setView([49.422,26.987],13);
        leaf.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'}).addTo(map);
        layer=leaf.layerGroup().addTo(map);
        map.on('moveend',render);
      }
      map.invalidateSize(); favorites(); render();
      if(query.value && query.value!==selected?.name)find();
      if(selected && !cached(selected) && !busy)select(selected,false);
      clearInterval(timer);
      timer=setInterval(render,30000);
    } catch { info.textContent='Карта недоступна. Перевірте з’єднання і відкрийте її знову.'; }
  };
}
