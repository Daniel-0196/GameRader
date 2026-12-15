import test from 'node:test';
import assert from 'node:assert/strict';
import {shadow} from '../replay/shadow.mjs';

const first = [23,30], next = [30,31];
const warm = ms => ({ms,state:'warming'});
const blocked = ms => ({ms,state:'blocked'});
const burst = (ms,pair = first,state = 'candidate') =>
  [warm(ms),warm(ms+60),{ms:ms+120,state,pair}];
function sample(frames, id = 'merge1', digest = 'a') {
  return {id, sha256:digest.repeat(64), frames, durationMs:(frames.at(-1)?.ms ?? 0)+60};
}
function report(...clips) {
  return {schema:'tutorial-replay/v1',source:'replay',game:'yumtopia',executed:0,
    analysedFrames:clips.flatMap(c=>c.frames).filter(f=>f.state!=='skipped').length,clips};
}
const run = frames => shadow(report(sample(frames))).clips[0];

test('plan once, hold through occlusions, then propose a linked pair only after a matching upgrade',()=>{
  const clip = sample([...burst(0),{ms:150,state:'candidate',pair:first},blocked(180),
    ...burst(240),{ms:420,state:'transition'},...burst(480,first,'upgrade'),
    {ms:650,state:'upgrade',pair:first},{ms:710,state:'outside'},...burst(820,next)]);
  clip.events = [{kind:'upgrade',ms:999,pair:next,raw:'private'}];
  const result = shadow(report(clip));
  assert.equal(result.executed,0);
  assert.equal(result.modelCalls,0);
  assert.deepEqual(result.stats,{analysedFrames:17,suggestions:2,visualUpgrades:1,
    followUps:1,duplicateWindows:1,blockedFrames:1});
  assert.deepEqual(result.clips[0].suggestions,[
    {intent:'mergeBestPair',ms:120,pair:first,visualUpgradeMs:600},
    {intent:'mergeBestPair',ms:940,pair:next,visualUpgradeMs:null},
  ]);
  assert.deepEqual(result.clips[0].stop,{reason:'awaiting-upgrade',ms:1000});
  assert.doesNotMatch(JSON.stringify(result),/private/);
});

test('independent clips cannot supply a missing postcondition, even with matching cells',()=>{
  const firstClip = sample(burst(0),'guide1');
  const secondClip = sample([...burst(0,first,'upgrade'),...burst(200,next)],'merge1','b');
  const data = shadow(report(firstClip,secondClip));
  assert.deepEqual(data.clips.map(c=>c.stop.reason),['awaiting-upgrade','unmatched-upgrade']);
  assert.equal(data.stats.suggestions,1);
  assert.equal(data.stats.visualUpgrades,0);
  assert.throws(()=>shadow(report(secondClip,firstClip)));
  assert.throws(()=>shadow(report(firstClip,{...secondClip,sha256:firstClip.sha256})));
  assert.throws(()=>shadow(report(firstClip,{...secondClip,id:'guide1'})));
});

test('contradictory or interrupted observations cannot release a second proposal',()=>{
  for (const [tail,reason] of [
    [burst(200,next),'changed-without-upgrade'],
    [burst(200,next,'upgrade'),'unmatched-upgrade'],
    [[...burst(200,first,'upgrade'),...burst(400,[31,32])],'unrelated-pair'],
    [[{ms:200,state:'outside'},...burst(300,first,'upgrade')],'guide-lost'],
    [[blocked(621),...burst(680,first,'upgrade')],'observation-gap'],
    [[blocked(180),{ms:230,state:'upgrade',pair:first}],'missing-stability'],
  ]) {
    const c = run([...burst(0),...tail]);
    assert.equal(c.stop.reason,reason);
    assert.equal(c.suggestions.length,1);
  }
});

test('blocked and skipped frames never count toward stability or become action evidence',()=>{
  const skipped = {ms:60,state:'skipped'};
  for (const frames of [
    [warm(0),skipped,{ms:120,state:'candidate',pair:first}],
    [warm(0),blocked(60),warm(120),{ms:180,state:'candidate',pair:first}],
    [warm(0),warm(50),{ms:100,state:'candidate',pair:first}],
    [warm(0),warm(60),{ms:281,state:'candidate',pair:first}],
    [{ms:0,state:'candidate',pair:first}],
  ]) assert.equal(run(frames).stop.reason,'missing-stability');
  assert.equal(run([blocked(0),skipped,blocked(120)]).stop.reason,'no-candidate');
  assert.equal(run([warm(0),skipped,warm(80),{ms:150,state:'candidate',pair:first}]).suggestions.length,1);
});

test('the five-second deadline is absolute across repeated windows, pauses and playback end',()=>{
  const repeated = Array.from({length:12},(_,i)=>[blocked(200+400*i),...burst(300+400*i)]).flat();
  const delayed = run([...burst(0),...repeated,...burst(5001,first,'upgrade')]);
  assert.deepEqual(delayed.stop,{reason:'upgrade-timeout',ms:5120});
  assert.equal(delayed.suggestions.length,1);
  assert.equal(delayed.visualUpgrades,0);
  const ended = sample(burst(0));
  ended.durationMs = 5121;
  assert.equal(shadow(report(ended)).clips[0].stop.reason,'upgrade-timeout');
  const paused = Array.from({length:12},(_,i)=>blocked(500+400*i));
  assert.equal(run([...burst(0),...burst(180,first,'upgrade'),...paused,
    ...burst(5181,next)]).stop.reason,'next-guide-timeout');
  assert.equal(run([...burst(0),...burst(180,first,'upgrade'),...paused,
    ...burst(5180,next)]).suggestions.length,2);
});

test('malformed records, partial clips and invalid pairs fail closed',()=>{
  for (const frames of [
    [],[{ms:0,state:'skipped'}],burst(1),[warm(0),warm(0)],[warm(0),warm(70),warm(60)],
    [warm(0),{ms:60,state:'tap'}],[{ms:0,state:'blocked',pair:first}],
    ...[[6,7],[0,2],[9,9],[-1,6],[56,63],[0,1,2],['0',1],null].map(p=>burst(0,p)),
  ]) assert.throws(()=>run(frames));
  const data = report(sample(burst(0)));
  for (const bad of [{clips:[]},{analysedFrames:2},{source:'device'},{executed:1},{game:'other'}])
    assert.throws(()=>shadow({...data,...bad}));
  // The entire input must be checked even after an earlier stop.
  assert.throws(()=>run([...burst(0),...burst(200,next),{ms:400,state:'injected'}]));
});

test('HTML exposes an independent, non-executable plan with the original video', async()=>{
  const {report: html}=await import('../replay/report.mjs');
  const data=report(sample(burst(0)));
  data.shadow=shadow(data);
  const page=html(data);
  assert.match(page,/这段录像里的决策/);
  assert.match(page,/"visualUpgradeMs":null/);
  assert.match(page,/仅推演 · 零触控/);
  assert.doesNotMatch(page,/fetch\(|XMLHttpRequest|WebSocket/);
});
