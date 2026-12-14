import {test} from 'node:test';
import assert from 'node:assert/strict';
import { welcome, movieOK, guideInput, waitForMatch } from '../ops/clip.mjs';

test('wait for a fresh clear frame, immediately stop on a guard, bound sampling',async()=>{
  const samples=['moving','match','stop','match'];
  const noWait=async()=>{};
  const sample=async()=>({state:samples.shift(),at:samples.length});
  assert.equal(await waitForMatch(sample,noWait),2);
  await assert.rejects(waitForMatch(sample,noWait));
  assert.deepEqual(samples,['match']);
  let calls=0;
  await assert.rejects(waitForMatch(async()=>({state:'moving',at:++calls}),noWait));
  assert.equal(calls,4);
});

test('only fixed dialog and adjacent inside-board moves can be recorded',()=>{
  assert.deepEqual(guideInput('continue'),['tap','551','756']);
  assert.deepEqual(guideInput('pair-2324'),['swipe','279','661','279','742','480']);
  for(const v of ['pair-2222','pair-1122','pair-1982','pair-0022','pair-1525;','tap','',undefined]) {
    assert.equal(guideInput(v),null);
  }
});

function simulated({ match=true, record=true, interrupt=false, delayed=false, slot=true } = {}) {
  let t=0, actions=0, frames=0, idle=true;
  const phone = {
    checkIdle: async () => idle, foreground: async game => game.id === 'yumtopia' && idle,
    capture: async () => Buffer.from([++frames]),
  };
  const run = () => welcome({ phone, active:()=>true, now:()=>t, sleep: async ms=>{t+=ms;},
    reserve:async()=>slot, tap:async()=>{ actions++; return true; },
    capture: async ready => {
      if (!record) throw Error();
      if (interrupt) idle = false;
      t += delayed ? 5000 : 850;
      await ready();
    },
    recognize: frame => match && frame[0] <= 2 ? 'kitchen-intro' : 'layout',
  });
  return {run,actions:()=>actions};
}
test('only one tap on a verified introduction with successful recorder startup',async()=>{
  const ok=simulated();
  assert.equal(await ok.run(),'changed-unverified');
  assert.equal(ok.actions(),1);
  for (const config of [{match:false},{record:false},{interrupt:true},{delayed:true},{slot:false}]) {
    const bad=simulated(config);
    await bad.run();
    assert.equal(bad.actions(),0);
  }
});
test('no publishing empty, incomplete or malformed video containers',()=>{
  function box(id,len) {
    const b=Buffer.alloc(len);
    b.writeUInt32BE(len); b.write(id,4); return b;
  }
  const header=box('ftyp',24),index=box('moov',48),body=box('mdat',19000);
  index.write('avc1',12);
  const complete=Buffer.concat([header,body,index]);
  assert.equal(movieOK(complete),true);
  const big=Buffer.from(body);
  big.writeUInt32BE(1);
  big.writeBigUInt64BE(BigInt(big.length),8);
  assert.equal(movieOK(Buffer.concat([header,index,big])),true);
  for (const length of [0n,8n,19001n,2n**60n]) {
    big.writeBigUInt64BE(length,8);
    assert.equal(movieOK(Buffer.concat([header,index,big])),false);
  }
  for(const data of [null,body,complete.subarray(0,-1),Buffer.concat([header,body]),Buffer.alloc(32000)]) {
    assert.equal(movieOK(data),false);
  }
});
