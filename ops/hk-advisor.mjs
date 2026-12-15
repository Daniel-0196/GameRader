// Optional layout evidence only. No device commands and no executable output.
import {execFileSync} from 'node:child_process';
import {lstatSync,constants,readFileSync,writeFileSync,renameSync,linkSync,unlinkSync,readdirSync,openSync,closeSync,fsyncSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {budgetStatus,initBudget,reserveBudget,settleBudget} from '../budget.mjs';
import {localDiagnosis} from '../prompts.mjs';
import {classifyLayout,proposeGesture,validKey} from './hk-screen.mjs';
import {enabledFor} from './pilot.mjs';
import {focusStatus} from './focus.mjs';

const dir='/var/lib/gamerader-qwen-hk';
const auth='pilot-hk.key';
const note='last-layout.json';
const reviewFile='last-review.json';
const titles=['gossip','tasty','foodstars'];
const remoteStages=['http-400','http-401','http-403','http-404','http-429','http-5xx','deadline','receipt'];
const stages=[...remoteStages,'foreground','capture','redaction','key','budget','request','save','success'];
const scenes=['board','story','event','loading','sensitive','unknown'];
const stat=p=>lstatSync(p,{throwIfNoEntry:false});
const need=ok=>{if(!ok)throw Error('Advisor unavailable');};
const owned=s=>s && s.uid===process.getuid() && !(s.mode&0o077);
const eligible=d=>owned(stat(d)) && stat(d).isDirectory() && !stat('qwen-budget.sqlite') && !stat(join(d,'pause'));
function trusted(d,file,size) {
  const p=join(d,file),s=stat(p);
  need(owned(s)&&s.isFile()&&s.nlink===1&&s.size<=size);
  return p;
}

const db='qwen-budget.sqlite';
// Only fixed categories are stored. No image, OCR text, headers or exception text.
function withReview(d,result) {
  try {
    const file=trusted(d,reviewFile,256);
    const {at,game,stage}=JSON.parse(readFileSync(file,{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW}));
    if(titles.includes(game) && stages.includes(stage) && new Date(at).toISOString()===at)
      result.review={at,game,stage};
  } catch { /* Missing or corrupt diagnostics are not a setup failure. */ }
  return result;
}
function saveReview(d,game,stage) {
  let tmp,created=false;
  try {
    if(!titles.includes(game) || !stages.includes(stage) || !eligible(d))return;
    trusted(d,db,1<<26);
    tmp=join(d,randomUUID());
    const fd=openSync(tmp,'wx',0o600);
    created=true;
    try {
      writeFileSync(fd,JSON.stringify({at:new Date().toISOString(),game,stage}));
      fsyncSync(fd);
    } finally {closeSync(fd);}
    renameSync(tmp,join(d,reviewFile));
  } catch {
    try {if(created)unlinkSync(tmp);} catch { /* best effort */ }
  }
}
const deadline=Symbol('deadline');
const enough=ok=>{if(!ok)throw deadline;};
const paused=reason=>({stage:'paused',reason});
// Only metadata and the budget are needed to diagnose an interrupted setup.
// Do not open the credential for status, even when it already exists.
export function info(d=dir) {
  let failure='directory';
  try {
    if(!stat(d))return {stage:'off'};
    need(owned(stat(d)) && stat(d).isDirectory());
    if(stat('qwen-budget.sqlite'))return paused('other-budget');
    if(stat(join(d,'pause')))return paused('operator-pause');
    const keyFile=stat(join(d,auth)),ledger=stat(join(d,db));
    if(!ledger){
      if(keyFile || readdirSync(d).length)return paused('incomplete-ledger');
      return paused('needs-key');
    }
    failure='ledger';
    trusted(d,db,1<<26);
    const budget=budgetStatus(d);
    if(!budget.canReserve||budget.reservedMicros)return withReview(d,{...paused('budget-blocked'),budget});
    if(!keyFile){
      const unused=budget.requests===0 && !budget.spentMicros && budget.availableMicros===budget.limitMicros;
      return {...paused(unused && readdirSync(d).every(f=>f===db)?'resume-key':'key-missing'),budget};
    }
    failure='key-file';
    trusted(d,auth,131);
    need(keyFile.size>=27);
    const result={stage:'ready',budget};
    failure='observation';
    if (stat(join(d,note))) {
      const raw=readFileSync(trusted(d,note,512),{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW});
      const {at,game,scene}=JSON.parse(raw);
      need(titles.includes(game)&&scenes.includes(scene)&&new Date(at).toISOString()===at);
      result.last={at,game,scene};
    }
    return withReview(d,result);
  } catch {return paused(failure);}
}
export function advisorStatus() {return info();}
const maskCodes=['regions','labels','spend','density','cue','area'];
const maskFailure=key=>Object.assign(Error('Thumbnail unavailable'),{mask:key});
function prepare(frame,python,remaining,panel) {
  const evidence=localDiagnosis(frame,remaining,{explain:true});
  if(evidence.guard)throw maskFailure('guard');
  if(evidence.reading!=='no-cue' || evidence.tags.length!==1 || evidence.tags[0]!=='unknown')
    throw maskFailure(['partial','empty'].includes(evidence.reading)?'incomplete':'prompt');
  enough(remaining()>16000);
  try {return redactBuffers(frame,python,panel);}
  catch(error){
    const i=error?.status;
    throw maskFailure(Number.isInteger(i) && i>=20 && i<=25?maskCodes[i-20]:'worker');
  }
}
// Remain inside the existing observer, endpoint, privacy gate and budget.
// This path has no device input capability and never updates scene evidence.
export function maskedForVision(frame,python,remaining) {
  need(Buffer.isBuffer(frame) && frame.length>24 && frame.length<=6*1024*1024 &&
    frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280);
  return prepare(frame,python,remaining,true);
}
export async function assessVisual({images,sourceAt,active,left},{vault=dir,request=proposeGesture}={}) {
  const state=info(vault);
  need(active() && eligible(vault) && state.stage==='ready' && state.last?.game==='tasty' &&
    state.last.scene==='board' && state.last.at===sourceAt && state.review?.stage==='success' &&
    state.review.game==='tasty' && state.review.at>=sourceAt &&
    Date.parse(state.review.at)-Date.parse(sourceAt)<2500 &&
    Array.isArray(images) && images.length===3 && images.every(f=>Buffer.isBuffer(f)&&f.length>24&&f.length<300000));
  const key=readFileSync(trusted(vault,auth,150),{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW});
  need(validKey(key) && left()>12500 && active());
  const hold=reserveBudget(vault);
  need(eligible(vault) && active() && left()>11000);
  const start=performance.now();
  const {decision,usage}=await request({key,images});
  const ms=Math.ceil(performance.now()-start);
  const feeMicros=settleBudget(vault,hold,usage);
  need(usage && usage.prompt_tokens<=32000 && usage.completion_tokens<=128);
  return {decision,ms,feeMicros};
}
export function eventPixels(frame,python,remaining) {
  enough(remaining()>7000);
  need(Buffer.isBuffer(frame) && frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280);
  const {small,pixels}=redactBuffers(frame,python,true);
  small.fill(0);
  return pixels;
}
function redactBuffers(frame,python,panel) {
  const result=execFileSync(python,['-I','-B',fileURLToPath(new URL('./hk_redact.py',import.meta.url)),...(panel?['--panel']:[])],
    {input:frame,maxBuffer:panel?900000:300000,timeout:5000,killSignal:'SIGKILL',stdio:['pipe','pipe','ignore'],
      env:{HOME:'/nonexistent',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',OMP_THREAD_LIMIT:'1',OPENBLAS_NUM_THREADS:'1'}});
  if (!panel)return result;
  try {
    const n=result.readUInt32BE();
    need(n>24 && n<=300000 && result.length===n+4+432*456*3);
    // Independent copies so the transport can never access the larger view.
    return {small:Buffer.from(result.subarray(4,4+n)),pixels:Buffer.from(result.subarray(4+n))};
  } finally {result.fill(0);}
}
export async function reviewUnknown({game,observation,active,left,phone,python,onBoard},
    {vault=dir,redact=prepare,request=classifyLayout}={}) {
  let thumbnail,pixels,id,stage;
  const okay=()=>active() && info(vault).stage==='ready';
  try {
    if(!titles.includes(game?.id) || observation?.game!==game.id ||
        observation.current?.observed!==false || observation.current.reason!=='unclassified' ||
        observation.current.reading!=='no-cue' || observation.current.guard || left()<20500 || !okay())return;
    id=game.id;
    stage='foreground';
    need(await phone.foreground(game) && okay());
    stage='capture';
    const frame=await phone.capture(game);
    const capturedAt=new Date().toISOString();
    try {
      need(okay() && Buffer.isBuffer(frame) && frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280);
      stage='redaction';
      const view=redact(frame,python,left,typeof onBoard==='function');
      if(Buffer.isBuffer(view))thumbnail=view;
      else ({small:thumbnail,pixels}=view);
    } finally {frame.fill(0);}
    need(Buffer.isBuffer(thumbnail)&&thumbnail.length>24&&thumbnail.length<=300000);
    stage='foreground';
    need(await phone.foreground(game));
    enough(left()>11500);
    need(okay());
    stage='key';
    const key=readFileSync(trusted(vault,auth,150),{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW});
    need(validKey(key));
    stage='budget';
    const hold=reserveBudget(vault);
    need(active() && eligible(vault));
    enough(left()>11000);
    stage='request';
    const response=await request({key,png:thumbnail});
    stage='receipt';
    const {scene,usage}=response;
    need(scenes.includes(scene) && usage && usage.prompt_tokens<=32000 && usage.completion_tokens<=128);
    settleBudget(vault,hold,usage);
    stage='save';
    const tmp=join(vault,randomUUID());
    const receipt={at:new Date().toISOString(),game:game.id,scene};
    writeFileSync(tmp,JSON.stringify(receipt),
      {flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,join(vault,note));
    stage='success';
    if (scene==='board' && typeof onBoard==='function' && pixels?.length===432*456*3 && active()) {
      try {onBoard(receipt,pixels,capturedAt);} catch { /* A panel failure cannot influence billing or gameplay. */ }
    }
  } catch (error) {
    if(error===deadline)stage='deadline';
    if(stage==='request' && remoteStages.includes(error?.stage))stage=error.stage;
    // No blind retry. A pending reservation disables further paid requests,
    // including after restarts. Never propagate transport diagnostics.
  } finally {
    thumbnail?.fill(0);
    pixels?.fill(0);
    if(stage)saveReview(vault,id,stage);
  }
}

// Reuse a verified, unspent grant when the first install stopped between the
// ledger commit and publishing the key. No overwrite, no change to the expiry.
export function provision(d,prompt) {
  const state=info(d);
  if(state.stage==='ready')return 'ALREADY_READY';
  if(!['needs-key','resume-key'].includes(state.reason))return 'CHECK_'+(state.reason||'directory').replaceAll('-','_').toUpperCase();
  let input,phase='TERMINAL';
  try {
    input=prompt();
    if (!Buffer.isBuffer(input)||!validKey(input.toString('utf8')))return 'INPUT_FORMAT';
    phase='STATE_CHANGED';
    if (info(d).reason!==state.reason)return phase;
    if (state.reason==='needs-key') {
      phase='BUDGET_CREATE';
      initBudget(d);
    }
    phase='BUDGET_VERIFY';
    const current=info(d);
    if(current.reason!=='resume-key' ||
       (state.budget && state.budget.startedAt!==current.budget.startedAt))return phase;
    phase='KEY_WRITE';
    const temp=join(d,'.setup-'+randomUUID());
    let created=false;
    try {
      const fd=openSync(temp,'wx',0o600);
      created=true;
      try {
        writeFileSync(fd,input);
        fsyncSync(fd);
      } finally {closeSync(fd);}
      phase='KEY_PUBLISH';
      linkSync(temp,join(d,auth));
    } finally {
      if (created)unlinkSync(temp);
    }
    phase='CHECK_FINAL';
    return info(d).stage==='ready'?'READY':phase;
  } catch (error) {
    if(phase==='TERMINAL' && (error?.status===2 || error?.signal==='SIGINT'))return 'CANCELLED';
    return phase;
  } finally {if(Buffer.isBuffer(input))input.fill(0);}
}

function setup(){
  if(process.argv.length!==3 || process.argv[2]!=='setup' || process.getuid()===0 ||
    !process.stdin.isTTY || !process.stderr.isTTY || !enabledFor(focusStatus()))return 'SESSION';
  const prompt=fileURLToPath(new URL('./hk-prompt.py',import.meta.url));
  // Do not time out and unexpectedly return to an echoing shell during paste.
  return provision(dir,()=>execFileSync('/usr/bin/python3',['-I','-B',prompt],
    {stdio:['inherit','pipe','inherit'],maxBuffer:256,env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'}}));
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  process.umask(0o077);
  console.error('Hong Kong only. Masked scene classification. Limit CNY 30 for 30 days. Ctrl+C cancels.');
  let result='SESSION';
  try {result=setup();} catch { /* Never print exception text or subprocess output. */ }
  if (result==='READY'||result==='ALREADY_READY'){
    console.log('HK_'+result+' - local setup verified. No API request made.');
  } else {
    console.error('HK_'+result+' - setup stopped. Do not paste a key at the shell prompt.');
    process.exitCode=1;
  }
}
