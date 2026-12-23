import { addresses, cityData, search } from './city.js?v=15';
import { journeys, walkNetwork } from './journey.js?v=15';
import { stopName } from './arrivals.js?v=15';
import { kyivHM, kyivDate, fmtDuration } from './logic.js?v=15';

const pt=s=>[s.lat,s.lon];
const letters=['А','Б'];
export function setupTrips({esc,context,begin,finish}) {
  const $=id=>document.getElementById(id);
  const form=$('trip'), toggle=$('trip-toggle'), note=$('trip-note'), results=$('trip-results');
  let network, layer, picking=-1, serial=0, plans=[], time;
  const points=[null,null],fields=[],lists=[];
  function reset() {
    ++serial;
    picking=-1;
    results.hidden=true;
    results.replaceChildren();
    plans=[];
    layer?.clearLayers();
    note.textContent='';
    $('trip-go').disabled=false;
    $('tr-map').classList.remove('trip-picking');
    lists.forEach(el=>el.replaceChildren());
  }
  function close() {
    if(form.hidden)return;
    reset();
    layer?.remove();
    form.hidden=true;
    toggle.textContent='А → Б　Куди їдемо?';
    toggle.setAttribute('aria-expanded','false');
    finish();
  }
  function pin(i) {
    if (!points[i])return;
    const icon=window.L.divIcon({className:'trip-pin',html:letters[i],iconSize:[28,28]});
    window.L.marker(pt(points[i]),{icon,interactive:false,keyboard:false}).addTo(layer);
  }
  function choose(i,p) {
    reset();
    points[i]=p;
    fields[i].value=p.name;
    fields[i].blur();
    pin(0);pin(1);
    if(points.every(Boolean))note.textContent='Натисніть «Знайти», щоб побачити варіанти.';
  }
  function pick(latlng) {
    if(picking===-1)return;
    const {lat,lng:lon}=latlng;
    choose(picking,{lat,lon,name:'Точка '+letters[picking]+' на карті'});
  }
  toggle.onclick=()=>{
    if(!form.hidden)return close();
    const {map}=context();
    if(!map)return;
    begin();
    form.hidden=false;
    toggle.setAttribute('aria-expanded','true');
    toggle.textContent='А → Б　Закрити планування';
    layer??=window.L.layerGroup();
    layer.addTo(map);
    pin(0);pin(1);
    note.textContent='Виберіть зупинку, адресу або точку на карті.';
  };
  form.querySelector('.trip-inputs').innerHTML=letters.map((l,i)=>`
    <div class="map-field trip-row"><b>${l}</b>
      <input id="trip-${i}" class="addr-input" type="search" autocomplete="off" placeholder="${i?'Куди':'Звідки'}" aria-label="${i?'Куди':'Звідки'}">
      <button type="button" id="trip-pick-${i}">Карта</button>
      <button type="button" id="trip-here-${i}">Я тут</button>
      <div class="map-options"></div></div>`).join('');
  letters.forEach((_,i)=>{
    const field=$('trip-'+i),list=field.parentElement.querySelector('.map-options');
    fields.push(field); lists.push(list);
    let matches=[];
    function show(items) {
      matches=items;
      list.innerHTML=items.map((s,j)=>`<button type="button" data-i="${j}">${esc(s.name)}<small> · ${s.street?'Адреса':'Зупинка'}</small></button>`).join('') || 'Нічого не знайдено';
    }
    field.oninput=async()=>{
      reset();
      points[i]=null;
      const q=field.value.trim(), seq=serial;
      matches=[];
      if(q.length<2)return;
      const {stops}=context();
      const found=search(stops,q,20).filter((s,j,a)=>a.findIndex(x=>x.name===s.name)===j).slice(0,5);
      if(found.length)show(found);
      try {
        const homes=await addresses();
        if(seq===serial)show([...found,...search(homes,q,5)]);
      } catch { if(seq===serial)note.textContent='Адреси недоступні. Виберіть зупинку чи точку на карті.'; }
    };
    field.onkeydown=e=>{
      if(e.key==='Enter' && matches[0] && list.children.length)choose(i,matches[0]);
      if(e.key==='Escape')list.replaceChildren();
    };
    list.onclick=e=>{
      const s=matches[e.target.closest('button')?.dataset.i];
      if(s)choose(i,s);
    };
    $('trip-pick-'+i).onclick=()=>{
      reset();picking=i;
      pin(1-i);
      note.textContent='Натисніть на карті точку '+letters[i]+'.';
      $('tr-map').classList.add('trip-picking');
      $('tr-map').scrollIntoView({block:'nearest'});
    };
    $('trip-here-'+i).onclick=()=>{
      reset();
      const seq=serial;
      if(!navigator.geolocation){note.textContent='Геолокація недоступна';return;}
      note.textContent='Визначаю місце…';
      navigator.geolocation.getCurrentPosition(({coords})=>{
        if(seq===serial)choose(i,{lat:coords.latitude,lon:coords.longitude,name:'Моє місце'});
      },()=>{if(seq===serial)note.textContent='Не вдалося визначити місце. Виберіть точку на карті.';},
      {timeout:10000,maximumAge:30000});
    };
  });
  $('trip-mode').onchange=reset;
  const mins=m=>Math.ceil(m/75)+' хв';
  function draw(index) {
    const plan=plans[index],{map}=context();
    if(!plan)return;
    layer.clearLayers();
    const paths=[];
    function add(line,walk=false) {
      if(!line.length)return;
      paths.push(...line);
      window.L.polyline(line,{weight:walk?4:6,color:walk?'#8c3fc7':'#235be0',dashArray:walk?'3 7':null,interactive:false}).addTo(layer);
    }
    let prev=time;
    const steps=plan.legs.map((leg,i)=>{
      const {d}=leg.route;
      add(leg.walk.line,true);add(leg.line);
      for(const s of [leg.a,leg.b])window.L.circleMarker(s.p,{radius:6,color:'#2041a0',fillColor:'white',fillOpacity:1,interactive:false}).addTo(layer);
      const wait=Math.max(0,Math.ceil((leg.trip.at-prev)/60000)-Math.ceil(leg.walk.distance/75));
      prev=leg.arrive;
      const title=d.type==='bus'?'Автобус':'Тролейбус';
      return `<p>${i?'Пересадка · ':''}Пішки ${mins(leg.walk.distance)} · очікування ${fmtDuration(wait)}</p>
        <b>${title} №${esc(d.route)} · ${kyivHM(leg.trip.at)} · ${leg.trip.gps?'прогноз GPS':'розклад'}</b>
        <p>${esc(stopName(d.stops,leg.a.i))} → ${esc(stopName(d.stops,leg.b.i))} · зупинок ${leg.b.i-leg.a.i}</p>`;
    }).join('');
    add(plan.exit.line,true);
    pin(0);pin(1);
    map.fitBounds(paths,{padding:[38,40],maxZoom:16,animate:false});
    results.hidden=false;
    results.innerHTML=`<div class="trip-choices">${plans.map((p,i)=>`<button type="button" aria-pressed="${i===index}" data-plan="${i}"><b>${fmtDuration(Math.ceil((p.arrival-time)/60000))}</b><br>${p.legs.map(l=>'№'+esc(l.route.d.route)).join(' → ')}<br>${p.walk} м пішки</button>`).join('')}</div>
      <div class="trip-steps">${steps}<p>Пішки ${mins(plan.exit.distance)} · прибуття ${kyivDate(plan.arrival)===kyivDate(time)?'':'завтра '}${kyivHM(plan.arrival)}</p></div>`;
    note.textContent='Синім — транспорт, пунктиром — пішки. Розрахунок на '+kyivHM(time)+'.';
    if(window.innerWidth<800)$('tr-map').scrollIntoView({block:'start'});
  }
  results.onclick=e=>{
    const b=e.target.closest('[data-plan]');
    if(b)draw(Number(b.dataset.plan));
  };
  $('trip-go').onclick=async()=>{
    reset();
    const seq=serial;
    if(!points.every(Boolean)){note.textContent='Виберіть обидві точки з підказок або на карті.';return;}
    note.textContent='Шукаю маршрут…';
    $('trip-go').disabled=true;
    try {
      network??=walkNetwork(await cityData('walk'));
      if(seq!==serial)return;
      const ctx=context();
      if(!ctx.directions.length)throw Error('Розклад ще не завантажився. Спробуйте ще раз.');
      time=Date.now();
      plans=journeys({...ctx,network,from:points[0],to:points[1],mode:$('trip-mode').value,now:time});
      if(plans.length)draw(0);
      else note.textContent='Не знайшов рейсу з однією пересадкою або без неї. Змініть точки чи фільтр.';
    } catch(e) { if(seq===serial)note.textContent=e.message; }
    finally { if(seq===serial)$('trip-go').disabled=false; }
  };
  return {close,pick};
}
