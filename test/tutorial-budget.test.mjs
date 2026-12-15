import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {reserveStep, markAdvanced} from '../ops/tutorial-budget.mjs';

import {writeReceipt} from '../ops/tutorial-receipt.mjs';

function report(dir,step) {
  writeReceipt(dir,{step,reserved:true,attempted:true,delivered:true,ageMs:44,samples:3,guards:3,
    after:{status:'advanced',phase:'generator',cost:'unknown',changed:true}});
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'tutorial-budget-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('require a regular prior marker and an exact in-range step',t=>{
  const dir = fixture(t);
  assert.throws(()=>reserveStep(dir,1));
  writeFileSync(join(dir,'original'),'one-shot\n');
  symlinkSync('original',join(dir,'merge2.reserved'));
  assert.throws(()=>reserveStep(dir,1));
  const ready = fixture(t);
  writeFileSync(join(ready,'merge2.reserved'),'one-shot\n');
  for (const value of [0,9,-1,1.1,NaN,Infinity,'1',null,undefined]) {
    assert.throws(()=>reserveStep(ready,value));
    assert.throws(()=>markAdvanced(ready,value));
  }
  assert.equal(readdirSync(ready).length,1);
});

test('unconfirmed reservations survive restart and never authorize the next step',async t=>{
  const dir = fixture(t);
  writeFileSync(join(dir,'merge2.reserved'),'one-shot\n');
  assert.throws(()=>markAdvanced(dir,1));
  assert.throws(()=>reserveStep(dir,2));
  assert.equal(reserveStep(dir,1),true);
  const restarted = await import('../ops/tutorial-budget.mjs?restart');
  assert.throws(()=>restarted.reserveStep(dir,1));
  assert.throws(()=>restarted.reserveStep(dir,2));
  assert.throws(()=>restarted.markAdvanced(dir,2));
  assert.equal(readdirSync(dir).length,2);
});

test('each of eight reservations and eight verifications is exclusive and durable',t=>{
  const dir = fixture(t);
  writeFileSync(join(dir,'merge2.reserved'),'one-shot\n');
  for (let n=1; n<=8; n++) {
    assert.equal(reserveStep(dir,n),true);
    assert.throws(()=>reserveStep(dir,n));
    assert.throws(()=>reserveStep(dir,n+1));
    assert.throws(()=>markAdvanced(dir,n));
    report(dir,n);
    assert.throws(()=>reserveStep(dir,n+1));
    assert.equal(markAdvanced(dir,n),true);
    assert.throws(()=>markAdvanced(dir,n));
    assert.throws(()=>reserveStep(dir,n));
    assert.equal(statSync(join(dir,'tutorial-'+n+'.reserved')).mode & 0o077,0);
  }
  assert.throws(()=>reserveStep(dir,9));
  assert.equal(readdirSync(dir).length,25);
});

test('broken, out-of-order and partial markers fail closed',t=>{
  const dir = fixture(t);
  writeFileSync(join(dir,'merge2.reserved'),'one-shot\n');
  reserveStep(dir,1);
  report(dir,1);
  markAdvanced(dir,1);
  writeFileSync(join(dir,'tutorial-1.advanced'),'');
  assert.throws(()=>reserveStep(dir,2));
  const broken = fixture(t);
  writeFileSync(join(broken,'merge2.reserved'),'one-shot\n');
  writeFileSync(join(broken,'tutorial-3.advanced'),'tutorial-3.advanced\n');
  assert.throws(()=>reserveStep(broken,1));
});

test('a legacy advancement marker cannot replace a verified receipt',t=>{
  const dir=fixture(t);
  writeFileSync(join(dir,'merge2.reserved'),'one-shot\n');
  reserveStep(dir,1);
  writeFileSync(join(dir,'tutorial-1.advanced'),'tutorial-1.advanced\n');
  assert.throws(()=>reserveStep(dir,2));
  writeReceipt(dir,{step:1,reserved:true,attempted:true,delivered:false,stopped:'delivery-unknown'});
  assert.throws(()=>reserveStep(dir,2));
});
