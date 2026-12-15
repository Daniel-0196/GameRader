import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {prepareTrial,trialReplay,trialStatus} from '../ops/layout-trial.mjs';

function folder(t) {
  const cwd=process.cwd(),dir=mkdtempSync(join(tmpdir(),'layout-test-'));
  t.after(()=>{process.chdir(cwd);rmSync(dir,{recursive:true,force:true});});
  process.chdir(dir);
  mkdirSync('observer',{mode:0o700});
}
const installed={stage:'installed',model:'SmolVLM-256M-Instruct-Q8_0',bytes:278824384};
const params={python:'mock',active:()=>true,left:()=>108000};
const good=(python,k)=>k==='install'?installed:{stage:'classified',grid:k==='board',ms:1500,
  peakMiB:336,modelText:'PRIVATE',account:'PRIVATE',coords:[213,456]};
test('only both expected offline labels can match and no raw output is exported',t=>{
  folder(t);
  const calls=[];
  const r=prepareTrial({...params,run:(p,k)=>{calls.push(k);return good(p,k);}});
  assert.equal(r.stage,'matched');
  assert.deepEqual(calls,['install','board','story']);
  assert.deepEqual(r,trialStatus());
  assert.doesNotMatch(readFileSync('observer/layout-trial.v1','utf8'),/PRIVATE|coords|account|modelText/);
  assert.equal(prepareTrial({...params,run:()=>assert.fail()}),null);
  const inconsistent=trialReplay({...params,run:()=>good('mock','story')});
  assert.equal(inconsistent.stage,'inconclusive');
});
test('do not attempt installation if paused, short on time or a prior attempt exists',t=>{
  folder(t);
  for(const patch of [{active:()=>false},{left:()=>91000}])
    assert.equal(prepareTrial({...params,...patch,run:()=>assert.fail()}),null);
  const failed=prepareTrial({...params,run:()=>({stage:'fetch',received:2,extra:'PRIVATE'})});
  assert.equal(failed.bytes,2);
  assert.equal(failed.stage,'fetch');
  assert.equal(prepareTrial({...params,run:()=>assert.fail()}),null);
  assert.equal(trialReplay({...params,run:()=>assert.fail()}),null);
});
test('a corrupt or linked trial state never authorizes a download',t=>{
  folder(t);
  writeFileSync('observer/input','PRIVATE');
  symlinkSync('input','observer/layout-trial.v1');
  assert.equal(trialStatus().stage,'unavailable');
  assert.equal(prepareTrial({...params,run:()=>assert.fail()}),null);
});
test('a slow download leaves offline calibration for replay, with no network retry',t=>{
  folder(t);
  let ms=104000;
  const pending=prepareTrial({...params,left:()=>ms,run:()=>{ms=39000;return installed;}});
  assert.equal(pending.stage,'installed');
  const modes=[];
  assert.equal(trialReplay({...params,run:(p,k)=>{modes.push(k);return good(p,k);}}).stage,'matched');
  assert.deepEqual(modes,['board','story']);
});
test('out-of-memory, bad outputs and corrupt fixtures do not become labels',t=>{
  folder(t);
  prepareTrial({...params,run:good});
  for(const [value,reason] of [[{stage:'unavailable',reason:'low-memory'},'low-memory'],
      [{stage:'unavailable',reason:'fixture'},'fixture'],
      [{stage:'runtime',code:0,issues:[],modelText:'PRIVATE'},'output'],
      [{stage:'runtime',code:1,issues:['bad_alloc','PRIVATE']},'memory']]){
    const r=trialReplay({...params,run:()=>value});
    assert.equal(r.stage,'runtime');
    assert.equal(r.reason,reason);
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE/);
  }
});

test('paused or interrupted installation never overwrites a passing result or tests missing weights',t=>{
  folder(t);
  const r=prepareTrial({...params,run:good});
  assert.equal(r.stage,'matched');
  for(const patch of [{active:()=>false},{left:()=>15000}]) {
    assert.equal(trialReplay({...params,...patch,run:()=>assert.fail()}),null);
    assert.deepEqual(trialStatus(),r);
  }
  writeFileSync('observer/layout-trial.v1',JSON.stringify({stage:'interrupted',at:r.at,reason:'limit'}));
  assert.equal(trialReplay({...params,run:()=>assert.fail()}),null);
});

test('only bounded process counters survive the replay status projection',t=>{
  folder(t);
  prepareTrial({...params,run:good});
  const value={stage:'runtime',issues:['bad_alloc'],ms:1321,peakMiB:228,virtualMiB:621,dataMiB:280,
    allocationMiB:134,exit:-6,outBytes:97000,output:'PRIVATE'};
  const report=trialReplay({...params,run:()=>value});
  assert.deepEqual(report.board,{ms:1321,peakMiB:228,virtualMiB:621,dataMiB:280,allocationMiB:134,exit:-6});
  assert.equal(report.reason,'memory');
  assert.deepEqual(trialStatus(),report);
});
