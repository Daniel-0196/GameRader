// Read-only shadow evaluation. Only called by the scheduled observer on a
// freshly measured tutorial. No click method, command, arbitrary model URL,
// database reset, screenshot retention or path supplied by a model.
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {assessVisual,maskedForVision} from './hk-advisor.mjs';
import {qualifiedBoard,title} from './board-study.mjs';
import {rememberMotion} from './panel-crop.mjs';
import {version,checkedTrial,decodeProposal,evaluate,referenceFor} from './visual-decision.mjs';

const limit=3;
const file='observer/vision-merge.v1';
const fail=ok=>{if(!ok)throw Error('Visual assessment unavailable');};
const iso=s=>typeof s==='string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
const secure=s=>s.uid===process.getuid() && !(s.mode&0o077);
const stages=['samples','mask','obscured','timing','focus','pending','request','complete'];
function clean(row){
  fail(stages.includes(row?.stage) && iso(row.traceAt) && iso(row.at) && row.at>=row.traceAt);
  if(row.stage==='complete')return {stage:'complete',...checkedTrial(row)};
  return {stage:row.stage,traceAt:row.traceAt,at:row.at};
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
function split(b) {
  fail(Buffer.isBuffer(b));
  let off=0;
  const rows=[];
  for(let i=0;i<3;i++){
    const size=b.readUInt32BE(off);off+=4;
    fail(size>=24 && size<=6*1024*1024 && off+size<=b.length);
    rows.push(b.subarray(off,off+size));off+=size;
  }
  fail(off===b.length && !rows[0].equals(rows[1]) && !rows[1].equals(rows[2]) && !rows[0].equals(rows[2]));
  return rows;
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

// Store one intent per trace under the existing observer lock. A lost response
// freezes the experiment. The ordinary scene classifier keeps its own receipt.
export async function reviewGesture(ctx,{study,trace,video,capturedAt},
    {extract=samples,mask=maskedForVision,infer=assessVisual,track=measureThumbnails}={}) {
  const {advisor,pilot,device,active,left,phone,python}=ctx;
  const images=[],panels=[];
  let raw,history,ref,stage;
  const trial=()=>({stage,traceAt:ref.traceAt,at:new Date().toISOString()});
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
    const inputs=split(raw);
    for(const frame of inputs){
      stage='timing';
      fail(active() && left()>17500);
      stage='mask';
      const {small,pixels}=mask(frame,python,left);
      frame.fill(0);
      if(Buffer.isBuffer(small))images.push(small);
      if(Buffer.isBuffer(pixels))panels.push(pixels);
      fail(Buffer.isBuffer(small) && Buffer.isBuffer(pixels));
      stage='obscured';
      fail(visiblePair(pixels,ref));
    }
    raw.fill(0);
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
    write([...history,{stage:'complete',...r}]);
    stage=null;
    if(active() && capturedAt)rememberMotion(r,panels.at(-1),device,capturedAt);
  } catch {
    if(history && ref && stage && stage!=='pending')try {write([...history,trial()]);}catch{}
  } finally {
    raw?.fill(0);
    for(const image of [...images,...panels])image.fill(0);
  }
}
