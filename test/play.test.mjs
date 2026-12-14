import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromPlay, fromRadar, compare, review, coach } from '../play.mjs';
import { games, History } from '../history.mjs';

const privateText = 'DO_NOT_EXPORT';
const lab = steps => ({ schemaVersion: 1, verdict: 'PASS', ok: true, steps,
  provenance: { gid: 888888, repo: privateText }, diagnostics: { errors: [] } });
const observed = { ok: true, ui: { ok: true, controls: [privateText] } };
const confirmed = { ok: true, status: 'confirmed', note: privateText, afterImage: privateText };
const merging = { ...confirmed, requested: 2, executed: 2, confirmed: 2,
  merges: [{ confirmed: true }, { confirmed: true }] };
const event = { id: 'screen-' + 'a'.repeat(24), title: privateText, detail: privateText };
const screen = { game: games[0], source: 'screen', events: [event] };

test('v1 steps without action types require effects for each primitive', () => {
  const out = fromPlay(lab([observed,
    { ...confirmed, label: '安全清理弹窗', popupRecovered: true, dismissedPopups: [{ name: privateText }] },
    { ...confirmed, route: { target: privateText, hops: [{ landedWindow: privateText }] } },
    merging,
    { ...confirmed, generator: { spawnedCount: 2 }, requested: 2, executed: 2, confirmed: 2 },
    { ...confirmed, order: { submitted: true, afterReadable: true, orderStillPresent: false } },
  ]));
  assert.deepEqual(out.steps.map(s => s.intent), ['observe', 'dismissPopups', 'routeTo',
    'mergeBestPair', 'tapGenerator', 'submitReadyOrder']);
  assert.equal(out.metrics.confirmed, 6);
  assert.equal(out.verdict, 'PASS');
  assert.doesNotMatch(JSON.stringify(out), /DO_NOT_EXPORT|888888|context|image/);
});

test('partial, empty and unverified runs cannot inflate success counts', () => {
  const out = fromPlay(lab([
    { ...merging, status: 'partial' },
    { ...merging, merges: [{ confirmed: false }, { confirmed: true }] },
    { ...merging, requested: 3 },
    { ...confirmed, generator: { spawnedCount: 1 }, requested: 2, executed: 2, confirmed: 1 },
    { ...confirmed, route: { target: 'goal', hops: [{ landedScreen: 'other' }] } },
    { ...confirmed, order: { submitted: true, afterReadable: false, orderStillPresent: false } },
    { label: 'submitReadyOrder', ok: true, status: 'none' },
    { ...confirmed, label: 'mergeBestPair(2/2次)' },
    { ...confirmed, label: '安全清理弹窗', popupRecovered: false },
    { ...confirmed, action: { type: 'click', x: 10, y: 1 }, inputDelivered: true },
  ]));
  assert.deepEqual(out.metrics, { confirmed: 0, failed: 0, unknown: 6, partial: 3, skipped: 1, blocked: 0 });
});

test('sensitive targets and raw input stay blocked or unknown, even under PASS', () => {
  const out = fromPlay(lab([
    { ...confirmed, route: { target: '购买', hops: [{ landedWindow: '购买' }] } },
    { ...observed, ui: { ok: true, window: 'LoGinForm' } },
    { ...confirmed, label: 'tapGenerator', status: 'blocked' },
    { ...observed, action: { type: 'uiSnapshot', expression: privateText } },
    { ...merging, action: { type: 'click' } },
    { ok: false, label: 'routeTo(missing)', selfHealHint: privateText },
  ]));
  assert.equal(out.verdict, 'FAIL');
  assert.deepEqual(out.steps.map(s => s.result), ['blocked', 'blocked', 'blocked', 'unknown', 'unknown', 'failed']);
  assert.doesNotMatch(JSON.stringify(out), /购买|LoGinForm|DO_NOT_EXPORT|missing/);
  assert.equal(fromPlay({ ...lab([observed]), diagnostics: { errors: [privateText] } }).verdict, 'FAIL');
  assert.throws(() => fromPlay({ ...lab([]), schemaVersion: 999 }));
});

test('store data, unapproved games, pause or invalid recognition never prove play', () => {
  const none = fromRadar({ entries: [{ ...screen, source: 'store' }, { ...screen, game: games[4] }] });
  assert.equal(none.verdict, 'INCONCLUSIVE');
  assert.deepEqual(none.steps, []);
  const out = fromRadar({ entries: [
    { ...screen, game: games[2], error: privateText }, screen,
    { ...screen, game: games[1], events: [{ ...event, id: 'bad' }] },
  ] });
  assert.equal(out.metrics.confirmed, 1);
  assert.equal(out.metrics.blocked, 2);
  assert.equal(out.verdict, 'FAIL');
  assert.ok(out.steps.every(s => s.intent === 'observe'));
  assert.doesNotMatch(JSON.stringify(out), /DO_NOT_EXPORT|screen-/);
  assert.throws(() => fromRadar({ entries: [screen, screen] }));
});

test('same ordered intents only, regressions by position cannot cancel each other', () => {
  const bad = { ...merging, status: 'failed', ok: false };
  const a = fromPlay(lab([merging, bad]));
  const b = fromPlay(lab([bad, merging]));
  a.metrics.confirmed = 99;
  const delta = compare(a,b);
  assert.equal(delta.regressed, true);
  assert.equal(delta.confirmedDelta, 0);
  assert.deepEqual(delta.changes.map(c => c.step), [1, 2]);
  assert.equal(compare(a, fromPlay(lab([merging, merging]))).regressed, false);
  assert.throws(() => compare(a, fromPlay(lab([observed, merging]))));
  const cloud = fromRadar({ entries: [screen] });
  assert.throws(() => compare(cloud, fromPlay(lab([observed]))));
  assert.throws(() => compare(cloud, fromRadar({ entries: [{ ...screen, game: games[1] }] })));
  assert.throws(() => compare({ ...a, steps: [{ intent: privateText }] }, b));
});

test('review keeps lab failures distinct from cloud observation gaps', () => {
  const a = fromPlay(lab([observed, { ...merging, status: 'partial' }]));
  const result = review(a, fromRadar({ entries: [] }));
  assert.equal(result.cloudReady, false);
  assert.deepEqual(result.review, ['observe','mergeBestPair']);
  const complete = review(a, fromRadar({ entries: [screen] }));
  assert.equal(complete.cloudReady, true);
  assert.deepEqual(complete.review, ['mergeBestPair']);
});

test('read-only CLI round-trips the database and acceptance JSON, no credentials or raw paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-play-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings',
    fileURLToPath(new URL('../play.mjs', import.meta.url)), ...args],
    { encoding: 'utf8', env: { RADAR_DATA: dir } });
  const date = '2026-12-14';
  assert.equal(cli('radar',date).status, 2);
  const db = new History(join(dir, 'radar.sqlite'));
  db.record(games[0], 'screen', new Date(date+'T03:00:00Z'), [event]);
  const expected = fromRadar(db.report(date));
  db.close();
  const cloud = cli('radar',date);
  assert.equal(cloud.status, 0);
  assert.deepEqual(JSON.parse(cloud.stdout), expected);
  const before = join(dir, 'a.json'), after = join(dir, 'b.json');
  writeFileSync(before, JSON.stringify(lab([observed])));
  const raw = cli('lab',before);
  assert.equal(raw.status,0);
  assert.doesNotMatch(raw.stdout,/DO_NOT_EXPORT/);
  writeFileSync(before, raw.stdout);
  writeFileSync(after, JSON.stringify(fromPlay(lab([{ ...observed, ok: false }]))));
  assert.equal(cli('compare',before,after).status, 1);
  writeFileSync(after, cloud.stdout);
  assert.equal(cli('compare',before,after).status, 2);
  assert.equal(cli('review',before,after).status, 0);
  writeFileSync(after, privateText);
  const fail = cli('lab',after);
  assert.equal(fail.status, 2);
  assert.ok(!fail.stderr.includes(dir) && !fail.stderr.includes(privateText));
});

function automatic(inputs) {
  return { ok: true, goalReached: true, goal: { type: 'reach_day', targetDay: 2 }, completedDay: 2,
    finalProgress: { completedDay: 2, roleId: privateText }, stepsExecuted: inputs.length,
    trace: inputs.map(([type, status, evidence], i) => ({ step: i + 1, ok: true,
      action: { type, controlId: privateText, cellIndex: 87654 }, reason: privateText, status, evidence })),
    recentSteps: [privateText] };
}

test('autonomous status, actual progress, resource deltas and idle effects stay distinct', () => {
  const board = { boardRevisionDelta: 2, resourceDelta: { energy: -1 } };
  const day = { progressDelta: { ordersDelta: -2, completedDayDelta: 1 } };
  const raw = automatic([
    ['wait','confirmed',day], ['tapCell','confirmed',board], ['dragCell','confirmed',board],
    ['submitOrder','confirmed',day], ['submitOrder','confirmed',board],
    ['advanceGuideOnce','confirmed',{ progressDelta: { ordersDelta: 1 } }],
    ['closeTopWindow','partial'], ['resolveTopOverlay','blocked'], ['tapCell','partial'],
    ['takeFromChannel','confirmed',{ resourceDelta: { diamond: -1 } }],
    [privateText,'confirmed'],
  ]);
  const trace = fromPlay(raw);
  const feedback = coach(raw);
  assert.deepEqual(feedback, coach(trace));
  assert.equal(feedback.verdict, 'PASS');
  assert.equal(feedback.framework.confirmed, 8);
  assert.equal(feedback.framework.blocked, 1);
  assert.equal(feedback.outcomes.blocked, 2);
  assert.equal(feedback.additionalBlocks, 1);
  assert.equal(feedback.outcomes.confirmed, 1);
  assert.equal(feedback.waits, 1);
  assert.equal(feedback.effects.day, 1);
  assert.equal(feedback.active, 10);
  assert.equal(feedback.priorities[0].retest, 'verifyOverlayCleared');
  assert.equal(feedback.priorities.find(p => p.intent === 'cellTap').partial, 1);
  assert.ok(!feedback.priorities.some(p => p.intent === 'wait'));
  assert.doesNotMatch(JSON.stringify([trace, feedback]), /DO_NOT_EXPORT|87654|tapGenerator|mergeBestPair/);
  assert.deepEqual(compare(trace,trace).changes, []);
  assert.ok(!review(trace, fromRadar({ entries: [] })).review.includes('wait'));
});

test('incomplete traces, unsupported goals and invented successes cannot be promoted', () => {
  const raw = automatic([['dragCell', 'confirmed', { boardRevisionDelta: 1 }]]);
  assert.throws(() => coach({ ...raw, stepsExecuted: 3 }));
  assert.throws(() => coach({ ...raw, trace: [{ ...raw.trace[0], step: 4 }] }));
  assert.equal(coach({ ...raw, goalReached: false }).verdict, 'FAIL');
  assert.equal(coach({ ...raw, completedDay: 0 }).verdict, 'INCONCLUSIVE');
  assert.equal(coach({ ...raw, goal: {} }).verdict, 'INCONCLUSIVE');
  const trace = fromPlay(raw);
  trace.steps[0].result = 'confirmed';
  assert.throws(() => coach(trace));
  const idle = fromPlay(automatic([['wait','confirmed']]));
  assert.throws(() => compare(idle,idle));
});
