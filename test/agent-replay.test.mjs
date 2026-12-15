import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {benchmark,replaySummary} from '../ops/agent-replay.mjs';

function report() {
  return {schema:'tutorial-replay/v1',game:'yumtopia',source:'replay',mode:'full',executed:0,
    analysedFrames:439,elapsedMs:1700,p95Ms:4.3,
    clips:[['pilot',45],['kitchen',157],['guide1',121],['merge1',116]]
      .map(([id,frames])=>({id,frames,events:[{pair:[23,30]}]})),
    shadow:{analysedFrames:439,suggestions:3,visualUpgrades:1,followUps:1,duplicateWindows:3,
      blockedFrames:73,text:'private'}};
}

test('offline core returns only aggregate counts, timings and baseline status',()=>{
  const data=report();
  assert.deepEqual(replaySummary(data),{source:'replay',game:'yumtopia',clips:4,frames:439,
    suggestions:3,visualUpgrades:1,followUps:1,duplicateWindows:3,blockedFrames:73,
    elapsedMs:1700,p95Ms:4.3,matchesBaseline:true,executed:0,modelCalls:0});
  data.shadow.followUps=0;
  assert.equal(replaySummary(data).matchesBaseline,false);
});

test('reject partial or mislabelled replays and nonnumeric fields',()=>{
  for (const edit of [d=>d.clips.pop(),d=>d.clips.reverse(),d=>d.mode='adaptive',
    d=>d.executed=1,d=>d.shadow.analysedFrames--,d=>d.shadow.suggestions='private',
    d=>d.p95Ms=Infinity]) {
    const data=report();
    edit(data);
    assert.throws(()=>replaySummary(data),/Core replay unavailable/);
  }
});

test('a changed recording stops before analysis and removes the private working copy',async()=>{
  const cwd=process.cwd(), tmp=process.env.TMPDIR;
  const dir=mkdtempSync(join(tmpdir(),'agent-replay-test-'));
  try {
    process.chdir(dir);
    process.env.TMPDIR=dir;
    mkdirSync('recording',{mode:0o700});
    writeFileSync('recording/pilot.mp4','private');
    await assert.rejects(benchmark({python:'/unused'}),{message:'Core replay unavailable'});
    assert.deepEqual(readdirSync(dir),['recording']);
    assert.deepEqual(readdirSync('recording'),['pilot.mp4']);
  } finally {
    process.chdir(cwd);
    if (tmp===undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR=tmp;
    rmSync(dir,{recursive:true,force:true});
  }
});
