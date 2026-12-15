// Read-only shadow evaluation. Only called by the scheduled observer on a
// freshly measured tutorial. No click method, command, arbitrary model URL,
// database reset, screenshot retention or path supplied by a model.
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {assessVisual,maskedForVision} from './hk-advisor.mjs';
import {qualifiedBoard,title} from './board-study.mjs';
import {rememberMotion,rememberGlimpse} from './panel-crop.mjs';
import {version,checkedTrial,decodeProposal,evaluate,referenceFor,maskCategory} from './visual-decision.mjs';

const limit=3;
const rejection=error=>maskCategory(error?.mask)??'worker';
const file='observer/vision-merge.v1';
const fail=ok=>{if(!ok)throw Error('Visual assessment unavailable');};
const iso=s=>typeof s==='string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
const secure=s=>s.uid===process.getuid() && !(s.mode&0o077);
const stages=['samples','mask','obscured','timing','focus','pending','request','complete'];
function clean(row){
  fail(stages.includes(row?.stage) && iso(row.traceAt) && iso(row.at) && row.at>=row.traceAt);
  const base=row.stage==='complete'?{stage:'complete',...checkedTrial(row)}:
    {stage:row.stage,traceAt:row.traceAt,at:row.at};
  if(row.stage==='mask' && maskCategory(row.rejection))base.rejection=row.rejection;
  if(row.sampling!==undefined) {
    const {sweeps,examined,clear}=row.sampling;
    fail([1,2].includes(sweeps) && Number.isSafeInteger(examined) && examined>=0 && examined<=sweeps*15 &&
      Number.isSafeInteger(clear) && clear>=0 && clear<=Math.min(sweeps*3,examined) &&
      (row.stage!=='complete' || clear>=3) && (row.stage!=='obscured' || clear<=2*sweeps));
    base.sampling={sweeps,examined,clear};
  }
  return base;
}
function read() {
  const dir=lstatSync('observer');
  fail(dir.isDirectory() && secure(dir));
  if(!lstatSync(file,{throwIfNoEntry:false}))return [];
  const fd=openSync(file,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try {
    const stat=fstatSync(fd);
    fail(stat.isFile() && secure(stat) && stat.nlink===1 && stat.size<=6000);
    const data=JSON.parse(readFileSync(fd,'utf8'));
    fail(Array.isArray(data) && data.length<=limit && new Set(data.map(x=>x.traceAt)).size===data.length);
    return data.map(clean);
  } finally {closeSync(fd);}
}
function write(rows) {
  const name=file+'.'+randomUUID();
  let created=false;
  try {
    fail(rows.length<=limit);
    const content=JSON.stringify(rows.map(clean));
    writeFileSync(name,content,{flag:'wx',mode:0o600,flush:true});
    created=true;
    renameSync(name,file);
    created=false;
  } finally {if(created)try{unlinkSync(name);}catch{}}
}
export function visualStatus(){
  try {
    const trials=read();
    if(trials.length)return {mode:'shadow',limit,trials};
  } catch {return {mode:'shadow',unavailable:true};}
}

function samples(clip,python) {
  const worker=fileURLToPath(new URL('./vision_frames.py',import.meta.url));
  return execFileSync(python,['-I','-B',worker],{input:clip,cwd:'/',timeout:6500,killSignal:'SIGKILL',
    maxBuffer:18*1024*1024+12,stdio:['pipe','pipe','ignore'],
    env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',
      OMP_THREAD_LIMIT:'1',OPENCV_FFMPEG_THREADS:'1'}});
}
// Use the exact same three PNGs as the remote advisor. This local worker gets
// no source video, reference answers, classification, labels, or larger crops.
export function measureThumbnails(images,python) {
  fail(typeof python==='string' && python.startsWith('/') && images.length===3 &&
    images.every(p=>Buffer.isBuffer(p) && p.length>=57 && p.length<=300000));
  const worker=fileURLToPath(new URL('./thumbnail_motion.py',import.meta.url));
  const input=Buffer.concat(images.flatMap(p=>{
    const head=Buffer.alloc(4);head.writeUInt32BE(p.length);
    return [head,p];
  }));
  try {
    const response=execFileSync(python,['-I','-B',worker],{input,cwd:'/',timeout:3000,killSignal:'SIGKILL',
      maxBuffer:256,stdio:['pipe','pipe','ignore'],encoding:'utf8',
      env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1'}});
    return decodeProposal(response);
  } finally {input.fill(0);}
}
function compareThumbnails(images,python,ref,track) {
  const isolated=images.map(x=>Buffer.from(x));
  try {
    const start=performance.now();
    const decision=track(isolated,python);
    const ms=Math.ceil(performance.now()-start);
    if(!(ms>=0 && ms<=5000))return;
    const result=evaluate(ref,decision);
    if(['invalid','abstained'].includes(result.verdict))return;
    return {method:'glove-v1',ms,...result};
  } catch { /* No fallback prediction, no extra provider calls. */ }
  finally {for(const item of isolated)item.fill(0);}
}
function split(b,frames) {
  fail(Buffer.isBuffer(b) && b.length<=18*1024*1024 && b.toString('ascii',0,4)==='GRF2');
  const sweeps=b.readUInt8(4),seen=new Set(),windows=[];
  let off=5;
  fail([1,2].includes(sweeps));
  for(let j=0;j<sweeps;j++){
    const phases=[];
    let prior=-1;
    for(let k=0;k<3;k++){
      const n=b.readUInt8(off++),choices=[];
      fail(n>=1 && n<=5);
      for(let t=0;t<n;t++){
        const i=b.readUInt16BE(off),size=b.readUInt32BE(off+2);off+=6;
        fail(i>prior && i<frames && !seen.has(i) && size>=24 && size<=6*1024*1024 && off+size<=b.length);
        seen.add(i);
        choices.push({i,frame:b.subarray(off,off+size)});
        off+=size;
      }
      prior=Math.max(...choices.map(x=>x.i));
      phases.push(choices);
    }
    windows.push(phases);
  }
  fail(off===b.length);
  if(sweeps===2){
    const bounds=windows.map(w=>w.flat().map(r=>r.i));
    fail(Math.max(...bounds[0])<Math.min(...bounds[1]) || Math.max(...bounds[1])<Math.min(...bounds[0]));
  }
  return windows;
}

// Test visibility only on the already redacted pixels. Never remove a mask or
// send a location hint to the model. This filter is independent of direction.
export function visiblePair(pixels,{grid,expected}){
  if(!Buffer.isBuffer(pixels) || pixels.length!==432*456*3)return false;
  const [x,y,tenths]=grid,pitch=tenths/10;
  return expected.every(([r,c])=>{
    const cx=Math.round((x+(c-.5)*pitch)*.6);
    const cy=Math.round((y+(r-.5)*pitch-268)*.6);
    const radius=Math.floor(pitch*.20);
    if(cx-radius<0 || cy-radius<0 || cx+radius>=432 || cy+radius>=456)return false;
    let dark=0,total=0;
    for(let j=cy-radius;j<=cy+radius;j++)for(let i=cx-radius;i<=cx+radius;i++){
      const off=(j*432+i)*3;
      if(pixels[off]+pixels[off+1]+pixels[off+2]<=6)dark++;
      total++;
    }
    return dark<total*.12;
  });
}

// A held independent batch already has a native screenshot and a second
// video. Compare the same privacy gates locally after a previous rejection.
// No model call, no budget/key access, no image output, no permission to act.
export function auditVisibility({study,trace,video,still,frames,python,left,active},
  {extract=samples,mask=maskedForVision,status=visualStatus}={}){
  const rows=status()?.trials;
  if(!rows || rows.at(-1)?.stage!=='mask' || rows.at(-1).traceAt!==trace?.at ||
    !active() || left()<30000 || !Buffer.isBuffer(video) || !Buffer.isBuffer(still) ||
    !Number.isSafeInteger(frames) || frames<40 || frames>360)return;
  const ref=referenceFor(study,trace);
  const inspect=frame=>{
    let small,pixels;
    try {
      ({small,pixels}=mask(frame,python,left));
      fail(Buffer.isBuffer(small) && Buffer.isBuffer(pixels));
      return visiblePair(pixels,ref)?'clear':'covered';
    } catch(error){return rejection(error);}
    finally{small?.fill(0);pixels?.fill(0);}
  };
  const result={still:inspect(still),video:'unavailable'};
  if(!['covered','clear'].includes(result.still) || !active() || left()<25000)return result;
  let bytes;
  try {
    bytes=extract(video,python);
    const frame=split(bytes,frames)[0][0][0].frame;
    if(active() && left()>17000)result.video=inspect(frame);
    return result;
  } finally {bytes?.fill(0);}
}

// Store one intent per trace under the existing observer lock. A lost response
// freezes the experiment. The ordinary scene classifier keeps its own receipt.
export async function reviewGesture(ctx,{study,trace,video,capturedAt},
    {extract=samples,mask=maskedForVision,infer=assessVisual,track=measureThumbnails}={}) {
  const {advisor,pilot,device,active,left,phone,python}=ctx;
  const buffers=[];
  let raw,history,ref,stage,sampling;
  const trial=()=>({stage,traceAt:ref.traceAt,at:new Date().toISOString(),...(sampling?{sampling}:{})});
  try {
    const prior=pilot?.games?.find(r=>r.game==='tasty');
    if(!active() || !qualifiedBoard({advisor,pilot,device}) || pilot.mode!=='autonomous' ||
        prior.used!==0 || prior.submitted!==0 || prior.tutorial || !advisor.budget?.canReserve ||
        advisor.budget.reservedMicros!==0 || advisor.last.at!==study?.sourceAt || !Buffer.isBuffer(video) ||
        video.length<4 || video.length>4*1024*1024 || left()<36000)return;
    ref=referenceFor(study,trace);
    const age=Date.now()-Date.parse(ref.traceAt);
    if(age<0 || age>5000)return;
    history=read();
    if(history.length>=limit || history.some(r=>['pending','request'].includes(r.stage) ||
      r.traceAt>=ref.traceAt || r.sourceAt===ref.sourceAt))return;
    stage='focus';
    fail(active() && await phone.foreground(title) && active());
    stage='samples';
    raw=extract(video,python);
    const sweeps=split(raw,ref.frames);
    let accepted,latest;
    sampling={sweeps:0,examined:0,clear:0};
    for(const phases of sweeps) {
      sampling.sweeps++;
      const chosen=[];
      for(const choices of phases) {
        for(const {i,frame} of choices){
          stage='timing';
          fail(active() && left()>17500);
          stage='mask';
          sampling.examined++;
          const {small,pixels}=mask(frame,python,left);
          frame.fill(0);
          if(Buffer.isBuffer(small))buffers.push(small);
          if(Buffer.isBuffer(pixels))buffers.push(pixels);
          fail(Buffer.isBuffer(small) && Buffer.isBuffer(pixels));
          // Only an already scrubbed but unreadable tile allows a different
          // frame. A privacy rejection drops the entire batch immediately.
          if(!visiblePair(pixels,ref)) {
            small.fill(0);pixels.fill(0);
            continue;
          }
          sampling.clear++;
          const candidate={i,small,pixels};
          chosen.push(candidate);
          if(!latest || latest.i<i)latest=candidate;
          break;
        }
      }
      if(chosen.length===3){
        accepted=chosen;
        break;
      }
    }
    raw.fill(0);
    stage='focus';
    fail(active() && await phone.foreground(title) && active());
    if(!accepted){
      stage='obscured';
      const row=trial();
      write([...history,row]);
      stage=null;
      // A single clear, screened still is evidence for the private panel
      // only. It does not demonstrate a direction or qualify for inference.
      if(latest && capturedAt && active())rememberGlimpse(ref,row,latest.pixels,device,capturedAt);
      return;
    }
    const images=accepted.map(p=>p.small);
    stage='samples';
    fail(images.every((a,i)=>images.slice(i+1).every(b=>!a.equals(b))));
    const control=active() && left()>17500?compareThumbnails(images,python,ref,track):undefined;
    stage='focus';
    fail(active() && await phone.foreground(title) && active());
    stage='timing';
    fail(left()>13000 && Date.now()-Date.parse(ref.traceAt)<60000);
    stage='pending';
    write([...history,trial()]);
    stage='request';
    const {decision,ms,feeMicros}=await infer({images,sourceAt:ref.sourceAt,active,left});
    const {grid,...evidence}=ref;
    const r=checkedTrial({schema:version,model:'qwen3-vl-plus',mode:'shadow',
      ...evidence,at:new Date().toISOString(),ms,feeMicros,...evaluate(ref,decision),control});
    write([...history,{stage:'complete',...r,sampling}]);
    stage=null;
    if(active() && capturedAt)rememberMotion(r,accepted.at(-1).pixels,device,capturedAt);
  } catch(error) {
    if(history && ref && stage && stage!=='pending')try {
      write([...history,{...trial(),...(stage==='mask'?{rejection:rejection(error)}:{})}]);
    }catch{}
  } finally {
    raw?.fill(0);
    for(const image of buffers)image.fill(0);
  }
}
