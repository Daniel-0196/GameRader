import {test} from 'node:test';
import assert from 'node:assert/strict';
import {consumeWindow,evaluateAfter} from '../ops/box-step.mjs';
import {guideInput} from '../ops/clip.mjs';

const window=()=>({source:'live-observation',executed:0,guardChecks:2,
  observed:{received:910,checked:890,samples:3,pair:[31,32]}});
function fixture(){
  const x={t:1000,allowed:true,n:0,ops:0,clock:()=>x.t,active:()=>x.allowed,
    reserve:()=>++x.n===1,send:async f=>{f();x.ops++;return true;}};
  return x;
}

test('fixed adjacent move requires one unspent authorization after the final route check',async()=>{
  assert.deepEqual(guideInput('pair-3444'),['swipe','360','742','441','742','480']);
  const ok=fixture(),receipt={};
  await consumeWindow(window(),receipt,ok);
  assert.deepEqual(receipt,{attempted:true,delivered:true,reserved:true,ageMs:90});
  await assert.rejects(consumeWindow(window(),receipt,ok));
  assert.equal(ok.ops,1);
  for(const modify of [x=>x.t+=180,x=>x.allowed=false,x=>x.n=1]) {
    const bad=fixture(),send=bad.send;
    bad.send=async f=>{modify(bad);return send(f);};
    await assert.rejects(consumeWindow(window(),{},bad));
    assert.equal(bad.ops,0);
  }
});

test('wrong cells, replay, stale and uncertain delivery cannot authorize another input',async()=>{
  const x=fixture();
  for (const alter of [w=>w.observed.pair=[30,31],w=>w.observed.checked=100,
    w=>w.source='simulation',w=>w.observed.samples=1,w=>w.stopped='hold']) {
    const result=window();
    alter(result);
    await assert.rejects(consumeWindow(result,{},x));
  }
  assert.equal(x.n,0);
  x.send=async f=>{f();throw Error('delivery unknown');};
  const r={};
  await assert.rejects(consumeWindow(window(),r,x));
  assert.ok(r.attempted && r.reserved && !r.delivered);
  await assert.rejects(consumeWindow(window(),r,x));
  assert.equal(x.n,1);
});

test('only independent evidence of a changed board and new guide records advancement',()=>{
  const f={sourceEmpty:true,target:23,dialog:15,counters:[100,99,100],phase:'generator',cost:'unknown'};
  assert.equal(evaluateAfter([f,f]).status,'advanced');
  for(const change of [{target:89},{sourceEmpty:false},{phase:'unknown'},{phase:'order'},
    {phase:'adjacent-boxes'},{dialog:99}]) {
    assert.equal(evaluateAfter([f,{...f,...change}]).status,'unverified');
  }
  for(const change of [{phase:'hold'},{cost:'energy'},{cost:'premium'},{counters:[100,87,99]}])
    assert.equal(evaluateAfter([f,{...f,...change}]).status,'hold');
  assert.throws(()=>evaluateAfter([f,{...f,phase:'raw'}]));
});
