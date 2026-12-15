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

import {traceBoard,cleanTrace,canTrace,traceStatus} from '../ops/hand-motion.mjs';
function eligible(ctx) {
  return {game:'tasty',at:new Date().toISOString(),sourceAt:ctx.advisor.last.at,stage:'measured',
    detail:{grid:[46,338,894,6,6],bubble:[206,887,491,148],
      pairs:[[5,3,5,4,96,7,7,2]],tokens:Array.from({length:3},()=>({tags:['merge','item','make']}))}};
}
const diagnose=()=>({reading:'no-cue',tags:['unknown']});
const traced={stage:'tracked',candidates:1,pair:[5,3,5,4],grid:[46,338,894,6,6],
  quality:[[96,7,7]],steady:[0,3],identical:2,drift:[0,3,4,0,1,2],
  motion:{frames:145,tracked:120,clear:14,outside:20,span:[279,368],direction:1,
    votes:[[1,37,279,368],[1,35,280,365]]}};

test('motion sample is local, one per measurement, scrubbed in memory and on disk',async t=>{
  const {ctx,images}=fixture(t);
  const study=eligible(ctx),clip=Buffer.alloc(20000,30);
  let submitted,called=0;
  ctx.phone.tutorialMotion=async()=>{called++;return clip;};
  const analyze=b=>{submitted=b;return {...traced,secret:'PRIVATE',motion:{...traced.motion,raw:'PRIVATE'}};};
  const r=await traceBoard(ctx,{study,analyze,diagnose});
  assert.equal(r.stage,'tracked');
  assert.equal(images.length,6);
  assert.equal(called,1);
  assert.ok([...images,clip,submitted].every(b=>b.every(n=>n===0)));
  assert.deepEqual(traceStatus(),r);
  assert.deepEqual(r.motion,traced.motion);
  assert.deepEqual(readdirSync('observer'),['tutorial-trace.json']);
  assert.equal(statSync('observer/tutorial-trace.json').mode&0o777,0o600);
  assert.ok(!readFileSync('observer/tutorial-trace.json','utf8').includes('PRIVATE'));
  assert.equal(await traceBoard(ctx,{study,analyze,diagnose}),undefined);
  assert.equal(called,1);
});
test('wrong title, extra intent, weak match and stale measurements cannot trigger motion',async t=>{
  const {ctx,images}=fixture(t);
  const study=eligible(ctx);
  assert.ok(canTrace(ctx,study));
  assert.ok(!canTrace(ctx,study,null,Date.now()+31*60_000));
  assert.ok(!canTrace(ctx,{...study,game:'gossip'}));
  assert.ok(!canTrace(ctx,{...study,sourceAt:new Date(0).toISOString()}));
  assert.ok(!canTrace(ctx,{...study,detail:{...study.detail,pairs:[]}}));
  study.detail.tokens[1].tags.push('cost');
  assert.ok(!canTrace(ctx,study));
  let called=0;
  ctx.phone.tutorialMotion=async()=>{called++;};
  const guard=()=>({...diagnose(),guard:true});
  const r=await traceBoard(ctx,{study:eligible(ctx),analyze:()=>assert.fail(),diagnose:guard});
  assert.equal(r.stage,'guard');
  assert.equal(images.length,1);
  assert.ok(images[0].every(n=>n===0));
  assert.equal(called,0);
});
test('reject untrusted metrics and inconsistent motion votes',()=>{
  for (const patch of [{stage:'PRIVATE'},{identical:4},{steady:[6]},{pair:[7,8,1,2]},
    {motion:{...traced.motion,clear:400}},{motion:{...traced.motion,votes:[[0,7,10,20]]}}])
    assert.throws(()=>cleanTrace({...traced,...patch}));
});
