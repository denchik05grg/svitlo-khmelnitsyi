// Переклад новин (docs/translate.js) з підставним перекладачем. Запуск: node tests/test_translate.mjs
import assert from 'node:assert/strict';
import { batches, looksRussian, looksUkrainian, Translator, TRANSLATE_URL } from '../docs/translate.js';

const news = (id, title, text = '') => ({ id, title, text });

/** Підставний Google: перекладає «X» у «[uk] X», мову визначає за абеткою. */
function fakeGoogle({ fail = false, langOf } = {}) {
  const calls = [];
  const fetch = async (url, { body }) => {
    const q = body.getAll('q');
    calls.push({ url, q });
    if (fail) return { ok: false, status: 429 };
    const lang = langOf ?? ((s) => (looksUkrainian(s) ? 'uk' : /[а-я]/i.test(s) ? 'ru' : 'en'));
    const out = q.map((s) => [lang(s) === 'uk' ? s : `[uk] ${s}`, lang(s)]);
    return { ok: true, json: async () => out };
  };
  return { fetch, calls };
}

function translator(google, saved = null) {
  const store = { value: saved, changes: 0 };
  const t = new Translator({
    fetch: google.fetch,
    load: () => store.value,
    save: (v) => { store.value = JSON.parse(JSON.stringify(v)); },
    onChange: () => { store.changes++; },
  });
  return { t, store };
}

const tests = {
  'українську від російської відрізняє за літерами'() {
    assert.equal(looksUkrainian('Зеленський зустрівся з прем’єром'), true);
    assert.equal(looksUkrainian('Зеленский встретился с премьером'), false);
    assert.equal(looksUkrainian('Russia launched drones'), false);
    assert.equal(looksUkrainian('Їжак'), true);
    assert.equal(looksRussian('Зеленский выступил в Брюсселе'), true);
    assert.equal(looksRussian('Зеленський зустрівся з прем’єром'), false);
  },
  async 'перекладає заголовок і текст одним запитом і зберігає'() {
    const google = fakeGoogle();
    const { t, store } = translator(google);
    const items = [news('a', 'Drones over Kyiv', 'Air defence active'), news('b', 'Nintendo announces new console')];
    await t.run(items.filter((x) => t.needs(x)));
    assert.equal(google.calls.length, 1);
    assert.equal(google.calls[0].url, TRANSLATE_URL);
    assert.deepEqual(google.calls[0].q, ['Drones over Kyiv', 'Air defence active', 'Nintendo announces new console']);
    assert.deepEqual(t.get(items[0]), { h: t.cache.a.h, lang: 'en', title: '[uk] Drones over Kyiv', text: '[uk] Air defence active' });
    assert.equal(t.get(items[1]).title, '[uk] Nintendo announces new console');
    assert.equal(t.get(items[1]).text, '');
    assert.ok(store.value.a && store.value.b, 'переклади збережено');
    assert.equal(t.busy, false);
    // вдруге не перекладає
    assert.equal(items.filter((x) => t.needs(x)).length, 0);
  },
  async 'українські новини не надсилає, а виявлені перекладачем як українські не показує як переклад'() {
    const google = fakeGoogle({ langOf: () => 'uk' });
    const { t } = translator(google);
    assert.equal(t.needs(news('u', 'Удар по Харкову'), { lang: 'uk' }), false, 'джерело українське');
    assert.equal(t.needs(news('v', 'Зеленський у Брюсселі')), false, 'видно з літер');
    const short = news('w', 'Удар по Харкову'); // без і/ї/є/ґ: з літер не зрозуміло, тож питаємо Google
    assert.equal(t.needs(short), true);
    await t.run([short]);
    assert.equal(google.calls.length, 1);
    assert.equal(t.get(short), null, 'показуємо як є, без позначки «перекладено»');
    assert.equal(t.needs(short), false, 'і вдруге не питаємо');
  },
  async 'російську не перекладає'() {
    const google = fakeGoogle({ langOf: () => 'ru' });
    const { t } = translator(google);
    assert.equal(t.needs(news('a', 'В Москве задержали активистов и обыскали офис')), false, 'видно з літер');
    assert.equal(t.needs(news('b', 'Взрывы в Белгороде'), { lang: 'ru' }), false, 'джерело російськомовне');
    const unclear = news('c', 'Удар по Белгороду'); // ні ы/э/ъ/ё, ні і/ї/є/ґ: з літер не зрозуміло, Google скаже, що це російська
    assert.equal(t.needs(unclear), true);
    await t.run([unclear]);
    assert.equal(t.get(unclear), null, 'показуємо оригінал');
    assert.equal(t.needs(unclear), false);
  },
  async 'якщо текст новини змінився, перекладає заново'() {
    const google = fakeGoogle();
    const { t } = translator(google);
    const item = news('a', 'Breaking: explosion');
    await t.run([item]);
    const edited = { ...item, title: 'Breaking: explosions in Belgorod' };
    assert.equal(t.get(edited), null);
    assert.equal(t.needs(edited), true);
  },
  async 'після помилки показує оригінал і не смикає Google щохвилини'() {
    const google = fakeGoogle({ fail: true });
    const { t } = translator(google);
    const item = news('a', 'Hello');
    await t.run([item]);
    assert.equal(t.get(item), null);
    assert.equal(t.busy, false);
    await t.run([item]);
    assert.equal(google.calls.length, 1, 'одразу вдруге не пробує');
    await t.run([item], Date.now() + 3 * 60_000);
    assert.equal(google.calls.length, 2, 'а через кілька хвилин пробує');
  },
  async 'незрозуміла відповідь не ламає збережене'() {
    const { t } = translator({ fetch: async () => ({ ok: true, json: async () => [['лише один']] }) });
    await t.run([news('a', 'One', 'Two')]);
    assert.deepEqual(t.cache, {});
  },
  'великі пачки ділить на кілька запитів'() {
    const long = 'x'.repeat(600);
    const items = Array.from({ length: 30 }, (_, i) => news(String(i), long, long));
    const parts = batches(items);
    assert.ok(parts.length > 1);
    assert.equal(parts.flat().length, 30);
    for (const part of parts) {
      assert.ok(part.reduce((n, x) => n + x.title.length + x.text.length, 0) <= 8000);
      assert.ok(part.length * 2 <= 50);
    }
  },
  async 'прибирає переклади новин, яких уже немає'() {
    const { t, store } = translator(fakeGoogle());
    await t.run([news('a', 'One'), news('b', 'Two')]);
    t.prune(new Set(['b']));
    assert.deepEqual(Object.keys(store.value), ['b']);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  await fn();
  console.log('ok ', name);
}
