import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clock, games, History } from '../history.mjs';

const game = games[0];
const date = day => new Date(day + 'T02:00:00Z');
const first = '2026-12-14', second = '2026-12-15', third = '2026-12-16';
const one = { id: '4831862937623101217', title: 'Pass', detail: 'Complete tasks', start: '', end: 'Ends on 01/07', url: '' };
const two = { ...one, id: '4831862937623101218', title: 'Collection' };

function open(t, path = ':memory:', market = 'US') {
  const db = new History(path, market);
  t.after(() => db.close());
  return db;
}

function shared(t) {
  const dir = mkdtempSync(join(tmpdir(), 'radar-history-'));
  const path = join(dir, 'history.sqlite');
  const connections = [];
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return (market = 'US') => {
    const db = new History(path, market);
    connections.push(db);
    return db;
  };
}

function entry(db, day, source = 'store') {
  return db.report(day).entries.find(e => e.game.id === game.id && e.source === source);
}

function statuses(db, day, source) {
  return entry(db, day, source).events.map(({ id, status }) => [id, status]);
}

test('Shanghai midnight selects the daily snapshot independently of the host timezone', t => {
  const db = open(t);
  const before = new Date('2026-12-14T15:59:59Z');
  const after = new Date('2026-12-14T16:00:00Z');
  assert.deepEqual(clock(before), { day: first, time: '23:59' });
  assert.deepEqual(clock(after), { day: second, time: '00:00' });
  db.record(game, 'store', before, [one]);
  db.record(game, 'store', after, [one]);
  assert.deepEqual(db.days(), [second, first]);
  assert.deepEqual(statuses(db, second), [[one.id, 'same']]);
});

test('missing, empty and failed observations stay unknown until first successful baseline', t => {
  const db = open(t);
  assert.deepEqual(db.days(), []);
  const unknown = db.report(first);
  assert.equal(unknown.entries.length, games.length);
  assert.ok(unknown.entries.every(e => e.source === 'store' && e.error && !e.events.length));
  db.record(game, 'store', date(first), []);
  assert.ok(entry(db, first).error);
  db.record(game, 'store', date(second), [one], '归属待核实');
  assert.deepEqual(statuses(db, second), []);
  db.record(game, 'store', date(third), [two]);
  assert.deepEqual(statuses(db, third), [[two.id, 'baseline']]);
});

test('a successful retry updates the daily snapshot, a failed retry preserves it', t => {
  const db = open(t);
  db.record(game, 'store', date(first), [one]);
  db.record(game, 'store', date(second), undefined, '读取失败');
  db.record(game, 'store', date(second), [one]);
  const later = new Date(second + 'T04:30:00Z');
  db.record(game, 'store', later, [one, two]);
  const success = entry(db, second);
  assert.equal(success.at, later.toISOString());
  assert.equal(success.error, '');
  assert.deepEqual(statuses(db, second), [[one.id, 'same'], [two.id, 'new']]);
  db.record(game, 'store', new Date(second + 'T06:00:00Z'), []);
  assert.deepEqual(entry(db, second), success);
  assert.deepEqual(db.days(), [second, first]);
  assert.deepEqual(statuses(db, first), [[one.id, 'baseline']]);
});

test('a failed day neither invents disappearances nor resets the change comparison', t => {
  const db = open(t);
  db.record(game, 'store', date(first), [one, two]);
  db.record(game, 'store', date(second), [], '请求超时');
  assert.ok(entry(db, second).error);
  assert.deepEqual(statuses(db, second), []);
  db.record(game, 'store', date(third), [{ ...one, detail: 'Updated rewards' }, { ...two, end: 'Ends on 01/09' }]);
  assert.deepEqual(statuses(db, third), [[one.id, 'changed'], [two.id, 'changed']]);
});

test('normal countdown movement and date-to-countdown switches are not schedule changes', t => {
  const db = open(t);
  db.record(game, 'store', date(first), [one]);
  db.record(game, 'store', date(second), [{ ...one, end: 'Ends in 2 days' }]);
  db.record(game, 'store', date(third), [{ ...one, end: 'Ends in 12h' }]);
  for (const day of [second, third]) assert.deepEqual(statuses(db, day), [[one.id, 'same']]);
});

test('unseen store events lose stale timers and reappear as back, not new', t => {
  const db = open(t);
  db.record(game, 'store', date(first), [one, two]);
  db.record(game, 'store', date(second), [two]);
  assert.deepEqual(statuses(db, second), [[two.id, 'same'], [one.id, 'unseen']]);
  const missing = entry(db, second).events.find(e => e.id === one.id);
  assert.equal(missing.start, '');
  assert.equal(missing.end, '');
  db.record(game, 'store', date(third), [one, two]);
  assert.deepEqual(statuses(db, third), [[one.id, 'back'], [two.id, 'same']]);
});

test('screens are independently baselined and cannot prove an event disappeared', t => {
  const db = open(t);
  db.record(game, 'store', date(first), [one]);
  db.record(game, 'screen', date(second), [one, two]);
  assert.deepEqual(statuses(db, second, 'screen'), [[one.id, 'baseline'], [two.id, 'baseline']]);
  db.record(game, 'screen', date(third), [two]);
  db.record(game, 'store', date(third), [one, two]);
  assert.deepEqual(statuses(db, third, 'screen'), [[two.id, 'same']]);
  assert.deepEqual(statuses(db, third), [[one.id, 'same'], [two.id, 'new']]);
});

test('markets sharing a SQLite file isolate snapshots, schedules and delivery receipts', async t => {
  const connect = shared(t);
  const us = connect(), sg = connect('SG');
  us.record(game, 'store', date(first), [one]);
  sg.record(game, 'store', date(second), [one]);
  assert.deepEqual(us.days(), [first]);
  assert.deepEqual(sg.days(), [second]);
  assert.deepEqual(statuses(sg, second), [[one.id, 'baseline']]);
  us.mark(first, 'morning');
  assert.ok(us.claimed(first, 'morning'));
  assert.ok(!sg.claimed(first, 'morning'));
  assert.ok(!us.claimed(second, 'morning'));
  const sent = [];
  const send = async report => { sent.push(report.country); return true; };
  assert.equal(await us.deliver(first, send), true);
  assert.equal(await sg.deliver(first, send), true);
  assert.deepEqual(sent, ['US', 'SG']);
});

test('a concurrent run and another SQLite connection cannot repeat a daily delivery', async t => {
  const connect = shared(t);
  const db = connect(), other = connect();
  const sent = [];
  const send = async report => { sent.push(report.day); return true; };
  const outcomes = await Promise.all([db.deliver(first, send), other.deliver(first, send)]);
  assert.deepEqual(outcomes, [true, false]);
  assert.equal(other.delivery(first), 'sent');
  assert.equal(await connect().deliver(first, send), false);
  assert.equal(await db.deliver(second, send), true);
  assert.deepEqual(sent, [first, second]);
});

test('a timeout leaves an uncertain receipt that blocks all automatic resends', async t => {
  const connect = shared(t);
  const db = connect();
  let calls = 0;
  await assert.rejects(db.deliver(first, async () => {
    calls++;
    throw new DOMException('simulated timeout', 'TimeoutError');
  }), /未确认/);
  assert.equal(db.delivery(first), 'uncertain');
  assert.equal(await connect().deliver(first, async () => { calls++; return true; }), false);
  assert.equal(calls, 1);
});

test('a countdown changing back to an explicit date deserves a new check', t => {
  const db = open(t);
  db.record(game, 'store', date(first), [{ ...one, end: 'Ends in 3h' }]);
  db.record(game, 'store', date(second), [one]);
  assert.deepEqual(statuses(db, second), [[one.id, 'changed']]);
});

test('delivery failure labels retain only allowlisted codes and never clear the reservation',async t=>{
  for(const [code,expected] of [['timeout','timeout'],['network','network'],['http-503','http-503'],
    ['invalid-response','invalid-response'],['provider-19021','provider-19021'],['http-400-private','unconfirmed']]){
    const db=open(t);
    await assert.rejects(db.deliver(first,async()=>{
      throw Object.assign(Error('private'),{deliveryCode:code});
    }),/未确认/);
    assert.equal(db.delivery(first),'uncertain');
    assert.equal(db.db.prepare('SELECT reason FROM delivery_issue').get().reason,expected);
    assert.equal(await db.deliver(first,async()=>{throw Error('must not retry');}),false);
  }
});
