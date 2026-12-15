// Optional layout evidence only. No device commands and no executable output.
import {execFileSync} from 'node:child_process';
import {lstatSync,constants,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {budgetStatus,initBudget,reserveBudget,settleBudget} from '../budget.mjs';
import {localDiagnosis} from '../prompts.mjs';
import {classifyLayout} from './hk-screen.mjs';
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

function info(d=dir) {
  try {
    if(!stat(d))return {stage:'off'};
    need(eligible(d));
    trusted(d,auth,150);
    trusted(d,'qwen-budget.sqlite',1<<26);
    const budget=budgetStatus(d);
    const stage=budget.canReserve&&!budget.reservedMicros?'ready':'paused';
    const result={stage,budget};
    if (stat(join(d,note))) {
      const raw=readFileSync(trusted(d,note,512),{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW});
      const {at,game,scene}=JSON.parse(raw);
      need(['gossip','tasty','foodstars'].includes(game)&&scenes.includes(scene)&&new Date(at).toISOString()===at);
      result.last={at,game,scene};
    }
    return result;
  } catch {return {stage:'paused'};}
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
    need(/^sk-[A-Za-z0-9_-]{24,128}$/.test(key));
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

function setup(){
  need(process.argv.length===3 && process.argv[2]==='setup' && process.getuid()!==0 &&
    process.stdin.isTTY && process.stderr.isTTY && enabledFor(focusStatus()) && eligible(dir));
  need(!stat(join(dir,auth)) && !stat(join(dir,'qwen-budget.sqlite')));
  const helper='import getpass,sys,warnings; warnings.simplefilter("error", getpass.GetPassWarning); sys.stdout.write(getpass.getpass("GameRader HK Qwen3-VL-Plus API Key (hidden): "))';
  const input=execFileSync('/usr/bin/python3',['-I','-B','-c',helper],
    {timeout:180000,stdio:['inherit','pipe','inherit'],maxBuffer:150,env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'}});
  try {
    need(/^sk-[A-Za-z0-9_-]{24,128}$/.test(input.toString('utf8')));
    initBudget(dir);
    writeFileSync(join(dir,auth),input,{flag:'wx',mode:0o600,flush:true});
    need(info().stage==='ready');
  } finally {input.fill(0);}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  process.umask(0o077);
  try {
    console.error('Hong Kong only. Masked layout classification on eligible screens. Limit CNY 30 for 30 days. Ctrl+C to cancel.');
    setup();
    console.log('GameRader HK advisor ready. No API requests made during setup.');
  } catch {
    console.error('GameRader HK advisor setup incomplete. Do not reset the budget.');
    process.exitCode=1;
  }
}
