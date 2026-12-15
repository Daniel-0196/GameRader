// Server-side observation worker. No gestures, remote inference or message delivery.
import {randomUUID} from 'node:crypto';
import {constants, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync,
  unlinkSync, writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {clock, games} from '../history.mjs';
import {privatePhone} from '../private-phone.mjs';
import {inspector, observe, settings} from './guide-status.mjs';
import {readReceipt} from './tutorial-receipt.mjs';
import {benchmark} from './agent-replay.mjs';

const python = fileURLToPath(new URL('../../venv/bin/python',import.meta.url));
const digest = '7224463e610f7333957395724cf282c0b5641aaee16a64930cf0a5737b8ed053';
const ids = ['yumtopia','flambe','seaside'];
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
  need(list.length===new Set(list).size && list.every(id=>ids.includes(id)));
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

export async function sample({env,active,phone,inspect=inspector(python,digest),prompts,sleep}) {
  let game=null, reason='idle';
  const done=current=>({source:'foreground',game,current,...decision(current),executed:0,modelCalls:0});
  try {
    if (!active()) return done({observed:false,reason:'paused'});
    need(await phone.checkIdle()===true && active());
    reason='foreground';
    const id=await phone.visibleGame();
    need(active() && ids.includes(id) && env.RADAR_SCREEN_GAMES.split(',').includes(id));
    game=id;
    const target=games.find(g=>g.id===id);
    const result=await observe({phone,target,active,inspect,prompts,sleep});
    return done(active()?result:{observed:false,reason:'paused'});
  } catch { return done({observed:false,reason}); }
}

// One small file per slot. Retain only the last 96 observations, never frames.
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
      : ['hint-event','hint-order','hint-merge','hint-continue','hint-instruction'].includes(c.phase) &&
        c.cost==='unknown'));
    current={observed:true,phase:c.phase,cost:c.cost};
  } else {
    need(['idle','paused','foreground','capture','screen','loading','cost-or-guard',
      'detector','unclassified','disagreement'].includes(c.reason));
    current={observed:false,reason:c.reason};
  }
  return {source,game,current,...decision(current),executed,modelCalls};
}
export function save(row,date=new Date()) {
  access();
  const name=directory+'/'+date.getTime()+'-'+randomUUID()+'.json';
  const data={at:date.toISOString(),previous:previous(),...redact(row)};
  writeFileSync(name+'.tmp',JSON.stringify(data)+'\n',{flag:'wx',mode:0o600,flush:true});
  renameSync(name+'.tmp',name);
  for (const old of records().slice(0,-96)) unlinkSync(directory+'/'+old);
  return data;
}

export function daily(day) {
  let db;
  try {
    db=new DatabaseSync('radar.sqlite',{readOnly:true});
    const rows=db.prepare("SELECT source,count(*) total,sum(error='') ok FROM observations WHERE day=? AND source IN ('screen','store') GROUP BY source").all(day);
    const states=db.prepare("SELECT state FROM delivery WHERE day=?").all(day);
    return {day,rows,delivery:states.map(({state})=>['pending','sent','uncertain'].includes(state)?state:'other')};
  } catch {return {day,unavailable:true};}
  finally { db?.close(); }
}

// Compact the same cue across consecutive checks so that waiting on one
// tutorial all day cannot outweigh genuinely different observation gaps.
export function queue() {
  access();
  const entries=new Map();
  let last='', samples=0, repeated=0, skipped=0;
  for (const file of records().slice(-96)) {
    const {game,current,retest}=redact(JSON.parse(read(directory+'/'+file,2048)));
    samples++;
    if (!game || current.reason==='paused') { skipped++; last=''; continue; }
    const cue=game+'/'+(current.phase||current.reason);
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
  const files=records();
  data.retained=files.length;
  if (files.length) {
    const saved=JSON.parse(read(directory+'/'+files.at(-1),2048));
    const {at}=saved;
    need(typeof at==='string' && new Date(at).toISOString()===at);
    const {game,current:c}=redact(saved);
    const status=c.observed?c.phase:c.reason;
    data.last={game,at,status,...decision(c)};
  }
  return data;
}

async function main(op) {
  if (op==='status') return summary();
  if (op==='queue') return queue();
  if (op==='enroll') return enroll(readFileSync(0,'utf8'));
  if (op==='replay') return benchmark({python});
  need(op==='watch');
  access();
  const env=parse(read(config,2048));
  const end=performance.now()+80000;
  const active=()=>performance.now()<end && available();
  const phone=privatePhone({env,active});
  return save(await sample({env,phone,active}));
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
