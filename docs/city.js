const datasets = new Map();
export function cityData(name) {
  if (!datasets.has(name)) datasets.set(name, fetch('./data/city-'+name+'.json?v=15', { signal:AbortSignal.timeout(25000) })
    .then(res => {
      if (!res.ok) throw Error('Карта міста недоступна');
      return res.json();
    }).catch(e => { datasets.delete(name); throw e; }));
  return datasets.get(name);
}
export const clean = s => s.toLowerCase().replace(/[’ʼ'`]/g,'').replace(/[^a-zа-яіїєґ0-9/]+/g,' ').trim();
export function addresses() {
  return cityData('addresses').then(data => data.items ??= data.addresses.map(([street,house,lat,lon]) => ({
    street, house, lat, lon, name:street+', '+house, search:clean(street+' '+house),
  })));
}

export function search(items, query, limit=8) {
  const terms = clean(query).split(' ').filter(Boolean);
  if (!terms.length) return [];
  const exact = [], rest = [];
  for (const item of items) {
    const text = item.search ?? clean(item.name);
    if (!terms.every(t=>text.includes(t))) continue;
    const words = text.split(' ');
    if (terms.every(t=>words.includes(t))) exact.push(item);
    else if (rest.length<limit) rest.push(item);
    if (exact.length===limit) break;
  }
  return exact.concat(rest).slice(0,limit);
}

const kinds = { 'вулиця':'вул', 'провулок':'пров', 'проспект':'просп', 'пр':'просп', 'площа':'пл', 'бульвар':'бул' };
function streetParts(name) {
  const words = clean(name).split(' ').map(x=>kinds[x]||x);
  const type = words.find(x=>['вул','пров','пл','просп','бул','проїзд','шосе'].includes(x));
  return { type, words:words.filter(x=>x!==type) };
}
export function sameStreet(a,b) {
  const x=streetParts(a), y=streetParts(b);
  if (!x.type || x.type!==y.type || !x.words.length || x.words.length!==y.words.length) return false;
  const left=[...y.words].sort((a,b)=>b.length-a.length);
  return x.words.sort((a,b)=>b.length-a.length).every(w=>{
    const i=left.findIndex(v=>v===w || (v.length===1 && w.startsWith(v)) || (w.length===1 && v.startsWith(w)));
    return i>=0 && left.splice(i,1);
  });
}
export async function lookupHome(home, api) {
  const { words }=streetParts(home.street);
  const q=words.sort((a,b)=>b.length-a.length)[0];
  if (!q || q.length<2) return [];
  const streets=await api('streets?settlement=26499&q='+encodeURIComponent(q));
  const match=streets.filter(s=>sameStreet(s.name,home.street));
  if (match.length!==1) return [];
  const street=match[0].id;
  const houseKey=h=>String(h).toLowerCase().replace(/\s/g,'');
  const found=(await api('houses?street='+street)).filter(h=>houseKey(h)===houseKey(home.house));
  if (found.length!==1) return [];
  return (await api('queues?street='+street+'&house='+encodeURIComponent(found[0]))).subqueues;
}
