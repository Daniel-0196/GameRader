// Local, single-use evidence for two verified entry screens. No OCR,
// images or action parameters are returned by the public observer status.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {decode} from '../kitchen.mjs';
import {selectedGames} from '../phone-catalog.mjs';

const tickets=new WeakMap();
const need=ok=>{if(!ok)throw Error('Unverified title screen');};
export const titleStages=Object.freeze(['choice','geometry','label','layout','button','price','moved',
  'unavailable','time','foreground','scene','matched','declined','reserved','sent','departed','same','unverified']);
export const titleNotes=Object.freeze(['price-text','extra-text','other-action','near-number','repeat-agree',
  'mark-context','optional-text','charge-label','charge-unit','decimal-value','version-position','version-context',
  'image','reader','pipe','worker','timeout','invalid','decode','target']);
const versions={foodstars:'1.60.0',gossip:'4.14.0'};

export function titleScan(row) {
  const max=[5,100,20,2,1,4,4,4];
  if([19,20,24,29].includes(row?.length))max.push(1,30,30,100,1,1,1,1,3,3,3);
  if(row?.length===20)max.push(0);
  if(row?.length===24)max.push(1,1,2,2,2);
  if(row?.length===29)max.push(1,1,1,1,1,1,1,2,2,2);
  if(!Array.isArray(row) || row.length!==max.length || !max.every((n,i)=>
    Number.isInteger(row[i]) && row[i]>=0 && row[i]<=n) || !row[0] || !row[2])return;
  return row.slice();
}

function examine(input,python,id) {
  const file=fileURLToPath(new URL('./intro.py',import.meta.url));
  return JSON.parse(execFileSync(python,['-I','-B',file,id],{input,timeout:16500,maxBuffer:512,
    cwd:'/',killSignal:'SIGKILL',stdio:['pipe','pipe','ignore'],env:{LANG:'C.UTF-8',PATH:'/usr/bin:/bin',
      HOME:'/nonexistent',OMP_THREAD_LIMIT:'1',OPENBLAS_NUM_THREADS:'1'}}));
}

function sample(image,[x,y,w,h]) {
  const scene=Buffer.alloc(90*160*3),button=Buffer.alloc(w*h*3);
  const frame=decode(image,{opaque:true});
  try {
    let at=0;
    for(let row=y;row<y+h;row++)for(let col=x;col<x+w;col++) {
      const rgb=frame.rgb(col,row);
      for(const v of rgb)button[at++]=v;
    }
    at=0;
    for(let row=4;row<1280;row+=8)for(let col=4;col<720;col+=8) {
      const rgb=frame.rgb(col,row);
      for(const v of rgb)scene[at++]=v;
    }
    return {scene,digest:createHash('sha256').update(button).digest('hex')};
  } finally {frame.clear();button.fill(0);}
}

// Background animation is allowed. An overlay, dimming, or replacing even
// a small section of the screen must invalidate the live button.
function stable(a,b) {
  const tiles=new Uint16Array(9*16);
  let changed=0,total=0;
  for(let i=0;i<90*160;i++) {
    const p=i*3;
    const d=Math.max(Math.abs(a[p]-b[p]),Math.abs(a[p+1]-b[p+1]),Math.abs(a[p+2]-b[p+2]));
    total+=d;
    if(d>32) {
      changed++;
      if(++tiles[Math.floor(i/900)*9+Math.floor(i%90/10)]>36)return false;
    }
  }
  return changed<=720 && total<=90*160*7;
}

export async function inspectTitle({device,phone,active,wait,left,python,id='foodstars'},inspect=examine) {
  if(!Object.hasOwn(versions,id))return {stage:'unavailable'};
  const game=selectedGames.find(g=>g.id===id);
  const app=device?.apps?.find(a=>a.game===game.id);
  if(app?.playInstalled!==true || app.version!==versions[id])return {stage:'unavailable'};
  if(left()<26000)return {stage:'time'};
  let stage='foreground',note,stream,retained=false;
  const chunks=[],samples=[];
  try {
    need(active() && await phone.checkIdle()===true && await phone.visibleGame()===game.id &&
      await phone.launchState(game)==='target');
    for(let i=0;i<2;i++) {
      if(i)await wait(750);
      need(active() && await phone.foreground(game)===true && active());
      const image=await phone.capture(game);
      const size=Buffer.alloc(4);
      chunks.push(size,image);
      need(active() && image.length<=6*1024**2 && image.readUInt32BE(16)===720 && image.readUInt32BE(20)===1280);
      size.writeUInt32BE(image.length);
    }
    const at=performance.now();
    need(active() && await phone.foreground(game)===true && active());
    if(left()<21000)return {stage:'time'};
    stage='unavailable';
    note='worker';
    stream=Buffer.concat(chunks);
    const result=inspect(stream,python,id);
    if(['choice','geometry','label','layout','button','price','moved','unavailable'].includes(result.stage))
      return {stage:result.stage,...(titleNotes.includes(result.note)?{note:result.note}:{}),
        ...(id==='foodstars' && result.stage==='price' && result.note==='charge-unit' &&
           titleScan(result.scan)?{scan:titleScan(result.scan)}:{})};
    note='invalid';
    need(result.stage==='matched' && Array.isArray(result.box) && result.box.length===4 &&
      result.box.every(Number.isSafeInteger));
    note='target';
    const [x,y,w,h]=result.box;
    need(x>=6 && x+w<=714 && y>=480 && y+h<=1220);
    if(id==='foodstars')need(w>=80 && w<=288 && h>=36 && h<=119 && Math.abs(x+w/2-360)<=100);
    else need(w>=145 && w<=620 && h>=48 && h<=184 && Math.abs(x+w/2-360)<=62);
    note='decode';
    for(const i of [1,3])samples.push(sample(chunks[i],result.box));
    if(samples[0].digest!==samples[1].digest)return {stage:'moved'};
    if(!stable(samples[0].scene,samples[1].scene))return {stage:'scene'};
    stage='foreground';
    need(active() && await phone.foreground(game)===true && active());
    if(left()<11000 || performance.now()-at>18000)return {stage:'time'};
    const ticket=Object.freeze({});
    const box=Object.freeze([...result.box]);
    const first=samples[0].digest;
    tickets.set(ticket,{id,at,samples,box,first});
    retained=true;
    return {stage:'matched',ticket,box,first,second:first};
  } catch(error) {
    if(stage!=='unavailable')return {stage};
    return {stage,note:error?.code==='EPIPE'?'pipe':error?.code==='ETIMEDOUT'?'timeout':note};
  } finally {
    stream?.fill(0);
    for(const b of chunks)b.fill(0);
    if(!retained)for(const {scene} of samples)scene.fill(0);
  }
}

export function releaseTitle(ticket) {
  const entry=tickets.get(ticket);
  tickets.delete(ticket);
  if(entry)for(const {scene} of entry.samples)scene.fill(0);
}

export function matchTitle(ticket,image,digest,box,id='foodstars') {
  const entry=tickets.get(ticket);
  if(!entry)return false;
  let check;
  try {
    const age=performance.now()-entry.at;
    if(id!==entry.id || age<0 || age>24500 || entry.first!==digest || box.length!==4 ||
      !entry.box.every((v,i)=>v===box[i]))return false;
    check=sample(image,entry.box);
    return check.digest===digest && entry.samples.every(s=>stable(s.scene,check.scene));
  } catch {return false;}
  finally {check?.scene.fill(0);releaseTitle(ticket);}
}
