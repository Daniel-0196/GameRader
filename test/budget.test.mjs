import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { initBudget, reserveBudget, settleBudget, budgetStatus } from '../budget.mjs';

const start = new Date('2026-12-14T05:59:59.000Z');
const after = ms => new Date(start.getTime() + ms);
const duration = 30 * 86400_000;
const small = { prompt_tokens: 500, completion_tokens: 32, total_tokens: 532 };
const file = dir => join(dir, 'qwen-budget.sqlite');
function temp(t, initialize = true) {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (initialize) initBudget(dir, start);
  return dir;
}

test('a grant is explicit, exclusive, persistent and never recreated by readers or workers', t => {
  const dir = temp(t, false);
  for (const op of [budgetStatus, reserveBudget, settleBudget]) {
    assert.throws(() => op(dir));
    assert.equal(existsSync(file(dir)), false);
  }
  assert.throws(() => initBudget(dir, new Date('bad')), /CLOCK/);
  const status = initBudget(dir, start);
  assert.deepEqual(status, {
    limitMicros: 30_000_000, spentMicros: 0, reservedMicros: 0, availableMicros: 30_000_000,
    requests: 0, startedAt: start.toISOString(), expiresAt: after(duration).toISOString(),
    halted: false, expired: false, canReserve: true,
  });
  const id = reserveBudget(dir, start);
  assert.equal(typeof id, 'string');
  assert.throws(() => initBudget(dir, after(duration)), /EEXIST/);
  assert.equal(budgetStatus(dir, start).reservedMicros, 100_000);
  rmSync(file(dir));
  assert.throws(() => reserveBudget(dir, start));
  assert.equal(existsSync(file(dir)), false);
});

test('one fractional fen rounds up, exact fen stays exact, maximum usage costs six fen', t => {
  const dir = temp(t);
  for (const [usage, amount] of [
    [{ prompt_tokens: 1, completion_tokens: 0 }, 10_000],
    [{ prompt_tokens: 20064, completion_tokens: 64 }, 30_000],
    [{ prompt_tokens: 20065, completion_tokens: 64 }, 40_000],
    [{ prompt_tokens: 32000, completion_tokens: 1024, total_tokens: 33024 }, 60_000],
  ]) {
    const id = reserveBudget(dir, start);
    assert.equal(settleBudget(dir, id, usage), amount);
    assert.throws(() => settleBudget(dir, id, small), /RECEIPT/);
  }
  assert.throws(() => settleBudget(dir, 'unknown', small), /RECEIPT/);
  const state = budgetStatus(dir, start);
  assert.equal(state.spentMicros, 140_000);
  assert.equal(state.reservedMicros, 0);
  assert.equal(state.availableMicros, 29_860_000);
});

test('unconfirmed requests and missing usage never release a hold or replay', t => {
  const dir = temp(t);
  reserveBudget(dir, start); // Lost response
  for (const absent of [undefined, null]) {
    const id = reserveBudget(dir, start);
    assert.equal(settleBudget(dir, id, absent), 100_000);
    assert.throws(() => settleBudget(dir, id, small), /RECEIPT/);
  }
  const state = budgetStatus(dir, after(duration * 3));
  assert.equal(state.spentMicros, 0);
  assert.equal(state.reservedMicros, 300_000);
  assert.equal(state.halted, false);
  assert.equal(state.canReserve, false);
});

test('invalid metering never discounts a hold and freezes the grant across connections', t => {
  for (const bad of [
    {}, [], false, { ...small, total_tokens: 531 }, { ...small, total_tokens: '532' },
    { prompt_tokens: 0, completion_tokens: 0 }, { prompt_tokens: 32001, completion_tokens: 0 },
    { prompt_tokens: 9, completion_tokens: 1025 }, { prompt_tokens: 9, completion_tokens: -1 },
    { prompt_tokens: 3.1, completion_tokens: 1 }, { prompt_tokens: 9, completion_tokens: NaN },
    { prompt_tokens: '12', completion_tokens: 1 },
  ]) {
    const dir = temp(t);
    const id = reserveBudget(dir, start);
    assert.throws(() => settleBudget(dir, id, bad), /USAGE/);
    assert.throws(() => settleBudget(dir, id, small), /RECEIPT/);
    assert.throws(() => reserveBudget(dir, after(1)), /HALTED/);
    const state = budgetStatus(dir, after(1));
    assert.equal(state.reservedMicros, 100_000);
    assert.equal(state.halted, true);
    assert.equal(state.canReserve, false);
  }
});

test('30 days is an exclusive UTC boundary, and a rolled clock cannot revive a grant', t => {
  const dir = temp(t);
  reserveBudget(dir, after(duration - 1));
  assert.throws(() => reserveBudget(dir, after(duration)), /EXPIRED/);
  assert.throws(() => reserveBudget(dir, after(duration * 2)), /EXPIRED/);
  assert.throws(() => reserveBudget(dir, after(duration - 1)), /CLOCK/);
  assert.equal(budgetStatus(dir, start).expired, true);
  const live = temp(t);
  reserveBudget(live, after(3));
  assert.throws(() => reserveBudget(live, after(2)), /CLOCK/);
  assert.throws(() => reserveBudget(live, after(4)), /HALTED/);
  assert.equal(budgetStatus(live, after(4)).requests, 1);
});

test('corrupt, truncated and symlinked ledgers cannot silently create spending room', t => {
  for (const text of ['', 'not SQLite']) {
    const dir = temp(t, false);
    writeFileSync(file(dir), text);
    assert.throws(() => reserveBudget(dir, start));
    assert.throws(() => initBudget(dir, start));
    assert.equal(readFileSync(file(dir), 'utf8'), text);
  }
  const dir = temp(t), other = temp(t, false);
  symlinkSync(file(dir), file(other));
  assert.throws(() => reserveBudget(other, start), /FILE/);
  const id = reserveBudget(dir, start);
  const db = new DatabaseSync(file(dir));
  try { db.exec('DELETE FROM requests'); } finally { db.close(); }
  assert.throws(() => reserveBudget(dir, start), /CORRUPT/);
  assert.throws(() => settleBudget(dir, id, small), /CORRUPT/);
  assert.throws(() => budgetStatus(dir, start), /CORRUPT/);
});

function competingReserve(dir) {
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.src).then(({ reserveBudget }) => {
      try { reserveBudget(workerData.dir, workerData.start); parentPort.postMessage('ok'); }
      catch (e) { parentPort.postMessage(e.code); }
    });
  `, { eval: true, workerData: { dir, start, src: new URL('../budget.mjs', import.meta.url).href } });
  return new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
}

test('concurrent processes contend for the last hold and only confirmed savings can fund request 301', async t => {
  const dir = temp(t);
  const ids = Array.from({ length: 299 }, () => reserveBudget(dir, start));
  const results = await Promise.all([competingReserve(dir), competingReserve(dir)]);
  assert.deepEqual(results.sort(), ['QWEN_BUDGET_LIMIT', 'ok']);
  assert.equal(budgetStatus(dir, start).availableMicros, 0);
  settleBudget(dir, ids[0], small);
  assert.throws(() => reserveBudget(dir, start), /LIMIT/);
  settleBudget(dir, ids[1], small);
  reserveBudget(dir, start);
  const state = budgetStatus(dir, start);
  assert.equal(state.requests, 301);
  assert.equal(state.spentMicros, 20_000);
  assert.equal(state.reservedMicros, 29_900_000);
  assert.equal(state.availableMicros, 80_000);
  assert.equal(state.canReserve, false);
});
