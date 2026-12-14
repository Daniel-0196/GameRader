// Independently reviewed presentation-time windows, not recognition inputs.
// Windows refer to the original clips. Do not run these assertions on edits.
import assert from 'node:assert/strict';
import {tracker} from './track.mjs';

export function studySampling({frames, trials}) {
  function recovered(groups) {
    return groups.filter(indices => {
      const t = tracker();
      for (const i of indices) t.push(frames[i]);
      const upgrades = t.events.filter(e => e.kind === 'upgrade');
      return upgrades.length === 1 && upgrades[0].ms >= 3890 && upgrades[0].ms <= 4110 &&
        upgrades[0].pair.join() === '23,30';
    }).length;
  }
  return {offsets:trials[0].length, fixed10:recovered(trials[0]), adaptive8:recovered(trials[1])};
}

export function verifyTutorial(data) {
  const first = [23, 30], next = [30, 31];
  const event = (kind, pair) => ({kind, pair, intent:'mergeBestPair'});
  const a = event('candidate', first), b = event('candidate', next);
  const expected = {
    pilot: [], kitchen: [], guide1: [a],
    merge1: [a, event('upgrade', first), b], guide2: [b],
  };
  assert.deepEqual(data.clips.map(c => c.id), Object.keys(expected));
  for (const clip of data.clips) {
    assert.deepEqual(clip.events.map(({ms, ...e}) => e), expected[clip.id], clip.id);
  }

  function window(id, start, end, state, pair) {
    const frames = data.clips.find(c => c.id === id).frames.filter(f => f.state !== 'skipped' && f.ms >= start && f.ms <= end);
    assert.ok(frames.length, 'Missing review frames in ' + id);
    for (const f of frames) {
      const name = id + ' at ' + f.ms + 'ms';
      if (state) {
        assert.equal(f.state, state, name);
        assert.deepEqual(f.pair, pair, name);
      } else {
        assert.ok(!['candidate', 'upgrade'].includes(f.state), name);
      }
    }
    return frames.length;
  }
  let negatives = 0, positives = 0;
  for (const [id, ranges] of Object.entries({
    pilot: [[0,5100]], kitchen: [[0,13000]],
    guide1: [[0,3500], [3800,4450], [6050,6580], [8200,8700]],
    merge1: [[1450,1980], [2780,3590]],
    guide2: [[380,980], [2510,3080], [4650,5010]],
  })) {
    for (const [start, end] of ranges) negatives += window(id, start, end);
  }
  for (const [id, ranges, pair] of [
    ['guide1', [[5000,5750],[7300,7900]], first],
    ['merge1', [[450,1160],[2470,2660]], first],
    ['merge1', [[5480,6220],[7700,8390]], next],
    ['guide2', [[1450,2260],[3750,4340]], next],
  ]) {
    for (const [start, end] of ranges) positives += window(id, start, end, 'candidate', pair);
  }
  window('merge1', 4080, 4110, 'upgrade', first);
  return {negativeFrames: negatives, candidateFrames: positives, visualUpgrades: 1};
}
