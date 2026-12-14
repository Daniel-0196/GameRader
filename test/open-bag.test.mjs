import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, existsSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';
import {once,reviewed} from '../ops/open-bag.mjs';
import {supervise} from '../live/stream.mjs';
import {guideInput} from '../ops/clip.mjs';

function fake(t) {
  const dir = mkdtempSync(join(tmpdir(),'bag-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const result = {source:'live-observation',executed:0,guardChecks:3,
    observed:{pair:[30,31],checked:900,received:960,samples:4}};
  const receipt = {};
  const file = join(dir,'merge2.reserved');
  const f = {dir, file, result, t:1000, count:0, ok:true, receipt,
    read:async()=>structuredClone(result), now:()=>f.t, active:()=>f.ok,
    send:async consume=>{
      consume();
      assert.ok(existsSync(file));
      f.count++;
      return true;
    }};
  return f;
}

test('two processes compete for exactly one durable authorization', async t => {
  const f = fake(t);
  assert.deepEqual(guideInput('pair-2434'),['swipe','279','742','360','742','480']);
  const all = await Promise.allSettled([once(f,f.receipt),once(f,{})]);
  assert.equal(all.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(f.count,1);
  assert.ok(f.receipt.attempted && f.receipt.delivered);
  assert.equal(f.receipt.ageMs,40);
  await assert.rejects(once(f,{}));
});

test('no retry after uncertain delivery, cancellation or an existing result',async t => {
  const f = fake(t);
  f.send = async consume=>{ consume(); throw Error('timeout'); };
  await assert.rejects(once(f,f.receipt));
  assert.ok(f.receipt.attempted && !f.receipt.delivered && existsSync(f.file));
  await assert.rejects(once(f,{}));
  const g = fake(t);
  writeFileSync(join(g.dir,'merge2.mp4'),'existing');
  await assert.rejects(once(g,{}));
  assert.equal(g.count,0);
});

test('recheck clock and pause after the asynchronous route lookup',async t => {
  for (const change of [f=>f.t+=125, f=>f.ok=false, f=>f.t=500]) {
    const f = fake(t);
    const send = f.send;
    f.send=async consume=>{ change(f); return send(consume); };
    await assert.rejects(once(f,{}));
    assert.equal(f.count,0);
    assert.ok(!existsSync(f.file));
  }
});

test('wrong pair, weak evidence, replay or a finished observation cannot qualify',async t => {
  for (const change of [r=>r.source='paced-recording',r=>r.observed.pair=[23,30],
    r=>r.observed.samples=1,r=>r.guardChecks=1,r=>delete r.observed,r=>r.observed.checked=10]) {
    const f = fake(t);
    change(f.result);
    await assert.rejects(once(f,{}));
    assert.equal(f.count,0);
  }
  const f = fake(t);
  f.result.stopped = 'screen';
  await once(f,f.receipt);
  assert.equal(f.receipt.stopped,'screen');
  assert.equal(f.count,0);
});

const child=()=>Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough(),
  stderr:new PassThrough(),kill(){this.killed=true;}});
const now = () => Number(process.hrtime.bigint()/1000000n);
async function stream(fault) {
  const input=child(), decoder=child();
  const jobs=[];
  let polls=0;
  const later=(delay,fn)=>jobs.push(setTimeout(fn,delay));
  const send=(edit={})=>decoder.stdout.write(JSON.stringify({
    scene:'open',fold:[],open:[30],socket:[31],empty:[],us:300,batch:1,ms:now(),...edit,
  })+'\n');
  try {
    return await supervise({requireTutorial:true,stopAtOpen:true,active:()=>true,
      worker:()=>{later(1,()=>decoder.stdout.write('{"ready":true}\n'));return decoder;},
      guard:async()=>{
        if (++polls===1) return true;
        if (fault==='occluded') later(15,()=>send({socket:[]}));
        if (fault==='failure') later(15,()=>decoder.emit('error',Error('secret')));
        if (fault==='contradiction') later(15,()=>send({open:[29]}));
        await sleep(fault==='occluded'?265:100);
        return fault!=='lost';
      },
      source:()=>{
        later(3,()=>input.stdout.write(Buffer.alloc(2048)));
        for(let t=10; t<=630; t+=65) later(t,()=>send(fault==='batch' && t>340 ? {batch:2} : {}));
        later(675,()=>{input.stdout.end();input.emit('close',0);});
        later(715,()=>{decoder.stdout.end();decoder.emit('close',0);});
        return input;
      }});
  } finally { jobs.forEach(clearTimeout); }
}

test('one uninterrupted window must straddle a guard and contain a later frame', async()=>{
  const good = await stream();
  assert.deepEqual(good.observed.pair,[30,31]);
  assert.ok(good.observed.checked <= good.observed.received && good.executed === 0);
  await Promise.all(['occluded','lost','batch','failure','contradiction'].map(fault=>
    assert.rejects(stream(fault),{message:'Stream not verified'})));
});

test('relative service originals and separate decoder copies must both match the reviewed bytes',t=>{
  const root=fake(t).dir, copy=fake(t).dir;
  function box(type,size) {
    const b=Buffer.alloc(size);
    b.writeUInt32BE(size);
    b.write(type,4);
    return b;
  }
  const data=Buffer.concat([box('ftyp',24),box('mdat',19000),box('moov',48)]);
  data.write('avc1',14);
  const digest=createHash('sha256').update(data).digest('hex');
  for (const dir of [relative(process.cwd(),root),copy]) {
    writeFileSync(join(dir,'guide1.mp4'),data);
    reviewed(dir,'guide1',digest);
    assert.throws(()=>reviewed(dir,'guide1','0'.repeat(64)));
    writeFileSync(join(dir,'guide1-clear.png'),'override');
    assert.throws(()=>reviewed(dir,'guide1',digest));
  }
});
