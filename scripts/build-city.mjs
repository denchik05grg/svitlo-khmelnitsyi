// Дані OpenStreetMap для пошуку без передавання адрес і координат стороннім сервісам.
import { readFile, writeFile } from 'node:fs/promises';
const bbox = '(49.345,26.867,49.486,27.102)';
async function osm(name, query) {
  if (process.argv[2]) return JSON.parse(await readFile(process.argv[2] + '/' + name + '.json', 'utf8'));
  const res = await fetch('https://overpass-api.de/api/interpreter', {
    method: 'POST', headers: { 'User-Agent': 'Svitlo-Khmelnytskyi/1.0 (city map import)' },
    body: new URLSearchParams({ data: '[out:json][timeout:140];' + query }),
  });
  if (!res.ok) throw Error(name + ' HTTP ' + res.status);
  return res.json();
}
const city = await osm('city', 'rel(1792913);out geom;');
const streets = await osm('walk', 'way["highway"~"^(primary|secondary|tertiary|unclassified|residential|living_street|service|footway|path|steps|pedestrian|track|cycleway|primary_link|secondary_link|tertiary_link)$"]' + bbox + ';out geom;');
const homes = await osm('homes', 'nwr["addr:housenumber"]["addr:street"]' + bbox + ';out center tags;');
const save = (name, data, raw) => writeFile(new URL('../docs/data/' + name + '.json', import.meta.url),
  JSON.stringify({ source: '© OpenStreetMap contributors · ODbL https://www.openstreetmap.org/copyright',
    updated: raw.osm3s.timestamp_osm_base, ...data }) + '\n');
const border = city.elements.find(x => x.id === 1792913).members.flatMap(m => {
  if (!m.geometry) return [];
  return m.geometry.slice(1).map((b, i) => [m.geometry[i], b]);
});
function inside({ lat, lon }) {
  let ok = false;
  for (const [a, b] of border) if ((a.lat > lat) !== (b.lat > lat) &&
      lon < a.lon + (b.lon - a.lon) * (lat - a.lat) / (b.lat - a.lat)) ok = !ok;
  return ok;
}
const coord = p => [+p.lat.toFixed(6), +p.lon.toFixed(6)];
const addresses = new Map();
for (const e of homes.elements) {
  const p = e.center ?? e, street = e.tags['addr:street'].trim(), house = e.tags['addr:housenumber'].trim();
  if (!street || !house || !inside(p)) continue;
  addresses.set(street + '|' + house, [street, house, ...coord(p)]);
}
const index = new Map(), nodes = [], ways = [];
for (const { tags, geometry, nodes: ids } of streets.elements) {
  if (['no', 'private', 'customers'].includes(tags.foot || tags.access) ||
      (tags.highway === 'cycleway' && !['yes', 'designated'].includes(tags.foot)) ||
      tags.motorroad === 'yes' || tags.service === 'driveway') continue;
  ways.push(ids.map((id, i) => {
    if (!index.has(id)) index.set(id, nodes.push(coord(geometry[i])) - 1);
    return index.get(id);
  }));
}
if (nodes.length < 10000 || addresses.size < 5000) throw Error('Неповні дані міста');
await save('city-addresses', { addresses: [...addresses.values()] }, homes);
await save('city-walk', { nodes, ways }, streets);
console.log(addresses.size, nodes.length);
