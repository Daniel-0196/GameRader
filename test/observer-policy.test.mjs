import {test} from 'node:test';
import assert from 'node:assert/strict';
import {plan} from '../ops/observer-policy.mjs';

const now=new Date('2026-12-15T03:30:00.000Z');
const sample=(ago,cue='screen-guard',game='seaside',change={})=>({
  at:new Date(now.getTime()-ago*60_000).toISOString(),game,previous:'absent',
  source:'foreground',executed:0,modelCalls:0,current:{observed:false,reason:cue},...change});
const guide=(ago,phase='adjacent-boxes',cost='free',previous='absent')=>
  sample(ago,null,'yumtopia',{previous,current:{observed:true,phase,cost}});
const from=(...rows)=>plan(rows,now);

test('a repeated guard across versions requests review, never echoes annotations',()=>{
  const current={observed:false,reason:'screen-guard',guard:{psm11:'private',psm6:'private'}};
  const latest=sample(0,null,'seaside',{current,previous:'reserved-unknown',url:'private'});
  assert.equal(from(latest).nextCheck,'holdOnGuard');
  const result=from(sample(15,'cost-or-guard'),latest);
  assert.deepEqual(result,{game:'seaside',streak:2,spanMinutes:15,stalled:false,stale:false,
    receiptUnknown:true,nextCheck:'reviewGuard',needsHuman:true,labCheck:'verifyOverlayBlocksInput',
    executed:0,modelCalls:0});
  assert.equal(from(sample(15,'energy-hint'),sample(0,'energy-hint')).nextCheck,'reviewGuard');
});

test('stalls require elapsed time, matching game and cost, and consecutive sampling',()=>{
  assert.equal(from(guide(4),guide(3),guide(1),guide(0)).stalled,false);
  const result=from(guide(45),guide(30),guide(15),guide(0));
  assert.equal(result.stalled,true);
  assert.equal(result.nextCheck,'reviewUnchangedCue');
  assert.equal(from(guide(45),guide(15),guide(0)).streak,2);
  assert.equal(from(guide(15),guide(0,'adjacent-boxes','unknown')).streak,1);
  assert.equal(from(sample(15),sample(0,'screen-guard','flambe')).streak,1);
  assert.equal(from(sample(15),sample(5,'paused',null),sample(0)).streak,1);
  assert.equal(from(sample(15),sample(0,'unclassified')).nextCheck,'waitForStableFrame');
});

test('fresh two-frame cues nominate only lab assertions and protect orders and costs',()=>{
  const first=from(guide(0));
  assert.equal(first.nextCheck,'compareNextCue');
  assert.equal(first.labCheck,'verifyConsumptionAndUpgrade');
  assert.equal(first.executed,0);
  assert.equal(from(guide(0,'generator','unknown')).nextCheck,'verifyCost');
  assert.equal(from(guide(0,'generator')).labCheck,'verifySpawnAndCost');
  assert.equal(from(guide(0,'order')).nextCheck,'reviewOrder');
  const event={observed:true,phase:'hint-event',cost:'unknown'};
  assert.equal(from(sample(0,null,'flambe',{current:event})).labCheck,'verifyEventWindow');
});

test('an unknown Yumtopia receipt stays separate from other games and survives later observations',()=>{
  for (const state of ['reserved-unknown','advanced-unknown']) {
    const row=guide(15,'other-merge','free',state);
    assert.equal(from(row,guide(0)).nextCheck,'reviewReceipt');
    assert.equal(from(row,sample(0,'idle',null)).nextCheck,'verifyForeground');
    assert.equal(from(row,sample(0,'paused',null)).nextCheck,'respectPause');
  }
  assert.equal(from(guide(0,'generator','free','unavailable')).needsHuman,true);
});

test('freshness and bounded chronological history fail closed',()=>{
  assert.equal(from().nextCheck,'awaitObservation');
  assert.equal(from(sample(35)).stale,false);
  assert.equal(from(sample(36)).nextCheck,'checkTimer');
  const all=Array.from({length:96},(_,i)=>sample(95-i));
  assert.equal(from(...all).streak,96);
  for (const bad of [[...all,sample(0)], [sample(0),sample(0)], [sample(-1)],
    [sample(0),sample(10)], [null], [{...sample(0),at:'not-a-date'}],
    ...[{game:'private'},{source:'replay'},{modelCalls:1},{executed:1},{previous:'private'},
      {current:{observed:true,phase:'generator',cost:'free'}},
      {current:{observed:false,reason:'private'}},
      {current:{observed:true,phase:'hint-order',cost:'unknown',reason:'screen-guard'}}]
      .map(change=>[sample(0,'loading','seaside',change)])]) {
    const result=from(...bad);
    assert.equal(result.nextCheck,'validateHistory');
    assert.equal(result.needsHuman,true);
    assert.doesNotMatch(JSON.stringify(result),/private/);
  }
});
