// Run only the four reviewed local clips. Keep the full report private and short-lived.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const core = [
  ['pilot',45,'4958a405e1f1632138f3c3dd9b0b3d270cb9256090c8882f27b9c6ff5a534048'],
  ['kitchen',157,'d3eecf17899c877d7c137fa80fa7cd31caf3ca698f7d96c4da30b005b98e7ff6'],
  ['guide1',121,'c46f3c6b2ba837355a3bd7587b18318c0fae1cf7fb34fb23130458d430345e35'],
  ['merge1',116,'7224463e610f7333957395724cf282c0b5641aaee16a64930cf0a5737b8ed053'],
];
const need = ok => { if (!ok) throw Error('Core replay unavailable'); };

export function replaySummary(data) {
  need(data?.schema==='tutorial-replay/v1' && data.game==='yumtopia' && data.source==='replay' &&
    data.mode==='full' && data.executed===0 && data.analysedFrames===439 &&
    data.shadow?.analysedFrames===439 && Array.isArray(data.clips) && data.clips.length===core.length &&
    core.every(([id,n],i)=>data.clips[i]?.id===id && data.clips[i].frames===n));
  const {suggestions,visualUpgrades,followUps,duplicateWindows,blockedFrames} = data.shadow;
  const {elapsedMs,p95Ms} = data;
  need([suggestions,visualUpgrades,followUps,duplicateWindows,blockedFrames].every(n=>
    Number.isSafeInteger(n) && n>=0 && n<=439) && Number.isSafeInteger(elapsedMs) &&
    elapsedMs>=0 && Number.isFinite(p95Ms) && p95Ms>=0);
  return {source:'replay',game:'yumtopia',clips:core.length,frames:data.analysedFrames,
    suggestions,visualUpgrades,followUps,duplicateWindows,blockedFrames,elapsedMs,p95Ms,
    matchesBaseline:suggestions===3 && visualUpgrades===1 && followUps===1 && duplicateWindows===3,
    executed:0,modelCalls:0};
}

export async function benchmark({python}) {
  let dir;
  try {
    need(isAbsolute(python) && lstatSync('recording').isDirectory());
    dir = mkdtempSync(join(tmpdir(),'gr-core-'));
    for (const [id,,digest] of core) {
      const name=id+'.mp4', file=join('recording',name);
      const stat=lstatSync(file);
      need(stat.isFile() && stat.size<=12*1024*1024);
      const bytes=readFileSync(file,{flag:constants.O_RDONLY|constants.O_NOFOLLOW});
      try {
        need(createHash('sha256').update(bytes).digest('hex')===digest);
        writeFileSync(join(dir,name),bytes,{flag:'wx',mode:0o600});
      } finally { bytes.fill(0); }
    }
    const script=fileURLToPath(new URL('../replay/run.mjs',import.meta.url));
    const {stdout}=await run(process.execPath,[script,dir,'--core'],{
      cwd:dir,timeout:130000,maxBuffer:65536,killSignal:'SIGKILL',
      env:{MAA_PYTHON:python,HOME:dir,TMPDIR:dir,PATH:'/usr/bin:/bin',LANG:'C.UTF-8',
        OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1'}});
    return replaySummary(JSON.parse(stdout));
  } catch { throw Error('Core replay unavailable'); }
  finally { if (dir) rmSync(dir,{recursive:true,force:true}); }
}
