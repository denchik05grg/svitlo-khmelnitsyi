// Парсер у браузері (docs/parser.js) має давати той самий результат, що й hoe.py.
// Запуск: node tests/test_parser.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseSchedule } from '../docs/parser.js';

const dir = new URL('./fixtures/', import.meta.url);
const pages = readdirSync(dir).filter((f) => f.endsWith('.html'));
assert.ok(pages.length, 'немає сторінок у tests/fixtures');

for (const file of pages) {
  const today = file.replace('.html', '');
  const page = readFileSync(new URL(file, dir), 'utf8');
  const expected = JSON.parse(readFileSync(new URL(`${today}.json`, dir), 'utf8'));
  assert.deepEqual(parseSchedule(page, today), expected, file);
  assert.deepEqual(parseSchedule(page.replace(/\r?\n/g, '\r\n'), today), expected, `${file} з CRLF`);
  console.log('ok ', file);
}

// Чужа сторінка (помилка, перевірка браузера тощо) не має перетворитися на графік
for (const junk of ['', '<html><body>502 Bad Gateway</body></html>', '{"code":429}']) {
  assert.deepEqual(parseSchedule(junk, '2026-12-02'), []);
}
console.log('ok  сторонні сторінки');
