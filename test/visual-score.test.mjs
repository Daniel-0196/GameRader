import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scoreVision} from '../ops/visual-score.mjs';
import {visionReview} from '../play.mjs';

const lab={schema:'play-evidence/v1',source:'lab',verdict:'PASS',
  steps:[{intent:'mergeBestPair',result:'confirmed'},{intent:'observe',result:'confirmed'}]};
const time=n=>new Date(Date.UTC(2026,11,15,4,0,n)).toISOString();
const forward=[[4,3],[4,4]],reverse=[[4,4],[4,3]];
const answer=verdict=>({verdict,...(verdict==='matched'?{predicted:forward}:verdict==='reversed'?{predicted:reverse}:{})});
const item=(i,q='matched',control='wait')=>({
  schema:'merge-vision/v1',stage:'complete',model:'qwen3-vl-plus',mode:'shadow',game:'tasty',
  sourceAt:time(120*i),studyAt:time(120*i+7),traceAt:time(120*i+16),at:time(120*i+20),
  frames:71,votes:2,expected:forward,...answer(q),ms:800+100*i,feeMicros:10000,text:'PRIVATE',
  control:{method:'glove-v1',...answer(control),ms:230+i,feeMicros:80000,text:'PRIVATE'}});
const status=(...trials)=>({visualReview:{mode:'shadow',limit:3,trials},privateBoard:{sub:'PRIVATE'}});
const hold=i=>({stage:'mask',traceAt:time(120*i+16),at:time(120*i+18),text:'PRIVATE'});

test('only same sample controls count, no leakage or credit for a device action',()=>{
  const r=visionReview(lab,status(item(0),item(1,'reversed','matched'),item(2,'wait','wait')));
  assert.equal(r.paired.samples,3);
  assert.equal(r.paired.distinctDirectedPairs,1);
  assert.equal(r.paired.qwen.medianMs,900);
  assert.equal(r.paired.glove.medianMs,231);
  assert.equal(r.paired.qwen.feeMicros,30000);
  assert.equal(r.paired.glove.feeMicros,0);
  assert.deepEqual([r.paired.bothMatched,r.paired.onlyQwenMatched,r.paired.onlyGloveMatched,r.paired.neitherMatched],[0,1,1,1]);
  assert.deepEqual(r.lab,{intent:'mergeBestPair',evidence:'confirmed',verdict:'PASS',scope:'separate-environment'});
  assert.equal(r.deviceActionsFromForecast,0);
  assert.doesNotMatch(JSON.stringify(r),/PRIVATE|2026-|predicted|privateBoard|traceAt|expected|\[4,/);
});
test('no sample, preflight rejection, missing control, or invalid response never becomes a paired hit',()=>{
  const initial=visionReview(lab,{pilot:{games:[]},device:{apps:[{}]}});
  assert.equal(initial.attempts,0);
  assert.equal(initial.lab.intent,'uiSnapshot');
  assert.equal(initial.completed.medianMs,null);
  const first=item(1);delete first.control;
  const next=visionReview({...lab,steps:lab.steps.slice(1)},status(hold(0),first,item(2,'invalid','matched')));
  assert.equal(next.paired.samples,1);
  assert.equal(next.paired.onlyGloveMatched,1);
  assert.equal(next.stages.mask,1);
  assert.equal(next.completed.samples,2);
  assert.equal(next.completed.medianMs,950);
  assert.equal(next.completed.verdicts.invalid,1);
  assert.equal(next.lab.evidence,'missing');
});
test('reject duplicates, fabricated hits, contradictory anchors, budget conflicts and oversized sets',()=>{
  for(const s of [{},{visualReview:{unavailable:true}},status(item(0),item(0)),
    status(item(0),{...item(1),sourceAt:item(0).sourceAt}),
    status(item(0),item(1),item(2),item(3)),status(item(1),item(0)),
    status({...item(1),verdict:'reversed'}),status({...item(1),at:'not-a-date'}),
    {...status(item(1)),handTrace:{at:item(1).traceAt}},
    status({...hold(0),stage:'request'},item(1)),status({...hold(1),stage:'invented'})])
    assert.throws(()=>scoreVision(s));
});
test('CLI reads a bounded pipe only, no arbitrary status path or media on stdout',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'gr-compare-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'lab.json');
  writeFileSync(file,JSON.stringify(lab),{mode:0o600});
  const cmd=['play.mjs','vision',file,'-'];
  const out=execFileSync(process.execPath,cmd,{input:JSON.stringify(status(item(0))),encoding:'utf8',stdio:['pipe','pipe','pipe']});
  assert.equal(JSON.parse(out).completed.samples,1);
  assert.doesNotMatch(out,/PRIVATE/);
  const slow=spawn(process.execPath,cmd,{stdio:['pipe','pipe','ignore']});
  let result='';
  slow.stdout.on('data',d=>{result+=d;});
  slow.stdin.on('error',()=>{});
  const finished=once(slow,'close');
  slow.stdin.write('{"visualReview":');
  setTimeout(()=>slow.stdin.end(JSON.stringify(status(item(0)).visualReview)+'}'),160);
  assert.equal((await finished)[0],0);
  assert.equal(JSON.parse(result).completed.samples,1);
  for(const input of ['PRIVATE','x'.repeat(2200000),'{}']){
    const r=spawnSync(process.execPath,cmd,{input,encoding:'utf8'});
    assert.notEqual(r.status,0);assert.doesNotMatch(r.stderr+r.stdout,/PRIVATE/);
  }
  assert.equal(spawnSync(process.execPath,[...cmd.slice(0,-1),file]).status,2);
});
