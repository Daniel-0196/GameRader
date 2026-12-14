import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kitchenStep } from '../kitchen-step.mjs';

function fixture(options = {}) {
  let ms = 0, focus = 0, slots = 0, inputs = 0, active = true;
  const scenes = options.scenes || ['kitchen-intro','kitchen-intro','layout'];
  const frames = [];
  const run = kitchenStep({
    phone: {
      checkIdle: async () => true,
      foreground: async game => game.id === 'yumtopia' && ++focus !== options.takeover,
      capture: async game => {
        assert.equal(game.id,'yumtopia');
        const b = Buffer.from([frames.length+1]);
        frames.push(b);
        return b;
      },
    },
    active: () => active, now: () => ms,
    sleep: async n => { ms += n; if (options.pause && n === 300) active = false; },
    recognize: frame => { ms += options.lag ?? 150; return scenes[frame[0]-1]; },
    reserve: async () => { slots++; return !options.duplicate; },
    enterKitchen: options.readOnly ? undefined : async fresh => {
      ms += options.inputDelay ?? 0; fresh(); inputs++;
      if (options.uncertain) throw Error('no receipt');
      return true;
    },
  });
  return { run, frames, counts: () => [slots,inputs] };
}

test('two matching frames are observation only by default, even with repeated calls', async () => {
  const f = fixture({ readOnly:true });
  assert.deepEqual(await Promise.all([f.run(),f.run()]), ['observed','already-checked']);
  assert.deepEqual(f.counts(), [0,0]);
  assert.equal(f.frames.length,2);
  assert.ok(f.frames.every(b => !b[0]));
});

test('blocked, stale, interrupted or duplicate work never reaches the mock input', async () => {
  for (const opts of [{scenes:['hold']},{scenes:['kitchen-intro','dialog']},{pause:true},
    {takeover:1},{takeover:2},{takeover:3},{lag:3500},{inputDelay:3900},{duplicate:true}]) {
    const f = fixture(opts);
    assert.ok(['stopped','no-match','unstable','uncertain'].includes(await f.run()));
    assert.equal(f.counts()[1],0);
    assert.equal(await f.run(),'already-checked');
    assert.ok(f.frames.every(b => !b[0]));
  }
});

test('a change of scene is not proof of reaching the destination, no automatic replay', async () => {
  for (const [opts,want] of [[{},'changed-unverified'],[{uncertain:true},'uncertain'],
    [{scenes:Array(3).fill('kitchen-intro')},'unchanged'],
    [{scenes:['kitchen-intro','kitchen-intro','hold']},'uncertain']]) {
    const f = fixture(opts);
    assert.equal(await f.run(),want);
    assert.equal(await f.run(),'already-checked');
    assert.deepEqual(f.counts(), [1,1]);
    assert.ok(f.frames.every(b => !b[0]));
  }
});
