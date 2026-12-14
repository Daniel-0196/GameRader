// Video evidence is independent of play-evidence/v1. No delivery receipts.
const integer = n => Number.isSafeInteger(n) && n >= 0;
const scenes = new Set(['fold', 'open', 'result', 'drag', 'outside', 'blocked']);

function validate(frame) {
  if (!integer(frame.ms) || !scenes.has(frame.scene)) throw Error('Invalid observation');
  if (!['fold', 'open', 'result'].includes(frame.scene)) return;
  const groups = [frame.fold, frame.open, frame.socket, frame.empty];
  const cells = groups.flat();
  if (!groups.every(Array.isArray) || !cells.every(i => integer(i) && i < 63) ||
      new Set(cells).size !== cells.length) throw Error('Invalid cell assignment');
}

function candidate({scene, fold, open, socket}) {
  if (scene === 'fold' && fold.length === 2 && !open.length && !socket.length) {
    // First tutorial: either item looks the same. Use row order for the hypothesis.
    const [a, b] = [...fold].sort((a,b) => a - b);
    if (b - a === 7) return [a, b];
  }
  if (scene === 'open' && !fold.length && open.length === 1 && socket.length === 1 &&
      open[0] % 7 < 6 && socket[0] === open[0] + 1) return [open[0], socket[0]];
}

// One tracker per uninterrupted recording. Frames with a hand over either item
// break the stability streak. A longer discontinuity also invalidates the pair.
export function tracker() {
  let last = -1, streak, pending;
  const seen = new Set(), events = [];
  function push(frame) {
    validate(frame);
    const {ms, scene} = frame;
    if (ms <= last) throw Error('Non-monotonic observation');
    if (ms - last > 220) streak = undefined;
    if (ms - last > 500 || (pending && ms - pending.ms > 2500) ||
        ['outside','blocked','open'].includes(scene)) pending = undefined;
    // Missing items can be a transient overlay. Positive contradictory
    // evidence must not rescue an unrelated upgrade later in the clip.
    if (pending && ((scene === 'fold' && (frame.open.length || frame.socket.length ||
        frame.fold.some(i => !pending.pair.includes(i)))) ||
        (scene === 'result' && (frame.fold.length || frame.open.some(i => i !== pending.pair[1]))))) {
      pending = undefined;
    }
    last = ms;
    let pair = candidate(frame);
    let kind = 'candidate';
    if (scene === 'result' && pending && !frame.fold.length &&
        frame.empty.includes(pending.pair[0]) && frame.open.length === 1 &&
        frame.open[0] === pending.pair[1]) {
      kind = 'upgrade';
      pair = pending.pair;
    }
    if (!pair) {
      streak = undefined;
      const state = scene === 'outside' ? 'outside' :
        ['drag','result'].includes(scene) ? 'transition' : 'blocked';
      return {ms, state};
    }
    const key = [kind, scene, ...pair].join('/');
    if (pending && kind === 'candidate' && pending.key !== key) pending = undefined;
    if (streak?.key !== key) streak = {key, start: ms, count: 0};
    if (++streak.count < 3 || ms - streak.start < 120) return {ms, state: 'warming'};
    if (scene === 'fold') pending = {ms, pair, key};
    if (!seen.has(key)) {
      seen.add(key);
      events.push({ms, kind, pair, intent: 'mergeBestPair'});
    }
    return {ms, state: kind, pair};
  }
  return {push, events};
}

export function analyse(clips) {
  const times = [];
  const summaries = clips.map(({id, sha256, durationMs, frames: observations}) => {
    const track = tracker();
    let last = -1;
    const frames = observations.map(o => {
      if (!integer(o.ms) || o.ms <= last) throw Error('Invalid frame order');
      last = o.ms;
      if (o.scene === 'skipped') return {ms:o.ms, state:'skipped'};
      if (!integer(o.us)) throw Error('Missing timing');
      times.push(o.us);
      return track.push(o);
    });
    if (!frames.length || !integer(durationMs) || frames.at(-1).ms >= durationMs ||
        !/^[a-f0-9]{64}$/.test(sha256)) throw Error('Invalid clip');
    return {id, sha256, durationMs, frames, events: track.events};
  });
  if (!times.length) throw Error('No frames');
  times.sort((a,b) => a - b);
  const percentile = p => times[Math.ceil(times.length * p) - 1] / 1000;
  return {schema:'tutorial-replay/v1', source:'replay', game:'yumtopia', executed:0,
    analysedFrames:times.length, p50Ms:percentile(.5), p95Ms:percentile(.95), clips:summaries};
}
