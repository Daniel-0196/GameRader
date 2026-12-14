// Synthetic in-memory simulation only. Never create a device receipt or play report.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMergeStep } from '../../merge-step.mjs';

const reader = fileURLToPath(new URL('recognize.py', import.meta.url));
function recognize(layout) {
  const tiles = execFileSync(process.env.MAA_PYTHON || 'python3', [reader, layout],
    { encoding: 'utf8', timeout: 15000 }).trim();
  assert.match(tiles, /^[ABC.?]{3}$/);
  return tiles;
}

function cell(symbol) {
  if (symbol === '?') return null; // Unknown is not an empty slot.
  const level = '.ABC'.indexOf(symbol);
  return { item: level ? 1 : null, level, mergeable: level === 1 || level === 2, locked: false };
}

function simulate(layout, { source, target }, fault) {
  const cells = [...layout];
  assert.notEqual(source, target);
  assert.equal(cells[source], cells[target]);
  const product = { A: 'B', B: 'C' }[cells[target]];
  assert.ok(product);
  cells[source] = '.';
  cells[target] = product;
  if (fault === 'reverse') [cells[source], cells[target]] = [cells[target], cells[source]];
  if (fault === 'occlude') cells[target] = '#';
  return cells.join('');
}

function run(fault) {
  let layout = 'AAB', id = 0;
  const agent = createMergeStep({ now: () => id * 100 });
  const seen = [], results = [];
  function observe() {
    const tiles = recognize(layout);
    seen.push(tiles);
    return {
      board: 'synthetic', observation: ++id, capturedAt: id * 100,
      screen: 'board', stable: true, overlay: false, payment: false, mergeCost: 0,
      resources: { energy: 20, coins: 0, gems: 0 }, columns: 3, cells: [...tiles].map(cell),
    };
  }
  for (let step = 0; step < 3; step++) {
    const intent = agent.plan(observe());
    if (!intent) return { seen, results, stop: 'no-plan' };
    layout = simulate(layout, intent, fault);
    const check = agent.verify({ ...intent, delivered: true }, observe());
    results.push(check.status);
    if (!check.ok) return { seen, results, stop: 'verification' };
  }
  throw new Error('Expected a bounded synthetic run');
}

const cases = {
  normal: { seen: ['AAB', '.BB', '.BB', '..C', '..C'], results: ['confirmed', 'confirmed'], stop: 'no-plan' },
  occlude: { seen: ['AAB', '.?B'], results: ['blocked'], stop: 'verification' },
  reverse: { seen: ['AAB', 'B.B'], results: ['blocked'], stop: 'verification' },
};
for (const [name, expected] of Object.entries(cases)) {
  const result = run(name);
  assert.deepEqual(result, expected);
  console.log('[synthetic]', name, result.seen.join(' -> '), result.results.join(', '), result.stop);
}
