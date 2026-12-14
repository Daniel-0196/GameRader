import test from 'node:test';
import assert from 'node:assert/strict';
import {analyse, tracker} from '../replay/track.mjs';
import {summariseLab} from '../replay/lab.mjs';
import {report} from '../replay/report.mjs';
import {fromPlay, fromRadar} from '../play.mjs';

const tiles = {fold:[], open:[], socket:[], empty:[]};
const before = {...tiles, scene:'fold', fold:[9,2]};
const after = {...tiles, scene:'result', empty:[2], open:[9]};
const next = {...tiles, scene:'open', open:[9], socket:[10]};
function burst(t, ms, obs) {
  return [0, 65, 130].map(delta => t.push({ms:ms+delta, ...obs}).state);
}

test('infer positions and require 3 stable observations including after the drag', () => {
  const t = tracker();
  assert.deepEqual(burst(t, 0, before), ['warming','warming','candidate']);
  t.push({ms:240,scene:'drag'});
  assert.deepEqual(burst(t, 300, after), ['warming','warming','upgrade']);
  burst(t, 500, next);
  assert.deepEqual(t.events.map(e => [e.kind,e.pair]), [
    ['candidate',[2,9]], ['upgrade',[2,9]], ['candidate',[9,10]],
  ]);
});

test('an intermittent hand resets stability but cannot duplicate a candidate', () => {
  const t = tracker();
  burst(t, 0, next);
  t.push({...next, socket:[], ms:180});
  assert.deepEqual(burst(t, 200, next), ['warming','warming','candidate']);
  assert.equal(t.events.length, 1);
});

test('a short burst or widely spaced frames are insufficient', () => {
  const t = tracker();
  for (const ms of [0,50,100,360,640,860]) t.push({...before, ms});
  assert.equal(t.events.length, 0);
  assert.throws(() => t.push({...next, ms:860}));
  assert.throws(() => t.push({...next, ms:500}));
});

test('ambiguous, missing, wrapping and identical cells cannot suggest an action', () => {
  for (const obs of [{...before,fold:[2,9,16]}, {...before,fold:[2,10]},
    {...next,open:[6],socket:[7]}, {...next,socket:[]}, after]) {
    const t = tracker();
    burst(t, 0, obs);
    assert.equal(t.events.length, 0);
  }
  for (const index of [9, -1, 63, NaN, '2']) {
    assert.throws(() => burst(tracker(), 0, {...next, socket:[index]}));
  }
});

test('an unrelated, stale or interrupted change never counts as an upgrade', () => {
  for (const change of [{...after,empty:[]}, {...after,open:[8]}, {...after,open:[9,11]},
    {...after,fold:[3]}, {...after,open:[2],empty:[9]}, next]) {
    const t = tracker();
    burst(t, 0, before);
    burst(t, 200, change);
    assert.equal(t.events.filter(e => e.kind === 'upgrade').length, 0);
  }
  for (const scene of ['outside','blocked','open']) {
    const t = tracker();
    burst(t, 0, before);
    t.push({...tiles,scene,ms:180});
    burst(t, 200, after);
    assert.equal(t.events.length, 1);
  }
  const t = tracker();
  burst(t, 0, before);
  burst(t, 700, after);
  assert.equal(t.events.length, 1);
  const expired = tracker();
  burst(expired, 0, before);
  for (let ms = 200; ms < 2800; ms += 200) expired.push({scene:'drag',ms});
  burst(expired, 2800, after);
  assert.equal(expired.events.length, 1);
});

test('private report excludes raw pixels and cannot appear as lab or radar evidence', () => {
  const frames = [0,60,120].map((ms,i) => ({...before,ms,us:(i+1)*1000,private:'secret'}));
  const data = analyse([{id:'guide1',durationMs:200,sha256:'1'.repeat(64),frames}]);
  assert.deepEqual([data.p50Ms,data.p95Ms,data.executed], [2,3,0]);
  assert.equal(data.clips[0].events[0].intent, 'mergeBestPair');
  assert.throws(() => fromPlay(data));
  assert.throws(() => fromRadar(data));
  assert.doesNotMatch(report(data), /secret/);
  assert.doesNotMatch(report({...data,test:'</script><img src=x>'}), /<img src=x>/);
});

test('lab bridge distinguishes a validated merge and a board revision', () => {
  const step = {ok:true, status:'confirmed', action:{type:'mergeBestPair'},
    merges:[{confirmed:true}], confirmed:1, requested:1, executed:1};
  const run = {schemaVersion:1,steps:[step],ok:true,verdict:'PASS'};
  assert.deepEqual(summariseLab(run), {intent:'mergeBestPair',steps:1,confirmed:1});
  const auto = {stepsExecuted:1, ok:true,goalReached:true,trace:[{step:1,
    action:{type:'dragCell'},ok:true, status:'confirmed',evidence:{boardRevisionDelta:1}}]};
  assert.deepEqual(summariseLab(auto), {intent:'cellDrag',steps:1,changed:1});
  assert.throws(() => summariseLab({...auto,stepsExecuted:2}));
});

test('skipped frames are neither additional evidence nor zero-cost observations', () => {
  const frames = [0,60,120,180].map((ms,i) => i === 1 ? {ms,scene:'skipped'} :
    {...next,ms,us:500});
  const sample = {id:'sample',durationMs:220,sha256:'a'.repeat(64),frames};
  const data = analyse([sample]);
  assert.equal(data.analysedFrames, 3);
  assert.equal(data.p50Ms, 0.5);
  assert.deepEqual(data.clips[0].frames.map(f => f.state),
    ['warming','skipped','warming','candidate']);
  frames[1].ms = 130;
  assert.throws(() => analyse([sample]));
});

test('extra items and a contradictory product invalidate pending upgrade evidence', () => {
  for (const bad of [{...before,fold:[2,9,16]}, {...after,open:[22]}, {...before,fold:[16]}]) {
    const t = tracker();
    burst(t, 0, before);
    t.push({...bad,ms:180});
    burst(t, 240, after);
    assert.deepEqual(t.events.map(e => e.kind), ['candidate']);
  }
});
