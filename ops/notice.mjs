// Blocked entry investigation is observation-only. Persistence is deliberately
// separate from the action ledger. No function here issues a gesture.
import {execFileSync} from 'node:child_process';
import {constants,lstatSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {selectedGames} from '../phone-catalog.mjs';
const targets=new Map([['gossip','4.14.0'],['foodstars','1.60.0']]);
const tags=new Set(['notice','optional','sensitive','account','amount','symbol','store','rule','agree','data','play','cost']);
const names=new Set(['accept','agree','i-agree','i-accept','accept-play','agree-play','play','start',
  'continue','accept-all','agree-all','yes','ok','got-it','confirm','next','agree-continue','accept-continue','blank','other']);
const need=b=>{if(!b)throw Error('Unverified entry');};
const count=(n,limit)=>{need(Number.isInteger(n) && n>=0 && n<=limit);return n;};
function info(p) {
  need(names.has(p.choice) && Array.isArray(p.tags) && p.tags.length<=tags.size && p.tags.every(t=>tags.has(t)));
  return {choice:p.choice,words:count(p.words,500),conf:count(p.conf,100),tags:[...new Set(p.tags)]};
}
function marks(m) {
  need(['inside','near','apart','unknown'].includes(m.relation) && typeof m.digits==='boolean' &&
    Array.isArray(m.probes) && [0,4].includes(m.probes.length));
  return {relation:m.relation,digits:m.digits,probes:m.probes.map(p=>{
    need(Array.isArray(p.tags) && p.tags.length<=tags.size && p.tags.every(v=>tags.has(v)) && typeof p.digits==='boolean');
    return {tags:[...new Set(p.tags)],digits:p.digits,confidence:count(p.confidence,100)};
  })};
}
function page(p) {
  need(['none','word','surface'].includes(p.basis) && p.button?.length===(p.basis==='none'?0:4) &&
    p.labels?.length===2 && p.symbols?.length===2);
  return {basis:p.basis,controls:count(p.controls,12),squares:count(p.squares,20),
    labels:p.labels.map(info),button:p.button.map(info),...(p.marks?{marks:marks(p.marks)}:{}),
    symbols:p.symbols.map(row=>{
      need(Array.isArray(row) && row.length===3);
      return [count(row[0],12),count(row[1],100),count(row[2],1)];
    })};
}
export function summarize(p) {
  if(['unavailable','foreground','time'].includes(p?.stage))return {stage:p.stage};
  need(p?.stage==='measured' && p.frames?.length===2 && typeof p.sameFrame==='boolean' &&
    typeof p.sameRegion==='boolean');
  return {stage:p.stage,frames:p.frames.map(page),sameFrame:p.sameFrame,sameRegion:p.sameRegion};
}
function path(game){need(targets.has(game));return 'observer/notice-'+game+'.json';}
const iso=s=>typeof s==='string' && new Date(s).toISOString()===s;
function load(game) {
  try {
    const f=path(game),s=lstatSync(f);
    need(s.isFile() && s.size<=6000 && s.uid===process.getuid() && !(s.mode&0o077) && s.nlink===1);
    const raw=JSON.parse(readFileSync(f,{flag:constants.O_RDONLY|constants.O_NOFOLLOW,encoding:'utf8'}));
    const {at,sourceAt,version}=raw;
    need(iso(at) && iso(sourceAt) && version===targets.get(game) && raw.game===game);
    return {game,version,at,sourceAt,...summarize(raw)};
  } catch {return null;}
}
export function notices() {
  return [...targets.keys()].map(load).filter(Boolean);
}
function save(row,data) {
  const game=row.game,file=path(game);
  const tmp=file+'.'+randomUUID();
  const out={game,version:targets.get(game),at:new Date().toISOString(),sourceAt:row.at,...summarize(data)};
  writeFileSync(tmp,JSON.stringify(out),{mode:0o600,flag:'wx',flush:true});
  renameSync(tmp,file);
  return out;
}
export function noticeTarget({pilot,device},now=Date.now()) {
  if(!pilot?.enabled || !pilot.updated || pilot.games.some(r=>r.reason==='ledger' ||
      ['submitted','pending'].includes(r.outcome)))return;
  const row=pilot.games.find(r=>r.at===pilot.updated);
  if(!row || !targets.has(row.game) || row.fact!=='blocked' || row.outcome!=='guard' ||
     row.decision!=='hold' || !['data','purchase','ambiguous','consent'].includes(row.reason) ||
     !iso(row.at) || Date.parse(row.at)>now || now-Date.parse(row.at)>20*60000)return;
  const app=device.apps.find(a=>a.game===row.game);
  if(!app?.playInstalled || app.version!==targets.get(row.game))return;
  const previous=load(row.game);
  if(previous && (previous.sourceAt===row.at || now-Date.parse(previous.at)<4*3600_000))return;
  return row;
}
function inspect(input,python) {
  const file=fileURLToPath(new URL('./notice_view.py',import.meta.url));
  return JSON.parse(execFileSync(python,['-I','-B',file],{input,timeout:24000,maxBuffer:6000,
    cwd:'/',killSignal:'SIGKILL',stdio:['pipe','pipe','ignore'],env:{LANG:'C.UTF-8',PATH:'/usr/bin:/bin',
      HOME:'/nonexistent',OMP_THREAD_LIMIT:'1',OPENBLAS_NUM_THREADS:'1'}}));
}
export async function noticeStudy(ctx,measure=inspect) {
  const {phone,left,active,python,wait}=ctx;
  if(!active() || left()<42000)return;
  const row=noticeTarget(ctx);
  if(!row)return;
  const game=selectedGames.find(g=>g.id===row.game);
  const chunks=[];
  let stream,stage='foreground';
  try {
    need(await phone.checkIdle()===true && active());
    if(await phone.visibleGame()!==row.game)return;
    need(await phone.launchState(game)==='target' && active());
    for(let i=0;i<2;i++) {
      if(i)await wait(750);
      need(active() && await phone.foreground(game) && active());
      const frame=await phone.capture(game);
      const n=Buffer.alloc(4);
      chunks.push(n,frame);
      need(active() && frame.length<=6*1024**2 && frame.readUInt32BE(16)===720 && frame.readUInt32BE(20)===1280);
      n.writeUInt32BE(frame.length);
    }
    need(active() && await phone.foreground(game) && active());
    if(left()<25500){stage='time';throw Error();}
    stage='unavailable';
    stream=Buffer.concat(chunks);
    const data=summarize(measure(stream,python));
    stage='foreground';
    need(active() && await phone.foreground(game) && active());
    return save(row,data);
  } catch {
    if(active())return save(row,{stage});
  } finally {
    stream?.fill(0);
    for (const b of chunks)b.fill(0);
  }
}
