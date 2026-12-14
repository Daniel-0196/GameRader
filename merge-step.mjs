// A session evaluates one recognized board. No pixels, coordinates, device
// transport or input execution. The caller owns capture and delivery evidence.
const natural = n => Number.isSafeInteger(n) && n >= 0;
const fields = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const resources = ['energy', 'coins', 'gems'];
const frameKeys = ['board', 'observation', 'capturedAt', 'screen', 'stable', 'overlay',
  'payment', 'mergeCost', 'resources', 'columns', 'cells'];

function valid(frame) {
  if (!fields(frame, frameKeys) || typeof frame.board !== 'string' ||
      !/^[a-z0-9_-]{1,48}$/i.test(frame.board) || frame.screen !== 'board' ||
      frame.stable !== true || frame.overlay !== false || frame.payment !== false ||
      frame.mergeCost !== 0 || !fields(frame.resources, resources) ||
      !resources.every(k => natural(frame.resources[k])) || frame.resources.energy === 0 ||
      !natural(frame.columns) || frame.columns < 1 || !Array.isArray(frame.cells) ||
      frame.cells.length < 2 || frame.cells.length > 256 || frame.cells.length % frame.columns) return false;
  for (const cell of frame.cells) {
    if (!fields(cell, ['item', 'level', 'locked', 'mergeable']) || cell.locked !== false ||
        typeof cell.mergeable !== 'boolean') return false;
    if (cell.item === null) {
      if (cell.level !== 0 || cell.mergeable) return false;
    } else if (!natural(cell.item) || cell.item < 1 || !natural(cell.level) || cell.level < 1) return false;
  }
  return true;
}

// Positive numeric item IDs are normalized chain IDs. An upgrade stays in
// its chain and advances exactly one level. Only one possible pair is accepted.
function uniquePair(cells) {
  let pair;
  const seen = new Map();
  for (const [target, cell] of cells.entries()) {
    if (!cell.mergeable) continue;
    const key = cell.item + '/' + cell.level;
    if (seen.has(key)) {
      if (pair || !natural(cell.level + 1)) return null;
      pair = { source: seen.get(key), target };
    }
    seen.set(key, target);
  }
  return pair;
}

function upgraded(before, after, { source, target }) {
  return before.board === after.board && before.columns === after.columns &&
    before.cells.length === after.cells.length &&
    resources.every(k => before.resources[k] === after.resources[k]) &&
    after.cells.every((cell, i) => {
      const old = before.cells[i];
      if (i === source) return cell.item === null;
      if (i === target) return cell.item === old.item && cell.level === old.level + 1;
      return cell.item === old.item && cell.level === old.level && cell.mergeable === old.mergeable;
    });
}

// Supply trusted, monotonic observation IDs and wall-clock milliseconds.
// A failed or repeated attempt consumes the pending plan. Never auto-retry.
export function createMergeStep({ now = Date.now } = {}) {
  let sequence = -1, lastCapture = -1, pending, board;
  function accept(frame, at) {
    if (!natural(at) || !natural(frame?.observation) || frame.observation <= sequence ||
        !natural(frame.capturedAt) || frame.capturedAt <= lastCapture || frame.capturedAt > at) return false;
    sequence = frame.observation;
    lastCapture = frame.capturedAt;
    if (at - lastCapture > 5000 || !valid(frame)) return false;
    board ??= frame.board;
    return board === frame.board;
  }
  return {
    plan(frame) {
      const waiting = Boolean(pending);
      pending = undefined;
      if (!accept(frame, now()) || waiting) return null;
      const pair = uniquePair(frame.cells);
      if (!pair) return null;
      const intent = Object.freeze({ observation: sequence, ...pair });
      pending = { intent, before: structuredClone(frame) };
      return intent;
    },
    verify(receipt, after) {
      const state = pending, at = now();
      pending = undefined;
      const ok = Boolean(accept(after, at) && state && at - state.before.capturedAt <= 5000 &&
        fields(receipt, ['observation', 'source', 'target', 'delivered']) && receipt.delivered === true &&
        Object.keys(state.intent).every(k => receipt[k] === state.intent[k]) &&
        upgraded(state.before, after, state.intent));
      // One step only. Never mint a lab report, run verdict or execution proof.
      const step = { action: { type: 'mergeBestPair' }, ok, status: ok ? 'confirmed' : 'blocked' };
      if (!ok) return step;
      return { ...step, requested: 1, executed: 1, confirmed: 1, merges: [{ confirmed: true }] };
    },
  };
}
