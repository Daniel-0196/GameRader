// Optional layout evidence only. No device commands and no executable output.
import {execFileSync} from 'node:child_process';
import {lstatSync,constants,readFileSync,writeFileSync,renameSync,linkSync,unlinkSync,readdirSync,openSync,closeSync,fsyncSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {budgetStatus,initBudget,reserveBudget,settleBudget} from '../budget.mjs';
import {localDiagnosis} from '../prompts.mjs';
import {classifyLayout,validKey} from './hk-screen.mjs';
import {enabledFor} from './pilot.mjs';
import {focusStatus} from './focus.mjs';

const dir='/var/lib/gamerader-qwen-hk';
const auth='pilot-hk.key';
const note='last-layout.json';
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
    if(!budget.canReserve||budget.reservedMicros)return {...paused('budget-blocked'),budget};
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
      need(['gossip','tasty','foodstars'].includes(game)&&scenes.includes(scene)&&new Date(at).toISOString()===at);
      result.last={at,game,scene};
    }
    return result;
  } catch {return paused(failure);}
}
export function advisorStatus() {return info();}
function prepare(frame,python,remaining) {
  const evidence=localDiagnosis(frame,remaining,{explain:true});
  need(!evidence.guard && evidence.reading==='no-cue' && evidence.tags.length===1 && evidence.tags[0]==='unknown');
  need(remaining()>16000);
  return execFileSync(python,['-I','-B',fileURLToPath(new URL('./hk_redact.py',import.meta.url))],
    {input:frame,maxBuffer:300000,timeout:5000,killSignal:'SIGKILL',stdio:['pipe','pipe','ignore'],
      env:{HOME:'/nonexistent',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',OMP_THREAD_LIMIT:'1',OPENBLAS_NUM_THREADS:'1'}});
}
export async function reviewUnknown({game,observation,active,left,phone,python},
    {vault=dir,redact=prepare,request=classifyLayout}={}) {
  let thumbnail;
  const okay=()=>active() && info(vault).stage==='ready';
  try {
    if(!['gossip','tasty','foodstars'].includes(game?.id) || observation?.game!==game.id ||
        observation.current?.observed!==false || observation.current.reason!=='unclassified' ||
        observation.current.reading!=='no-cue' || observation.current.guard || left()<20500 || !okay())return;
    need(await phone.foreground(game) && okay());
    const frame=await phone.capture(game);
    try {
      need(okay() && Buffer.isBuffer(frame) && frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280);
      thumbnail=redact(frame,python,left);
    } finally {frame.fill(0);}
    need(Buffer.isBuffer(thumbnail)&&thumbnail.length>24&&thumbnail.length<=300000);
    need(await phone.foreground(game) && left()>11500 && okay());
    const key=readFileSync(trusted(vault,auth,150),{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW});
    need(validKey(key));
    const hold=reserveBudget(vault);
    need(active() && eligible(vault) && left()>11000);
    const {scene,usage}=await request({key,png:thumbnail});
    need(scenes.includes(scene) && usage && usage.prompt_tokens<=32000 && usage.completion_tokens<=128);
    settleBudget(vault,hold,usage);
    const tmp=join(vault,randomUUID());
    writeFileSync(tmp,JSON.stringify({at:new Date().toISOString(),game:game.id,scene}),
      {flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,join(vault,note));
  } catch {
    // No blind retry. A pending reservation disables further paid requests,
    // including after restarts. Never propagate transport diagnostics.
  } finally {thumbnail?.fill(0);}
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
