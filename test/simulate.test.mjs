import test from 'node:test';
import assert from 'node:assert/strict';
import {simulate} from '../strategy/simulate.mjs';

const empty = {kind:'empty'}, locked = {kind:'locked'};
const item = (level,chain=1) => ({kind:'item',level,chain});
const generator = (energyCost=1,chain=1,cooldownMs=0) =>
  ({kind:'generator',chain,level:1,count:1,deterministic:true,energyCost,cooldownMs});
const need = (level,count=1,chain=1) => ({level,count,chain});
const order = (id,...needs) => ({id,needs});
const board = (cells,...orders) => ({screen:'board',verified:true,stable:true,overlay:false,
  payment:false,mergeCost:0,energy:12,reserve:2,cells,orders});

test('simulate ready and then lower-cost orders, recording replayable cell changes',()=>{
  const s = board([generator(2),generator(1,2),item(2),empty,empty,empty,locked],
    order(2,need(2)),order(3,need(2,1,2)),order(1,need(2)));
  const original = structuredClone(s);
  const r = simulate(s);
  assert.deepEqual(s,original);
  assert.equal(r.schema,'order-simulation/v1');
  assert.equal(r.source,'simulation');
  assert.equal(r.executed,0);
  assert.equal(r.stop,'complete');
  assert.deepEqual(r.completed,[1,3,2]);
  assert.deepEqual(r.stats,{productions:4,merges:2,deliveries:3,energySpent:6});
  assert.deepEqual(r.final.orders,[]);
  assert.equal(r.final.energy,6);
  assert.deepEqual(r.final.cells,[generator(2),generator(1,2),empty,empty,empty,empty,locked]);
  assert.deepEqual(r.steps[0].consumed,[2]);
  assert.deepEqual([r.steps[1].generator,r.steps[1].destination],[1,2]);
  assert.deepEqual(r.steps[3].pair,[2,3]);
  const replay = structuredClone(r.initial);
  for (const step of r.steps) {
    assert.equal(step.energyBefore,replay.energy);
    replay.energy = step.energyAfter;
    for (const {index,before,after} of step.changes) {
      assert.deepEqual(replay.cells[index],before);
      replay.cells[index] = after;
    }
    if (step.intent === 'submitReadyOrder') replay.orders = replay.orders.filter(o => o.id !== step.order);
  }
  assert.deepEqual(replay,r.final);
  s.cells[0].energyCost=99;
  assert.deepEqual(r.initial,original);
  assert.equal(r.final.cells[0].energyCost,2);
});

test('reserve level-one demand before upgrading, never consume a unit twice',()=>{
  const s = board([item(1),item(1),item(1),item(1),locked],
    order(1,need(1),need(1),need(2)),order(2,need(3)));
  const r = simulate(s);
  assert.deepEqual(r.completed,[1]);
  assert.deepEqual(r.steps[0].pair,[2,3]);
  assert.deepEqual(r.steps[1].consumed,[0,1,3]);
  assert.deepEqual(r.final.cells,[empty,empty,empty,empty,locked]);
  assert.equal(r.stop,'unknown-supply');
  const duplicate = simulate(board([item(1),empty],order(7,need(1),need(1))));
  assert.deepEqual(duplicate.steps,[]);
  assert.deepEqual(duplicate.completed,[]);
});

test('subtract exactly the production cost and leave unfinished orders at the energy reserve',()=>{
  const s = board([generator(5),empty,empty,empty],order(2,need(2)),order(1,need(1)));
  const r = simulate({...s,energy:7});
  assert.equal(r.stop,'energy');
  assert.equal(r.stats.energySpent,5);
  assert.equal(r.final.energy,2);
  assert.deepEqual(r.completed,[1]);
  assert.deepEqual(r.final.orders,[order(2,need(2))]);
  assert.ok(r.steps.every(step=>step.energyAfter>=s.reserve));
});

test('cooldown, insufficient space and exhausted step budget never invent progress',()=>{
  const goal = order(1,need(3));
  const cooling = simulate(board([generator(1,1,800),empty,empty,empty],goal));
  assert.equal(cooling.stop,'cooldown');
  assert.equal(cooling.recheckMs,800);
  assert.deepEqual(cooling.final,cooling.initial);
  assert.equal(simulate(board([generator(),empty,locked],goal)).stop,'space');
  const s = board([generator(),empty,empty],order(1,need(2)));
  const partial = simulate(s,{maxSteps:3});
  assert.equal(partial.stop,'limit');
  assert.equal(partial.steps.length,3);
  assert.deepEqual(partial.completed,[]);
  assert.equal(simulate(s,{maxSteps:4}).stop,'complete');
  assert.deepEqual(simulate(s,{maxSteps:0}).steps,[]);
  const big = board([generator(0),...Array(16).fill(empty)],order(1,need(16)));
  assert.equal(simulate(big).steps.length,512);
});

test('reject untrusted input and discard it from the public simulation result',()=>{
  const s = board([generator(),empty],order(1,need(1)));
  const extra = structuredClone(s);
  extra.orders.debug = 'secret';
  const accessor = {...s};
  Object.defineProperty(accessor,'energy',{enumerable:true,get(){ throw Error('secret'); }});
  const bad = simulate(null);
  assert.equal(bad.stop,'unverified');
  assert.equal(bad.initial,null);
  assert.equal(bad.final,null);
  assert.equal(bad.executed,0);
  assert.deepEqual(bad.steps,[]);
  for (const input of [extra,accessor,{...s,token:'secret'},{...s,overlay:true},{...s,payment:true},
    {...s,cells:[{...generator(),unknown:'secret'},empty]}, {...s,cells:[,empty]}]) {
    assert.deepEqual(simulate(input),bad);
  }
  for (const opts of [null,[],{mode:'secret'},...[-1,1.2,4097,Infinity,'1'].map(maxSteps=>({maxSteps}))]) {
    assert.deepEqual(simulate(s,opts),bad);
  }
});
