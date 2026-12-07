// Тести сервера без мережі й без облікового запису Cloudflare. Запуск: npm test (у папці worker/)
//   * шифрування push перевіряє еталонна бібліотека http_ece (її використовує web-push для Node);
//   * щохвилинна перевірка проганяється з підробленими hoe.com.ua, службою push і сховищем KV.
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ece from 'http_ece';
import worker, { changeMessages } from '../src/index.js';
import { b64u, encrypt, generateVapidKeys, vapidAuth } from '../src/webpush.js';

const fixture = (name) => readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), 'utf8');
const at = Date.parse;

/** Пристрій-одержувач: ключі підписки й розшифрування. */
function device(endpoint) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    subscription: { endpoint, keys: { p256dh: b64u.encode(ecdh.getPublicKey()), auth: b64u.encode(auth) } },
    decrypt: (body) => ece.decrypt(Buffer.from(body), { version: 'aes128gcm', privateKey: ecdh, authSecret: auth }).toString('utf8'),
  };
}

function memoryKV(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    data,
    writes: 0,
    async get(key, type) { const v = data.get(key) ?? null; return v != null && type === 'json' ? JSON.parse(v) : v; },
    async put(key, value) { this.writes++; data.set(key, value); },
  };
}

/** Підробляє fetch: сторінка графіка з фікстури і служба push, що записує отримане. */
function mockNetwork(pageHtml, pushStatus = 201) {
  const pushes = [];
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (href.startsWith('https://hoe.com.ua/')) return new Response(pageHtml, { status: 200 });
    if (href.startsWith('https://web.push.apple.com/') || href.startsWith('https://fcm.googleapis.com/')) {
      pushes.push({ endpoint: href, headers: init.headers, body: init.body });
      return new Response('', { status: pushStatus });
    }
    throw new Error(`неочікуваний запит ${href}`);
  };
  return pushes;
}

async function runTick(env, iso) {
  const jobs = [];
  await worker.scheduled({ scheduledTime: at(iso) }, env, { waitUntil: (p) => jobs.push(p) });
  await Promise.all(jobs);
}

const vapid = await generateVapidKeys();
const baseEnv = (kv) => ({ KV: kv, VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_JWK: vapid.privateJwk, VAPID_SUBJECT: 'https://example.github.io/app/' });

const tests = {
  async 'шифрування сумісне з еталонною реалізацією'() {
    const phone = device('https://web.push.apple.com/abc');
    const text = JSON.stringify({ title: '⚠️ Підчерга 3.1', body: 'Без світла з 14:00 до 17:00' });
    const body = await encrypt(text, phone.subscription.keys.p256dh, phone.subscription.keys.auth);
    assert.equal(phone.decrypt(body), text);
  },

  async 'підпис VAPID правильний'() {
    const header = await vapidAuth('https://web.push.apple.com/abc/def', { subject: 'https://example.github.io/app/', ...vapid });
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(header);
    assert.equal(key, vapid.publicKey);
    const [h, c, s] = token.split('.');
    const claims = JSON.parse(new TextDecoder().decode(b64u.decode(c)));
    assert.equal(claims.aud, 'https://web.push.apple.com');
    assert.equal(claims.sub, 'https://example.github.io/app/');
    const pub = await crypto.subtle.importKey('raw', b64u.decode(vapid.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64u.decode(s), new TextEncoder().encode(`${h}.${c}`)));
  },

  async 'підписка зберігається, повторна без змін не витрачає запис'() {
    const kv = memoryKV();
    const env = baseEnv(kv);
    const phone = device('https://web.push.apple.com/sub1');
    const req = (body) => new Request('https://svitlo.example/subscribe', { method: 'POST', body: JSON.stringify(body) });
    const body = { subscription: phone.subscription, subqueues: ['3.1', '9.9'], leadMin: 30, notifyOn: true, notifyChanges: true };
    assert.equal((await worker.fetch(req(body), env)).status, 200);
    assert.equal((await worker.fetch(req(body), env)).status, 200);
    assert.equal(kv.writes, 1);
    const [sub] = Object.values(await kv.get('subs', 'json'));
    assert.deepEqual(sub.subqueues, ['3.1']);
    const bad = await worker.fetch(req({ ...body, subscription: { ...phone.subscription, endpoint: 'https://evil.example/x' } }), env);
    assert.equal(bad.status, 400);
  },

  async 'щохвилинна перевірка: попередження за 30 хв і про увімкнення'() {
    const phone = device('https://web.push.apple.com/sub1');
    const kv = memoryKV({ subs: { a: { ...phone.subscription, subqueues: ['3.1'], leadMin: 30, notifyOn: true, notifyChanges: true } } });
    const env = baseEnv(kv);
    const pushes = mockNetwork(fixture('2026-11-30.html'));

    await runTick(env, '2026-11-30T11:29:00Z'); // 13:29 — графік завантажено (стану ще не було), попереджати рано
    assert.equal(pushes.length, 0);
    assert.ok((await kv.get('state', 'json')).data.days.length > 0);

    await runTick(env, '2026-11-30T11:30:00Z'); // 13:30 — за 30 хв до відключення о 14:00
    assert.equal(pushes.length, 1);
    const warn = JSON.parse(phone.decrypt(pushes[0].body));
    assert.equal(warn.title, '⚠️ Підчерга 3.1: через 30 хв відключення');
    assert.equal(warn.body, 'Без світла з 14:00 до 17:00');
    assert.equal(pushes[0].headers.TTL, '1800');
    assert.equal(pushes[0].headers['Content-Encoding'], 'aes128gcm');
    assert.match(pushes[0].headers.Authorization, /^vapid t=.+, k=/);

    await runTick(env, '2026-11-30T11:31:00Z'); // наступна хвилина — без повтору
    assert.equal(pushes.length, 1);

    await runTick(env, '2026-11-30T14:55:00Z'); // 16:55 — за 5 хв до увімкнення
    assert.equal(JSON.parse(phone.decrypt(pushes[1].body)).title, '🟢 Підчерга 3.1: світло зʼявиться о 17:00');
  },

  async 'зміна графіка: повідомлення лише тим, кого вона стосується'() {
    const old = { days: [{ date: '2026-11-30', queues: { '3.1': [[840, 1020]], '1.1': [[0, 60]] }, text: '' }], asOf: 1 };
    const fresh = structuredClone(old);
    fresh.days[0].queues['3.1'] = [[840, 1080]];
    fresh.days.push({ date: '2026-12-01', queues: { '3.1': [[480, 600]], '1.1': [] }, text: '' });
    const now = at('2026-11-30T10:00:00Z');
    const mine = changeMessages(old, fresh, { subqueues: ['3.1'], notifyChanges: true }, now);
    assert.deepEqual(mine.map((m) => m.title), ['✏️ Змінено графік на сьогодні', '📅 Опубліковано графік на завтра']);
    assert.equal(mine[0].body, '3.1: 14:00–18:00');
    assert.deepEqual(changeMessages(old, fresh, { subqueues: ['1.1'], notifyChanges: true }, now).map((m) => m.title), ['📅 Опубліковано графік на завтра']);
    assert.equal(changeMessages(old, fresh, { subqueues: ['3.1'], notifyChanges: false }, now).length, 0);
    assert.equal(changeMessages(null, fresh, { subqueues: ['3.1'], notifyChanges: true }, now).length, 0);
  },

  async 'підписка, якої більше немає (410), видаляється'() {
    const phone = device('https://fcm.googleapis.com/fcm/send/xyz');
    const kv = memoryKV({ subs: { a: { ...phone.subscription, subqueues: ['3.1'], leadMin: 30, notifyOn: false, notifyChanges: true } } });
    const pushes = mockNetwork(fixture('2026-11-30.html'), 410);
    await runTick(baseEnv(kv), '2026-11-30T11:30:00Z');
    assert.equal(pushes.length, 1);
    assert.deepEqual(await kv.get('subs', 'json'), {});
  },

  async 'посередник пускає лише дозволені сайти'() {
    globalThis.fetch = async (url) => new Response(`ok ${url}`, { status: 200, headers: { 'content-type': 'text/html' } });
    const call = (u) => worker.fetch(new Request(`https://svitlo.example/proxy?url=${encodeURIComponent(u)}`), {});
    const ok = await call('https://t.me/s/suspilnenews');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), '*');
    assert.equal((await call('https://www.theverge.com/rss/index.xml')).status, 200);
    assert.equal((await call('https://t.me/joinchat/abc')).status, 403);
    assert.equal((await call('https://evil.example/')).status, 403);
    assert.equal((await call('http://hoe.com.ua/')).status, 403);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  await fn();
  console.log('ok ', name);
}
