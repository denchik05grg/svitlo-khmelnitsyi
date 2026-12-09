// Версія застосунку і підказка «Вийшла нова версія». Запуск: node tests/test_release.mjs
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import * as L from '../docs/logic.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const sw = read('docs/sw.js');

const tests = {
  'розбір sw.js: номер версії і що нового'() {
    const release = L.parseRelease(sw);
    assert.ok(release.version > 0);
    assert.ok(release.notes.length > 0, 'NOTES у sw.js не порожній');
    assert.deepEqual(L.parseRelease("const CACHE = 'gpv-v12';\nconst NOTES = ' Нова вкладка ';"), { version: 12, notes: 'Нова вкладка' });
    assert.deepEqual(L.parseRelease("const CACHE = 'gpv-v3';"), { version: 3, notes: '' });
    for (const bad of ['', null, '<html>404</html>', "const CACHE = 'gpv-vX';"]) assert.equal(L.parseRelease(bad), null);
  },

  'усі файли мають ту саму версію, що й sw.js'() {
    // Інакше застосунок не помітить оновлення або змішає старі й нові файли
    const { version } = L.parseRelease(sw);
    const files = [
      ...readdirSync(new URL('../docs/', import.meta.url)).filter((f) => /\.(js|html)$/.test(f)).map((f) => `docs/${f}`),
      ...readdirSync(new URL('../worker/src/', import.meta.url)).filter((f) => f.endsWith('.js')).map((f) => `worker/src/${f}`),
    ];
    let seen = 0;
    for (const file of files) {
      for (const [, v] of read(file).matchAll(/\?v=(\d+)/g)) {
        assert.equal(Number(v), version, `${file}: ?v=${v}, а в sw.js gpv-v${version}`);
        seen++;
      }
    }
    assert.ok(seen >= 10, `знайдено лише ${seen} посилань з ?v=`);
  },

  'усі модулі застосунку зберігаються для роботи без інтернету'() {
    const shell = sw.match(/const SHELL = \[([\s\S]*?)\];/)[1];
    for (const f of readdirSync(new URL('../docs/', import.meta.url)).filter((x) => x.endsWith('.js') && x !== 'sw.js')) {
      assert.ok(shell.includes(`'./${f}'`), `${f} немає в SHELL у sw.js`);
    }
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log(`ok  ${name}`); } catch (err) { failed++; console.error(`FAIL ${name}\n${err.stack}`); }
}
if (failed) process.exit(1);
