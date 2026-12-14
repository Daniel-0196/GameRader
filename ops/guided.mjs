// Supervised, single-use steps on the pinned test handset. The reference is derived
// locally from the operator's previous reviewed movie. Never pass model output here.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { decode } from '../kitchen.mjs';
import { privatePhone } from '../private-phone.mjs';
import { localPrompts } from '../prompts.mjs';
import { guidedRecording, guideInput, movieOK } from './clip.mjs';

function feature(image, gesture) {
  const args=guideInput(gesture);
  if (!args) throw Error();
  const frame=decode(image);
  const levels=[];
  function grid(x,y,w,h,n,m) {
    for(let row=0;row<m;row++) for(let col=0;col<n;col++) {
      let sum=0, total=0;
      for(let v=y+row*h;v<y+(row+1)*h;v+=2) for(let u=x+col*w;u<x+(col+1)*w;u+=2) {
        const [r,g,b]=frame.rgb(u,v);
        sum+=(r+2*g+b)/4;
        total++;
      }
      levels.push(Math.round(sum/total/17));
    }
  }
  try {
    grid(0,0,60,80,12,16);
    if (gesture === 'continue') {
      grid(304,640,40,12,8,8);
      grid(481,738,19,5,8,8);
    } else {
      for (const at of [1,3]) grid(+args[at]-36,+args[at+1]-36,9,9,8,8);
    }
    return levels;
  } finally { frame.clear(); }
}

export function signature(image,gesture) {
  return Buffer.from(feature(image,gesture).map(v=>v.toString(16)).join(''),'hex').toString('base64url');
}
export function distances(image,{gesture,reference}) {
  if(!/^[a-zA-Z0-9_-]{214}$/.test(reference)) throw Error();
  const expected=[...Buffer.from(reference,'base64url').toString('hex')].map(x=>parseInt(x,16));
  const delta=feature(image,gesture).map((v,i)=>Math.abs(v-expected[i]));
  const avg=(a,b)=>Math.round(100*delta.slice(a,b).reduce((s,x)=>s+x,0)/(b-a));
  return [avg(0,192),avg(192,256),avg(256,320)];
}
export function assess(image,profile,scan=localPrompts) {
  const [board,from,to]=distances(image,profile);
  const hints=scan(image);
  const blocked=['loading','hold'].some(tag=>hints.includes(tag));
  console.log('review',board,from,to,blocked?'hold':'clear');
  if (blocked || board>45) return 'stop';
  if (from<=65 && to<=65) return 'match';
  // Live review of the second bag tutorial established a moving hint over
  // the destination. Only wait on this exact step. Never act on this frame.
  if (profile.gesture==='pair-2434' && from<=65 && to>65 && to<=125) return 'moving';
  return 'stop';
}
export function verify(image,profile,scan=localPrompts) {
  return assess(image,profile,scan)==='match';
}
async function main([name,gesture,previous,checksum,reference]) {
  process.umask(0o077);
  const root=process.env.RADAR_DATA,dir=process.env.GR_CLIP_DIR;
  if (!/^(kitchen|(?:guide|merge)[1-9])$/.test(previous) || !/^[0-9a-f]{64}$/.test(checksum) ||
      !root || !dir || (statSync(dir).mode&0o077)) throw Error();
  const bytes=readFileSync(join(dir,previous+'.mp4'));
  try {
    if (!movieOK(bytes) || createHash('sha256').update(bytes).digest('hex')!==checksum) throw Error();
  } finally { bytes.fill(0); }
  const stop=Date.now()+75000;
  const active=()=>existsSync(root)&&!existsSync(join(root,'pause'))&&!existsSync(join(dir,'pause'))&&Date.now()<stop;
  if (!active() || existsSync(join(dir,name+'.reserved'))) throw Error();
  const phone=privatePhone({active});
  await guidedRecording({phone,dir,active,profile:{name,gesture,reference},assess});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(()=>{ console.log('guide stopped'); process.exitCode=1; });
}
