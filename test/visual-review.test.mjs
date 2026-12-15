import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {auditVisibility,visualStatus,reviewGesture} from '../ops/visual-review.mjs';
import {assessVisual,info} from '../ops/hk-advisor.mjs';
import {traceBoard} from '../ops/hand-motion.mjs';
import {privateBoard,panelPhoto} from '../ops/panel-crop.mjs';
import {initBudget,budgetStatus} from '../budget.mjs';

const file='observer/vision-merge.v1';
function frames(sweeps){
  const parts=[Buffer.from('GRF2'),Buffer.from([sweeps.length])];
  for(const phases of sweeps)for(const phase of phases){
    parts.push(Buffer.from([phase.length]));
    for(const value of phase){
      const header=Buffer.alloc(6);header.writeUInt16BE(value);header.writeUInt32BE(64,2);
      parts.push(header,Buffer.alloc(64,value));
    }
  }
  return Buffer.concat(parts);
}
function setup(t){
  const cwd=process.cwd(),dir=mkdtempSync(join(tmpdir(),'gr-visual-'));
  t.after(()=>{process.chdir(cwd);rmSync(dir,{recursive:true,force:true});});
  process.chdir(dir);mkdirSync('observer',{mode:0o700});
  const vault=join(dir,'model');mkdirSync(vault,{mode:0o700});
  const game='tasty',at=new Date(Date.now()-2500).toISOString();
  initBudget(vault);
  const save=(name,value)=>writeFileSync(join(vault,name),value,{mode:0o600});
  save('pilot-hk.key','sk-'+'x'.repeat(32));
  save('last-layout.json',JSON.stringify({at,game,scene:'board'}));
  save('last-review.json',JSON.stringify({at,game,stage:'success'}));
  const cell=[3,4,3,5],video=Buffer.from([0,0,0,1,9]);
  const study={game,sourceAt:at,at:new Date(Date.now()-1600).toISOString(),stage:'measured',
    detail:{grid:[42,340,900,6,6],pairs:[[...cell,93,6,9,2]],tokens:Array(3).fill({tags:['merge','pair']}),bubble:[80,960,460,90]}};
  const trace={game,stage:'tracked',studyAt:study.at,at:new Date(Date.now()-600).toISOString(),candidates:1,
    grid:study.detail.grid,pair:cell,motion:{frames:63,tracked:39,clear:10,outside:2,span:[355,444],
      votes:[[1,10,356,444],[1,15,355,441]],direction:1}};
  const pilot={mode:'autonomous',enabled:true,updated:at,games:[{game,at,decision:'hold',reason:'unknown',
    fact:'unknown',outcome:'guard',used:0,submitted:0}]};
  const shots=[];
  const ctx={pilot,device:{apps:[{game,version:'70.0.0',playInstalled:true}]},advisor:info(vault),active:()=>true,
    left:()=>81000,wait:async()=>{},phone:{foreground:async g=>g.id===game,visibleGame:async()=>game,checkIdle:async()=>true,
      launchState:async()=>'target',tutorialMotion:async()=>Buffer.from(video),capture:async()=>{
        const b=Buffer.alloc(44,2);b.writeUInt32BE(720,16);b.writeUInt32BE(1280,20);shots.push(b);return b;
      }}};
  const raw=frames([[[5],[6],[7]]]);
  const previews=[],calls=[];
  const opts={extract:clip=>{assert.deepEqual(clip,video);return raw;},mask:f=>{
    const small=Buffer.alloc(40,f[0]+10),pixels=Buffer.alloc(432*456*3,68);
    previews.push(small,pixels);return {small,pixels};
  },infer:job=>assessVisual(job,{vault,request:async input=>{
    calls.push({fields:Object.keys(input).sort(),rawCleared:raw.every(x=>x===0),images:input.images.map(f=>f[0]),
      reserved:budgetStatus(vault).reservedMicros,stage:visualStatus().trials[0].stage});
    return {decision:{action:'drag',from:[496,441],to:[621,441]},
      usage:{prompt_tokens:600,completion_tokens:40,total_tokens:640},text:'PRIVATE'};
  }})};
  return {ctx,job:{study,trace,video},opts,previews,calls,raw,vault,shots};
}
test('bound, blinded, paid single forecast on a fresh trace, no device method or model text recorded',async t=>{
  const {ctx,job,opts,calls,raw,vault,previews}=setup(t);
  const prev=JSON.stringify(ctx.pilot);
  assert.equal(visualStatus(),undefined);
  await reviewGesture(ctx,job,opts);
  assert.deepEqual(calls,[{fields:['images','key'],images:[15,16,17],rawCleared:true,reserved:100000,stage:'pending'}]);
  assert.equal(visualStatus().trials[0].verdict,'matched');
  assert.deepEqual(visualStatus().trials[0].predicted,[[3,4],[3,5]]);
  assert.equal(JSON.stringify(ctx.pilot),prev);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.doesNotMatch(readFileSync(file,'utf8'),/PRIVATE|sk-|base64|\[496,441\]|\[621,441\]|image|grid|proof/);
  assert.ok([raw,...previews].every(b=>b.every(v=>v===0)));
  assert.equal(info(vault).last.at,job.study.sourceAt);
  assert.equal(budgetStatus(vault).spentMicros,10000);
  await reviewGesture(ctx,job,opts);
  assert.equal(calls.length,1);
  assert.equal(budgetStatus(vault).requests,1);
  chmodSync(file,0o644);
  assert.equal(visualStatus().unavailable,true);
  await reviewGesture(ctx,job,opts);
  assert.equal(calls.length,1);
});
test('original H264 and screen buffers are cleared even when a shadow forecast throws',async t=>{
  const {ctx,job,shots}=setup(t);
  let clip;
  ctx.reviewMotion=async r=>{clip=r.video;throw Error('PRIVATE');};
  const row=await traceBoard(ctx,{analyze:()=>job.trace,study:job.study,
    diagnose:()=>({reading:'no-cue',tags:['unknown']})});
  assert.equal(row.stage,'tracked');
  assert.equal(clip.length,job.video.length);
  assert.ok([clip,...shots].every(b=>!b.some(Boolean)));
  assert.deepEqual(readdirSync('observer'),['tutorial-trace.json']);
});
test('stop before provider if any frame cannot be masked, observation or timing is uncertain',async t=>{
  const {ctx,job,opts,raw,previews,calls,vault}=setup(t);
  for(const bad of [{active:()=>false},{left:()=>34000},{pilot:{...ctx.pilot,mode:'preview'}},
    {device:{apps:[]}},{advisor:{...ctx.advisor,budget:{canReserve:false}}}])
    await reviewGesture({...ctx,...bad},job,opts);
  await reviewGesture(ctx,{...job,trace:{...job.trace,studyAt:job.study.sourceAt}},opts);
  assert.equal(visualStatus(),undefined);
  await reviewGesture(ctx,job,{...opts,mask:f=>{if(f[0]===6)throw Error('PRIVATE');return opts.mask(f);}});
  assert.equal(visualStatus().trials[0].stage,'mask');
  assert.equal(calls.length,0);
  assert.equal(budgetStatus(vault).requests,0);
  assert.ok([raw,...previews].every(b=>!b.some(Boolean)));
});
test('one failed request leaves its hold and never replays the trial',async t=>{
  const {ctx,job,opts,vault}=setup(t);
  let calls=0;
  opts.infer=j=>assessVisual(j,{vault,request:async()=>{calls++;throw Error('PRIVATE');}});
  await reviewGesture(ctx,job,opts);
  await reviewGesture(ctx,job,opts);
  assert.equal(visualStatus().trials[0].stage,'request');
  assert.equal(budgetStatus(vault).reservedMicros,100000);
  assert.equal(calls,1);
  assert.doesNotMatch(JSON.stringify(visualStatus()),/PRIVATE|sk-|image/);
});
test('the three-trace cap and a changed foreground prevent another call',async t=>{
  const {ctx,job,opts,calls,vault}=setup(t);
  let n=0;
  ctx.phone.foreground=async()=>++n===1;
  await reviewGesture(ctx,job,opts);
  assert.equal(visualStatus().trials[0].stage,'focus');
  const data=[1,2,3].map(i=>{const at=new Date(Date.now()-i*60000).toISOString();return {at,traceAt:at,stage:'samples'};});
  writeFileSync(file,JSON.stringify(data));
  await reviewGesture(ctx,job,opts);
  assert.equal(n,2);
  assert.equal(calls.length,0);
  assert.equal(budgetStatus(vault).requests,0);
});

test('a clean motion still is kept only for the exact capture and independently linked evaluation',async t=>{
  const {ctx,job,opts,previews}=setup(t);
  const capturedAt=new Date(Date.now()-900).toISOString();
  await reviewGesture(ctx,{...job,capturedAt},opts);
  const data={...ctx,boardStudy:job.study,handTrace:job.trace,visualReview:visualStatus()};
  const photo=privateBoard(data);
  assert.equal(photo.source,'motion');
  assert.equal(photo.capturedAt,capturedAt);
  assert.equal(photo.at,job.trace.at);
  assert.equal(panelPhoto({...data,privateBoard:photo},'tasty').at,capturedAt);
  assert.ok(previews.every(b=>!b.some(Boolean)));
  for(const bad of [{visualReview:null},{handTrace:{...job.trace,at:job.study.at}},{advisor:null},
      {pilot:{...ctx.pilot,enabled:false}},{device:{apps:[]}}]){
    assert.equal(privateBoard({...data,...bad}),undefined);
    assert.equal(panelPhoto({...data,...bad,privateBoard:photo},'tasty'),null);
  }
});
test('redacted objects cannot be evaluated or charged, keep both image sizes private',async t=>{
  const {ctx,job,opts,previews,calls,vault}=setup(t);
  const mask=f=>{
    const view=opts.mask(f);
    if(f[0]===6)view.pixels.fill(0,3*432*144,3*432*220);
    return view;
  };
  await reviewGesture(ctx,job,{...opts,mask});
  assert.equal(visualStatus().trials[0].stage,'obscured');
  assert.equal(calls.length,0);
  assert.equal(budgetStatus(vault).requests,0);
  assert.ok(previews.every(b=>!b.some(Boolean)));
  assert.deepEqual(readdirSync('observer'),['vision-merge.v1']);
});

test('paired tracker sees only the three identical thumbnails and cannot affect the advisor or send an input',async t=>{
  const {ctx,job,opts,calls,vault}=setup(t);
  let copied;
  await reviewGesture(ctx,job,{...opts,track:(...args)=>{
    assert.equal(args.length,2);
    const [frames]=args;
    copied=frames;
    assert.deepEqual(frames.map(p=>p[0]),[15,16,17]);
    frames[1].fill(59);
    return {action:'drag',from:[621,441],to:[496,441]};
  }});
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].images,[15,16,17]);
  assert.equal(budgetStatus(vault).requests,1);
  assert.ok(copied.every(b=>b.every(n=>!n)));
  const row=visualStatus().trials[0];
  assert.equal(row.verdict,'matched');
  assert.equal(row.control.method,'glove-v1');
  assert.equal(row.control.verdict,'reversed');
  assert.deepEqual(row.control.predicted,[[3,5],[3,4]]);
  assert.ok(row.control.ms>=0);
  assert.doesNotMatch(readFileSync(file,'utf8'),/PRIVATE|base64|\[496,441\]|\[621,441\]|image|grid|proof/);
});
test('unavailable tracker cannot manufacture a pair or drop a visual result',async t=>{
  const {ctx,job,opts,calls}=setup(t);
  await reviewGesture(ctx,job,{...opts,track:()=>{throw Error('PRIVATE');}});
  const row=visualStatus().trials[0];
  assert.equal(row.verdict,'matched');
  assert.equal(row.control,undefined);
  assert.equal(calls.length,1);
});

function blockedByMask(mask,blocked){
  return f=>{
    const out=mask(f);
    if(blocked.includes(f[0]))out.pixels.fill(0,3*432*144,3*432*220);
    return out;
  };
}
test('a clean nearby frame can replace a tile covered by OCR but keeps the same sweep and one reservation',async t=>{
  const {ctx,job,opts,calls,vault,previews}=setup(t);
  const input=frames([[[4,5],[6,7],[8,9]]]);
  await reviewGesture(ctx,job,{...opts,extract:()=>input,mask:blockedByMask(opts.mask,[4,6,8])});
  assert.deepEqual(calls.map(r=>r.images),[[15,17,19]]);
  assert.equal(budgetStatus(vault).requests,1);
  assert.deepEqual(visualStatus().trials[0].sampling,{sweeps:1,examined:6,clear:3});
  assert.ok([input,...previews].every(b=>!b.some(Boolean)));
});
test('never join clear phases from separate sweeps, keep only a checked still and no model charge',async t=>{
  const {ctx,job,opts,calls,vault,previews}=setup(t);
  const input=frames([[[20],[22],[24]],[[4],[6],[8]]]);
  const capturedAt=new Date(Date.now()-900).toISOString();
  await reviewGesture(ctx,{...job,capturedAt},{...opts,extract:()=>input,mask:blockedByMask(opts.mask,[4,24])});
  const v=visualStatus();
  assert.deepEqual(v.trials[0].sampling,{sweeps:2,examined:6,clear:4});
  assert.equal(v.trials[0].stage,'obscured');
  assert.equal(budgetStatus(vault).requests,0);
  assert.equal(calls.length,0);
  const context={...ctx,boardStudy:job.study,handTrace:job.trace,visualReview:v};
  const photo=privateBoard(context);
  assert.equal(photo.source,'glimpse');
  assert.equal(photo.at,job.trace.at);
  assert.equal(panelPhoto({...context,privateBoard:photo},'tasty').at,capturedAt);
  assert.equal(panelPhoto({...context,privateBoard:{...photo,source:'motion'}},'tasty'),null);
  for(const patch of [{stage:'mask'},{sampling:{sweeps:2,clear:0,examined:16}},{sampling:undefined},
      {stage:'complete'},{traceAt:job.study.at}]) {
    const visualReview={...v,trials:[{...v.trials[0],...patch}]};
    assert.equal(privateBoard({...context,visualReview}),undefined);
    assert.equal(panelPhoto({...context,visualReview,privateBoard:photo},'tasty'),null);
  }
  assert.ok([input,...previews].every(b=>!b.some(Boolean)));
});
test('a fresh second complete sweep earns a single call even if the earlier one was obstructed',async t=>{
  const {ctx,job,opts,calls}=setup(t);
  const input=frames([[[2],[3],[4]],[[20],[22],[24]]]);
  await reviewGesture(ctx,job,{...opts,extract:()=>input,mask:blockedByMask(opts.mask,[3])});
  assert.deepEqual(calls.map(r=>r.images),[[30,32,34]]);
  assert.deepEqual(visualStatus().trials[0].sampling,{sweeps:2,examined:6,clear:5});
});
test('a privacy failure stops all fallback, even after two visible images',async t=>{
  const {ctx,job,opts,calls,previews}=setup(t);
  const input=frames([[[2],[3],[4,5]],[[20],[22],[24]]]);
  const capturedAt=new Date(Date.now()-900).toISOString();
  const touched=[];
  await reviewGesture(ctx,{...job,capturedAt},{...opts,extract:()=>input,mask:f=>{
    touched.push(f[0]);if(f[0]===4)throw Error('PRIVATE');return opts.mask(f);
  }});
  assert.deepEqual(touched,[2,3,4]);
  assert.equal(visualStatus().trials[0].stage,'mask');
  assert.deepEqual(readdirSync('observer'),['vision-merge.v1']);
  assert.equal(calls.length,0);
  assert.ok([input,...previews].every(b=>!b.some(Boolean)));
});
for(const [kind,data] of Object.entries({
  duplicate:[[[2],[3],[3]]],mixed:[[[5],[6],[10]],[[7],[9],[12]]],
  outside:[[[1],[2],[99]]],wrongOrder:[[[4,7],[5],[8]]],missing:[[[4],[],[8]]]
})){
  test('malformed or misordered stream dropped before masking '+kind,async t=>{
    const {ctx,job,opts,calls,previews}=setup(t);
    const input=frames(data);
    await reviewGesture(ctx,job,{...opts,extract:()=>input});
    assert.equal(visualStatus().trials[0].stage,'samples');
    assert.equal(previews.length+calls.length,0);
    assert.ok(!input.some(Boolean));
  });
}

test('audit a held video against a native frame without a provider, storage or raw output',t=>{
  const {ctx,job,opts,raw,previews,calls,vault}=setup(t);
  const input={...job,active:ctx.active,left:ctx.left,frames:63,still:Buffer.alloc(64,20)};
  const status=()=>({trials:[{stage:'mask',traceAt:job.trace.at}]});
  let n=0;
  const mask=f=>{n++;if(f[0]===5)throw Object.assign(Error('PRIVATE'),{mask:'density'});return opts.mask(f);};
  assert.equal(auditVisibility(input,{...opts,mask}),undefined);
  assert.equal(auditVisibility({...input,active:()=>false},{...opts,status,mask}),undefined);
  assert.equal(auditVisibility({...input,trace:{...job.trace,at:job.study.at}},{...opts,status,mask}),undefined);
  assert.equal(n,0);
  assert.deepEqual(auditVisibility(input,{...opts,status,mask}),{still:'clear',video:'density'});
  assert.equal(n,2);
  assert.equal(calls.length,0);
  assert.equal(budgetStatus(vault).requests,0);
  assert.deepEqual(readdirSync('observer'),[]);
  assert.ok([raw,...previews].every(b=>!b.some(Boolean)));
});
test('audit stops at blocked native frame and sanitizes unknown diagnostics',t=>{
  const {ctx,job,opts,raw}=setup(t);
  const input={...job,active:ctx.active,left:ctx.left,frames:63,still:Buffer.alloc(64,20)};
  const status=()=>({trials:[{stage:'mask',traceAt:job.trace.at}]});
  for(const mask of ['spend','PRIVATE']){
    const result=auditVisibility(input,{...opts,status,mask:()=>{throw {mask};}});
    assert.deepEqual(result,{still:mask==='spend'?'spend':'worker',video:'unavailable'});
    assert.ok(raw.some(Boolean));
  }
});

import {previewTeaching} from '../ops/agent.mjs';
test('private previews use fresh unmasked cells in scrubbed captures, independently of paid forecasts',t=>{
  const {ctx,job,opts,calls,previews}=setup(t);
  const {study,trace}=job;
  trace.steady=[2];
  const images=Array.from({length:6},(_,i)=>({at:new Date(Date.parse(study.at)+100*i).toISOString(),image:Buffer.from([i])}));
  let count=0;
  const mask=b=>{
    const result=opts.mask(b);
    if(!count++)result.pixels.fill(0);
    return result;
  };
  assert.equal(previewTeaching(ctx,study,trace,images,mask),true);
  const data={...ctx,boardStudy:study,handTrace:trace};
  const shot=privateBoard(data);
  assert.equal(shot.source,'hand');
  assert.equal(shot.capturedAt,images[5].at);
  assert.equal(count,2);
  assert.ok(previews.every(b=>!b.some(Boolean)));
  assert.equal(calls.length,0);
  assert.equal(privateBoard({...data,handTrace:{...trace,at:study.at}}),undefined);
  count=0;
  previewTeaching(ctx,study,trace,images,()=>{count++;throw Object.assign(Error(),{mask:'guard'});});
  assert.equal(count,1);
  previewTeaching({...ctx,left:()=>61000},study,trace,images,()=>{count++;});
  assert.equal(count,1);
});

import {rememberBatch} from '../ops/panel-crop.mjs';
test('private batch image uses the same grid and remains linked after readback',t=>{
  const {ctx,job,opts,calls,previews}=setup(t);
  const {study,trace}=job;
  const view={...trace,traceAt:trace.at,at:new Date().toISOString(),stage:'ready'};
  view.matchedAt=view.at;
  const images=Array.from({length:18},(_,i)=>({at:new Date(Date.parse(trace.at)+i*10).toISOString(),image:Buffer.from([i])}));
  const batch={view,uncovered:[3,7,15]};
  assert.equal(previewTeaching(ctx,study,trace,images,opts.mask,rememberBatch,batch),true);
  const data={...ctx,boardStudy:study,handTrace:trace,stillBoard:view};
  const shot=privateBoard(data);
  assert.equal(shot.source,'batch');
  assert.equal(shot.capturedAt,images[15].at);
  view.at=new Date(Date.parse(view.at)+5000).toISOString();
  assert.equal(privateBoard(data).at,view.matchedAt);
  assert.equal(calls.length,0);
  assert.ok(previews.every(b=>!b.some(Boolean)));
  view.pair=[3,1,3,2];
  assert.equal(privateBoard(data),undefined);
  assert.throws(()=>rememberBatch(study,trace,view,Buffer.alloc(432*456*3,60),ctx.device,images[15].at));
});

test('reject an obscured centre even if both items remain visible and try a verified still next',t=>{
  const {ctx,job,opts,calls,previews}=setup(t);
  const {study,trace}=job;
  const view={...trace,traceAt:trace.at,at:new Date().toISOString(),stage:'ready'};
  view.matchedAt=view.at;
  const images=Array.from({length:18},(_,i)=>({at:new Date(Date.parse(trace.at)+i*10).toISOString(),image:Buffer.from([i])}));
  const seen=[];
  const mask=b=>{
    seen.push(b[0]);
    const ready=opts.mask(b);
    if(seen.length===1)ready.pixels.fill(0,210*432*3);
    return ready;
  };
  const batch={view,uncovered:[2,15,16],verified:[2,4,12]};
  assert.equal(previewTeaching(ctx,study,trace,images,mask,rememberBatch,batch),true);
  const shot=privateBoard({...ctx,boardStudy:study,handTrace:trace,stillBoard:view});
  assert.deepEqual(seen,[12,4]);
  assert.equal(shot.capturedAt,images[4].at);
  assert.equal(calls.length,0);
  assert.ok(previews.every(b=>!b.some(Boolean)));
});
