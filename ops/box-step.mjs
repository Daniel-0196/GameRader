// Step 1 of the bounded private session. No device action follows this drag.
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {games} from '../history.mjs';
import {check} from '../live/check.mjs';
import {adjacentWorker, supervise} from '../live/stream.mjs';
import {privatePhone} from '../private-phone.mjs';
import {localPrompts} from '../prompts.mjs';
import {markAdvanced, reserveStep} from './tutorial-budget.mjs';
import {writeReceipt} from './tutorial-receipt.mjs';
import {sendAdjacent} from './clip.mjs';

const game = games.find(g=>g.id==='yumtopia');
const dir = 'recording';
const now = () => Number(process.hrtime.bigint()/1000000n);
const need = value => { if (!value) throw Error('Guide unavailable'); };

function inspect(env,mode,bytes,digest) {
  const script=fileURLToPath(new URL('../replay/tutorial.py',import.meta.url));
  const result=execFileSync(env.MAA_PYTHON,['-B',script,mode,digest],{
    input:bytes,timeout:18000,maxBuffer:2048,stdio:['pipe','pipe','ignore'],
    env:{HOME:'/nonexistent',PATH:'/usr/bin:/bin',LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1'}});
  return JSON.parse(result);
}

export async function consumeWindow(result,receipt,{active,clock=now,send,reserve}) {
  const w=result.observed;
  need(result.source==='live-observation' && result.executed===0 && !result.stopped &&
    result.guardChecks>=2 && w && Array.isArray(w.pair) && w.pair.length===2 &&
    w.pair[0]===31 && w.pair[1]===32 && [w.received,w.checked,w.samples].every(Number.isSafeInteger) &&
    w.checked>0 && w.received>=w.checked && w.samples>=2 && !receipt.attempted);
  function fresh() {
    const t=clock();
    need(active() && t>=w.received && t-w.received<=160 && t-w.checked<=220);
    return t-w.received;
  }
  fresh();
  let taken=false;
  const delivered=await send(()=>{
    need(!taken);
    taken=true;
    fresh();
    need(reserve()===true);
    receipt.reserved=true;
    receipt.ageMs=fresh();
    receipt.attempted=true;
  });
  need(receipt.attempted && taken && delivered===true);
  receipt.delivered=true;
}

export function evaluateAfter(frames) {
  need(frames.length===2);
  const [a,b]=frames;
  for (const f of frames) {
    need(['adjacent-boxes','other-merge','generator','order','unknown','hold'].includes(f.phase));
    need(['energy','premium','unknown','free','sensitive'].includes(f.cost));
  }
  const stop=frames.find(f=>f.phase==='hold'||['energy','premium','sensitive'].includes(f.cost));
  if (stop) return {status:'hold',reason:stop.cost};
  for (const f of frames) {
    need(Array.isArray(f.counters) && f.counters.length===3 &&
      [...f.counters,f.dialog,f.target].every(n=>Number.isInteger(n)&&n>=-100&&n<=100));
    if (Math.min(...f.counters)<92) return {status:'hold',reason:'hud'};
  }
  const phase=a.phase===b.phase?a.phase:'unknown';
  const cost=a.cost===b.cost?a.cost:'unknown';
  const changed=frames.every(f=>f.sourceEmpty===true && f.dialog<85 && f.target<75);
  const advanced=changed && ['generator','order','other-merge'].includes(phase);
  return {phase,cost,changed,status:advanced?'advanced':'unverified'};
}

async function main() {
  process.umask(0o077);
  const env=process.env;
  const digest=process.argv[3];
  const controller=new AbortController();
  const {signal}=controller;
  for (const sig of ['SIGTERM','SIGINT']) process.once(sig,()=>controller.abort());
  const deadline=now()+155000;
  const active=()=>!signal.aborted && now()<deadline && existsSync(dir) &&
    !existsSync('pause') && !existsSync('recording/pause');
  const receipt={step:1,attempted:false,delivered:false};
  let before,stage='config';
  try {
    const mode=process.argv[2];
    need(process.argv.length===4 && ['--observe','--step-one'].includes(mode) &&
      /^[a-f0-9]{64}$/.test(digest) && env.RADAR_DATA==='.' && env.GR_CLIP_DIR===dir &&
      lstatSync(dir).isDirectory() && lstatSync('recording/merge2.reserved').isFile() &&
      !existsSync('recording/tutorial-1.reserved'));
    const phone=privatePhone({env,active});
    stage='observe';
    const verify=image=>{
      const tags=localPrompts(image);
      need(tags.includes('merge') && tags.every(t=>!['order','hold','loading','unknown','energy'].includes(t)));
      const s=inspect(env,'before',image,digest);
      need(active() && s.ok===true && s.phase==='adjacent-boxes' && s.cost==='free');
      return tags;
    };
    const result=await check({env,active,signal,phone,recognise:verify,run:async opts=>{
      before=await phone.capture(game);
      verify(before);
      need(await opts.guard());
      return supervise({...opts,stopAtAdjacent:true,worker:python=>adjacentWorker(python,before)});
    }});
    if (result.stopped) { receipt.stopped=result.stopped;return; }
    receipt.samples=result.observed.samples;
    receipt.guards=result.guardChecks;
    if (mode==='--observe') { receipt.status='read-only';return; }
    stage='reservation';
    await consumeWindow(result,receipt,{active,send:sendAdjacent,reserve:()=>reserveStep(dir,1)});
    stage='review';
    await wait(62000,null,{signal});
    need(active() && await phone.checkIdle() && await phone.foreground(game));
    const frames=[];
    for (let i=0;i<2;i++) {
      if (i) await wait(650,null,{signal});
      const image=await phone.capture(game);
      try {
        const tags=localPrompts(image);
        if (tags.some(t=>t==='hold'||t==='loading')) { receipt.stopped='sensitive-or-loading';return; }
        need(active());
        const length=Buffer.alloc(4);
        length.writeUInt32BE(before.length);
        const payload=Buffer.concat([length,before,image]);
        try { frames.push(inspect(env,'after',payload,digest)); }
        finally { payload.fill(0); }
        need(active() && await phone.foreground(game));
        if (frames.at(-1).phase==='hold') {receipt.stopped='cost-or-guard';return;}
      } finally {image.fill(0);}
    }
    receipt.after=evaluateAfter(frames);
  } catch {
    receipt.stopped=receipt.attempted&&!receipt.delivered?'delivery-unknown':stage;
  } finally {
    before?.fill(0);
    // Publish before marking progress. A crash between these operations must
    // leave the reservation spent and the next step locked.
    if (receipt.reserved) {
      try {
        writeReceipt(dir,receipt);
        if (!receipt.stopped && receipt.after?.status==='advanced' && active()) markAdvanced(dir,1);
      } catch {
        console.error('Receipt or progress marker unavailable. Do not retry.');
        process.exitCode=1;
      }
    }
    console.log(JSON.stringify(receipt));
    if (receipt.stopped) process.exitCode=1;
  }
}

if (process.argv[1]===fileURLToPath(import.meta.url)) await main();
