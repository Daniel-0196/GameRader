import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readReceipt,writeReceipt} from '../ops/tutorial-receipt.mjs';

const full = {step:1,reserved:true,attempted:true,delivered:true,ageMs:42,samples:4,guards:3,
  after:{status:'advanced',phase:'generator',cost:'unknown',changed:true}};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'tutorial-receipt-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const marker = suffix => {
    const name='tutorial-1.'+suffix;
    writeFileSync(join(dir,name),name+'\n');
  };
  return {dir,marker,file:join(dir,'tutorial-1.receipt.json')};
}

test('legacy marker states never claim successful delivery or advancement',t=>{
  const {dir,marker}=fixture(t);
  for (const [suffix,state] of [[null,'absent'],['reserved','reserved-unknown'],['advanced','advanced-unknown']]) {
    if (suffix) marker(suffix);
    else assert.throws(()=>writeReceipt(dir,full));
    const before=readdirSync(dir);
    assert.deepEqual(readReceipt(dir,1),{step:1,state,advanced:false,receipt:null});
    assert.deepEqual(readdirSync(dir),before);
  }
});

test('publish once, require matching marker and independent evidence, leave marker files alone',t=>{
  const {dir,marker,file}=fixture(t);
  marker('reserved');
  assert.equal(writeReceipt(dir,full),true);
  assert.equal(readReceipt(dir,1).advanced,false);
  marker('advanced');
  assert.deepEqual(readReceipt(dir,1),{step:1,state:'recorded',advanced:true,receipt:full});
  assert.equal(statSync(file).mode & 0o077,0);
  const original=readFileSync(file);
  assert.throws(()=>writeReceipt(dir,{...full,ageMs:10}));
  assert.deepEqual(readFileSync(file),original);
  assert.deepEqual(readdirSync(dir).sort(),['tutorial-1.advanced','tutorial-1.receipt.json','tutorial-1.reserved']);
});

test('partial, held and uncertain outcomes remain distinguishable and never advance',t=>{
  const start = {step:1,reserved:true,attempted:false,delivered:false};
  for (const receipt of [{...start,stopped:'reservation'}, {...start,attempted:true,stopped:'delivery-unknown'},
    {...full,stopped:'review'}, {...full,after:{status:'hold',reason:'energy'}},
    {...full,after:{...full.after,status:'unverified',changed:false}}]) {
    const {dir,marker}=fixture(t);
    marker('reserved');
    marker('advanced');
    writeReceipt(dir,receipt);
    assert.deepEqual(readReceipt(dir,1),{step:1,state:'recorded',advanced:false,receipt});
  }
});

test('reject raw data, accessors, incompatible states, wrong ranges and non-file markers',t=>{
  const {dir,marker,file}=fixture(t);
  marker('reserved');
  const secret='sensitive-DO-NOT-LOG';
  let called=false;
  const getter=Object.defineProperty({...full},'ageMs',{get(){called=true;return 42;}});
  const bad=[getter,{...full,account:secret},{...full,secret:undefined},{...full,after:{...full.after,text:secret}},
    {...full,stopped:secret},{...full,after:{...full.after,phase:secret}},{...full,attempted:false},
    {...full,after:{...full.after,cost:'energy'}},{...full,after:{...full.after,changed:false}},
    {...full,ageMs:161},{...full,ageMs:'12'},{...full,guards:1},{...full,reserved:false}];
  for (const value of bad) assert.throws(()=>writeReceipt(dir,value),{message:'Tutorial receipt unavailable'});
  for (const step of [0,9,1.5,'1',NaN]) assert.throws(()=>readReceipt(dir,step));
  assert.equal(called,false);
  assert.deepEqual(readdirSync(dir),['tutorial-1.reserved']);
  symlinkSync('tutorial-1.reserved',file);
  assert.throws(()=>writeReceipt(dir,full));
  assert.throws(()=>readReceipt(dir,1));
  const badMarker=fixture(t);
  symlinkSync(join(dir,'tutorial-1.reserved'),join(badMarker.dir,'tutorial-1.reserved'));
  assert.throws(()=>writeReceipt(badMarker.dir,full));
});

test('CLI reads only, rejects corrupted and mismatched files without printing private data',t=>{
  const {dir,marker,file}=fixture(t);
  marker('reserved');
  const run = step=>spawnSync(process.execPath,[fileURLToPath(new URL('../ops/tutorial-receipt.mjs',import.meta.url)),dir,step],{encoding:'utf8'});
  assert.equal(JSON.parse(run('1').stdout).state,'reserved-unknown');
  assert.deepEqual(readdirSync(dir),['tutorial-1.reserved']);
  for (const raw of ['{"step":','X'.repeat(2049),JSON.stringify({...full,step:2}),JSON.stringify({...full,note:'private'})]) {
    writeFileSync(file,raw);
    assert.throws(()=>readReceipt(dir,1));
  }
  for (const arg of ['1','../1','2e0']) {
    const result=run(arg);
    assert.equal(result.status,1);
    assert.equal(result.stderr,'');
    assert.deepEqual(JSON.parse(result.stdout),{state:'unavailable',advanced:false,receipt:null});
  }
});
