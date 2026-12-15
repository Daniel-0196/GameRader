import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readdirSync,rmSync,readFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {studyBoard,studyStatus,canStudy,cleanSurvey} from '../ops/board-study.mjs';

function fixture(t) {
  const cwd=process.cwd(),folder=mkdtempSync(join(tmpdir(),'study-'));
  t.after(()=>{process.chdir(cwd);rmSync(folder,{recursive:true,force:true});});
  process.chdir(folder);mkdirSync('observer',{mode:0o700});
  const game='tasty',at=new Date(Date.now()-2000).toISOString(),images=[];
  const phone={
    checkIdle:async()=>true,visibleGame:async()=>game,launchState:async()=>'target',
    foreground:async g=>g.id===game,capture:async g=>{
      assert.equal(g.id,game);
      const b=Buffer.alloc(60,42);b.writeUInt32BE(720,16);b.writeUInt32BE(1280,20);
      images.push(b);return b;
    }
  };
  const advisor={stage:'ready',last:{at,game,scene:'board'},review:{at,game,stage:'success'}};
  const pilot={enabled:true,updated:at,games:[{game,at,decision:'hold',reason:'unknown',fact:'unknown',outcome:'guard'}]};
  const device={apps:[{game,playInstalled:true,version:'70.0.0'}]};
  const data={stage:'measured',vertical:[[30,8]],horizontal:[],rims:[],matches:[],
    motion:[],vivid:[],light:[],white:[],path:Array.from({length:6},()=>[0,0,0,0,0]),
    levels:[12,50,180,213],animated:29,detail:{grid:[42,333,900,7,5],bubble:[],
      tokens:[{tags:['move','merge'],words:4,good:3,conf:80}],cells:[],pairs:[],cursor:[],count:0}};
  return {ctx:{device,pilot,advisor,phone,active:()=>true,left:()=>100000,wait:async()=>{}},images,data};
}

test('board survey uses only new foreground frames, clears them and never resubmits a receipt',async t=>{
  const {ctx,images,data}=fixture(t);
  let combined;
  const r=await studyBoard(ctx,b=>{combined=b;return {...data,text:'PRIVATE'};});
  assert.equal(r.stage,'measured');
  assert.equal(images.length,6);
  assert.ok(images.every(f=>f.every(n=>!n)) && combined.every(n=>!n));
  assert.deepEqual(studyStatus(),r);
  assert.equal((await studyBoard(ctx,()=>assert.fail())),undefined);
  assert.equal(images.length,6);
  const path='observer/board-measurement.json';
  assert.equal(statSync(path).mode&0o777,0o600);
  assert.deepEqual(readdirSync('observer'),['board-measurement.json']);
  assert.ok(!readFileSync(path,'utf8').includes('PRIVATE'));
});

test('missing confidence, other foreground, stale receipt and unverified version forbid sampling',async t=>{
  const {ctx,images}=fixture(t);
  assert.ok(canStudy(ctx));
  for (const change of [
    {now:Date.now()+1250000},{advisor:{...ctx.advisor,stage:'paused'}},
    {advisor:{...ctx.advisor,last:{...ctx.advisor.last,scene:'story'}}},
    {device:{apps:[{game:'tasty',playInstalled:true,version:'70.1'}]}},
    {pilot:{...ctx.pilot,games:[...ctx.pilot.games,{outcome:'submitted'}]}},
    {pilot:{...ctx.pilot,enabled:false}},{pilot:null},{advisor:null}]){
    assert.ok(!canStudy({...ctx,...change}));
  }
  await studyBoard({...ctx,phone:{...ctx.phone,visibleGame:async()=>'gossip'}},()=>assert.fail());
  assert.equal(images.length,0);
});

test('failed checks and malformed metrics do not persist screen contents',async t=>{
  const {ctx,images,data}=fixture(t);
  for (const change of [{path:[[0]]},{vertical:[[0,101]]},{rims:[[0,0,-1]]},{levels:['x',1,2,3]}])
    assert.throws(()=>cleanSurvey({...data,...change}));
  assert.throws(()=>cleanSurvey({...data,detail:{...data.detail,tokens:[{tags:['PRIVATE'],words:4,good:3,conf:90}]}}));
  assert.throws(()=>cleanSurvey({...data,detail:{...data.detail,pairs:[[3,4,3,5,97,12,1,8]]}}));
  assert.deepEqual(cleanSurvey({stage:'guard',ocr:'PRIVATE'}),{stage:'guard'});
  ctx.phone.foreground=async()=>images.length<2;
  assert.equal((await studyBoard(ctx,()=>assert.fail())).stage,'lost-focus');
  assert.equal(images.length,2);
  assert.ok(images.every(b=>b.every(n=>!n)));
  assert.equal(studyStatus().motion,undefined);
});
