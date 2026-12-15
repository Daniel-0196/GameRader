// Inspect an already-visible tutorial after a lost session. No launch, touch,
// service writes or model calls. Past evidence is always separate from current cues.
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {games} from '../history.mjs';
import {privatePhone} from '../private-phone.mjs';
import {localDiagnosis,cleanGuard,cleanCues} from '../prompts.mjs';
import {selectedIds} from '../phone-catalog.mjs';
import {repeatedCountdown} from '../event-clock.mjs';
import {readReceipt} from './tutorial-receipt.mjs';

const game = games.find(g=>g.id==='yumtopia');
const need = value => { if (!value) throw Error('Observation unavailable'); };
const fields = ['RADAR_PHONE_TRANSPORT','RADAR_PRIVATE_WINDOW','RADAR_SCREEN_BACKEND',
  'RADAR_SCREEN_GAMES','RADAR_DEVICE_SHA256'];
export function settings(lines) {
  need(typeof lines==='string' && lines.length<=2048);
  const env = Object.create(null);
  for (const line of lines.trim().split('\n')) {
    const [key,value,...extra] = line.trim().split('=');
    need(fields.includes(key) && !(key in env) && !extra.length && value);
    env[key] = value.replace(/^(["'])(.*)\1$/,'$2');
  }
  need(env.RADAR_PHONE_TRANSPORT==='private-adb' && env.RADAR_PRIVATE_WINDOW==='unattended' &&
    (env.RADAR_SCREEN_BACKEND || 'offline')==='offline' && /^[a-f0-9]{64}$/.test(env.RADAR_DEVICE_SHA256) &&
    env.RADAR_SCREEN_GAMES?.split(',').map(x=>x.trim()).includes(game.id));
  return env;
}

export function inspector(python,digest) {
  const script = fileURLToPath(new URL('../replay/tutorial.py',import.meta.url));
  return input => JSON.parse(execFileSync(python,['-B',script,'status',digest],{
    input,timeout:18000,maxBuffer:1024,stdio:['pipe','pipe','ignore'],
    env:{HOME:'/nonexistent',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1'}}));
}

export async function observe({phone,active,inspect,prompts=localDiagnosis,sleep=wait,target=game,onEvent}) {
  let stage='idle';
  const stop = reason => ({observed:false,reason});
  try {
    need(active() && await phone.checkIdle()===true);
    const frames=[],clocks=[];
    for (let i=0;i<2;i++) {
      if (i) await sleep(650);
      stage='foreground';
      need(active() && await phone.foreground(target)===true);
      stage='capture';
      const image = await phone.capture(target);
      const sampled=performance.now();
      try {
        stage='screen';
        need(active() && image.readUInt32BE(16)===720 && image.readUInt32BE(20)===1280);
        const evidence = prompts(image);
        const tags = Array.isArray(evidence) ? evidence : evidence.tags;
        need(Array.isArray(tags));
        if (evidence.guard!==undefined) {
          need(tags.includes('hold'));
          return {...stop('screen-guard'),guard:cleanGuard(evidence.guard)};
        }
        if (tags.includes('hold')) return stop('screen-guard');
        if (tags.includes('energy')) return stop('energy-hint');
        if (tags.includes('loading')) return stop('loading');
        need(active());
        if (target.id===game.id) {
          need(target.pkg===game.pkg);
          stage='detector';
          const {phase,cost}=inspect(image);
          if (phase==='hold' || ['sensitive','energy','premium'].includes(cost)) return stop('cost-or-guard');
          if (phase==='unknown') return stop('unclassified');
          need(['order','other-merge','generator','adjacent-boxes'].includes(phase) &&
            ['free','unknown'].includes(cost));
          frames.push({phase,cost});
        } else {
          // No cross-game templates. Generic OCR signals never claim a free action.
          const cues=['event','order','merge','continue'].filter(t=>tags.includes(t));
          if (!cues.length && tags.includes('instruction')) cues.push('instruction');
          const features=selectedIds.includes(target.id)?cleanCues(evidence.features??[]):[];
          if (!cues.length && features.length) cues.push('feature');
          if (cues.length!==1) return {...stop('unclassified'),...(selectedIds.includes(target.id) &&
            ['empty','partial','advance','no-cue','mixed'].includes(evidence.reading)
              ?{reading:evidence.reading}:{})};
          frames.push({phase:'hint-'+cues[0],cost:'unknown',...(features.length?{features}:{})});
          if(cues[0]==='event' && selectedIds.includes(target.id)) {
            clocks.push({at:sampled,value:evidence.countdown,only:tags.length===1});
            if(i===1 && onEvent && clocks.length===2 && clocks.every(c=>c.only) &&
                JSON.stringify(frames[0].features)===JSON.stringify(features) &&
                repeatedCountdown(clocks[0].value,clocks[1].value,sampled-clocks[0].at)) {
              // The caller may prepare a mask in memory. Persistence waits
              // for the final foreground check and the saved observation.
              try {onEvent(image);} catch { /* An unavailable preview is optional. */ }
            }
          }
        }
      } finally { image.fill(0); }
      stage='foreground';
      need(active() && await phone.foreground(target)===true && active());
    }
    const counter=clocks.length===2?repeatedCountdown(clocks[0].value,clocks[1].value,clocks[1].at-clocks[0].at):null;
    return frames[0].phase===frames[1].phase && frames[0].cost===frames[1].cost &&
      JSON.stringify(frames[0].features)===JSON.stringify(frames[1].features)
      ? {observed:true,...frames[0],...(counter?{countdown:counter}:{})} : stop('disagreement');
  } catch { return stop(stage); }
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const result = {game:game.id,source:'current-screen',executed:0,modelCalls:0};
  try {
    result.previous = readReceipt('recording',1);
    need(result.previous.state!=='absent');
    const [python,digest]=process.argv.slice(2);
    need(process.argv.length===4 && python.startsWith('/') && /^[a-f0-9]{64}$/.test(digest));
    const env = settings(readFileSync(0,'utf8'));
    const end = performance.now()+65000;
    const active = () => performance.now()<end && !existsSync('pause') && !existsSync('recording/pause');
    const inspect = inspector(python,digest);
    result.current = await observe({phone:privatePhone({env,active}),active,inspect});
  } catch { result.current={observed:false,reason:'unavailable'}; }
  console.log(JSON.stringify(result));
  if (!result.current.observed) process.exitCode=1;
}
