import { meters, trace } from './motion.js?v=15';
import { kyivDate, kyivTime, addDays } from './logic.js?v=15';

const MIN=60000;
const footTime=m=>Math.ceil(m/75)*MIN;
const point=p=>[p.lat,p.lon];

// Граф використовує спільні вузли OSM. Перетин ліній на різних рівнях
// сам по собі не створює переходу між мостом і дорогою під ним.
export function walkNetwork({nodes,ways}) {
  const edges=nodes.map(()=>[]);
  for(const way of ways) for(let i=1;i<way.length;i++) {
    const a=way[i-1],b=way[i],m=meters(nodes[a],nodes[b]);
    edges[a].push([b,m]); edges[b].push([a,m]);
  }
  const seen=new Set();
  let largest=[];
  for(let i=0;i<nodes.length;i++) {
    if(seen.has(i))continue;
    const component=[i];
    seen.add(i);
    for(const v of component) for(const [u] of edges[v]) if(!seen.has(u)) {
      seen.add(u); component.push(u);
    }
    if(component.length>largest.length) largest=component;
  }
  const cell=p=>Math.floor(p[0]*500)*100000+Math.floor(p[1]*500);
  const grid=new Map(), snaps=new Map();
  for(const i of largest) {
    const k=cell(nodes[i]);
    if(!grid.has(k))grid.set(k,[]);
    grid.get(k).push(i);
  }
  function snap(p) {
    const k=p.join(',');
    if(snaps.has(k))return snaps.get(k);
    let result=null;
    for(let x=-1;x<=1;x++)for(let y=-1;y<=1;y++)for(const i of grid.get(cell(p)+x*100000+y)??[]) {
      const gap=meters(nodes[i],p);
      if(gap<120 && (!result || gap<result.gap))result={i,gap,p};
    }
    snaps.set(k,result);
    return result;
  }
  function reach(start,limit) {
    const best=new Map(),queue=[];
    function push(i,dist,prev) {
      if(dist>limit || best.get(i)?.dist<=dist)return;
      const state={i,dist,prev};
      best.set(i,state);
      let lo=0,hi=queue.length;
      while(lo<hi) {
        const mid=(lo+hi)>>1;
        if(queue[mid].dist>dist)lo=mid+1;
        else hi=mid;
      }
      queue.splice(lo,0,state);
    }
    if(start)push(start.i,start.gap,null);
    while(queue.length) {
      const s=queue.pop();
      if(best.get(s.i)!==s)continue;
      for(const [i,m] of edges[s.i])push(i,s.dist+m,s);
    }
    return (end,reverse=false)=>{
      if(!start || !end)return null;
      if(meters(start.p,end.p)<3)return {distance:0,line:[start.p,end.p]};
      const s=best.get(end.i);
      if(!s || s.dist+end.gap>limit)return null;
      const line=[end.p];
      for(let p=s;p;p=p.prev)line.push(nodes[p.i]);
      line.push(start.p);
      return {distance:Math.ceil(s.dist+end.gap),line:reverse?line:line.reverse()};
    };
  }
  return {snap,reach};
}

// Усі рейси, на які можна встигнути після пішої частини. Враховуємо
// початок рейсу вчора перед північчю та перший рейс наступного дня.
function departures(d,days) {
  return days.flatMap(({date,weekend,start,end})=>
    (weekend?d.weekends:d.weekdays).map(m=>end-start===86400000?start+m*MIN:kyivTime(date,m)));
}
export function journeys({network,directions,shapes,from,to,mode='fast',now=Date.now(),forecast=()=>null}) {
  const start=network.snap(point(from)),end=network.snap(point(to));
  if(!start || !end)throw Error('Немає пішохідного шляху біля точки. Оберіть сусідню вулицю.');
  const origin=network.reach(start,1300),dest=network.reach(end,1300);
  const days=[-1,0,1].map(offset=>{
    const date=addDays(kyivDate(now),offset);
    return {date,weekend:[0,6].includes(new Date(date).getUTCDay()),start:kyivTime(date,0),end:kyivTime(addDays(date,1),0)};
  });
  const routes=[];
  for(const d of directions) {
    const shape=shapes[d.id];
    if(!shape?.locations || (mode==='trolley' && d.type!=='trolleybus'))continue;
    const stops=[];
    for(const [index,p] of Object.entries(shape.locations)) {
      const i=Number(index), minutes=d.stops[i]?.minutes;
      if(!Number.isInteger(minutes))continue;
      const snap=network.snap(p);
      if(!snap)continue;
      stops.push({i,p,snap,minutes,walk:origin(snap),exit:dest(snap,true),gps:forecast(d,i,now)});
    }
    routes.push({d,stops,shape,times:departures(d,days)});
  }
  const results=[],first=new Map(),second=new Map();
  function board(route,a,ready) {
    if(a.gps && a.gps>=ready)return {at:a.gps,gps:true};
    const t=route.times.find(t=>t+a.minutes*MIN>=ready && (!a.gps || t+a.minutes*MIN>a.gps+2*MIN));
    if(t==null)return null;
    const at=t+a.minutes*MIN;
    return at-ready<12*3600000?{at,gps:false}:null;
  }
  function ride(route,a,b,trip,walk,prev) {
    const arrive=trip.at+(b.minutes-a.minutes)*MIN;
    return {route,a,b,trip,walk,arrive,prev};
  }
  function finish(last) {
    const exit=last.b.exit;
    const arrival=last.arrive+footTime(exit.distance);
    const walk=exit.distance+last.walk.distance+(last.prev?.walk.distance??0);
    results.push({legs:last.prev?[last.prev,last]:[last],arrival,walk,exit});
  }
  for(const r of routes) {
    for(const a of r.stops) {
      if(a.walk) {
        const trip=board(r,a,now+footTime(a.walk.distance));
        if(trip)for(const b of r.stops) {
          if(b.i<=a.i || b.minutes<=a.minutes)continue;
          const leg=ride(r,a,b,trip,a.walk);
          if(b.exit)finish(leg);
          if(mode==='direct')continue;
          const k=b.p.join();
          const prev=first.get(k);
          if(!prev || (mode==='walk' ? leg.walk.distance<prev.walk.distance || (leg.walk.distance===prev.walk.distance && leg.arrive<prev.arrive) : leg.arrive<prev.arrive)) first.set(k,leg);
        }
      }
      if(!a.exit || mode==='direct')continue;
      for(const b of r.stops) if(b.i<a.i && b.minutes<a.minutes) {
        const k=b.p.join();
        if(!second.has(k))second.set(k,[]);
        second.get(k).push({r,b,exit:a});
      }
    }
  }
  for(const leg of first.values()) {
    let reach;
    for(const list of second.values()) {
      const b=list[0].b;
      if(meters(leg.b.p,b.p)>350)continue;
      reach??=network.reach(leg.b.snap,350);
      const walk=reach(b.snap);
      if(!walk)continue;
      const ready=leg.arrive+footTime(walk.distance)+2*MIN;
      for(const {r,b,exit} of list) {
        if(r.d.route===leg.route.d.route && r.d.type===leg.route.d.type)continue;
        const trip=board(r,b,ready);
        if(trip && trip.at-ready<60*MIN)finish(ride(r,b,exit,trip,walk,leg));
      }
    }
  }
  results.sort((a,b)=>(mode==='walk' && a.walk-b.walk) || a.arrival-b.arrival || a.legs.length-b.legs.length || a.walk-b.walk);
  const unique=new Map();
  const fastestDirect=results.find(r=>r.legs.length===1);
  for(const result of results) {
    if (result.legs.length>1 && fastestDirect && fastestDirect.arrival<=result.arrival && fastestDirect.walk<=result.walk) continue;
    const k=result.legs.map(l=>l.route.d.id).join('/');
    if(unique.has(k))continue;
    for(const l of result.legs) {
      const s=l.route.shape;
      l.line=trace(s).slice(s.indexes[l.a.i],s.indexes[l.b.i]+1);
    }
    unique.set(k,result);
    if(unique.size===3)break;
  }
  return [...unique.values()];
}
