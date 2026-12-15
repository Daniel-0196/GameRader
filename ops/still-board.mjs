// Reconcile a new, independent batch with the earlier board and hand studies.
// No raw pixels, OCR text, device data, image hashes or private features in status.
import {constants,lstatSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {qualifiedBoard,studyStatus,title,table,numbers} from './board-study.mjs';
import {visibilityResult} from './visual-decision.mjs';
import {cleanTrace,traceStatus} from './hand-motion.mjs';
import {localDiagnosis} from '../prompts.mjs';
import {localized,lockFrames,clearLock,likelyClear,phaseDelay} from './pulse-lock.mjs';

const file='observer/tutorial-still.json';
const issued=new WeakMap();
const cleanup=new WeakMap();
// JSON from disk or an older invocation cannot be a gesture proposal.
function issue(proof) {
  if (!proof)return;
  const token=Object.freeze({});
  issued.set(token,proof);
  if(proof.lock)cleanup.set(token,proof.lock);
  return token;
}
export function takeProof(token) {
  const value=issued.get(token);
  issued.delete(token);
  if (value && Date.now()>=value.at && Date.now()-value.at<10_000)return value;
}
const stages=['guard','grid','prompt','prompt-changed','pair','video','decoder','motion','encoding',
  'tracked','animation','unavailable','foreground','timeout','inspect','ready','conflict','outside','mismatch','decoration','calibration'];
const need=value=>{if(!value)throw Error('No matching tutorial frames');};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const hash=buf=>createHash('sha256').update(buf).digest('hex');
const count=18,maximum=30;
const pixels=720*1280;
const profile=[255,255,...Array(13).fill(100)];

function clean(data) {
  need(stages.includes(data.stage));
  const out={stage:data.stage};
  if(data.surveyed===true)out.surveyed=true;
  if(data.calibrated===true)out.calibrated=true;
  if(data.probed===true)out.probed=true;
  if(data.consensus===true)out.consensus=true;
  if(data.rechecked===true)out.rechecked=true;
  if(data.resolvedEdges===true)out.resolvedEdges=true;
  if(data.faint===true)out.faint=true;
  if(data.replanned===true)out.replanned=true;
  if(data.batches!==undefined)out.batches=numbers([data.batches],[4])[0];
  if(data.protectedCounters!==undefined)out.protectedCounters=numbers([data.protectedCounters],[12])[0];
  if(data.isolated===true)out.isolated=true;
  if(data.layerHold!==undefined)out.layerHold=numbers([data.layerHold],[8])[0];
  if(data.badgeHold!==undefined && out.layerHold===3)
    out.badgeHold=numbers([data.badgeHold],[11])[0];
  if(data.rings)out.rings=numbers(data.rings,[96,24,255,1]);
  if(data.settle) {
    out.settle=numbers(data.settle,[30,25500,25500,1]);
    const [n,base,observed,moved]=out.settle;
    need(n>=3 && observed<=base && (moved?observed<base:observed===base));
  }
  if(data.rim)out.rim=numbers(data.rim,[1280,720,pixels,255]);
  if(data.edgeHold!==undefined)out.edgeHold=numbers([data.edgeHold],[8])[0];
  if(data.blockedRead && [3,7].includes(out.edgeHold) && out.stage==='decoration')
    out.blockedRead=numbers(data.blockedRead,[31,4,100,120,150,120,150,18000,6]);
  if(data.spotlight!==undefined)out.spotlight=numbers(data.spotlight,[6,7,6,7,96,72]);
  if(data.contextCode!==undefined)out.contextCode=numbers([data.contextCode],[7])[0];
  if(data.visibility && data.stage==='decoration')out.visibility=visibilityResult(data.visibility);
  if(data.occlusion)out.occlusion=occlusion(data.occlusion);
  if(data.warnings && data.stage==='decoration')out.warnings=warningTable(data.warnings);
  if(data.signs && data.stage==='decoration')out.signs=numbers(data.signs,[1,1]);
  if(data.background && data.stage==='decoration'){
    const {at,stage,small,wide}=data.background;
    need(['guard','measured','unavailable'].includes(stage) && new Date(at).toISOString()===at);
    out.background={at,stage,small:warningTable(small),wide:warningTable(wide)};
  }
  if(data.probe) {
    const {total,hits,withheld}=data.probe;
    need(Number.isSafeInteger(total) && total>=0 && total<=999 && hits?.length===Math.min(total,12) &&
      withheld?.length===count);
    out.probe={total,hits:table(hits,[17,31,4,100,120,150,120,150,18000],12),
      withheld:table(withheld,[54000,255],count)};
  }
  if(data.frames!==undefined){
    need(Number.isSafeInteger(data.frames) && data.frames>=count && data.frames<=maximum);
    out.frames=data.frames;
  }
  const size=out.frames??count;
  if(data.pulse)out.pulse=numbers(data.pulse,[size,18000,255,255,2,2]);
  if(data.latencies){
    out.latencies=numbers(data.latencies,[30,108000,108000,108000,108000]);
    const [n,min,median,max,total]=out.latencies;
    need(n===out.frames && min<=median && median<=max && n*min<=total && total<=n*max);
  }
  if(data.readback)out.readback=numbers(data.readback,[12,12,54000,255]);
  if(data.audit)out.audit=numbers(data.audit,[12,12,12,12,12]);
  if(data.holdout || data.distances) {
    out.holdout=numbers(data.holdout,Array(7).fill(size));
    out.distances=table(data.distances,[54000,255,54000,54000,54000,54000,54000,18000,18000,18000,4590000,255,size],12);
    need(out.holdout[0]===size && out.readback?.[1]===out.distances.length &&
        out.holdout[6]<=out.holdout[5] && out.holdout[5]<=Math.min(out.holdout[2],out.holdout[3],out.holdout[4]) &&
        out.distances.every(([n,max,flat,locked,isolated,edge,bright,changed,big,strong])=>
          flat<=n && locked<=flat && isolated+edge<=n && bright<=n && (n>0)===(max>0) &&
          changed>=big && big>=strong));
  }
  if(data.margin) {
    out.margin=table(data.margin,[18000,18000,18000,54000,255,size],12);
    const edge=data.changes?.filter(c=>!c[0] && !c[1] && c[2] && !c[3]);
    need(edge?.length===out.margin.length && out.margin.every(
      ([p,r,o,n,b],i)=>p+r+o===edge[i][2] && n>=p+r+o && b>=edge[i][4]));
  }
  if(data.changes) {
    out.changes=table(data.changes,[pixels,pixels,18000,pixels,255],12);
    need(out.readback?.[0]===out.changes.length && out.changes.every(
      ([a,b,c,d,e])=>a+b+c+d<=pixels && (c>0)===(e>0)));
  }
  if(data.motion)out.motion=cleanTrace({stage:'motion',motion:data.motion}).motion;
  if(data.grid) {
    out.grid=numbers(data.grid,[85,410,990,8,6]);
    out.pair=numbers(data.pair,[6,7,6,7]);
    out.rect=numbers(data.rect,[720,1220,690,265]);
    [out.clear,out.identical,out.drift]=numbers([data.clear,data.identical,data.drift],[size,size,pixels]);
    need(out.clear>=out.identical);
    if(data.score)out.score=table(data.score,[100,255,100],size);
    if(data.zones) {
      const {samples,regions,bounds,parts}=data.zones;
      need(Number.isSafeInteger(samples) && samples>=2 && samples<=out.clear && bounds?.length===5);
      const maxima=[720,1280,720,1280,pixels];
      out.zones={samples,regions:numbers(regions,Array(6).fill(pixels)),
        bounds:table(bounds,maxima,5),parts:table(parts,[...maxima,255])};
    }
    if(data.near)out.near=numbers(data.near,[pixels,pixels,pixels,pixels,pixels,255]);
  }
  return out;
}
export function stillStatus() {
  try {
    const s=lstatSync(file);
    need(s.isFile() && s.size<=4096 && s.nlink===1 && !(s.mode&0o077) && s.uid===process.getuid());
    const raw=JSON.parse(readFileSync(file,{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW}));
    const {at,traceAt,game}=raw;
    need(game===title.id && new Date(at).toISOString()===at && new Date(traceAt).toISOString()===traceAt);
    if(raw.matchedAt!==undefined)need(new Date(raw.matchedAt).toISOString()===raw.matchedAt &&
      raw.matchedAt>=traceAt && raw.matchedAt<=at && raw.stage==='ready');
    return {at,traceAt,game,...clean(raw),...(raw.matchedAt?{matchedAt:raw.matchedAt}:{})};
  }catch{return null;}
}
function save(traceAt,data,at=new Date().toISOString()) {
  const view={game:title.id,at,traceAt,...clean(data)};
  if(data.stage==='ready')view.matchedAt=data.matchedAt??view.at;
  const tmp=file+'.'+randomUUID();
  writeFileSync(tmp,JSON.stringify(view),{mode:0o600,flag:'wx',flush:true});
  renameSync(tmp,file);
  return view;
}

// The last two counters record support, not spatial coordinates. Demand
// the original geometry exactly and validate both sets of votes separately.
function sameLattice(a,b) {
  return [a,b].every(g=>Array.isArray(g) && g.length===5 && g.every(Number.isSafeInteger) &&
    g[3]>=6 && g[3]<=8 && g[4]>=5 && g[4]<=6) && a.slice(0,3).every((v,i)=>b[i]===v);
}
function centre(grid,row,col) {
  const [x,y,step]=grid;
  const round=n=>Math.floor(n+.5);
  return [round(x+(col-.5)*step/10),round(y+(row-.5)*step/10)];
}
export function directed(grid,pair,motion) {
  const [r,c,s,d]=pair||[];
  if (grid?.length!==5 || !(grid[0]>=12 && grid[0]<=85 && grid[1]>=300 && grid[1]<=410 &&
      grid[2]>=800 && grid[2]<=990 && grid[3]>=6 && grid[4]>=5) || r!==s || r<1 || r>6 ||
      c<1 || d>7 || c+1!==d || ![-1,1].includes(motion?.direction))return;
  const a=centre(grid,r,c),b=centre(grid,s,d);
  if (!(motion.frames>=40 && motion.tracked>=10 && motion.clear>=5 && motion.outside<=45 &&
      motion.tracked+motion.clear<=motion.frames && motion.votes?.length>=2 &&
      motion.votes.every(([dir,len,x,y])=>dir===motion.direction && len>=5 &&
        Math.sign(y-x)===dir && Math.abs(Math.min(x,y)-a[0])<=18 && Math.abs(Math.max(x,y)-b[0])<=18 &&
        Math.abs(y-x)>=.57*(b[0]-a[0]) && Math.abs(y-x)<=1.28*(b[0]-a[0]))))return;
  return motion.direction===1?[...a,...b]:[...b,...a];
}
export function canMatch(ctx,study,trace,previous,now=Date.now()) {
  const row=ctx.pilot?.games?.find(r=>r.game===title.id);
  if (!qualifiedBoard({...ctx,now}) || !row || row.used!==0 || row.submitted!==0 ||
      study?.game!==title.id || study.stage!=='measured' || study.sourceAt!==ctx.advisor.last.at ||
      trace?.game!==title.id || trace.studyAt!==study.at || trace.at===previous?.traceAt ||
      !['tracked','animation'].includes(trace.stage) || trace.candidates!==1 ||
      !(Date.parse(study.at)>=Date.parse(study.sourceAt) && Date.parse(trace.at)>=Date.parse(study.at) &&
        now>=Date.parse(trace.at) && now-Date.parse(trace.at)<30*60000) ||
      !sameLattice(study.detail?.grid,trace.grid) || !directed(trace.grid,trace.pair,trace.motion))return false;
  const pairs=study.detail.pairs.filter(p=>p[4]>=92 && p[5]<=12 && p[6]<=13);
  return pairs.length===1 && same(pairs[0].slice(0,4),trace.pair) &&
    study.detail.tokens.length===3 && study.detail.tokens.every(p=>p.tags.includes('merge') &&
      p.tags.every(k=>['merge','make','item','pair','move'].includes(k)));
}

function inspect(input,python,left,post=false,pulse=false,probe=false,consensus=false,batch=count) {
  need(Number.isSafeInteger(batch) && batch>=count && batch<=maximum);
  const worker=fileURLToPath(new URL('./still_check.py',import.meta.url));
  return JSON.parse(execFileSync(python,['-I','-B',worker,...(post==='explain'?['explain']:post?['post']:probe?['probe']:consensus?['consensus',String(batch)]:pulse?['pulse']:[])],{input,cwd:'/',
    timeout:Math.min(26000,Math.floor(left()-2500)),maxBuffer:4096,killSignal:'SIGKILL',
    stdio:['pipe','pipe','ignore'],env:{HOME:'/nonexistent',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',
      OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1',OPENCV_FFMPEG_THREADS:'1'}}));
}
function checked(frame,left,diagnose) {
  const e=diagnose(frame,left,{explain:true});
  return !e.guard && e.tags?.join(',')==='unknown' && e.reading==='no-cue' && !e.features?.length;
}
function agree(data,frames,study,trace,diagnose,left,prior,consensus=false,live=false) {
  const {grid,pair,rect,motion,score,clear,identical,near,zones,pulse}=clean(data);
  need(data.stage==='ready' && (data.contextCode===undefined || (data.contextCode===0 && live && consensus && pulse &&
      data.anchors?.length>0 && pulse[3]<=66 && zones?.samples>=4)) && score.length===clear &&
    score.every(([s,e,b])=>s>=92 && e<=12 && b<=13) && sameLattice(trace.grid,grid) && same(trace.pair,pair) &&
    same(rect,study.detail.bubble) && motion.direction===trace.motion.direction);
  if(data.spotlight!==undefined){
    const spot=numbers(data.spotlight,[6,7,6,7,96,72]);
    need(live && consensus && data.contextCode===0 && data.edgeHold===undefined &&
      !data.occlusion && same(spot.slice(0,4),pair) && spot[4]>=76 && spot[5]>0 &&
      motion.votes.length>=2 && zones?.samples>=4 && pulse?.[3]<=66 && data.anchors?.length>0);
    if(data.isolated)need(spot[4]>=85 && spot[5]<=68 && data.layerHold===undefined);
  }
  const expected=directed(grid,pair,motion);
  need(expected && same(expected,data.box) && rect[1]>expected[1]+125);
  const [i,j]=numbers(data.indices,[frames.length-1,frames.length-1]);
  need(i<j && frames[i]!==frames[j] && checked(frames[j],left,diagnose));
  const profiles=table(data.profiles,profile,2);
  need(profiles.length===2 && profiles.every(([value,std,sat])=>value>=110 && std>=15 && sat>=6));
  let first,second,lock;
  if(pulse) {
    const measured=prior && localized(prior.zones) && same(prior.pair,pair) &&
      same(prior.rect,rect) && sameLattice(prior.grid,grid) && prior.motion.direction===motion.direction;
    const observed=live && consensus && trace.candidates===1 && !!directed(trace.grid,trace.pair,trace.motion) &&
      trace.motion.outside<=45 && trace.motion.clear>=5 && study.sourceAt && trace.studyAt===study.at &&
      zones?.samples>=3;
    need((observed || measured || (consensus && prior?.probed && prior.probe)) && localized(zones) &&
      pulse[0]===zones.samples && pulse[1]>=2500 && pulse[1]<=15900 && pulse[2]<=64 &&
      pulse[3]<=154 && !pulse[4] && !pulse[5] && data.slots[0]===i && data.slots.at(-1)===j &&
      checked(frames[i],left,diagnose));
    ({token:lock,first,second}=lockFrames(frames,data.slots,expected,zones,consensus,data.anchors,!!data.spotlight,motion));
  } else {
    need(identical>=2 && near.every(n=>!n) && frames[i].equals(frames[j]));
    first=hash(frames[i]);second=hash(frames[j]);
    need(first===second);
  }
  return {game:title.id,at:Date.now(),first,second,lock,grid,pair,box:expected,profiles,direction:motion.direction};
}
// Keep the original capture headroom for the video and independent checks.
export function captureDelay(samples,motion,base,now,left) {
  return left<54000?base:phaseDelay(samples,motion,base,now);
}

// A poor leave-one-out score on an earlier plan can ask for more temporal
// coverage within the 30-frame cap. Never reuse its proof, geometry or masks.
export function sampleMore(prior,sourceAt,traceAt){
  return !!(prior?.game===title.id && prior.stage==='ready' && prior.consensus && prior.isolated &&
    prior.traceAt!==traceAt && prior.at<sourceAt && Date.parse(sourceAt)-Date.parse(prior.at)<2*3600000 &&
    prior.frames>=18 && prior.frames<maximum && prior.readback?.[0]===12 &&
    prior.changes?.length===12 && prior.changes.every(c=>!c[3]) &&
    prior.holdout?.[0]===prior.frames && prior.holdout[1]*4<prior.frames);
}

// A new observation may disprove an earlier *hypothesis* about local
// motion. It cannot validate an old gesture. Counters here never feed the
// actuator. No second replan on an unchanged, stale, or sensitive view.
export function recheckOverlay(row,now=Date.now()) {
  const b=row?.background;
  if(!b || b.stage!=='measured' || b.wide?.length!==0 || b.small?.length!==1 ||
     row.replanned || row.stage!=='decoration' || row.contextCode!==7 || row.layerHold!==3 ||
     row.matchedAt || row.readback || row.spotlight || !row.consensus || !row.calibrated ||
     row.occlusion?.stage!=='measured' || row.batches>=4 || !(row.batches>=1) ||
     !(Date.parse(b.at)>Date.parse(row.at) && now>=Date.parse(b.at) &&
       now-Date.parse(row.at)<20*60000) || !same(row.signs,[1,0]) ||
     !localized(row.zones) || row.zones.samples<4 || row.pulse?.[4]!==1 || row.pulse[5]!==0 ||
     !(row.pulse[3]<=66))return false;
  const fixed=([risk,edge,moving,n,c])=>risk===5 && edge===1 && moving===0 && n>=2 && c>=85;
  const transient=([risk,edge,moving,n,c])=>[4,5].includes(risk) && edge===1 && moving===1 && n===1 && c<80;
  const signals=row.occlusion.signals;
  return b.small[0][3]===3 && fixed(b.small[0]) &&
    row.warnings?.length===2 && row.warnings.some(fixed) && row.warnings.some(transient) &&
    signals?.length>0 && signals.length<12 && signals.every(([why,,kind,conf,x,y,w,h,n])=>
      ([2,3,6].includes(why) && [2,3].includes(kind) && x+w===120 && y>=90 && h<=50 && y+h<=150 &&
        (!n || conf<80)) || (why===7 && kind===4 && conf<65 && n>=w*h*.5)) &&
    signals.filter(([why,,kind,c,x,y,w,h,n])=>why===3 && kind===3 && c>=85 && !n && x>=80).length>=2;
}

export async function checkStill(ctx,{analyze=inspect,diagnose=localDiagnosis,study=studyStatus(),trace=traceStatus(),live=false,sample=likelyClear}={}) {
  const {active,left,phone,wait,python}=ctx;
  const old=stillStatus();
  // A single read-only follow-up distinguishes independent background
  // animation from changes on the board. It cannot issue an action token.
  const spatial=!live && old?.traceAt===trace?.at && old?.stage==='animation' &&
    old.clear>=2 && old.identical===1 && !old.zones && !old.surveyed;
  const pulse=!live && old?.traceAt===trace?.at && old?.stage==='animation' && localized(old.zones) &&
    !old.calibrated && old.identical===1 && sameLattice(old.grid,trace.grid) && same(old.pair,trace.pair) &&
    old.motion?.direction===trace.motion?.direction && directed(old.grid,old.pair,old.motion) &&
    Date.parse(old.at)>=Date.parse(trace.at) && Date.now()-Date.parse(old.at)<20*60000;
  const probe=!live && old?.traceAt===trace?.at && old?.stage==='decoration' && old.calibrated && !old.probed && !old.consensus &&
    old.pulse?.[4]>0 && old.pulse?.[5]===0 && localized(old.zones);
  // Only a fresh full batch can resolve ambiguous lettering from the earlier
  // crop experiment. A probe itself cannot issue a gesture.
  const consensus=live || old?.traceAt===trace?.at && old?.probed && old?.calibrated && !!old.probe &&
    !old.consensus && ['grid','decoration','motion','animation','pair'].includes(old.stage) &&
    Date.parse(old.at)>=Date.parse(trace.at) && Date.now()-Date.parse(old.at)<20*60000;
  // One independent sample may resolve a fixed edge counter. Nothing
  // previously matched, submitted, or flagged as a payment can enter here.
  const signals=old?.occlusion?.signals;
  const priorBatches=old && old.traceAt===trace?.at?
    old.batches??1+Number(!!old.rechecked)+Number(!!old.resolvedEdges):0;
  // Obsolete receipts may record the same static rectangle as both a
  // protected counter and a digit warning. Re-measure from scratch with
  // the joint detector. Cap all diagnostic paths together, across restarts.
  const fixed=old?.protectedCounters===1 && !old.batches && signals?.length>=2 &&
    signals.every(v=>v[0]===3 && v[2]===3 && !v[8] && same(v.slice(4,8),signals[0].slice(4,8)));
  // Multiple appearances of a fixed edge badge and a single transient
  // reading where a moving graphic meets it warrant a NEW observation.
  // This nomination has no action shape, ticket or effect on input rules.
  const transition=old?.layerHold===3 && old.badgeHold===9 && old.contextCode===7 &&
    priorBatches===1 && old.pulse?.[3]<=66 && old.zones?.samples>=4 && same(old.signs,[1,0]) &&
    old.warnings?.length===2 && same(old.warnings[0].slice(0,4),[5,1,0,3]) &&
    same(old.warnings[1].slice(0,4),[5,1,1,1]) && old.warnings[1][4]<65 &&
    signals?.length>=3 && signals.every(([why,,kind,conf,x,y,w,h,n])=>kind===3 &&
      x+w===120 && y>=105 && y+h<=150 && h<=35 &&
      ((why===3 && !n && x>=80) || (why===6 && x>=72 && conf<65 && n>0 && n*5<w*h))) &&
    signals.filter(v=>v[0]===3 && v[3]>=65).length>=2 &&
    signals.some(v=>v[0]===6);
  const recheck=live && old?.traceAt===trace?.at && old?.stage==='decoration' &&
    old.consensus && (!old.rechecked || fixed) && !old.readback && old.occlusion?.stage==='measured' &&
    !ctx.pilot?.games?.find(r=>r.game===title.id)?.tutorial &&
    old.pulse?.[4]===1 && old.pulse[5]===0 && localized(old.zones) &&
    sameLattice(old.grid,trace.grid) && same(old.pair,trace.pair) &&
    signals?.length>0 && signals.length<12 &&
    (transition || (old.layerHold!==3 || old.badgeHold!==9) &&
      signals.every(([why,,kind,,x,y,w,h,n])=>[2,3,6].includes(why) && [2,3].includes(kind) &&
      x>=72 && x+w===120 && y>=105 && h<=35 && n<w*h*.1)) &&
    signals.some(r=>r[8]===0) && Date.parse(old.at)>=Date.parse(trace.at) &&
    Date.now()>=Date.parse(old.at) && Date.now()-Date.parse(old.at)<20*60000;
  // One independent batch can separate an intermittent, low-contrast
  // hand silhouette from the real board. Require both measured regions,
  // no model decision, no previous lock, and no ambiguous text or button.
  const parts=old?.zones?.parts;
  const regions=old?.zones?.regions;
  const edge=live && old?.traceAt===trace?.at && old?.stage==='animation' &&
    old.consensus && !old.resolvedEdges && !old.readback && !old.occlusion && !old.pulse &&
    !ctx.pilot?.games?.find(r=>r.game===title.id)?.tutorial && old.clear>=4 &&
    parts?.length===2 && parts[0][0]>=88 && parts[0][1]>=90 && parts[0][0]+parts[0][2]<=208 &&
    parts[0][1]+parts[0][3]<=240 && parts[0][4]===regions[0] && parts[0][5]<=60 &&
    regions[1]===regions[2] && regions[2]===parts[1][4] && regions.slice(3).every(n=>n===0) &&
    parts[1][5]>0 && parts[1][5]<=12 && parts[1][4]>=2000 && parts[1][4]<=14000 &&
    sameLattice(old.grid,trace.grid) && same(old.pair,trace.pair) && old.motion?.direction===trace.motion?.direction &&
    !!directed(old.grid,old.pair,old.motion) && Date.parse(old.at)>=Date.parse(trace.at) &&
    Date.now()>=Date.parse(old.at) && Date.now()-Date.parse(old.at)<20*60000;
  // A previous detector could not inspect a clipped static numeral in
  // context. Permit one fresh, independent batch with the new aperture test.
  // No old row can be used to issue a proof. Do not re-enter after input.
  const edgeDigit=([reason,,kind,,x,y,w,h,n])=>reason===3 && kind===3 && !n &&
    x>=80 && x+w===120 && y>=105 && h<=35 && y+h<=150;
  const weakArt=([reason,mode,kind,conf,x,y,w,h,n])=>w>0 && h>0 && (
    (reason===1 && [6,11].includes(mode) && kind===1 && !conf &&
      x>0 && x+w<120 && y>0 && y+h<150 && w<=13 && h<=13 && n===w*h) ||
    (reason===7 && kind===4 && conf>=40 && conf<65 && n*3>=w*h && w<=44 && h<=44));
  const aperture=live && old?.traceAt===trace?.at && old.stage==='decoration' &&
    old.consensus && old.rechecked && !old.readback && !old.spotlight && !old.edgeHold &&
    localized(old.zones) &&
    old.pulse?.[3]<=66 && old.pulse[4]===1 && old.pulse[5]===0 &&
    sameLattice(old.grid,trace.grid) && same(old.pair,trace.pair) &&
    !ctx.pilot?.games?.find(r=>r.game===title.id)?.tutorial &&
    signals?.length>=2 && signals.length<=10 &&
    ((old.contextCode===3 && priorBatches===2 && signals.every(edgeDigit)) ||
      (old.contextCode===7 && old.layerHold===6 && priorBatches===2 && old.zones.samples>=4 &&
        same(old.signs,[1,0]) && old.warnings?.length===1 && same(old.warnings[0].slice(0,4),[5,1,0,3]) &&
        signals.every(edgeDigit)) ||
      (old.contextCode===2 && priorBatches===3 && old.zones.samples>=4 &&
        signals.filter(edgeDigit).length>=2 && signals.filter(r=>r[2]===1).length<=1 &&
        signals.every(r=>edgeDigit(r) || weakArt(r)))) &&
    Date.now()>=Date.parse(old.at) && Date.now()-Date.parse(old.at)<20*60000;
  // Earlier versions sent the extended batch size to the worker but
  // parsed only 18 PNGs, leaving a PNG header in front of the movie.
  // On this transport failure take a completely new batch, never replay
  // data or actions. The per-trace limit remains in force.
  const framing=live && old?.traceAt===trace?.at && old.stage==='decoder' &&
    old.consensus && old.frames>count && old.frames<=maximum && !old.motion &&
    !old.readback && !old.matchedAt && !old.occlusion && !old.pulse && localized(old.zones) &&
    sameLattice(old.grid,trace.grid) && same(old.pair,trace.pair) &&
    !ctx.pilot?.games?.find(r=>r.game===title.id)?.tutorial &&
    Date.now()>=Date.parse(old.at) && Date.now()-Date.parse(old.at)<20*60000;
  const numericLayer=live && old?.traceAt===trace?.at && old.stage==='decoration' &&
    old.consensus && !old.readback && !old.spotlight && !old.layerHold && !old.isolated &&
    localized(old.zones) && old.zones.samples>=4 && old.pulse?.[3]<=66 &&
    old.pulse[4]===1 && old.pulse[5]===0 && old.motion?.direction===trace.motion?.direction &&
    sameLattice(old.grid,trace.grid) && same(old.pair,trace.pair) && !!directed(old.grid,old.pair,old.motion) &&
    !ctx.pilot?.games?.find(r=>r.game===title.id)?.tutorial &&
    signals?.filter(edgeDigit).length>=2 && signals.length<12 &&
    signals.every(r=>edgeDigit(r) || (r[0]===2 && r[2]===2 && r[3]<60 && r[4]+r[6]===120 && r[8]>0)) &&
    signals.some(r=>r[0]===2 && r[8]>0) && Date.now()>=Date.parse(old.at) &&
    Date.now()-Date.parse(old.at)<20*60000;
  const insufficient=live && priorBatches<4 && old?.traceAt===trace?.at && old.stage==='decoration' &&
    !old.readback && !old.spotlight && !old.layerHold && old.consensus && old.frames===maximum &&
    old.pulse?.[0]===3 && old.zones?.samples===3 && old.pulse[3]<=66 && old.pulse[4]===1 && old.pulse[5]===0 &&
    localized(old.zones) && sameLattice(old.grid,trace.grid) && same(old.pair,trace.pair) &&
    old.motion?.direction===trace.motion?.direction && !!directed(old.grid,old.pair,old.motion) &&
    !ctx.pilot?.games?.find(r=>r.game===title.id)?.tutorial &&
    signals?.filter(edgeDigit).length>=2 && signals.length<12 &&
    signals.every(r=>edgeDigit(r) || ([5,7].includes(r[0]) && r[2]===4 && r[3]<80 && r[8]>.8*r[6]*r[7])) &&
    Date.now()>=Date.parse(old.at) && Date.now()-Date.parse(old.at)<20*60000;
  const replan=live && old?.traceAt===trace?.at && recheckOverlay(old) &&
    sameLattice(old.grid,trace.grid) && same(old.pair,trace.pair) &&
    old.motion?.direction===trace.motion?.direction && !!directed(old.grid,old.pair,old.motion) &&
    !ctx.pilot?.games?.find(r=>r.game===title.id)?.tutorial;
  const previous=replan || insufficient || recheck || edge || aperture || framing || numericLayer || (!live && (spatial||pulse||probe||consensus))?null:old;
  if (!active() || (live && priorBatches>=4) || left()<(live?63500:82000) || !canMatch(ctx,study,trace,previous))return;
  const extend=live && sampleMore(old,study.sourceAt,trace.at);
  // After a full study and two videos this tick may be almost spent.
  // Let the next regular tick measure the larger set independently.
  if(extend && left()<82000 && Date.now()-Date.parse(trace.at)<60000)return;
  const desired=extend?maximum:count;
  let stage='foreground',stream,clip,proof;
  const frames=[],pieces=[],times=[],uncovered=[];
  try {
    need(await phone.checkIdle()===true && active());
    if (await phone.visibleGame()!==title.id)return;
    need(await phone.launchState(title)==='target' && active());
    const target=live?directed(trace.grid,trace.pair,trace.motion):undefined;
    let likely=0,bytes=0;
    const samples=[],latencies=[];
    const grouped=live && typeof phone.captureStudy==='function';
    for(let i=0;i<maximum;++i) {
      if(left()<31000) {stage='timeout';throw Error();}
      if(i) {
        const base=i<count?[0,59,138,194,33,256,85][i%7]:[23,167,5,103,271][i%5];
        await wait(target && likely<6?captureDelay(samples,trace.motion,base,performance.now(),left()):base);
      }
      need(active());
      const start=performance.now();
      const frame=grouped?await phone.captureStudy(title):await phone.capture(title);
      const at=performance.now();
      if(grouped)latencies.push(Math.round(at-start));
      frames.push(frame);
      times.push(new Date().toISOString());
      need(active() && frame.length<=6*1024**2 && frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280);
      const n=Buffer.alloc(4);
      n.writeUInt32BE(frame.length);
      pieces.push(n,frame);
      bytes+=frame.length;
      if(i===0 && !checked(frame,left,diagnose)){stage='guard';throw Error();}
      if(i===0) {
        need(active() && left()>(live?56000:70000));
        stage='video';
        clip=await phone.tutorialMotion(title);
        stage='foreground';
        need(active() && await phone.foreground(title));
      }
      if(target && likely<6) {
        try {
          const visible=sample(frame,target)===true;
          if(visible){likely++;uncovered.push(i);}
          // The first capture predates the five-second video.
          if(i)samples.push({visible,at,ms:at-start});
        }
        catch {stage='inspect';throw Error();}
      }
      // Keep all captures. Even a frame with a pointer must pass the
      // temporal and outside-region checks. Never replace a bad sample.
      if(frames.length>=count && (!target || (frames.length>=desired && likely>=6) ||
         left()<48500 || bytes>=32*1024**2))break;
    }
    if(!checked(frames.at(-1),left,diagnose)){stage='guard';throw Error();}
    need(active() && await phone.foreground(title) && active() && left()>27000);
    stage='inspect';
    stream=Buffer.concat([...pieces,clip]);
    clip.fill(0);
    const data=analyze(stream,python,left,false,!!pulse,!!probe,!!consensus,frames.length);
    if(live)data.frames=frames.length;
    if(grouped){
      latencies.sort((a,b)=>a-b);
      data.latencies=[latencies.length,latencies[0],latencies[Math.floor(latencies.length/2)],latencies.at(-1),
        latencies.reduce((a,b)=>a+b,0)];
    }
    const safe=clean(data);
    if(live)safe.batches=priorBatches+1;
    if(replan || (old?.traceAt===trace?.at && old?.replanned))safe.replanned=true;
    if(recheck || aperture || (edge && old.rechecked))safe.rechecked=true;
    if(edge || (recheck && old.resolvedEdges))safe.resolvedEdges=true;
    if(data.anchors?.length)safe.protectedCounters=data.anchors.length;
    if(probe)safe.probed=true;
    if(consensus)safe.consensus=true;
    if(pulse||probe||consensus)safe.calibrated=true;
    if(spatial)safe.surveyed=true;
    if(safe.stage==='ready' && !spatial && !probe) {
      stage=pulse||consensus?'calibration':'mismatch';
      proof={...agree(data,frames,study,trace,diagnose,left,pulse||consensus?old:null,!!consensus,live),
        prior:ctx.pilot.updated};
    }
    stage='foreground';
    need(active() && await phone.foreground(title) && active());
    if(live && !proof && safe.stage==='decoration' && typeof ctx.visibility==='function' && left()>30000){
      try {
        const audit=ctx.visibility({study,trace,video:stream.subarray(stream.length-clip.length),
          still:frames[0],frames:safe.motion?.frames,python,left,active});
        if(audit && active())safe.visibility=visibilityResult(audit);
      } catch { /* Unavailable diagnostics never affect the measured outcome. */ }
    }
    const view=save(trace.at,safe);
    if(live && ctx.previewBatch && ['ready','animation','decoration'].includes(view.stage) &&
        same(view.pair,trace.pair) && view.motion?.direction===trace.motion.direction &&
        left()>(proof?35000:20000) && active()){
      try {
        const images=times.map((at,i)=>({at,image:frames[i]}));
        ctx.previewBatch(study,trace,view,images,uncovered,proof?(data.slots??data.indices):undefined);
      } catch { /* optional preview never creates evidence */ }
    }
    if(proof)Object.assign(proof,{traceAt:trace.at,matchedAt:view.at});
    return {view,proof:issue(proof)};
  } catch {
    clearLock(proof?.lock);
    if(active())return {view:save(trace.at,{stage,surveyed:spatial,calibrated:!!pulse,probed:!!probe,consensus:!!consensus,rechecked:!!recheck,resolvedEdges:!!edge,
      ...(live?{batches:priorBatches+1}:{}),...(replan?{replanned:true}:{})})};
  } finally {
    for (const p of pieces)p.fill(0);
    for (const f of frames)f.fill(0);
    stream?.fill(0);clip?.fill(0);
  }
}

export function reference(raw) {
  const {direction}=raw;
  need(direction===-1 || direction===1);
  const grid=numbers(raw.grid,[85,410,990,8,6]);
  const pair=numbers(raw.pair,[6,7,6,7]);
  const profiles=table(raw.profiles,profile,2);
  need(profiles.length===2 && pair[0]>=1 && pair[0]===pair[2] && pair[1]>=1 && pair[1]+1===pair[3] &&
    grid[0]>=12 && grid[1]>=300 && grid[2]>=800 && grid[3]>=6 && grid[4]>=5);
  return {grid,pair,direction,profiles};
}
export function postResult(raw) {
  const {stage}=raw;
  need(['obscured','guard','same-pair','uncertain','source-clear-target-changed'].includes(stage));
  const samples=table(raw.samples,[1,1,255,100,255,100,220,100],6);
  if(stage==='source-clear-target-changed')need(samples.length>=2 &&
    samples.every(([empty,changed,sd,sat,td,col,diff,score])=>empty && changed && sd<=12 && sat<=4 &&
      td>=20 && col>=9 && diff>=14 && score<65) &&
    Math.max(...samples.map(s=>s[5]))-Math.min(...samples.map(s=>s[5]))<=6);
  return {stage,samples,...(raw.rechecked===true?{rechecked:true}:{})};
}

// Wait for a reaction, never resend. A second window is allowed only if
// all six views contained the same board with the pointer covering the
// cells. Never replace contrary evidence, one clear view or a guarded view.
export async function postStudy(ctx,prior,options={}) {
  const first=await postWindow(ctx,prior,options);
  const {pointerOnly,...result}=first;
  if(!pointerOnly || !ctx.active() || ctx.left()<51500)return result;
  try {
    await ctx.wait(745);
    if(!ctx.active() || ctx.left()<49000 || await ctx.phone.checkIdle()!==true ||
        !ctx.active() || await ctx.phone.visibleGame()!==title.id ||
        !ctx.active() || ctx.left()<44000)return result;
    const next=await postWindow(ctx,prior,options);
    return postResult({...next,rechecked:true});
  } catch { return result; }
}
async function postWindow(ctx,prior,{analyze=inspect,diagnose=localDiagnosis,onFrame}={}) {
  const {active,left,phone,wait,python}=ctx;
  const pieces=[],times=[];
  let stream;
  const add=chunk=>{
    const n=Buffer.alloc(4);
    n.writeUInt32BE(chunk.length);
    pieces.push(n,chunk);
  };
  try {
    add(Buffer.from(JSON.stringify(reference(prior))));
    need(active() && left()>42000 && await phone.launchState(title)==='target');
    for(let i=0;i<6;++i) {
      if(i)await wait([0,64,138,204,37,162][i]);
      need(active() && left()>25000);
      const frame=await phone.capture(title);
      times.push(new Date().toISOString());
      add(frame);
      need(active() && frame.length<=6*1024**2 && frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280);
      if(i===0 || i===5) {
        const e=diagnose(frame,left,{explain:true});
        if(e.guard || e.tags.some(k=>['hold','energy','order','loading'].includes(k)))
          return {stage:'guard',samples:[]};
      }
    }
    need(active() && await phone.foreground(title) && active());
    stream=Buffer.concat(pieces);
    const inspected=analyze(stream,python,left,true);
    const result=postResult({stage:inspected.stage,samples:inspected.samples});
    need(active() && await phone.foreground(title) && active());
    if(result.stage==='obscured' && !result.samples.length && inspected.pointerOnly===true)
      return {...result,pointerOnly:true};
    // Only expose the exact pointer-free frame included by the cell
    // examiner. This optional panel path cannot affect a postcondition.
    const k=inspected.frame;
    if(typeof onFrame==='function' && left()>21000 && Number.isSafeInteger(k) &&
        k>=0 && k<times.length && result.samples.length>=2 && result.samples.length<=k+1 &&
        ['source-clear-target-changed','same-pair','uncertain'].includes(result.stage)){
      try {onFrame(pieces[3+2*k],times[k]);} catch { /* no private preview */ }
    }
    return result;
  } finally {
    for (const b of pieces)b.fill(0);
    stream?.fill(0);
  }
}

export function finishStill(still) {
  const key=still?.proof;
  if(!key)return;
  const stats=clearLock(cleanup.get(key));
  cleanup.delete(key);
  issued.delete(key);
  if(stats && stillStatus()?.at===still.view.at) {
    save(still.view.traceAt,{...still.view,audit:stats.audit,changes:stats.changes,
      margin:stats.margin,holdout:stats.holdout,distances:stats.distances,readback:[stats.reads,stats.stable,stats.best,stats.peak]});
  }
}

function warningTable(list){
  return table(list,[13,1,1,3,100],12);
}
function occlusion(raw) {
  const {stage}=raw;
  need(['guard','measured','unavailable'].includes(stage));
  return {stage,signals:table(raw.signals,[7,31,4,100,120,150,120,150,18000],12)};
}
export async function examineBlock(ctx,{analyze=inspect,diagnose=localDiagnosis,prior=stillStatus()}={}) {
  const {phone,active,wait,left,python}=ctx;
  const extra=prior?.occlusion && prior.contextCode===7 && [3,7].includes(prior.layerHold) &&
    !prior.background && !prior.readback && !prior.matchedAt &&
    !ctx.pilot?.games?.find(r=>r.game===title.id)?.tutorial;
  if (!active() || left()<47000 || !qualifiedBoard(ctx) || !prior?.consensus ||
      prior.game!=='tasty' || prior.stage!=='decoration' || (prior.occlusion && !extra) || !prior.pulse?.[4] ||
      Date.parse(prior.at)<Date.parse(ctx.pilot.updated) || Date.now()-Date.parse(prior.at)>20*60000)return;
  const chunks=[];
  let stream;
  try {
    if (await phone.visibleGame()!==title.id || await phone.launchState(title)!=='target')return;
    for(let i=0;i<6;i++) {
      need(active() && left()>27500);
      if (i)await wait(110+i*21);
      const f=await phone.capture(title);
      const n=Buffer.alloc(4);
      chunks.push(n,f);
      need(active() && f.length<=6*1024**2 && f.readUInt32BE(16)===720 && f.readUInt32BE(20)===1280);
      n.writeUInt32BE(f.length);
      if ((i===0 || i===5) && !checked(f,left,diagnose))throw Error();
    }
    stream=Buffer.concat(chunks);
    const raw=analyze(stream,python,left,'explain');
    const result=occlusion(raw);
    need(active() && await phone.foreground(title) && active());
    if(extra){
      const background={at:new Date().toISOString(),stage:result.stage,small:raw.small??[],wide:raw.wide??[]};
      return save(prior.traceAt,{...prior,background},prior.at);
    }
    return save(prior.traceAt,{...prior,occlusion:result});
  } catch {
    if(active() && extra)return save(prior.traceAt,{...prior,background:{at:new Date().toISOString(),
      stage:'unavailable',small:[],wide:[]}},prior.at);
    if(active())return save(prior.traceAt,{...prior,occlusion:{stage:'unavailable',signals:[]}});
  } finally {
    for(const b of chunks)b.fill(0);
    stream?.fill(0);
  }
}
