// Inspect an already-visible tutorial after a lost session. No launch, touch,
// service writes or model calls. Past evidence is always separate from current cues.
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {games} from '../history.mjs';
import {privatePhone} from '../private-phone.mjs';
import {localPrompts} from '../prompts.mjs';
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

export async function observe({phone,active,inspect,prompts=localPrompts,sleep=wait}) {
  let stage='idle';
  const stop = reason => ({observed:false,reason});
  try {
    need(active() && await phone.checkIdle()===true);
    const frames=[];
    for (let i=0;i<2;i++) {
      if (i) await sleep(650);
      stage='foreground';
      need(active() && await phone.foreground(game)===true);
      stage='capture';
      const image = await phone.capture(game);
      try {
        stage='screen';
        need(active() && image.readUInt32BE(16)===720 && image.readUInt32BE(20)===1280);
        const tags = prompts(image);
        if (tags.some(t=>['hold','loading','energy'].includes(t))) return stop('cost-or-guard');
        need(active());
        const {phase,cost}=inspect(image);
        if (phase==='hold' || ['sensitive','energy','premium'].includes(cost)) return stop('cost-or-guard');
        need(['order','other-merge','generator','adjacent-boxes'].includes(phase) &&
          ['free','unknown'].includes(cost));
        frames.push({phase,cost});
      } finally { image.fill(0); }
      stage='foreground';
      need(active() && await phone.foreground(game)===true && active());
    }
    return frames[0].phase===frames[1].phase && frames[0].cost===frames[1].cost
      ? {observed:true,...frames[0]} : stop('disagreement');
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
    const script = fileURLToPath(new URL('../replay/tutorial.py',import.meta.url));
    const inspect = input => JSON.parse(execFileSync(python,['-B',script,'status',digest],{
      input,timeout:18000,maxBuffer:1024,stdio:['pipe','pipe','ignore'],
      env:{HOME:'/nonexistent',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1'}}));
    result.current = await observe({phone:privatePhone({env,active}),active,inspect});
  } catch { result.current={observed:false,reason:'unavailable'}; }
  console.log(JSON.stringify(result));
  if (!result.current.observed) process.exitCode=1;
}
