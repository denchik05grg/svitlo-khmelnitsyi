// Розрахунки веб-застосунку (docs/logic.js). Запуск: node tests/test_logic.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../docs/logic.js';

const fixture = (day) => JSON.parse(readFileSync(new URL(`./fixtures/${day}.json`, import.meta.url), 'utf8'));
const data = { days: fixture('2026-11-30') };
const at = Date.parse;

const tests = {
  'час за Києвом узимку, влітку і опівночі'() {
    assert.equal(L.kyivTime('2026-11-30', 840), at('2026-11-30T12:00:00Z'));
    assert.equal(L.kyivTime('2026-07-01', 840), at('2026-07-01T11:00:00Z'));
    assert.equal(L.kyivTime('2026-11-30', 1440), at('2026-11-30T22:00:00Z'));
    assert.equal(L.kyivDate(at('2026-11-30T22:30:00Z')), '2026-12-01');
    assert.equal(L.addDays('2026-12-31', 1), '2027-01-01');
  },
  'стан підчерги'() {
    const now = at('2026-11-30T11:40:00Z'); // 13:40
    const on = L.statusAt(data, '3.1', now);
    assert.equal(on.kind, 'on');
    assert.equal(L.when(on.next, now), 'о 14:00');
    assert.equal(L.fmtIn(on.next, now), 'через 20 хв');
    const off = L.statusAt(data, '1.2', now);
    assert.equal(off.kind, 'off');
    assert.equal(L.when(off.until, now), 'о 14:00');
    assert.equal(L.when(at('2026-11-30T09:00:00Z'), now), 'об 11:00');
    assert.equal(L.when(at('2026-12-01T09:30:00Z'), now), 'завтра об 11:30');
    assert.equal(L.statusAt(data, '3.1', at('2026-12-02T10:00:00Z')).kind, 'unknown');
  },
  'відключення через північ зливаються'() {
    const night = { days: [
      { date: '2026-12-05', queues: { '1.1': [[1380, 1440]] }, text: '' },
      { date: '2026-12-06', queues: { '1.1': [[0, 120]] }, text: '' },
    ] };
    const merged = L.mergedOutages(night, '1.1');
    assert.equal(merged.length, 1);
    assert.equal(L.when(merged[0][1], at('2026-12-05T21:30:00Z')), 'завтра о 02:00');
  },
  'попередження'() {
    const now = at('2026-11-30T11:40:00Z');
    const due = L.dueNotifications(data, ['3.1', '2.2'], { leadMin: 30, notifyOn: true }, now);
    assert.deepEqual(due.map((d) => d.body), ['Без світла з 14:00 до 17:00']);
    assert.equal(L.dueNotifications(data, ['3.1'], { leadMin: 0 }, now).length, 0);
    const until11 = { days: [{ date: '2026-12-02', queues: { '3.1': [[480, 660]] }, text: '' }] };
    assert.equal(L.dueNotifications(until11, ['3.1'], { leadMin: 30 }, at('2026-12-02T05:45:00Z'))[0].body, 'Без світла з 08:00 до 11:00');
  },
  'новий і змінений графік'() {
    const first = L.scheduleChanges(null, data, ['3.1'], '2026-11-30');
    assert.equal(first.changes.length, 0);
    const next = structuredClone(data);
    next.days.push({ date: '2026-12-01', queues: { '3.1': [[480, 600]] }, text: '' });
    const added = L.scheduleChanges(first.hashes, next, ['3.1'], '2026-11-30');
    assert.deepEqual(added.changes, [{ kind: 'new', date: '2026-12-01', subqueues: ['3.1'] }]);
    next.days.at(-1).queues['3.1'] = [[480, 660]];
    assert.equal(L.scheduleChanges(added.hashes, next, ['3.1'], '2026-11-30').changes[0].kind, 'changed');
  },
  'графік, якого ще немає на GitHub, береться з hoe.com.ua'() {
    const github = { days: fixture('2026-12-01'), asOf: 1000 };
    const live = { days: fixture('2026-12-02'), asOf: 2000 };
    const merged = L.mergeSources([live, github], '2026-12-02');
    assert.deepEqual(merged.days.map((d) => d.date), ['2026-12-01', '2026-12-02']);
    assert.equal(merged.asOf, 2000);
  },
  'новіша копія замінює ті самі дні, а старіша її не перекриває'() {
    const day = (date, end) => ({ date, queues: { '1.1': [[0, end]] }, text: '' });
    const old = { days: [day('2026-12-02', 60), day('2026-12-03', 60)], asOf: 1 };
    const fresh = { days: [day('2026-12-03', 120)], asOf: 2 };
    for (const order of [[old, fresh], [fresh, old]]) {
      const { days } = L.mergeSources(order, '2026-12-02');
      assert.deepEqual(days, [day('2026-12-02', 60), day('2026-12-03', 120)]); // сьогоднішній день не зникає
    }
  },
  'без жодної копії — null, давні дні відкидаються'() {
    assert.equal(L.mergeSources([null, { days: [], asOf: 1 }], '2026-12-02'), null);
    const { days } = L.mergeSources([{ days: fixture('2026-11-30'), asOf: 1 }], '2026-12-01');
    assert.deepEqual(days.map((d) => d.date), ['2026-11-30']);
  },
  'сервер надсилає кожне попередження рівно один раз'() {
    const sent = [];
    // щохвилини з 12:00 до 18:00 за Києвом, як cron на сервері
    for (let t = at('2026-11-30T10:00:00Z'); t <= at('2026-11-30T16:00:00Z'); t += 60_000) {
      for (const n of L.notificationsAt(data, ['3.1'], { leadMin: 30, notifyOn: true }, t)) sent.push([L.kyivHM(t), n]);
    }
    assert.deepEqual(sent.map(([hm, n]) => `${hm} ${n.key.split(':')[0]}`), ['13:30 warn', '16:55 on']);
    assert.equal(sent[0][1].title, '⚠️ Підчерга 3.1: через 30 хв відключення');
    assert.equal(sent[0][1].body, 'Без світла з 14:00 до 17:00');
    assert.equal(sent[1][1].title, '🟢 Підчерга 3.1: світло зʼявиться о 17:00');
    assert.equal(sent[0][1].expires, at('2026-11-30T12:00:00Z'));
    // cron, що спрацював із запізненням, але в межах вікна, теж надсилає
    assert.equal(L.notificationsAt(data, ['3.1'], { leadMin: 30 }, at('2026-11-30T11:30:30Z'), 120_000).length, 1);
    assert.equal(L.notificationsAt(data, ['3.1'], { leadMin: 0, notifyOn: false }, at('2026-11-30T11:30:00Z')).length, 0);
  },
  'назва дня і давність новини'() {
    const now = at('2026-11-30T11:40:00Z'); // 13:40
    assert.equal(L.dayWord('2026-11-30', now), 'сьогодні');
    assert.equal(L.dayWord('2026-12-01', now), 'завтра');
    assert.equal(L.dayWord('2026-12-02', now), 'середа, 02.12');
    assert.equal(L.ago(now - 20_000, now), 'щойно');
    assert.equal(L.ago(now - 12 * 60_000, now), '12 хв тому');
    assert.equal(L.ago(now - 3 * 3600_000, now), '3 год тому');
    assert.equal(L.ago(at('2026-11-30T05:05:00Z'), now), 'сьогодні о 07:05');
    assert.equal(L.ago(at('2026-11-29T19:30:00Z'), now), 'вчора о 21:30');
  },
  'тривалість частинами'() {
    assert.deepEqual(L.durationParts(259), [[4, 'год'], [19, 'хв']]);
    assert.deepEqual(L.durationParts(120), [[2, 'год']]);
    assert.deepEqual(L.durationParts(0), [[0, 'хв']]);
  },
};

for (const [name, fn] of Object.entries(tests)) {
  fn();
  console.log('ok ', name);
}
