import test from 'node:test';
import assert from 'node:assert/strict';
import { createMergeStep } from '../merge-step.mjs';
import { fromPlay } from '../play.mjs';

const item = (item = 1, level = 1, mergeable = true) => ({ item, level, mergeable, locked: false });
const empty = () => item(null, 0, false);
const before = () => ({
  board: 'synthetic', observation: 1, capturedAt: 1000, screen: 'board',
  stable: true, overlay: false, payment: false, mergeCost: 0,
  resources: { energy: 20, coins: 5, gems: 7 }, columns: 3,
  cells: [item(), item(2), empty(), empty(), item(), empty()],
});
const after = () => ({ ...before(), observation: 2, capturedAt: 1500,
  cells: [empty(), item(2), empty(), empty(), item(1, 2), empty()] });
const session = () => createMergeStep({ now: () => 2000 });
const delivered = plan => ({ ...plan, delivered: true });

test('one unique pair, captured before state, exact delivery and fresh upgrade produce one redacted step', () => {
  const agent = session(), frame = before();
  const plan = agent.plan(frame);
  assert.deepEqual(plan, { observation: 1, source: 0, target: 4 });
  frame.cells.length = 0;
  const step = agent.verify(delivered(plan), after());
  const evidence = fromPlay({ schemaVersion: 1, verdict: 'INCONCLUSIVE', steps: [step] });
  assert.deepEqual(evidence.steps, [{ intent: 'mergeBestPair', result: 'confirmed' }]);
  assert.equal(evidence.verdict, 'INCONCLUSIVE');
  assert.doesNotMatch(JSON.stringify(step), /synthetic|source|target|board|observation|PASS/);
  assert.equal(agent.verify(delivered(plan), after()).status, 'blocked');
});

test('uncertain, unsafe, non-free, stale, incomplete and ambiguous frames never produce a plan', () => {
  for (const change of [
    { screen: 'payment' }, { stable: false }, { overlay: true }, { payment: true },
    { payment: undefined }, { mergeCost: 1 }, { mergeCost: null }, { discount: true },
    { resources: {} }, { resources: { energy: 0, coins: 5, gems: 7 } },
    { columns: 4 }, { observation: undefined }, { capturedAt: 2001 },
    { cells: [item(), item(), item()] }, { cells: [item(), item(), item(2), item(2), empty(), empty()] },
    { cells: [item(), item(), { ...empty(), locked: true }] },
    { cells: [item(), item(), { ...empty(), locked: undefined }] },
    { cells: [item(), item(), item('?')] }, { cells: [item(), item(), ,] },
    { cells: [item(), item(1, 2), empty()] }, { cells: [item(), item(1, 1, false), empty()] },
  ]) assert.equal(session().plan({ ...before(), ...change }), null);
  assert.equal(createMergeStep({ now: () => 6001 }).plan(before()), null);
});

test('every failed verification invalidates the plan, including failed delivery and extraneous changes', () => {
  for (const mutate of [
    (r,h) => { r.delivered = false; }, r => { r.source = 4; }, r => { r.observation++; },
    (r,h) => { h.cells = before().cells; }, (r,h) => { h.cells[0] = item(); },
    (r,h) => { h.cells[4] = item(1, 3); }, (r,h) => { h.cells[4] = item(2, 2); },
    (r,h) => { h.cells[2] = item(2); }, (r,h) => { h.cells[1].locked = true; },
    (r,h) => { h.resources.gems--; }, (r,h) => { h.resources.energy++; },
    (r,h) => { h.board = 'different'; }, (r,h) => { h.columns = 2; },
    (r,h) => { h.payment = true; }, (r,h) => { h.observation--; }, (r,h) => { h.capturedAt = 1000; },
  ]) {
    const agent = session(), plan = agent.plan(before()), r = delivered(plan), h = after();
    mutate(r, h);
    const step = agent.verify(r, h);
    assert.equal(step.status, 'blocked');
    assert.equal(step.executed, undefined);
    assert.equal(agent.verify(delivered(plan), { ...after(), observation: 3, capturedAt: 1900 }).ok, false);
  }
});

test('duplicate or overlapping planning cancels the pending action, and late results never count', () => {
  const agent = session(), plan = agent.plan(before());
  assert.equal(agent.plan(before()), null);
  assert.equal(agent.verify(delivered(plan), after()).ok, false);
  assert.equal(agent.plan(before()), null);
  let now = 1200;
  const late = createMergeStep({ now: () => now }), receipt = delivered(late.plan(before()));
  now = 6200;
  assert.equal(late.verify(receipt, { ...after(), capturedAt: 6100 }).status, 'blocked');
});
