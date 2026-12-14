import test from 'node:test';
import assert from 'node:assert/strict';
import {recommend} from '../strategy/orders.mjs';

const empty = {kind:'empty'}, locked = {kind:'locked'};
const tile = (level, chain=1) => ({kind:'item',level,chain});
const generator = (energyCost=1, chain=1, cooldownMs=0) => ({
  kind:'generator', chain, level:1, count:1, deterministic:true, energyCost, cooldownMs,
});
const need = (level, count=1, chain=1) => ({chain,level,count});
const order = (id,...needs) => ({id,needs});
const board = (cells,...orders) => ({screen:'board', verified:true, stable:true,
  overlay:false, payment:false, mergeCost:0, energy:12, reserve:2, cells, orders});

test('ready orders are for review only, regardless of surplus pairs and low energy', () => {
  const s = board([tile(1),tile(1),tile(3),locked],order(1,need(2)),order(2,need(3)));
  assert.deepEqual(recommend({...s,energy:0}), {source:'order-advice',executed:0,
    order:2,status:'review',intent:'submitReadyOrder',estimatedEnergy:0});
});

test('backsolve exact counts at every level and never split an existing high item', () => {
  const s = board([tile(1),tile(1),tile(1),tile(1),tile(2),tile(3),tile(4),generator(2),empty],
    order(1,need(1),need(1),need(2),need(3,2)));
  const p = recommend(s);
  assert.deepEqual(p.pair,[2,3]);
  assert.equal(p.estimatedEnergy,4);
  assert.equal(p.intent,'mergeBestPair');
  assert.equal(recommend({...s,energy:5}).reason,'energy');
});

test('rank workable orders by remaining cost, then ID, without mixing chains', () => {
  const s = board([tile(1),generator(4),generator(1,2),empty,empty,empty],
    order(1,need(2)), order(3,need(2,1,2)), order(2,need(1),need(2,1,2)));
  const p = recommend(s);
  assert.deepEqual([p.order,p.generator,p.estimatedEnergy],[2,2,2]);
  const mixed = recommend({...s,orders:[order(1,need(2),need(2,1,2))]});
  assert.equal(mixed.estimatedEnergy,6);
  assert.equal(mixed.generator,1);
});

test('protect reserved items, the last slot and non-playable cells', () => {
  const goal = order(1,need(1),need(2));
  const s = board([generator(),tile(1),tile(1),locked],goal);
  assert.equal(recommend(s).reason,'space');
  assert.equal(recommend({...s,cells:[...s.cells,empty]}).generator,0);
  assert.equal(recommend(board([generator(),tile(1),empty,locked],goal)).reason,'space');
  assert.equal(recommend(board([generator(),empty,locked],order(1,need(2)))).reason,'space');
  assert.deepEqual(recommend(board([tile(1),tile(1),locked],order(1,need(2)))).pair,[0,1]);
});

test('cheapest source respects cooldown, budget and visibility', () => {
  const s = board([generator(3),generator(2,1,1200),empty,empty],order(8,need(2)));
  const p = recommend(s);
  assert.deepEqual([p.reason,p.recheckMs,p.estimatedEnergy],['cooldown',1200,4]);
  assert.equal(recommend({...s,energy:5}).reason,'energy');
  assert.equal(recommend({...s,energy:6,cells:[...s.cells,generator(2)]}).generator,4);
  assert.equal(recommend({...s,cells:[generator(2,2),empty,empty]}).reason,'unknown-supply');
});

test('unknown, ambiguous, paid and unsafe snapshots fail closed', () => {
  const g = generator(), s = board([g,empty,empty],order(1,need(2)));
  for (const change of [{screen:'shop'},{verified:false},{stable:false},{payment:true},{overlay:true},
    {mergeCost:1},{energy:-1},{reserve:1.5},{orders:[...s.orders,...s.orders]},
    {orders:[order(1,need(1,0))]},{orders:[]},{orders:[order(1,need(17))]},
    {cells:[null]},{cells:[,empty]},{cells:[{...tile(1),locked:true}]},
    ...[{count:2},{level:2},{paid:true},{deterministic:false},{cooldownMs:-1}].map(x =>
      ({cells:[{...g,...x},empty,empty]}))]) {
    assert.deepEqual(recommend({...s,...change}),{source:'order-advice',executed:0,
      status:'wait',reason:'unverified'});
  }
});

test('replan one step at a time on a synthetic board until exact demand is ready', () => {
  const s = board([generator(2),tile(1),tile(2),empty,empty,empty],order(7,need(1),need(3)));
  const sequence = [];
  for (let i=0;i<6;i++) {
    const prior = structuredClone(s);
    const p = recommend(s);
    assert.deepEqual(s,prior);
    assert.equal(p.executed,0);
    sequence.push([p.intent,p.estimatedEnergy]);
    if (p.status === 'review') break;
    if (p.intent === 'tapGenerator') {
      const free = s.cells.findIndex(c => c.kind === 'empty');
      assert.ok(free>=0);
      s.cells[free] = tile(1);
      s.energy -= s.cells[p.generator].energyCost;
    } else {
      assert.equal(p.intent,'mergeBestPair');
      const [a,b] = p.pair;
      assert.deepEqual(s.cells[a],s.cells[b]);
      s.cells[b] = tile(s.cells[b].level+1);
      s.cells[a] = empty;
    }
  }
  assert.deepEqual(sequence,[['tapGenerator',4],['tapGenerator',2],['mergeBestPair',0],
    ['mergeBestPair',0],['submitReadyOrder',0]]);
  assert.deepEqual(s.cells[1],tile(1));
  assert.equal(s.energy,8);
});

test('do not start a level-three chain with only two slots even with ample energy', () => {
  const goal = order(1,need(3));
  assert.equal(recommend(board([generator(),empty,empty],goal)).reason,'space');
  assert.equal(recommend(board([generator(),empty,empty,empty],goal)).generator,0);
  assert.equal(recommend(board([generator(),tile(1),tile(2),empty],goal)).generator,0);
  assert.equal(recommend(board([generator(),tile(1),empty],goal)).reason,'space');
});

test('choose a feasible chain order when taking a small item first would deadlock', () => {
  const snapshot = board([generator(1,2),generator(),empty,empty,empty],
    order(1,need(1,1,2),need(3)));
  assert.equal(recommend(snapshot).generator,1);
  const short = board([generator(1,2),generator(),tile(1),tile(2),empty],
    order(1,need(1,1,2),need(3)));
  assert.equal(recommend(short).generator,1);
});
