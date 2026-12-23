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
  'відсутня підчерга відрізняється від явного графіка без відключень'() {
    const sample = { days: fixture('2026-12-30') };
    const now = L.kyivTime('2026-12-31', 570);
    const [day, next] = sample.days;
    assert.equal(L.statusAt(sample, '1.1', now).kind, 'off');
    assert.equal(L.statusAt(sample, '2.1', now).kind, 'on');
    assert.equal(L.statusAt(sample, '3.1', now).kind, 'unknown');
    assert.equal(L.describeDay(day, ['2.1', '3.1']), '2.1: без відключень\n3.1: немає даних');
    assert.equal(L.describeDay(next, ['2.1']), next.text);
    const future = { days: [day, { date: next.date, queues: { '3.1': [[60, 120]] } }] };
    assert.equal(L.statusAt(future, '3.1', now).kind, 'unknown');
  },
  'нічний інтервал діє навіть без нового графіка, після нього статус невідомий'() {
    const [day, next] = fixture('2026-12-30');
    const during = L.kyivTime(next.date, 60), until = L.kyivTime(next.date, 120);
    const sample = { days: [day] };
    assert.deepEqual(L.statusAt(sample, '1.2', during), { kind: 'off', until });
    assert.equal(L.statusAt(sample, '1.2', until).kind, 'unknown');
    assert.deepEqual(L.dayIntervals(sample, next.date, '1.2'), { known: false, intervals: [[0, 120]] });
    sample.days.push(next);
    assert.equal(L.statusAt(sample, '1.2', during).kind, 'off');
    assert.equal(L.statusAt(sample, '1.2', until).kind, 'text');
    assert.match(L.describeDay(next, ['1.2'], sample), /00:00–02:00/);
  },
  'добові суми розділяють ніч і не дублюють накладені інтервали'() {
    const [day] = fixture('2026-12-30');
    const next = { date: '2027-01-01', queues: { '1.2': [[30, 180], [780, 900]] } };
    const sample = { days: [day, next] };
    assert.deepEqual(L.dayIntervals(sample, day.date, '1.2').intervals, [[1320, 1440]]);
    const morning = L.dayIntervals(sample, next.date, '1.2');
    assert.deepEqual(morning, { known: true, intervals: [[0, 180], [780, 900]] });
    assert.equal(L.totalMinutes(morning.intervals), 300);
    assert.equal(L.mergedOutages(sample, '1.2').length, 2);
    assert.equal(L.statusAt(sample, '1.2', L.kyivTime(next.date, 65)).until, L.kyivTime(next.date, 180));
    assert.equal(L.describeDay(day, ['1.2'], sample), '1.2: 22:00–02:00');
    next.queues['1.2'] = [];
    assert.equal(L.describeDay(next, ['1.2'], sample), '1.2: 00:00–02:00');
    assert.deepEqual(day.queues['1.2'], [[1320, 1560]], 'початковий графік залишився незмінним');
  },
  'зникнення і поява підчерги враховуються навіть для порожнього списку'() {
    const date = '2026-12-31';
    for (const times of [[], [[60, 120]]]) {
      const full = { days: [{ date, queues: { '1.1': [], '3.1': times } }] };
      const partial = { days: [{ date, queues: { '1.1': [] } }] };
      const before = L.scheduleChanges(null, full, ['3.1'], date);
      const partialState = L.scheduleChanges(before.hashes, partial, ['3.1'], date);
      assert.deepEqual(partialState.changes, [{ date, kind: 'changed', subqueues: ['3.1'] }]);
      assert.deepEqual(L.scheduleChanges(partialState.hashes, full, ['3.1'], date).changes, partialState.changes);
      const [removed] = L.historyFor(L.scheduleDiff(full, partial, date), ['3.1']);
      assert.deepEqual(removed.queues['3.1'], { before: times, after: [], missing: true });
      const [restored] = L.scheduleDiff(partial, full, date);
      assert.deepEqual(restored.queues['3.1'], { before: null, after: times });
    }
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
  'історія змін: що саме змінилося'() {
    const old = { days: [
      { date: '2026-11-29', queues: { '3.1': [[0, 60]] }, text: '' },
      { date: '2026-11-30', queues: { '3.1': [[840, 1020]], '1.1': [[0, 60]] }, text: '' },
    ] };
    const fresh = structuredClone(old);
    fresh.days[0].queues['3.1'] = [[0, 120]]; // учорашній день не порівнюємо
    fresh.days[1].queues['3.1'] = [[840, 1080]];
    fresh.days.push({ date: '2026-12-01', queues: { '3.1': [[480, 600]], '1.1': [] }, text: '' });
    const diff = L.scheduleDiff(old, fresh, '2026-11-30');
    assert.deepEqual(diff, [
      { date: '2026-11-30', kind: 'changed', queues: { '3.1': { before: [[840, 1020]], after: [[840, 1080]] } } },
      { date: '2026-12-01', kind: 'new', queues: { '1.1': { before: null, after: [] }, '3.1': { before: null, after: [[480, 600]] } } },
    ]);
    assert.deepEqual(L.scheduleDiff(old, old, '2026-11-30'), []);
    assert.deepEqual(L.scheduleDiff(null, fresh, '2026-11-30'), []); // перший запуск: порівнювати нема з чим

    // день лише з текстом сайту
    const textDay = { days: [{ date: '2026-11-30', queues: {}, text: 'Відключень не прогнозується' }] };
    assert.deepEqual(L.scheduleDiff(old, textDay, '2026-11-30'), [{ date: '2026-11-30', kind: 'changed', queues: {}, text: 'Відключень не прогнозується' }]);
    assert.deepEqual(L.scheduleDiff(textDay, textDay, '2026-11-30'), []);
    assert.equal(L.scheduleDiff(textDay, old, '2026-11-30')[0].kind, 'new'); // замість тексту зʼявився графік
  },
  'історія змін: зберігання й вибір своїх підчерг'() {
    const now = at('2026-11-30T12:00:00Z');
    const e1 = { at: now - 8 * 86_400_000, date: '2026-11-22', kind: 'new', queues: { '3.1': { before: null, after: [] } } };
    const e2 = { at: now - 3600_000, date: '2026-11-30', kind: 'changed', queues: { '1.1': { before: [], after: [[0, 60]] } } };
    const e3 = { at: now, date: '2026-12-01', kind: 'changed', queues: { '3.1': { before: [[0, 60]], after: [[0, 120]] }, '1.1': { before: [], after: [] } } };
    const log = L.addHistory([e2, e1], [e3], now);
    assert.deepEqual(log, [e3, e2]); // тижневої давності забуто, нові зверху
    assert.equal(L.addHistory(null, [e3], now).length, 1);

    const mine = L.historyFor(log, ['3.1']);
    assert.equal(mine.length, 1);
    assert.deepEqual(Object.keys(mine[0].queues), ['3.1']);
    assert.equal(L.historyFor(log, []).length, 2);
    const text = { at: now, date: '2026-11-30', kind: 'changed', queues: {}, text: 'Скасовано' };
    assert.equal(L.historyFor([text], ['3.1']).length, 1);

    assert.equal(L.deltaText([[840, 1020]], [[840, 1080]]), 'на 1 год більше без світла');
    assert.equal(L.deltaText([[0, 120]], [[0, 90]]), 'на 30 хв менше без світла');
    assert.equal(L.deltaText([[0, 60]], [[60, 120]]), 'стільки ж, але в інший час');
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
