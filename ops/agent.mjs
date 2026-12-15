// Default: foreground only. The sealed pilot can act only in the scheduled
// observer after checking the selected device and the per-title reservations.
import {closeSync,openSync,fstatSync} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {modelHost,consentStatus} from './entry-review.mjs';
import {enabledFor,scheduled,pilotStatus,cycle} from './pilot.mjs';
import {prepareTrial,trialReplay,trialStatus} from './layout-trial.mjs';
import {advisorStatus,reviewUnknown,eventPixels,maskedForVision} from './hk-advisor.mjs';
import {timeline} from './session-view.mjs';
import {auditVisibility,reviewGesture,visualStatus,visiblePair} from './visual-review.mjs';
import {referenceFor} from './visual-decision.mjs';
import {experience,updateExperience} from './device-history.mjs';
import {cleanCountdown} from '../event-clock.mjs';
import {rememberBoard,rememberEvent,rememberEffect,rememberHand,rememberBatch,readablePreview,privateBoard} from './panel-crop.mjs';
import {studyBoard,studyStatus} from './board-study.mjs';
import {traceBoard,traceStatus} from './hand-motion.mjs';
import {noticeStudy,notices} from './notice.mjs';
import {checkStill,examineBlock,finishStill,stillStatus,postStudy} from './still-board.mjs';
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {focusStatus,enabled,rotate} from './focus.mjs';
import {constants, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync,
  unlinkSync, writeFileSync} from 'node:fs';
import {daily} from './daily-status.mjs';
export {daily} from './daily-status.mjs';
import {fileURLToPath} from 'node:url';
import {clock} from '../history.mjs';
import {phoneGames as games,phoneIds as ids,selectedIds} from '../phone-catalog.mjs';
import {privatePhone,selectedPhone} from '../private-phone.mjs';
import {cleanGuard,cleanCues,localDiagnosis} from '../prompts.mjs';
import {inspector, observe, settings} from './guide-status.mjs';
import {plan} from './observer-policy.mjs';
import {readReceipt} from './tutorial-receipt.mjs';
import {benchmark} from './agent-replay.mjs';

const python = fileURLToPath(new URL('../../venv/bin/python',import.meta.url));
const digest = '7224463e610f7333957395724cf282c0b5641aaee16a64930cf0a5737b8ed053';
const baseIds = ['yumtopia','flambe','seaside'];
const need = value => { if (!value) throw Error('Agent unavailable'); };
const directory = 'observer';
const config = directory+'/device.conf';
const stat = name => lstatSync(name,{throwIfNoEntry:false});
const access = () => {
  const info=stat(directory);
  need(info?.isDirectory() && info.uid===process.getuid() && !(info.mode&0o077));
};

export function available(date=new Date()) {
  const {time}=clock(date);
  // Reserve the full morning collector window with a buffer on both sides.
  return (time<'09:07'||time>='09:27') && stat('recording')?.isDirectory()===true &&
    !stat('pause') && !stat('recording/pause') && !stat('observer/pause');
}

function parse(lines) {
  const env=settings(lines);
  const list=env.RADAR_SCREEN_GAMES.split(',').map(id=>id.trim());
  need(list.length===new Set(list).size && list.every(id=>baseIds.includes(id)));
  env.RADAR_SCREEN_GAMES=list.join(',');
  return env;
}

function read(name,limit) {
  const info=stat(name);
  need(info?.isFile() && info.uid===process.getuid() && !(info.mode&0o077) && info.size<=limit);
  return readFileSync(name,{flag:constants.O_RDONLY|constants.O_NOFOLLOW,encoding:'utf8'});
}

export function enroll(lines) {
  const env=parse(lines);
  need(stat('recording')?.isDirectory());
  if (!stat(directory)) mkdirSync(directory,{mode:0o700});
  access();
  const serialized=Object.keys(env).sort().map(k=>k+'='+env[k]).join('\n')+'\n';
  if (stat(config)) need(read(config,2048)===serialized);
  else writeFileSync(config,serialized,{flag:'wx',mode:0o600,flush:true});
  return {offline:true,games:env.RADAR_SCREEN_GAMES.split(',')};
}

function previous() {
  try { return readReceipt('recording',1).state; } catch { return 'unavailable'; }
}

// A cue can nominate a GameLab test. It is neither a command nor evidence of
// a successful skill, and can never settle a previous in-flight reservation.
export function decision(current) {
  if (!current.observed) return {intent:'observe',result:'blocked',retest:'uiSnapshot'};
  const retest = ({
    'adjacent-boxes':'mergeBestPair','other-merge':'mergeBestPair','hint-merge':'mergeBestPair',
    generator:'tapGenerator','hint-event':'routeTo',
  })[current.phase] || 'uiSnapshot';
  return {intent:'observe',result:'confirmed',retest};
}

export async function sample({env,active,phone,inspect=inspector(python,digest),prompts,sleep,expected,onEvent}) {
  let game=null, reason='idle';
  const done=current=>({source:'foreground',game,current,...decision(current),executed:0,modelCalls:0});
  try {
    if (!active()) return done({observed:false,reason:'paused'});
    need(await phone.checkIdle()===true && active());
    reason='foreground';
    const id=await phone.visibleGame();
    need(active() && ids.includes(id) && env.RADAR_SCREEN_GAMES.split(',').includes(id) &&
      (expected===undefined || id===expected));
    game=id;
    const target=games.find(g=>g.id===id);
    const result=await observe({phone,target,active,inspect,prompts,sleep,onEvent});
    return done(active()?result:{observed:false,reason:'paused'});
  } catch { return done({observed:false,reason}); }
}

// One small file per slot. Also protect the latest result per selected
// app so that rolling history off the end cannot clear a safety stop.
function records() {
  return readdirSync(directory).filter(s=>/^\d{13}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/.test(s)).sort();
}

function redact({game,current:c,executed,modelCalls,source}) {
  need(source==='foreground' && executed===0 && modelCalls===0 &&
    (game===null || ids.includes(game)) && typeof c.observed==='boolean');
  let current;
  if (c.observed) {
    need(game && (game==='yumtopia'
      ? ['order','other-merge','generator','adjacent-boxes'].includes(c.phase) &&
        ['free','unknown'].includes(c.cost)
      : ['hint-event','hint-order','hint-merge','hint-continue','hint-instruction','hint-feature'].includes(c.phase) &&
        c.cost==='unknown'));
    current={observed:true,phase:c.phase,cost:c.cost};
    if (c.features!==undefined || c.phase==='hint-feature') {
      need(selectedIds.includes(game));
      current.features=cleanCues(c.features);
      need(current.features.length>0);
    }
    if (c.phase==='hint-event' && current.features?.includes('timer') && c.countdown!==undefined){
      const value=cleanCountdown(c.countdown);
      need(value && (value.topic==='event' || current.features.includes(value.topic)));
      current.countdown=value;
    }
  } else {
    need(['idle','paused','foreground','capture','screen','loading','cost-or-guard','screen-guard','energy-hint',
      'detector','unclassified','disagreement'].includes(c.reason));
    current={observed:false,reason:c.reason};
    if (c.reason==='unclassified' && selectedIds.includes(game) &&
        ['empty','partial','advance','no-cue','mixed'].includes(c.reading)) current.reading=c.reading;
    if (c.guard!==undefined) {
      need(c.reason==='screen-guard');
      current.guard=cleanGuard(c.guard);
    }
  }
  return {source,game,current,...decision(current),executed,modelCalls};
}
export function save(row,date=new Date()) {
  access();
  const name=directory+'/'+date.getTime()+'-'+randomUUID()+'.json';
  const data={at:date.toISOString(),previous:previous(),...redact(row)};
  writeFileSync(name+'.tmp',JSON.stringify(data)+'\n',{flag:'wx',mode:0o600,flush:true});
  renameSync(name+'.tmp',name);
  const files=records();
  if (files.length>96) {
    const latest=new Map();
    for (const file of files) {
      const id=JSON.parse(read(directory+'/'+file,2048)).game;
      if (selectedIds.includes(id)) latest.set(id,file);
    }
    const keep=new Set(latest.values());
    for (const old of files.filter(f=>!keep.has(f)).slice(0,files.length-96))
      unlinkSync(directory+'/'+old);
  }
  return data;
}

function recent() {
  return records().slice(-96).map(file=>{
    const row=JSON.parse(read(directory+'/'+file,2048));
    const {at,previous}=row;
    need(typeof at==='string' && new Date(at).toISOString()===at &&
      file.startsWith(String(Date.parse(at))+'-'));
    return {at,previous,...redact(row)};
  });
}

// Compact the same cue across consecutive checks so that waiting on one
// tutorial all day cannot outweigh genuinely different observation gaps.
export function queue() {
  access();
  const entries=new Map();
  let last='', samples=0, repeated=0, skipped=0;
  for (const {game,current,retest} of recent()) {
    samples++;
    if (!game || current.reason==='paused') { skipped++; last=''; continue; }
    const cue=[game,current.phase||current.reason,current.cost,
      current.guard?.psm11,current.guard?.psm6,current.guard?.risk11,current.guard?.risk6,
      current.features?.join(',')].join('/');
    if (cue===last) { repeated++; continue; }
    last=cue;
    const key=game+'/'+retest;
    const entry=entries.get(key) || {game,retest,segments:0,blocked:0};
    entry.segments++;
    if (!current.observed) entry.blocked++;
    entries.set(key,entry);
  }
  return {schema:'observer-review/v1',samples,repeated,skipped,entries:[...entries.values()]
    .sort((a,b)=>b.blocked-a.blocked || b.segments-a.segments)};
}

export function summary() {
  const data={previous:previous(),windowOpen:available(),enrolled:false,daily:daily(clock().day),retained:0};
  if (!stat(directory)) return data;
  access();
  if (stat(config)) data.enrolled=Boolean(parse(read(config,2048)));
  const rows=recent();
  data.retained=rows.length;
  data.plan=plan(rows);
  if (enabled()) {
    data.focus=focusStatus();data.entry=consentStatus();data.model=modelHost();
    data.pilot=pilotStatus(data.focus);
    if(data.pilot){
      data.visionTrial=trialStatus();
      data.advisor=advisorStatus();
      const study=studyStatus();
      if (study)data.boardStudy=study;
      const trace=traceStatus();
      if(trace)data.handTrace=trace;
      const still=stillStatus();
      if(still)data.stillBoard=still;
      const entries=notices();
      if(entries.length)data.notices=entries;
      const session=timeline(data);
      if(session)data.session=session;
      if (data.pilot.enabled && enabledFor(data.focus)) {
        const prediction=visualStatus();
        if(prediction)data.visualReview=prediction;
      }
    }
  }
  if (stat(inventoryFile)) {
    try { data.device=cleanInventory(JSON.parse(read(inventoryFile,4096))); }
    catch { data.device={unavailable:true}; }
  }
  data.coverage=coverage(rows);
  if(data.pilot?.enabled && enabledFor(data.focus))data.experience=experience(data,rows);
  if (rows.length) {
    const {at,game,current:c}=rows.at(-1);
    const status=c.observed?c.phase:c.reason;
    data.last={game,at,status,...decision(c),...(c.guard?{guard:c.guard}:{}),
      ...(c.features?{features:c.features}:{})};
  }
  return data;
}

// Keep state of installation, observed foreground, and stable UI cues apart.
// A launch or a screenshot alone cannot prove that a player made progress.
const inventoryFile=directory+'/inventory.v1';
export function cleanInventory({at,apps,freeMiB}) {
  need(new Date(at).toISOString()===at && Array.isArray(apps));
  const roster=apps.length===ids.length?ids:selectedIds;
  need(apps.length===roster.length);
  need(freeMiB===null || (Number.isSafeInteger(freeMiB) && freeMiB>=0 && freeMiB<1000000));
  return {at,freeMiB,apps:roster.map(game=>{
    const row=apps.find(x=>x?.game===game);
    need(row && [null,false,true].includes(row.playInstalled));
    const {playInstalled,version}=row;
    need(version===null || (typeof version==='string' && version.length<=48 && /^\d+(?:\.\d+)*$/.test(version)));
    return {game,playInstalled,version};
  })};
}
export async function refreshInventory(phone,active) {
  access();
  need(active());
  const apps=await phone.inventory();
  need(active());
  const freeMiB=await phone.spaceMiB().catch(()=>null);
  const safe=cleanInventory({at:new Date().toISOString(),apps,freeMiB});
  need(active());
  const temp=inventoryFile+'.'+randomUUID()+'.tmp';
  writeFileSync(temp,JSON.stringify(safe)+'\n',{flag:'wx',mode:0o600,flush:true});
  renameSync(temp,inventoryFile);
  return safe;
}

export function coverage(rows) {
  const out=[];
  for (const game of ids) {
    const seen=rows.filter(row=>row.game===game);
    if (!seen.length) continue;
    const {at,current}=seen.at(-1);
    const frames=seen.filter(({current:c})=>c.observed || ['screen-guard','cost-or-guard','loading',
      'energy-hint','unclassified','disagreement','detector'].includes(c.reason));
    const features=[...new Set(seen.flatMap(row=>row.current.features??[]))];
    out.push({game,at,checks:seen.length,withFrame:frames.length,...(features.length?{features}:{}),
      stable:seen.filter(row=>row.current.observed).length,
      last:current.observed?current.phase:current.reason,...(current.guard?{guard:current.guard}:{}),
      ...(current.reading?{reading:current.reading}:{})});
  }
  return out;
}

function reviewPage(id,bytes,explain=false) {
  const path=fileURLToPath(new URL('./play-page.py',import.meta.url));
  return JSON.parse(execFileSync('/usr/bin/python3',['-I','-B',path,id,...(explain?['--explain']:[])],{input:bytes,timeout:2000,
    maxBuffer:640,cwd:'/',stdio:['pipe','pipe','ignore'],env:{LANG:'C.UTF-8',PATH:'/usr/bin:/bin'}}));
}

export async function entryStudy({phone,device,active,inspect,wanted}) {
  const visible=await phone.visibleGame();
  const game=wanted||visible;
  if (!['gossip','tasty','foodstars'].includes(game)) return {stage:'not-game'};
  const target=games.find(g=>g.id===game);
  const row=device.apps.find(r=>r.game===game);
  need(row?.playInstalled===true && row.version && active());
  if (visible!==game) return {game,stage:'not-visible'};
  need(await phone.foreground(target)===true && active());
  const frame=await phone.capture(target);
  try {
    need(frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280 && active());
    const summary=inspect(frame);
    need(active() && await phone.foreground(target)===true && active());
    const output={game,stage:'screen',summary};
    Object.defineProperty(output,'proof',{value:createHash('sha256').update(frame).digest('hex')});
    return output;
  } finally {frame.fill(0);}
}

function inspectEntry(input) {
  const path=fileURLToPath(new URL('./entry_screen.py',import.meta.url));
  return JSON.parse(execFileSync(python,['-B',path],{input,timeout:18000,maxBuffer:4096,
    cwd:'/',stdio:['pipe','pipe','ignore'],env:{LANG:'C.UTF-8',HOME:'/nonexistent',PATH:'/usr/bin:/bin',
      OPENBLAS_NUM_THREADS:'1',OMP_THREAD_LIMIT:'1'}}));
}

// The worker inherits its private cwd under a non-traversable systemd parent.
// Open relative to that directory. flock attaches to the shared open file
// description, so the parent's descriptor retains it after the helper exits.
export function observerLock() {
  access();
  let fd;
  try {
    fd=openSync(directory+'/observer.flock',constants.O_NOFOLLOW|constants.O_RDWR|
      constants.O_CREAT|constants.O_NONBLOCK,0o600);
    const st=fstatSync(fd);
    need(st?.isFile() && st.uid===process.getuid() && st.nlink===1 && !(st.mode&0o077));
    execFileSync('/usr/bin/python3',['-I','-S','-B','-c',
      'import fcntl; fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB)'],{
      stdio:['ignore','ignore','ignore',fd],timeout:3000,env:{PATH:'/usr/bin:/bin'}});
    return ()=>closeSync(fd);
  } catch {
    if (fd!==undefined) closeSync(fd);
    return null;
  }
}

// A fresh board classification can lead to several independent read-only
// checks in the same service window. Never use a past frame to act. A held
// study yields the next turn to the normal rotation.
export async function boardSeries(context,{study=studyBoard,track=traceBoard,match=checkStill}={}) {
  const current=await study(context);
  if (current && current.stage!=='measured')return {stage:current.stage};
  const hand=await track(context);
  if (hand && !['tracked','animation'].includes(hand.stage))return {stage:hand.stage};
  const still=await match(context,{live:true});
  if (still)return {stage:still.view.stage,still};
  if(hand || current)return {stage:hand?.stage??current.stage};
}

// Test the already scrubbed view. If the mask covers a cell, try another
// observation without restoring any pixels or invoking a remote model.
export function previewTeaching(ctx,study,trace,images,mask=maskedForVision,save=rememberHand,batch) {
  const ref=referenceFor(study,trace);
  const clearSlots=batch?.uncovered??trace.steady;
  if((batch?images.length<18 || images.length>30:images.length!==6) || !Array.isArray(clearSlots))return;
  const candidates=images.map((_,i)=>i).reverse();
  const clear=candidates.filter(i=>clearSlots.includes(i));
  const animated=candidates.filter(i=>!clearSlots.includes(i));
  // Two unobstructed views before a pointer pose. Prefer frames which
  // passed the independent decoder to the fast sampling estimates.
  const ready=batch?.view?.stage==='ready';
  const confirmed=ready && Array.isArray(batch.verified)?candidates.filter(i=>batch.verified.includes(i)):[];
  const ranked=[...new Set([...confirmed,...clear])];
  const order=[...ranked.slice(0,2),animated[0],animated[1],...candidates].filter(Number.isSafeInteger);
  const start=performance.now();
  for(const i of [...new Set(order)].slice(0,ready?2:4)){
    if(!ctx.active() || ctx.left()<=(batch?(ready?35000:20000):69500) ||
       (ready && performance.now()-start>2200))return;
    const {image,at}=images[i];
    let small,pixels;
    try {
      ({small,pixels}=mask(image,ctx.python,ctx.left));
      if(ctx.active() && visiblePair(pixels,ref) && readablePreview(pixels)){
        if(batch)save(study,trace,batch.view,pixels,ctx.device,at);
        else save(study,trace,pixels,ctx.device,at);
        return true;
      }
    } catch(error) {
      if(['guard','labels','spend','cue'].includes(error?.mask))return;
    } finally {small?.fill(0);pixels?.fill(0);}
  }
}
async function watchFour(env) {
  const end=performance.now()+108000;
  const remaining=()=>end-performance.now();
  const wait=async ms=>{
    need(active() && remaining()>ms);
    await sleep(ms);
    need(active());
  };
  const active=()=>performance.now()<end && available() && enabled();
  if (!active()) return {stage:'pause'};
  const release=observerLock();
  if (!release) return {stage:'busy'};
  try {
    if (focusStatus()?.unavailable) return {stage:'check-device'};
    const pilot=enabledFor(focusStatus());
    if (pilot && !scheduled()) return {pilot:pilotStatus(focusStatus()),executed:0};
    if (pilot && !trialStatus()) {
      const visionTrial=prepareTrial({python,active:()=>active()&&scheduled()&&enabledFor(focusStatus()),left:remaining});
      if (visionTrial) return {visionTrial,executed:0};
    }
    const scope={...env,RADAR_SCREEN_GAMES:selectedIds.join(',')};
    const phone=selectedPhone({env:scope,active,reviewPage,remaining,sleep:wait});
    const device=await refreshInventory(phone,active);
    const grant=focusStatus();
    const observeTitle=async(expected,allowed)=>{
      let pixels;
      try {
        const item=await sample({env:scope,phone,active:allowed,expected,sleep:wait,
          prompts:image=>localDiagnosis(image,remaining,{explain:true,eventTime:true}),
          onEvent:image=>{
            if(pilot && allowed() && scheduled())pixels=eventPixels(image,python,remaining);
          }});
        need(item.game===expected && selectedIds.includes(item.game) && allowed());
        const saved=save(item);
        if(pixels && saved.current.countdown && pilot && allowed() && scheduled()){
          try {rememberEvent(saved,pixels,device);} catch { /* Do not affect the observation. */ }
        }
        return saved;
      } finally {pixels?.fill(0);}
    };
    if (pilot) {
      const valid=()=>active() && enabledFor(focusStatus()) && scheduled();
      need(valid());
      const advisor=advisorStatus();
      const context={device,pilot:pilotStatus(grant),advisor,phone,active:valid,left:remaining,wait,python};
      const entry=await noticeStudy(context);
      if(entry)return {notice:entry.stage,executed:0,modelCalls:0};
      let reviewed=false;
      const series=await boardSeries({...context,visibility:auditVisibility,
        previewHand:(...args)=>previewTeaching(context,...args),
        previewBatch:(study,trace,view,images,uncovered,verified)=>
          previewTeaching(context,study,trace,images,maskedForVision,rememberBatch,{view,uncovered,verified}),
        reviewMotion:async input=>{
        reviewed=true;
        await reviewGesture(context,input);
      }});
      const still=series?.still;
      if (series && !still?.proof) {
        if (series.stage==='decoration')await examineBlock(context);
        // The ledger counts reservations. A pending reservation cannot be
        // represented as zero calls, even when no device action was performed.
        const after=reviewed?advisorStatus().budget:undefined;
        const diff=after?.requests-advisor.budget?.requests;
        const modelCalls=!reviewed?0:after?.reservedMicros===0 && [0,1].includes(diff)?diff:null;
        return {boardStudy:series.stage,executed:0,modelCalls};
      }
      if(!series && remaining()>80000){
        // A prior diagnostic crop was ambiguous. Compare fresh narrow and
        // broad readings before switching apps. No gesture can be issued by
        // this operation, and it cannot renew the original study time.
        const held=stillStatus();
        if(held?.stage==='decoration' && held.occlusion && !held.background &&
            held.contextCode===7 && [3,7].includes(held.layerHold)){
          const report=await examineBlock(context,{prior:held});
          if(report && remaining()<86000)return {boardStudy:report.stage,executed:0,modelCalls:0};
        }
      }
      let firstReview;
      if (advisor.stage==='ready' && advisor.budget?.requests===0) {
        try { firstReview={advisor,last:recent().at(-1)}; }
        catch { /* Unavailable history cannot nominate a first review. */ }
      }
      let result,postPixels,postAt;
      const onFrame=(frame,at)=>{
        if(!valid() || postPixels)return;
        const {small,pixels}=maskedForVision(frame,python,remaining);
        small.fill(0);
        postPixels=pixels;
        postAt=at;
      };
      try {
        result=await cycle({device,phone,python,active:valid,wait,left:remaining,firstReview,advisor,
          lastStudy:still?undefined:stillStatus(),
          tutorial:still?.proof,postStudy:prior=>postStudy(context,prior,{onFrame}),
          record:async (id,fact,{localOnly=false}={})=>{
            await wait(1800);
            const observation=await observeTitle(id,valid);
            if(localOnly)return observation;
            const view=observation.current;
            if (fact==='unknown' && id==='tasty' && view?.observed===false && view.reason==='unclassified' &&
                view.reading==='no-cue' && !view.guard && remaining()<20500)return {layoutTimeShort:true};
            if (fact==='unknown') await reviewUnknown({observation,active:valid,phone,python,
              game:games.find(g=>g.id===id),left:remaining,
              onBoard:(receipt,pixels,capturedAt)=>{if(valid())rememberBoard(receipt,pixels,device,capturedAt);}});
            return observation;
          },
          read:id=>entryStudy({device,phone,active:valid,inspect:inspectEntry,wanted:id})});
        if(postPixels && valid()){
          try {rememberEffect(result,postPixels,device,postAt);} catch { /* no matching receipt */ }
        }
      } finally {postPixels?.fill(0);finishStill(still);}
      return {pilot:result,executed:Number(result.outcome==='submitted')};
    }
    if (grant?.state?.stage==='manual-review' && !process.env.INVOCATION_ID) {
      const review=await entryStudy({device,phone,active:()=>active()&&focusStatus()?.since===grant.since,
        inspect:inspectEntry});
      return {review,executed:0,modelCalls:0};
    }
    const result=await rotate({phone,device,rows:recent(),active,sleep:wait,
      refresh:()=>refreshInventory(phone,active),observe:expected=>observeTitle(expected,active)});
    const output={focus:result,executed:0,modelCalls:0};
    if (result.stage==='verify-install' && active() && !process.env.INVOCATION_ID) {
      const info=await phone.explainListing(games.find(g=>g.id===result.game)).catch(()=>null);
      if (info) output.transfer={stage:info.transfer??'unknown',guards:info.guards,matched:info.titles===1,
        protect:info.protect===true};
    }
    if (result.stage==='check-focus' && result.detail==='store-window' && active() && !process.env.INVOCATION_ID) {
      output.play=await phone.storeInfo(games.find(g=>g.id===result.game)).catch(()=>null);
    }
    if (result.stage==='check-page' && ['window','layout','button','detail','title','developer','install',
        'bounds','size','metadata','identity','ambiguous','obscured'].includes(result.detail)
        && !process.env.INVOCATION_ID && active()) {
      output.shape=await phone.explainListing(games.find(g=>g.id===result.game)).catch(()=>null);
    }
    return output;
  } catch {return {stage:'check-device'};}
  finally {
    try {
      if(active() && scheduled() && enabledFor(focusStatus()) && remaining()>1400)
        updateExperience(summary(),recent());
    } catch { /* Never let a diagnostic failure change the decision or reservation. */ }
    finally {release();}
  }
}

async function main(op) {
  if (op==='status') {
    const result=summary();
    // Only the pinned user's piped status view gets the private preview.
    // Timers, action replies, daily delivery, queues and summary() never do.
    if(!process.stdout.isTTY && !scheduled() && result.enrolled && enabledFor(result.focus) && available()){
      const shot=privateBoard(result);
      if(shot)result.privateBoard=shot;
    }
    return result;
  }
  if (op==='queue') return queue();
  if (op==='enroll') return enroll(readFileSync(0,'utf8'));
  if (op==='replay') {
    if (!enabledFor(focusStatus())) return benchmark({python});
    const release=observerLock();
    if (!release)return {stage:'busy',executed:0};
    try {
      const report=await benchmark({python});
      if (!report.matchesBaseline || !trialStatus())return report;
      const end=performance.now()+59000;
      const visionTrial=trialReplay({python,active:()=>available()&&enabledFor(focusStatus()),left:()=>end-performance.now()});
      return {...report,visionTrial};
    } finally {release();}
  }
  need(op==='watch');
  access();
  const env=parse(read(config,2048));
  if (enabled()) return watchFour(env);
  const end=performance.now()+80000;
  const active=()=>performance.now()<end && available();
  const phone=privatePhone({env,active});
  const latest=save(await sample({env,phone,active}));
  let inventory='skipped';
  if (active() && latest.game && !['paused','idle','foreground','capture'].includes(latest.current.reason)) {
    try { await refreshInventory(phone,active); inventory='checked'; } catch { inventory='unavailable'; }
  }
  return {...latest,inventory,plan:plan(recent())};
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  try {
    need(process.argv.length===3 && process.getuid()!==0);
    const result=await main(process.argv[2]);
    console.log(JSON.stringify(result));
    if (result.matchesBaseline===false) process.exitCode=1;
  } catch {
    console.error('Agent unavailable. Check service directory, clips, runtime and private settings.');
    process.exitCode=1;
  }
}
