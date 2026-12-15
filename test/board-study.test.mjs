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
  let submitted,previewed,called=0;
  ctx.previewHand=(measured,trace,frames)=>{
    previewed=frames.map(r=>[r.image,r.image[0],r.image.readUInt32BE(16)]);
  };
  ctx.phone.tutorialMotion=async()=>{called++;return clip;};
  const analyze=b=>{submitted=b;return {...traced,secret:'PRIVATE',motion:{...traced.motion,raw:'PRIVATE'}};};
  const r=await traceBoard(ctx,{study,analyze,diagnose});
  assert.equal(r.stage,'tracked');
  assert.equal(images.length,6);
  assert.equal(called,1);
  assert.ok([...images,clip,submitted].every(b=>b.every(n=>n===0)));
  assert.equal(previewed.length,6);
  assert.ok(previewed.every(([image,n,w])=>n===42 && w===720 && !image.some(Boolean)));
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

import {writeFileSync} from 'node:fs';
import {checkStill,stillStatus,canMatch,postStudy,postResult,directed} from '../ops/still-board.mjs';
import {cycle} from '../ops/pilot.mjs';

function batch(t) {
  const {ctx,images}=fixture(t);
  const study=eligible(ctx);
  const trace={...traced,game:'tasty',studyAt:study.at,at:new Date().toISOString()};
  const ledger={...ctx.pilot.games[0],rounds:5,used:0,submitted:0,confirmed:0,calls:10,ms:100};
  ctx.pilot.games[0]=ledger;
  ctx.device.at=new Date().toISOString();
  writeFileSync('observer/pilot-tasty.json',JSON.stringify(ledger),{mode:0o600});
  const video=Buffer.alloc(16000,125);
  ctx.phone.tutorialMotion=async()=>video;
  const box=directed(trace.grid,trace.pair,trace.motion);
  const data={stage:'ready',grid:trace.grid,pair:trace.pair,rect:study.detail.bubble,motion:trace.motion,
    clear:3,identical:2,drift:560,score:[[96,7,7],[95,8,8],[96,7,7]],near:Array(6).fill(0),
    indices:[1,9],box,profiles:Array.from({length:2},()=>[181,38,17,...Array(12).fill(1)])};
  const gate=extra=>checkStill(ctx,{study,trace,diagnose,sample:()=>true,analyze:()=>data,...extra});
  const work=(tutorial,extra)=>cycle({...ctx,tutorial,read:()=>assert.fail(),
    think:k=>({stage:'decided',action:k,ms:56}),...extra});
  return {ctx,images,video,trace,study,box,data,gate,work};
}
test('only a fresh independent study may nominate the first tutorial merge',async t=>{
  const {ctx,trace,study,data,gate,images,video}=batch(t);
  assert.ok(canMatch(ctx,study,trace));
  for(const patch of [{studyAt:null},{stage:'motion'},{pair:[5,2,5,3]},
    {motion:{...trace.motion,votes:[[1,37,279,368]]}},{motion:{...trace.motion,direction:-1}},
    {motion:{...trace.motion,outside:100}}])
    assert.ok(!canMatch(ctx,study,{...trace,...patch}));
  assert.ok(!canMatch(ctx,study,trace,{traceAt:trace.at}));
  assert.ok(!canMatch(ctx,study,trace,null,Date.now()+31*60_000));
  assert.deepEqual(directed(trace.grid,trace.pair,{...trace.motion,direction:-1,
    votes:[[-1,37,368,279],[-1,35,365,280]]}),[359,740,270,740]);
  let stream;
  const r=await gate({analyze:b=>{stream=b;return {...data,ocr:'PRIVATE'};}});
  assert.equal(r.view.stage,'ready');
  assert.deepEqual(stillStatus(),r.view);
  assert.equal(images.length,18);
  assert.ok([...images,video,stream].every(b=>b.every(k=>k===0)));
  assert.doesNotMatch(readFileSync('observer/tutorial-still.json','utf8'),/ocr|PRIVATE|box|profiles|indices/);
  assert.equal(JSON.stringify(r.proof),'{}');
  assert.equal(await gate(),undefined);
});
for(const fault of ['screenshot','direction','consent','model','cancel','lost']) {
  test('no unsafe fallback after '+fault+' in a moving tutorial',async t=>{
    const {ctx,gate,data,images,work}=batch(t);
    let attempts=0;
    ctx.phone.executeProposal=async(g,p,reserve)=>{
      if(fault==='cancel')throw Error();
      reserve();attempts++;throw Error('lost receipt');
    };
    const answer=await gate({analyze:()=>{
      if(fault==='screenshot')images[1][38]++;
      return fault==='direction'?{...data,box:[...data.box].reverse()}:data;
    },diagnose:()=>fault==='consent'?{guard:true}:diagnose()});
    if (['screenshot','direction','consent'].includes(fault)) {
      assert.equal(answer.proof,undefined);
      assert.equal(answer.view.stage,fault==='consent'?'guard':'mismatch');
    } else {
      assert.ok(answer.proof);
      const r=await work(answer.proof,{think:fact=>({stage:'decided',ms:1,
        action:fault==='model' && fact==='merge'?'hold':fact})});
      assert.equal(r.used,Number(fault==='lost'));
      assert.equal(r.submitted,0);
      assert.equal(r.outcome,({model:'mismatch',cancel:'technical',lost:'review'})[fault]);
      assert.equal((await work(answer.proof)).outcome,'held');
    }
    assert.equal(attempts,Number(fault==='lost'));
  });
}

for(const confirmed of [true,false])test('single model decision, separate postcondition '+confirmed,async t=>{
  const {ctx,gate,box,work,images}=batch(t);
  const actions=[];
  ctx.phone.executeProposal=async(g,proposal,reserve)=>{
    assert.equal(g.id,'tasty');
    assert.equal(proposal.decision,'merge');
    assert.equal(proposal.animated,true);
    assert.equal(proposal.first,proposal.second);
    assert.deepEqual(proposal.box,box);
    reserve();
    assert.ok(readdirSync('observer').includes('pilot-tasty-1.reserved'));
    actions.push(g.id);
    return true;
  };
  const before=await gate();
  const sent=await work(before.proof);
  assert.deepEqual([sent.used,sent.submitted,sent.confirmed,sent.outcome],[1,1,0,'submitted']);
  assert.equal(sent.tutorial.matchedAt,before.view.at);
  assert.equal(sent.tutorial.traceAt,before.view.traceAt);
  assert.equal(sent.tutorial.proposal,'merge');
  assert.ok(sent.tutorial.submittedAt>=sent.tutorial.reservedAt);
  assert.equal(sent.tutorial.checkedAt,undefined);
  assert.equal((await work(before.proof)).outcome,'held');
  assert.equal((await work()).outcome,'waiting');
  const path='observer/pilot-tasty.json';
  const row=JSON.parse(readFileSync(path,'utf8'));
  row.at=new Date(Date.now()-66000).toISOString();
  writeFileSync(path,JSON.stringify(row));
  const samples=Array.from({length:3},()=>[1,1,5,0,34,20,17,40]);
  assert.throws(()=>postResult({stage:'source-clear-target-changed',samples:[[0,0,5,0,2,1,1,0]]}));
  let chosen;
  const result=await work(undefined,{read:async game=>({game,stage:'screen',proof:'d'.repeat(64),
    summary:{kind:'unknown',layouts:[{flags:[]},{flags:[]}]}}),
    postStudy:prior=>postStudy(ctx,prior,{diagnose,onFrame:(frame,at)=>{chosen={frame,at};},
      analyze:()=>confirmed?{stage:'source-clear-target-changed',samples,frame:4}:{stage:'uncertain',samples:[],frame:5}})});
  if(confirmed) {
    assert.equal(chosen.frame,images.at(-2));
    assert.ok(chosen.at<=result.tutorial.checkedAt);
  } else assert.equal(chosen,undefined);
  assert.ok(!Object.hasOwn(result.effect,'frame'));
  assert.equal(result.outcome,confirmed?'changed':'review');
  assert.equal(result.confirmed,Number(confirmed));
  assert.ok(result.tutorial.checkedAt>=sent.tutorial.submittedAt);
  assert.equal(result.tutorial.decidedAt,sent.tutorial.decidedAt);
  assert.deepEqual(actions,['tasty']);
  assert.equal(images.length,24);
  assert.ok(images.every(b=>b.every(n=>!n)));
  assert.doesNotMatch(JSON.stringify(result),/profiles|reference|proof/);
});

test('spatial follow-up can only measure, even on fresh identical pictures',async t=>{
  const {gate,data}=batch(t);
  const previous=await gate({analyze:()=>({...data,stage:'animation',identical:1})});
  assert.equal(previous.proof,undefined);
  const sample=await gate({analyze:()=>({...data,zones:{samples:3,parts:[],regions:Array(6).fill(0),
    bounds:Array(5).fill([0,0,0,0,0]),text:'PRIVATE'}})});
  assert.equal(sample.view.surveyed,true);
  assert.equal(sample.proof,undefined);
  assert.equal(stillStatus().zones.samples,3);
  assert.doesNotMatch(JSON.stringify(stillStatus()),/PRIVATE/);
  assert.equal(await gate(),undefined);
});

test('a calibration request requires previous localized motion and never approves text or ambiguous pixels',async t=>{
  const {gate,data}=batch(t);
  const bound=[91,92,113,145,10250];
  const zones={samples:3,regions:[10250,0,0,0,0,0],parts:[[...bound,46]],bounds:Array(5).fill(bound)};
  const prior=await gate({analyze:()=>({...data,zones,stage:'animation',identical:1})});
  assert.equal(prior.proof,undefined);
  let special;
  const checked=await gate({analyze:(b,python,left,post,pulse)=>{
    special=pulse;return {...data,zones,slots:[1,6,9],identical:1,pulse:[3,10400,46,126,1,0]};
  }});
  assert.equal(special,true);
  assert.equal(checked.view.calibrated,true);
  assert.equal(checked.view.stage,'calibration');
  assert.equal(checked.proof,undefined);
  assert.equal(await gate(),undefined);
});

test('diagnostic crop reads may never issue a candidate, no matter which motion fact is returned',async t=>{
  const {gate,data}=batch(t);
  const bound=[91,92,113,145,10400];
  const zones={samples:3,regions:[10400,0,0,0,0,0],parts:[[...bound,46]],bounds:Array(5).fill(bound)};
  await gate({analyze:()=>({...data,zones,stage:'animation',identical:1})});
  await gate({analyze:()=>({...data,zones,identical:1,stage:'decoration',pulse:[3,10400,46,64,2,0]})});
  const probe={total:1,hits:[[0,6,4,45,30,32,20,20,250]],withheld:Array(18).fill([0,0]),text:'PRIVATE'};
  const result=await gate({analyze:()=>({...data,probe})});
  assert.equal(result.view.probed,true);
  assert.equal(result.proof,undefined);
  assert.equal(stillStatus().probe.total,1);
  assert.doesNotMatch(JSON.stringify(stillStatus()),/PRIVATE/);
  assert.equal(await gate(),undefined);
});

test('a previous crop experiment nominates one fresh batch only and still cannot supply coordinates',async t=>{
  const {gate,data}=batch(t);
  const bound=[91,92,113,145,10400];
  const zones={samples:3,regions:[10400,0,0,0,0,0],parts:[[...bound,46]],bounds:Array(5).fill(bound)};
  await gate({analyze:()=>({...data,zones,stage:'animation',identical:1})});
  await gate({analyze:()=>({...data,zones,identical:1,stage:'decoration',pulse:[3,10400,46,64,2,0]})});
  const probe={total:0,hits:[],withheld:Array(18).fill([0,0])};
  const before=await gate({analyze:()=>({stage:'grid',probe})});
  assert.equal(before.proof,undefined);
  let checked;
  const result=await gate({analyze:(b,p,left,post,pulse,probe,consensus)=>{
    checked=consensus;
    return {...data,zones,pulse:[3,10400,46,64,1,0],stage:'decoration'};
  }});
  assert.equal(checked,true);
  assert.equal(result.view.consensus,true);
  assert.equal(result.proof,undefined);
  assert.equal(await gate(),undefined);
});

import {examineBlock} from '../ops/still-board.mjs';
test('occlusion report is single-use and strips raw OCR',async t=>{
  const {ctx,images,trace}=batch(t);
  const prior={stage:'decoration',consensus:true,game:'tasty',traceAt:trace.at,
    at:new Date().toISOString(),pulse:[4,10000,42,64,1,0]};
  let sample;
  const out=await examineBlock(ctx,{prior,diagnose,analyze:(b,py,left,mode)=>{
    sample=b;
    assert.equal(mode,'explain');
    return {stage:'measured',signals:[[7,6,4,55,6,80,18,10,109]],text:'PRIVATE'};
  }});
  assert.equal(out.occlusion.signals.length,1);
  assert.equal(out.proof,undefined);
  assert.ok([...images,sample].every(b=>b.every(v=>!v)));
  assert.equal(await examineBlock(ctx),undefined);
  assert.doesNotMatch(JSON.stringify(stillStatus()),/PRIVATE/);
});

import {boardSeries} from '../ops/agent.mjs';

test('run successive independent checks within a tick, with no token replay on later ticks',async t=>{
  const {ctx,gate,study,trace}=batch(t);
  const steps=[];
  const series=await boardSeries(ctx,{
    study:async()=>{steps.push('survey');return study;},
    track:async()=>{steps.push('film');return trace;},
    match:(context,o)=>{steps.push('match');return gate(o);}
  });
  assert.deepEqual(steps,['survey','film','match']);
  assert.equal(series.stage,'ready');
  assert.ok(series.still.proof);
  assert.equal(await gate({live:true}),undefined);
  assert.equal(await boardSeries(ctx,{study:()=>{},track:()=>{},match:()=>{}}),undefined);
  const guarded=await boardSeries(ctx,{study:()=>({stage:'guard'}),track:()=>assert.fail(),match:()=>assert.fail()});
  assert.equal(guarded.stage,'guard');
  const lost=await boardSeries(ctx,{study:()=>study,track:()=>({stage:'foreground'}),match:()=>assert.fail()});
  assert.equal(lost.stage,'foreground');
});

test('one fresh geometry sample after a missed edge cannot replay a prior proposal',async t=>{
  const {ctx,study,images}=batch(t);
  let seen=0;
  const measure=()=>traceBoard(ctx,{study,diagnose,analyze:()=>{
    seen++;
    return {stage:'grid',lattice:[0,2,0]};
  }});
  const prior=await measure();
  assert.equal(prior.stage,'grid');
  assert.ok(canTrace(ctx,study,prior));
  assert.ok(!canTrace(ctx,study,{...prior,lattice:[2,2,1]}));
  assert.ok(!canTrace(ctx,study,{...prior,stage:'guard'}));
  assert.ok(!canTrace(ctx,study,prior,Date.now()+21*60000));
  ctx.pilot.games[0].tutorial={proposal:'hold'};
  assert.ok(!canTrace(ctx,study,prior));
  delete ctx.pilot.games[0].tutorial;
  const next=await measure();
  assert.equal(next.resampled,true);
  assert.deepEqual(traceStatus(),next);
  assert.equal(await measure(),undefined);
  assert.equal(seen,2);
  assert.equal(images.length,12);
  assert.ok(images.every(f=>f.every(n=>n===0)));
  assert.throws(()=>cleanTrace({stage:'grid',lattice:[4,0,1]}));
});
test('line counts may vary, but both fits and every coordinate remain mandatory',async t=>{
  const {ctx,study,trace,data,gate}=batch(t);
  const fits=grid=>canMatch(ctx,study,{...trace,grid});
  assert.ok(fits([46,338,894,7,5]));
  for(const g of [[46,338,894,5,6],[46,338,894,7,4],[47,338,894,7,5],[46,338,895,7,5],[46,339,894,7,5]])
    assert.ok(!fits(g));
  const batchResult=await gate({analyze:()=>({...data,grid:[46,338,894,8,5]})});
  assert.ok(batchResult.proof);
});

for(const risk of [false,true])test('resample a stationary edge only once, purchase evidence blocks '+risk,async t=>{
  const {gate,data}=batch(t);
  const b=[91,92,113,145,10400];
  const zones={samples:3,regions:[10400,0,0,0,0,0],parts:[[...b,46]],bounds:Array(5).fill(b)};
  const signals=[[3,11,3,70,103,122,17,20,0],[2,26,2,60,77,113,43,29,69]];
  if(risk)signals.push([1,26,1,1,103,110,17,20,0]);
  const work=()=>gate({live:true,analyze:()=>({...data,zones,identical:1,pulse:[3,10400,46,64,1,0],
    stage:'decoration',occlusion:{stage:'measured',signals}})});
  assert.equal((await work()).proof,undefined);
  const next=await work();
  if(risk)assert.equal(next,undefined);
  else {
    assert.equal(next.view.rechecked,true);
    assert.equal(next.proof,undefined);
    assert.ok(stillStatus().rechecked);
  }
  assert.equal(await work(),undefined);
});

for(const peak of [9,14])test('only a faint pointer silhouette can nominate one independent batch '+peak,async t=>{
  const {gate,data}=batch(t);
  const zones={samples:5,regions:[10579,8490,8490,0,0,0],
    parts:[[91,93,114,144,10579,44],[354,735,115,125,8490,peak]],
    bounds:Array(5).fill([91,93,378,767,19069])};
  const run=()=>gate({live:true,analyze:()=>({...data,clear:5,identical:1,zones,stage:'animation'})});
  assert.equal((await run()).proof,undefined);
  const check=await run();
  if(peak===9) {
    assert.ok(check.view.resolvedEdges);
    assert.equal(check.proof,undefined);
  } else assert.equal(check,undefined);
  assert.equal(await run(),undefined);
});

test('an older static-counter conflict needs a new batch and cannot reopen a closed batch limit',async t=>{
  const {gate,trace,data}=batch(t);
  const b=[91,92,114,145,11014];
  const zones={samples:6,regions:[11014,0,0,0,0,0],parts:[[...b,46]],bounds:Array(5).fill(b)};
  const signals=[[3,11,3,74,103,122,17,20,0],[3,11,3,70,103,122,17,20,0]];
  const raw={...data,at:new Date().toISOString(),traceAt:trace.at,game:'tasty',clear:6,identical:1,
    stage:'decoration',consensus:true,calibrated:true,protectedCounters:1,occlusion:{stage:'measured',signals},
    rechecked:true,resolvedEdges:true,zones,pulse:[6,11152,47,64,1,0]};
  writeFileSync('observer/tutorial-still.json',JSON.stringify(raw),{mode:0o600});
  const run=()=>gate({live:true,analyze:()=>raw});
  const view=await run();
  assert.equal(view.view.batches,4);
  assert.equal(view.proof,undefined);
  assert.equal(await run(),undefined);
  assert.equal(stillStatus().batches,4);
});

for (const code of [0,2,3,5,7,8,'unsafe']) {
  test('a context code cannot create an action without actual protected pixels '+code,async t=>{
    const {gate,data}=batch(t);
    const result=await gate({live:true,analyze:()=>({...data,contextCode:code})});
    assert.ok(!result.proof);
    assert.ok(!JSON.stringify(stillStatus()).includes('unsafe'));
  });
}

test('visibility assessment after a held study neither promotes a gesture nor exposes frames',async t=>{
  const {ctx,gate,images,data}=batch(t);
  let video,still;
  ctx.visibility=input=>{
    video=input.video;still=input.still;
    return {still:'clear',video:'guard',detail:'PRIVATE'};
  };
  const next=await gate({live:true,analyze:()=>({...data,stage:'decoration'})});
  assert.equal(next.proof,undefined);
  assert.equal(next.view.stage,'decoration');
  assert.deepEqual(stillStatus().visibility,{still:'clear',video:'guard'});
  assert.ok(!video.some(Boolean) && !still.some(Boolean) && images.every(x=>!x.some(Boolean)));
  assert.doesNotMatch(JSON.stringify(next.view),/PRIVATE|detail/);
});

for(const risk of [false,true])test('one new aperture check only after repeated clipped static edge evidence '+risk,async t=>{
  const {gate,data,trace}=batch(t);
  const b=[91,92,113,145,10400];
  const zones={samples:3,regions:[10400,0,0,0,0,0],parts:[[...b,46]],bounds:Array(5).fill(b)};
  const signals=[[3,11,3,70,103,122,17,20,0],[3,31,3,96,109,122,11,20,0]];
  const prior={...data,game:'tasty',at:new Date().toISOString(),traceAt:trace.at,
    stage:'decoration',consensus:true,calibrated:true,occlusion:{stage:'measured',signals},
    rechecked:true,batches:2,contextCode:3,zones,pulse:[3,10400,46,64,1,0]};
  if(risk)signals[1][8]=1;
  writeFileSync('observer/tutorial-still.json',JSON.stringify(prior),{mode:0o600});
  const work=()=>gate({live:true,analyze:()=>({...prior,edgeHold:5})});
  const next=await work();
  if(risk)assert.equal(next,undefined);
  else {
    assert.equal(next.view.batches,3);
    assert.equal(next.view.edgeHold,5);
    assert.equal(next.proof,undefined);
  }
  assert.equal(await work(),undefined);
});

for(const mutation of ['none','static','confident','duplicate','missing edge','after decision'])test('moving art needs fresh proof in final batch '+mutation,async t=>{
  const {gate,trace,data,ctx}=batch(t);
  const b=[91,92,113,145,10897];
  const zones={samples:5,regions:[10897,0,0,0,0,0],parts:[[...b,46]],bounds:Array(5).fill(b)};
  const signals=[[1,11,1,0,28,79,9,10,90],[3,6,3,96,109,122,11,20,0],
    [3,31,3,96,109,122,11,20,0],[7,26,4,48,0,109,26,39,365],[7,31,4,59,3,79,35,14,332]];
  if(mutation==='confident')signals[0][3]=50;
  if(mutation==='duplicate')signals.push(signals[0]);
  if(mutation==='static')signals[0][8]=89;
  if(mutation==='missing edge')signals.splice(1,2);
  if(mutation==='after decision')ctx.pilot.games[0].tutorial={proposal:'hold'};
  const prior={...data,game:'tasty',at:new Date().toISOString(),traceAt:trace.at,
    stage:'decoration',consensus:true,calibrated:true,occlusion:{stage:'measured',signals},
    clear:6,rechecked:true,batches:3,contextCode:2,zones,pulse:[5,11151,46,64,1,0]};
  writeFileSync('observer/tutorial-still.json',JSON.stringify(prior),{mode:0o600});
  const run=()=>gate({live:true,analyze:()=>({...prior,edgeHold:7})});
  const next=await run();
  if(mutation==='none') {
    assert.equal(next.view.batches,4);
    assert.equal(next.proof,undefined);
    assert.equal(await run(),undefined);
  } else assert.equal(next,undefined);
});

for(const goal of [18,24,30])test('moving hand keeps every frame in a bounded adaptive batch of '+goal,async t=>{
  const {gate,images}=batch(t);
  let sampled=0,received=0;
  const result=await gate({live:true,sample:()=>++sampled>goal-6,
    analyze:(stream,python,left,post,pulse,probe,consensus,size)=>{
      assert.equal(consensus,true);
      assert.equal(stream.length,64*size+16000);
      received=size;
      return {stage:'animation'};
    }});
  assert.equal(received,goal);
  assert.equal(result.view.frames,goal);
  assert.equal(result.proof,undefined);
  assert.equal(stillStatus().frames,goal);
  assert.equal(images.length,goal);
  assert.ok(images.every(b=>!b.some(Boolean)));
});

test('extra captures retain the last frame guard and the time budget',async t=>{
  const {ctx,gate,images}=batch(t);
  ctx.left=()=>images.length>=21?48000:100000;
  const result=await gate({live:true,sample:()=>false,
    diagnose:()=>images.length===21?{guard:true}:diagnose(),analyze:()=>assert.fail()});
  assert.equal(images.length,21);
  assert.equal(result.view.stage,'guard');
  assert.equal(result.proof,undefined);
  assert.ok(images.every(b=>!b.some(Boolean)));
});

for(const variant of ['fresh','old-size','decided','exhausted','mismatch'])test('only an extended undecoded batch can be recaptured after framing fix '+variant,async t=>{
  const {gate,trace,data,ctx,images}=batch(t);
  const b=[91,92,111,145,10416];
  const zones={samples:4,regions:[10416,0,0,0,0,0],parts:[[...b,44]],bounds:Array(5).fill(b)};
  const prior={...data,at:new Date().toISOString(),traceAt:trace.at,game:'tasty',clear:5,identical:1,frames:25,
    stage:'decoder',consensus:true,calibrated:true,batches:2,zones};
  delete prior.motion;
  if(variant==='old-size')prior.frames=18;
  if(variant==='decided')ctx.pilot.games[0].tutorial={proposal:'hold'};
  if(variant==='exhausted')prior.batches=4;
  if(variant==='mismatch')prior.pair=[5,2,5,3];
  writeFileSync('observer/tutorial-still.json',JSON.stringify(prior),{mode:0o600});
  const current=await gate({live:true,analyze:()=>({stage:'guard'})});
  if(variant==='fresh'){
    assert.equal(current.view.stage,'guard');
    assert.equal(current.view.batches,3);
    assert.equal(current.proof,undefined);
    assert.equal(images.length,18);
  } else assert.equal(current,undefined);
});

for(const variant of ['digits','control','exhausted','active','shifted'])test('an untested dim layer can request fresh proof only for numeric readings '+variant,async t=>{
  const {gate,data,trace}=batch(t);
  const b=[91,92,112,145,10402];
  const zones={samples:5,regions:[10402,0,0,0,0,0],parts:[[...b,46]],bounds:Array(5).fill(b)};
  const signals=[[2,6,2,45,65,110,55,38,534],[3,31,3,96,109,122,11,20,0],[3,31,3,96,109,122,11,20,0]];
  const prior={...data,at:new Date().toISOString(),traceAt:trace.at,game:'tasty',stage:'decoration',
    occlusion:{stage:'measured',signals},clear:6,identical:1,frames:18,consensus:true,edgeHold:2,
    calibrated:true,batches:3,zones,pulse:[5,11058,46,64,1,0]};
  if(variant==='control')signals[0][2]=1;
  if(variant==='active')prior.pulse[5]=1;
  if(variant==='exhausted')prior.batches=4;
  if(variant==='shifted')prior.pair=[4,4,4,5];
  writeFileSync('observer/tutorial-still.json',JSON.stringify(prior),{mode:0o600});
  const next=await gate({live:true,analyze:()=>({stage:'guard'})});
  if(variant==='digits'){
    assert.equal(next.view.batches,4);
    assert.equal(next.view.stage,'guard');
    assert.equal(next.proof,undefined);
    assert.equal(await gate({live:true}),undefined);
  }else assert.equal(next,undefined);
});

test('a disputed label can be compared in context exactly once without changing the receipt or issuing an action',async t=>{
  const {ctx,images,trace}=batch(t);
  const prior={stage:'decoration',consensus:true,game:'tasty',traceAt:trace.at,layerHold:3,contextCode:7,
    batches:4,at:new Date(Date.now()-500).toISOString(),pulse:[6,11143,46,64,1,0],
    occlusion:{stage:'measured',signals:[[3,31,3,96,109,122,11,20,0]]}};
  const out=await examineBlock(ctx,{prior,diagnose,analyze:()=>({stage:'measured',signals:[],
    small:[[4,1,0,3,96]],wide:[],note:'PRIVATE'})});
  assert.equal(out.at,prior.at);
  assert.equal(out.batches,4);
  assert.deepEqual(out.occlusion,prior.occlusion);
  assert.equal(out.proof,undefined);
  assert.equal(await examineBlock(ctx),undefined);
  assert.deepEqual(stillStatus().background.small,[[4,1,0,3,96]]);
  assert.equal(images.length,6);
  assert.ok(images.every(b=>!b.some(Boolean)));
  assert.doesNotMatch(JSON.stringify(stillStatus()),/PRIVATE/);
});

for(const failure of ['none','risk','not-dim','old','action'])test('freshly measure a possible portrait at the board rim '+failure,async t=>{
  const {gate,data,trace,ctx}=batch(t);
  const b=[91,92,113,145,10400];
  const zones={samples:6,regions:[10400,0,0,0,0,0],parts:[[...b,46]],bounds:Array(5).fill(b)};
  const signals=[[3,11,3,70,103,122,17,20,0],[3,31,3,96,109,122,11,20,0]];
  const prior={...data,game:'tasty',at:new Date().toISOString(),traceAt:trace.at,clear:7,
    stage:'decoration',consensus:true,calibrated:true,occlusion:{stage:'measured',signals},
    rechecked:true,batches:2,contextCode:7,layerHold:6,zones,pulse:[6,10400,46,64,1,0],
    signs:[1,0],warnings:[[5,1,0,3,96]]};
  if(failure==='risk')prior.warnings[0][0]=1;
  if(failure==='not-dim')prior.pulse[3]=70;
  if(failure==='old')prior.at=new Date(Date.now()-1300000).toISOString();
  if(failure==='action')ctx.pilot.games[0].tutorial={proposal:'hold'};
  writeFileSync('observer/tutorial-still.json',JSON.stringify(prior),{mode:0o600});
  const next=await gate({live:true,analyze:()=>({...prior,rings:[91,19,167,0],rim:[4,28,49,167]})});
  if(failure==='none'){
    assert.equal(next.view.batches,3);
    assert.deepEqual(next.view.rings,[91,19,167,0]);
    assert.equal(next.proof,undefined);
    assert.equal(await gate({live:true}),undefined);
  } else assert.equal(next,undefined);
});

import {captureDelay} from '../ops/still-board.mjs';

test('sample while the hand is clear across different frame phases and capture latencies',()=>{
  const motion={tracked:44,votes:[[1,20],[1,20]]};
  const scores=[0,0];
  for(const period of [1800,2100,2400])for(let phase=0;phase<period;phase+=235) {
    for(const adaptive of [0,1]) {
      let now=phase;
      const samples=[];
      for(let i=1;i<=18;i++) {
        const delay=[0,59,138,194,33,256,85][i%7];
        const elapsed=775+[-31,0,27,54,-41][i%5];
        const chosen=adaptive?captureDelay(samples,motion,delay,now,85000):delay;
        assert.ok(chosen>=0 && chosen<=900);
        now+=elapsed+chosen;
        samples.push({visible:now%period<530,at:now,ms:elapsed});
      }
      scores[adaptive]+=samples.filter(s=>s.visible).length;
      assert.equal(captureDelay(samples,motion,25,now,51000),25);
      assert.equal(captureDelay(samples,{tracked:0},25,now,88000),25);
    }
  }
  assert.ok(scores[1]>scores[0]*1.2,scores.join('/'));
});
for(const variant of ['partial','payment','submitted','exhausted','timed-out'])
test('insufficient clear frames permit only a fresh bounded study '+variant,async t=>{
  const {gate,data,trace,ctx}=batch(t);
  const b=[91,92,114,145,10912];
  const zones={samples:3,regions:[10912,0,0,0,0,0],parts:[[...b,44]],bounds:Array(5).fill(b)};
  const signals=[[3,31,3,96,109,122,11,20,0],[3,31,3,96,109,122,11,20,0],
    [5,26,4,78,12,26,86,43,3526],[7,6,4,58,12,27,85,42,3410]];
  const old={...data,game:'tasty',at:new Date().toISOString(),traceAt:trace.at,clear:5,frames:30,
    stage:'decoration',consensus:true,calibrated:true,occlusion:{stage:'measured',signals},
    rechecked:true,batches:3,zones,pulse:[3,11164,47,64,1,0]};
  if(variant==='payment')signals.push([1,11,1,46,104,111,16,8,112]);
  if(variant==='submitted')ctx.pilot.games[0].submitted=1;
  if(variant==='exhausted')old.batches=4;
  if(variant==='timed-out')old.at=new Date(Date.now()-1400000).toISOString();
  writeFileSync('observer/tutorial-still.json',JSON.stringify(old),{mode:0o600});
  const next=await gate({live:true,analyze:()=>({stage:'guard'})});
  if(variant==='partial'){
    assert.equal(next.view.stage,'guard');
    assert.equal(next.view.batches,4);
    assert.equal(next.proof,undefined);
    assert.equal(await gate({live:true}),undefined);
  } else assert.equal(next,undefined);
});

for(const variant of ['fresh','payment','sign','wide','submitted','after model','repeated','old'])
test('a moving graphic touching a fixed clipped number permits a fresh measurement only: '+variant,async t=>{
  const {gate,data,trace,ctx}=batch(t);
  const b=[91,94,111,143,9165];
  const zones={samples:5,regions:[9165,0,0,0,0,0],parts:[[...b,44]],bounds:Array(5).fill(b)};
  const signals=[[3,11,3,70,103,122,17,20,0],[3,31,3,43,103,122,17,20,0],
    [3,31,3,96,109,122,11,20,0],[6,26,3,52,77,111,43,31,133],[6,6,3,53,77,111,43,30,132],
    [3,31,3,96,109,122,11,20,0]];
  const old={...data,game:'tasty',at:new Date().toISOString(),traceAt:trace.at,clear:6,frames:18,
    stage:'decoration',consensus:true,calibrated:true,occlusion:{stage:'measured',signals},
    batches:1,zones,pulse:[5,11022,47,64,1,0],contextCode:7,layerHold:3,badgeHold:9,
    warnings:[[5,1,0,3,96],[5,1,1,1,54]],signs:[1,0]};
  if(variant==='payment')signals.push([1,11,1,46,104,111,16,8,112]);
  if(variant==='sign')old.signs[1]=1;
  if(variant==='wide')old.warnings[1][3]=2;
  if(variant==='submitted')ctx.pilot.games[0].submitted=1;
  if(variant==='after model')ctx.pilot.games[0].tutorial={proposal:'hold'};
  if(variant==='repeated')old.batches=2;
  if(variant==='old')old.at=new Date(Date.now()-1400000).toISOString();
  writeFileSync('observer/tutorial-still.json',JSON.stringify(old),{mode:0o600});
  const next=await gate({live:true,analyze:()=>({stage:'decoration',settle:[5,144,25,1]})});
  if(variant==='fresh'){
    assert.equal(next.view.stage,'decoration');
    assert.deepEqual(next.view.settle,[5,144,25,1]);
    assert.equal(next.view.batches,2);
    assert.equal(next.proof,undefined);
    assert.equal(await gate({live:true}),undefined);
  } else assert.equal(next,undefined);
});

for (const variant of ['transient','price','extra','wide','hidden','timing','replay','paid','confirmed','guard','expired','exhausted'])
test('new wide context can nominate a fresh sample once, never authorize it: '+variant,async t=>{
  const {gate,data,trace,ctx}=batch(t);
  const b=[91,92,114,145,10823];
  const zones={samples:6,regions:[10823,0,0,0,0,0],parts:[[...b,45]],bounds:Array(5).fill(b)};
  const signals=[[2,6,2,5,67,113,53,35,337],[3,31,3,96,109,122,11,20,0],[2,6,2,37,0,111,120,37,2140],
    [3,11,3,70,67,97,53,45,830],[7,6,4,45,3,69,35,21,459],[3,31,3,96,109,122,11,20,0]];
  const old={...data,game:'tasty',at:new Date(Date.now()-250).toISOString(),traceAt:trace.at,
    stage:'decoration',consensus:true,calibrated:true,occlusion:{stage:'measured',signals},
    clear:8,rechecked:true,batches:2,contextCode:7,layerHold:3,badgeHold:2,zones,pulse:[6,11126,46,64,1,0],
    signs:[1,0],warnings:[[4,1,1,1,70],[5,1,0,2,96]],
    background:{stage:'measured',at:new Date().toISOString(),small:[[5,1,0,3,96]],wide:[]}};
  if(variant==='price')old.warnings[0][0]=1;
  if(variant==='extra')old.background.small.push([4,1,1,2,87]);
  if(variant==='wide')old.background.wide.push([4,1,1,1,87]);
  if(variant==='hidden')old.occlusion.signals.push([1,11,1,12,99,116,21,20,0]);
  if(variant==='timing')old.background.at=old.at;
  if(variant==='replay')old.replanned=true;
  if(variant==='paid')old.signs=[1,1];
  if(variant==='confirmed')ctx.pilot.games[0].submitted=1;
  if(variant==='guard')old.background.stage='guard';
  if(variant==='expired')old.at=new Date(Date.now()-1300000).toISOString();
  if(variant==='exhausted')old.batches=4;
  writeFileSync('observer/tutorial-still.json',JSON.stringify(old),{mode:0o600});
  const next=await gate({live:true,analyze:()=>({stage:'guard'})});
  if(variant!=='transient')return assert.equal(next,undefined);
  assert.deepEqual([next.view.batches,next.view.replanned,next.view.stage,next.proof],[3,true,'guard',undefined]);
  assert.equal(await gate({live:true}),undefined);
});

import {stalePreflight} from '../ops/pilot.mjs';
test('discard an expired plan and refresh once only, without opening or clicking a game',async t=>{
  const {ctx,gate,work}=batch(t);
  const proposal=await gate();
  let inputs=0;
  ctx.phone.executeProposal=async()=>{inputs++;throw Error('preflight');};
  const r=await work(proposal.proof);
  const lastStudy={...proposal.view,at:r.at,readback:[12,0,54000,255]};
  assert.equal(stalePreflight([r],lastStudy),r);
  for(const fault of [{reframed:true},{used:1},{submitted:1},{proof:'x'},{outcome:'pending'},
    {tutorial:{...r.tutorial,reservedAt:r.at}},{reason:'review'}])
    assert.equal(stalePreflight([{...r,...fault}],lastStudy),undefined);
  for(const fault of [{readback:[1,0]},{readback:[12,1]},{matchedAt:'earlier'},{changes:[[0,0,0,1428,0]]}])
    assert.equal(stalePreflight([r],{...lastStudy,...fault}),undefined);
  assert.equal(stalePreflight([r],lastStudy,Date.parse(r.at)+21*60000),undefined);
  assert.equal(stalePreflight([r,{game:'gossip',at:r.at,outcome:'submitted'}],lastStudy),undefined);
  const fresh=await work(undefined,{lastStudy,read:async game=>({game,stage:'screen',proof:'9'.repeat(64),
    summary:{kind:'unknown',layouts:[{flags:[]},{flags:[]}]}}),
    think:k=>({stage:'decided',action:k==='unknown'?'hold':k,ms:1}),
    record:async game=>({game,at:new Date(Date.now()+1).toISOString(),source:'foreground',
      current:{reading:'no-cue',reason:'unclassified'}})});
  assert.equal(fresh.outcome,'guard');
  assert.equal(fresh.tutorial,undefined);
  assert.ok(fresh.reframed);
  assert.equal(inputs,1);
  assert.equal(fresh.used,0);
});

for(const variant of ['clear','covered','mixed','missing-grid','guard','unchanged','guard-next','changed-focus','busy','deadline']){
  test('pointer-only postcondition gets at most one new passive window / '+variant,async t=>{
    const {ctx,images,data}=batch(t);
    const prior={...data,direction:1};
    const sample=[1,1,5,0,34,20,17,40];
    const covered={stage:'obscured',samples:[],pointerOnly:true};
    let passes=0,waits=0,preview;
    ctx.phone.executeProposal=()=>assert.fail('never send input during verification');
    ctx.phone.checkIdle=async()=>variant!=='busy';
    ctx.phone.visibleGame=async()=>variant==='changed-focus'?'gossip':'tasty';
    ctx.left=()=>variant==='deadline'?48000:80000;
    ctx.wait=async ms=>{if(ms===745){
      waits++;
      assert.ok(images.length===6 && images.every(b=>b.every(n=>!n)));
    }};
    const result=await postStudy(ctx,prior,{diagnose,onFrame:f=>{preview=f;},
      analyze:()=>{
        passes++;
        if(passes===1)return ({
          mixed:{...covered,samples:[sample]},
          'missing-grid':{stage:'obscured',samples:[]},
          guard:{...covered,stage:'guard'},
          unchanged:{...covered,stage:'same-pair',samples:[sample,sample]}
        })[variant]??covered;
        if(variant==='guard-next')return {stage:'guard',samples:[]};
        if(variant==='covered')return covered;
        return {stage:'source-clear-target-changed',samples:[sample,sample],frame:5};
      }});
    const again=['clear','covered','guard-next'].includes(variant);
    assert.equal(passes,again?2:1);
    assert.equal(images.length,6*passes);
    assert.equal(waits,Number(again || ['changed-focus','busy'].includes(variant)));
    assert.equal(result.rechecked,again?true:undefined);
    assert.equal(result.stage,({clear:'source-clear-target-changed',guard:'guard','guard-next':'guard',
      unchanged:'same-pair'})[variant]??'obscured');
    assert.equal(preview,variant==='clear'?images.at(-1):undefined);
    assert.ok(images.every(b=>b.every(n=>!n)));
    assert.ok(!Object.hasOwn(result,'pointerOnly'));
  });
}

test('retain bounded cross-validation counts only for the exact number of matched digests',t=>{
  const {data,trace}=batch(t);
  const path='observer/tutorial-still.json';
  const row={...data,game:'tasty',at:new Date().toISOString(),traceAt:trace.at,
    readback:[2,1,50,1],holdout:[18,2,3,3,4,1,1],distances:[[50,1,1,0,0,0,0,2010,46,2,8000,23,1]],
    changes:[[4500,300,2,0,1],[0,0,0,0,0]],untrusted:'SECRET'};
  const store=patch=>{
    writeFileSync(path,JSON.stringify({...row,...patch}),{mode:0o600});
    return stillStatus();
  };
  const good=store({});
  assert.deepEqual(good.distances,row.distances);
  assert.deepEqual(good.holdout,row.holdout);
  assert.doesNotMatch(JSON.stringify(good),/SECRET/);
  for(const invalid of [{holdout:[17,2,3,3,4,1,1]},{distances:[]},{holdout:[18,2,3,3,4,1,2]},
    {changes:[]},{distances:[[1,1,0,0,0,0,0,4400,250,9,12000,33,'X']]}])
    assert.equal(store(invalid),null);
});

import {sampleMore} from '../ops/still-board.mjs';
test('an earlier miss can request a fresh, longer batch, never carry a match or extend a deadline',async t=>{
  const {ctx,data,images,trace,study,gate}=batch(t);
  const before=ms=>new Date(Date.parse(study.sourceAt)-ms).toISOString();
  const prior={...data,stage:'ready',game:'tasty',at:before(10000),traceAt:before(35000),consensus:true,
    frames:18,isolated:true,readback:[12,0,54000,255],holdout:[18,1,8,0,12,0,0],distances:[],
    changes:Array(12).fill([0,0,3,0,1])};
  const more=p=>sampleMore({...prior,...p},study.sourceAt,trace.at);
  assert.equal(more({}),true);
  for(const variant of [{at:before(7200000)},{at:study.sourceAt},{stage:'guard'},
    {traceAt:trace.at},{holdout:[18,9]},{readback:[1]},{frames:30},{changes:[]},
    {changes:Array(12).fill([0,0,3,1,3])}])assert.equal(more(variant),false);
  writeFileSync('observer/tutorial-still.json',JSON.stringify(prior),{mode:0o600});
  ctx.left=()=>68000;
  assert.equal(await gate({live:true}),undefined);
  assert.equal(images.length,0);
  assert.equal(stillStatus().at,prior.at);
  ctx.left=()=>102000;
  let n;
  const result=await gate({live:true,analyze:(stream,py,left,post,pulse,probe,consensus,size)=>{
    n=size;return {stage:'guard'};
  }});
  assert.deepEqual([n,images.length,result.view.batches,result.proof],[30,30,1,undefined]);
  assert.ok(images.every(b=>b.every(v=>!v)));
});

test('measure the pinned batch through grouped checks only, never fall back after a mismatch',async t=>{
  const {ctx,gate,images}=batch(t);
  ctx.phone.captureStudy=ctx.phone.capture;
  ctx.phone.capture=()=>assert.fail();
  const result=await gate({live:true,analyze:()=>({stage:'guard'})});
  assert.equal(result.proof,undefined);
  assert.equal(result.view.latencies[0],18);
  assert.deepEqual(stillStatus().latencies,result.view.latencies);
  assert.ok(images.every(b=>b.every(v=>!v)));
});
test('a failed grouped measurement cannot take a second unverified path',async t=>{
  const {ctx,gate,images}=batch(t);
  ctx.phone.captureStudy=async()=>{throw Error('focus');};
  const answer=await gate({live:true});
  assert.equal(answer.view.stage,'foreground');
  assert.equal(answer.proof,undefined);
  assert.equal(images.length,0);
});
