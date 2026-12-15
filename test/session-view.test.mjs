import test from 'node:test';
import assert from 'node:assert/strict';
import {timeline} from '../ops/session-view.mjs';

const at=i=>new Date(Date.UTC(2026,11,15,8,0,0,i*1000)).toISOString();
function sample() {
  const game='tasty';
  return {advisor:{stage:'ready',last:{at:at(1),game,scene:'board'},review:{at:at(1),game,stage:'success'}},
    boardStudy:{game,at:at(3),stage:'measured',sourceAt:at(1),ocr:'HIDDEN'},
    handTrace:{game,at:at(10),stage:'animation',studyAt:at(3),pair:[5,3,5,4]},
    stillBoard:{game,at:at(38),stage:'ready',traceAt:at(10),matchedAt:at(32)},
    pilot:{games:[{game,used:1,submitted:1,confirmed:1,proof:'HIDDEN',decision:'hold',
      tutorial:{traceAt:at(10),matchedAt:at(32),decidedAt:at(33),proposal:'merge',
        reservedAt:at(35),submittedAt:at(36),checkedAt:at(120)},
      effect:{stage:'source-clear-target-changed',samples:[[1,1,4,0,30,26,49,62],[1,1,4,0,30,26,49,62]]}}]}};
}
test('replacing the layout receipt does not promote a previous measurement',()=>{
  const s=sample();
  s.advisor.last.at=s.advisor.review.at=at(501);
  const h=timeline(s);
  assert.deepEqual(h.latest,{sourceAt:at(501)});
  assert.equal(h.previous.effect.at,at(120));
  assert.equal(h.previous.sourceAt,at(1));
  assert.doesNotMatch(JSON.stringify(h),/proof|pair|HIDDEN|ocr|coordinates/);
});
test('changing a measurement cannot inherit an unrelated action, even during an update',()=>{
  for(const [where,key,value,missing] of [
    ['boardStudy','sourceAt',at(2),'board'],['boardStudy','game','gossip','board'],
    ['boardStudy','stage','guard','hand'],['handTrace','studyAt',at(4),'hand'],
    ['handTrace','at',at(0),'hand'],['handTrace','stage','guard','batch'],
    ['stillBoard','traceAt',at(11),'batch'],['stillBoard','stage','HIDDEN','batch'],
    ['stillBoard','matchedAt',at(31),'model'],['stillBoard','stage','decoration','model']]) {
    const s=sample();
    s[where][key]=value;
    assert.equal(timeline(s).latest[missing],undefined,where+' '+key);
  }
});
test('a board receipt needs its own matching review',()=>{
  for (const patch of [{game:'foodstars'},{stage:'error'},{at:at(6)},{at:at(0)},{at:'HIDDEN'}]){
    const s=sample();
    Object.assign(s.advisor.review,patch);
    assert.equal(timeline(s).latest,undefined);
    assert.ok(timeline(s).previous);
  }
  assert.equal(timeline({}),undefined);
});
test('model proposal, reservation, submission and visual postcheck are different facts',()=>{
  const s=sample();
  const r=s.pilot.games[0];
  const view=()=>timeline(s).latest;
  assert.deepEqual(view().effect,{at:at(120),stage:'source-clear-target-changed',samples:2});
  assert.equal(view().model.decision,'merge');
  assert.equal(view().submittedAt,at(36));
  r.confirmed=0;
  assert.equal(view().effect,undefined);
  r.effect.stage='uncertain';
  assert.equal(view().effect.stage,'uncertain');
  delete r.tutorial.checkedAt;
  assert.equal(view().effect,undefined);
  delete r.tutorial.submittedAt;
  assert.equal(view().submittedAt,undefined);
  assert.equal(view().reservedAt,at(35));
  r.tutorial.proposal='hold';
  assert.equal(view().model.decision,'declined');
  assert.equal(view().reservedAt,undefined);
  delete r.tutorial;
  assert.equal(view().model,undefined);
});
test('timestamp reversal, duplicated pilot or wrong proof never identifies a gesture',()=>{
  const s=sample();
  const r=s.pilot.games[0];
  r.tutorial.submittedAt=at(34);
  assert.equal(timeline(s).latest.submittedAt,undefined);
  r.tutorial.traceAt=at(2);
  assert.equal(timeline(s).latest.model,undefined);
  r.tutorial.traceAt=at(10);
  s.pilot.games.push(r);
  assert.equal(timeline(s).latest.model,undefined);
});

test('an asserted effect without two independently consistent cell measurements is withheld',()=>{
  const s=sample();
  const r=s.pilot.games[0];
  for (const bad of [[[1,1],[1,1]],[[1,1,4,0,30,10,49,60],[1,1,4,0,30,26,49,60]],
    [[1,1,4,0,30,26,49,60],[1,0,4,0,30,26,49,60]]]) {
    r.effect.samples=bad;
    assert.equal(timeline(s).latest.effect,undefined);
  }
});

test('twelve rejected preflight frames are linked to one abandoned plan, never credited as a gesture',()=>{
  const s=sample();
  const row=s.pilot.games[0];
  Object.assign(row,{used:0,submitted:0,confirmed:0,outcome:'technical',fact:'merge',decision:'merge',
    reason:'foreground',at:at(38),effect:undefined,tutorial:{proposal:'merge',matchedAt:at(32),
      traceAt:at(10),decidedAt:at(33)}});
  const b=s.stillBoard;
  Object.assign(b,{readback:[12,3,50,1],audit:[0,0,3,0,0],
    changes:[...[...Array(9)].map((_,i)=>[110,204,i%2,0,i%2]),...Array(3).fill([0,0,0,0,0])]});
  const view=()=>timeline(s).latest;
  assert.deepEqual(view().preflight,{at:at(38),reads:12,fixed:3,pair:9,pointer:9,counter:4,outside:0});
  assert.equal(view().submittedAt,undefined);
  for(const patch of [{readback:[11,3,50,1]},{audit:[0,0,1,0,0]},{changes:b.changes.slice(1)},
    {changes:Array(12).fill([0,0,0,0,0])},{changes:['PRIVATE']},{matchedAt:at(31)}]){
    const copy={...s,stillBoard:{...b,...patch}};
    assert.equal(timeline(copy).latest.preflight,undefined);
  }
  row.tutorial.reservedAt=at(36);
  assert.equal(view().preflight,undefined);
  delete row.tutorial.reservedAt;
  row.used=1;
  assert.equal(view().preflight,undefined);
  row.used=0;row.at=at(30);
  assert.equal(view().preflight,undefined);
});
