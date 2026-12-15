// The trial reports two coarse offline labels only. No device adapter or input.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,renameSync,lstatSync,constants} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const state='observer/layout-trial.v1';
const model='SmolVLM-256M-Instruct-Q8_0';
const script=fileURLToPath(new URL('./layout_model.py',import.meta.url));
const isFile=path=>lstatSync(path,{throwIfNoEntry:false});
const safe=value=>{if(!value)throw Error('Layout test unavailable');};
const kinds=['started','installed','fetch','matched','inconclusive','unavailable','runtime','interrupted'];
const problems=['digest','time','low-memory','permissions','unexpected','fixture','runtime',
  'memory','template','backend','unsupported','option','output','limit','other','none'];
const validInt=n=>Number.isSafeInteger(n)&&n>=0&&n<=1e9;

function clean({stage,reason,at,bytes,board,story}) {
  safe(kinds.includes(stage) && problems.includes(reason) && new Date(at).toISOString()===at);
  const row={model,stage,reason,at};
  if(validInt(bytes))row.bytes=bytes;
  for(const [key,v] of Object.entries({board,story})){
    if(!v) continue;
    safe(validInt(v.ms)&&validInt(v.peakMiB));
    row[key]={ms:v.ms,peakMiB:v.peakMiB};
    for(const field of ['virtualMiB','dataMiB','allocationMiB','outBytes']){
      if(validInt(v[field]) && v[field]<=8192)row[key][field]=v[field];
    }
    if(Number.isInteger(v.exit) && v.exit>=-128 && v.exit<=255)row[key].exit=v.exit;
    if(typeof v.grid==='boolean')row[key].grid=v.grid;
  }
  if(stage==='matched')safe(row.board?.grid===true&&row.story?.grid===false);
  return row;
}

export function trialStatus() {
  try {
    const s=isFile(state);
    if(!s)return null;
    safe(s.isFile()&&s.size<=2048&&s.nlink===1&&s.uid===process.getuid()&&!(s.mode&0o077));
    return clean(JSON.parse(readFileSync(state,{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW})));
  } catch {return {model,stage:'unavailable'};}
}
const save=(stage,reason='none',values={})=>{
  const temp=state+'.'+randomUUID();
  const row=clean({...values,at:new Date().toISOString(),stage,reason});
  writeFileSync(temp,JSON.stringify(row)+'\n',{mode:0o600,flag:'wx',flush:true});
  renameSync(temp,state);
  return row;
};
function problem(v) {
  if(problems.includes(v?.reason)&&v.reason!=='none')return v.reason;
  const list=Array.isArray(v?.issues)?v.issues:[];
  if(list.some(x=>['alloc','bad_alloc','memory'].includes(x)))return 'memory';
  if(list.some(x=>['invalid argument','unknown option'].includes(x)))return 'option';
  if(v?.code===0)return 'output';
  return ['template','unsupported','backend'].find(k=>list.includes(k))||'runtime';
}
function invoke(python,mode) {
  safe(['install','board','story'].includes(mode));
  const s=execFileSync(python,['-I','-B',script,mode],{
    timeout:mode==='install'?85000:27500,killSignal:'SIGKILL',maxBuffer:2048,
    stdio:['ignore','pipe','ignore'],env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',HOME:'/nonexistent'}});
  return JSON.parse(s);
}
// One attempt per installation grant. A killed bootstrap must not loop or block
// future observations. Existing installations only use the offline test path.
export function prepareTrial({python,active,left,run=invoke}) {
  if(trialStatus() || !active() || left()<94000)return null;
  writeFileSync(state,JSON.stringify({stage:'started',reason:'none',at:new Date().toISOString()}),
    {mode:0o600,flag:'wx',flush:true});
  try {
    const v=run(python,'install');
    if(v.stage==='fetch')return save('fetch','other',{bytes:v.received});
    if(v.stage!=='installed'||v.model!==model||v.bytes!==278824384)return save('unavailable',problem(v));
    save('installed','none',{bytes:v.bytes});
    if(active()&&left()>57000)return trialReplay({python,active,left,run});
    return trialStatus();
  } catch {return save('interrupted','limit');}
}
export function trialReplay({python,active,left,run=invoke}) {
  const prior=trialStatus();
  if(!['installed','matched','inconclusive','runtime','interrupted'].includes(prior?.stage) ||
      prior.bytes!==278824384 || !active() || left()<57000)return null;
  const values={bytes:prior.bytes};
  try {
    for(const label of ['board','story']){
      if(!active()||left()<28000)return save('interrupted','limit',values);
      const v=run(python,label);
      if(validInt(v.ms)&&validInt(v.peakMiB))values[label]=v;
      if(v.stage!=='classified'||typeof v.grid!=='boolean'||!(label in values))return save('runtime',problem(v),values);
    }
    const passed=values.board.grid&&!values.story.grid;
    return save(passed?'matched':'inconclusive',passed?'none':'output',values);
  } catch {return save('interrupted','limit',values);}
}
