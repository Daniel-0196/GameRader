// Re-read only, independent of the input path. No launch, writes or retries.
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {games} from '../history.mjs';
import {privatePhone} from '../private-phone.mjs';
import {localPrompts} from '../prompts.mjs';

const game = games.find(g=>g.id==='yumtopia');
const check = value => { if (!value) throw Error(); };
const allowed = new Set(['old','same','produce','tap','merge','bag','order','drag','more','collect','next','food','box','adjacent-boxes']);
function validated(s) {
  const {hud,dialog,title,source,target,uniform,vacant,nextLit,preview,level,cues} = s;
  check(Array.isArray(hud) && hud.length===3 && hud.every(x=>x>=92) &&
    Array.isArray(preview) && preview.length===2 &&
    [...hud,dialog,title,source,target,...preview].every(n=>Number.isInteger(n)&&n>=-100&&n<=100) &&
    [uniform,vacant,nextLit].every(b=>typeof b==='boolean') && [null,1,2,3,4].includes(level) &&
    Array.isArray(cues) && cues.length<=allowed.size && cues.every(t=>allowed.has(t)));
  return {hud,dialog,title,source,target,uniform,vacant,nextLit,preview,level,cues};
}

export function assess(samples) {
  check(samples.length===2);
  const frames = samples.map(validated);
  const changed = frames.every(f=>f.uniform && f.vacant && f.source<65 && f.target<70 &&
    f.dialog<85 && f.title<85 && !f.cues.includes('old'));
  const level = frames.every(f=>f.level===3);
  const icon = frames.every(f=>f.preview[1]>=85 && f.preview[1]-f.preview[0]>=10);
  const next = frames.every(f=>f.nextLit && f.cues.includes('adjacent-boxes'));
  const same = frames.every(f=>f.dialog>=95 && f.title>=95 && f.source>=90);
  const state = same ? 'prior-guide' : changed && level && icon ? 'level-3-evidence' :
    changed ? 'changed' : 'inconclusive';
  const guide = next && changed ? 'adjacent-boxes' : same ? 'open-bags' : 'unknown';
  return {source:'post-observation',executed:0,guide,state,frames};
}

async function main() {
  const env = process.env;
  const end=performance.now()+65000;
  const active = () => performance.now()<end && !existsSync('pause') && !existsSync('recording/pause') &&
    lstatSync('recording/merge2.reserved').isFile();
  check(active() && env.RADAR_DATA==='.' && env.RADAR_PHONE_TRANSPORT==='private-adb' &&
    env.RADAR_SCREEN_BACKEND==='offline' && env.RADAR_SCREEN_GAMES.split(',').map(s=>s.trim()).includes(game.id)
    && !env.RADAR_VISION_KEY && /^[0-9a-f]{64}$/.test(process.argv[2]));
  const phone=privatePhone({env,active});
  const frames=[];
  check(await phone.checkIdle() && await phone.foreground(game));
  for (let i=0; i<2; i++) {
    if (i) await wait(650);
    const image=await phone.capture(game);
    try {
      const tags=localPrompts(image);
      check(tags.length && !tags.some(t=>['hold','loading','unknown'].includes(t)) && active());
      const script=fileURLToPath(new URL('../replay/bag_review.py',import.meta.url));
      const json=execFileSync(env.MAA_PYTHON,['-I','-B',script,process.argv[2]],{
        input:image, timeout:22000,maxBuffer:4096,stdio:['pipe','pipe','ignore'],
        env:{HOME:'/nonexistent',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1'}});
      check(active() && await phone.foreground(game));
      frames.push(validated(JSON.parse(json)));
    } finally { image.fill(0); }
  }
  console.log(JSON.stringify(assess(frames)));
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  main().catch(()=>{console.log('review unavailable');process.exitCode=1;});
}
