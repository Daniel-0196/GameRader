// Narrow layout of the dim animated decoration in the 720x1280 Tasty tutorial.
// Each channel must remain in the observed range at that *same* pixel. Fixed
// pixels in the patch and all pixels elsewhere are required to be identical.
import {createHash} from 'node:crypto';
import {decode} from '../kitchen.mjs';

const locks=new WeakMap();
const need=b=>{if(!b)throw Error('Frame does not match the tutorial');};
const sha=b=>createHash('sha256').update(b).digest('hex');
const x0=88,y0=90,width=120,height=150,capacity=width*height*3;
const rectOffset=(x,y)=>((y-y0)*width+x-x0)*3;

export function localized(z) {
  if (!z || z.samples<3 || z.parts?.length!==1 || z.regions?.length!==6 ||
      !z.regions.slice(1).every(n=>n===0))return false;
  const [x,y,w,h,area,peak]=z.parts[0];
  return z.bounds?.length===5 && z.bounds[0]?.join()===z.parts[0].slice(0,5).join() &&
    area===z.regions[0] && x>=x0 && x<=98 && y>=y0 && y<=99 && w>=96 && h>=120 &&
    x+w<=x0+width && y+h<=y0+height && area>=2500 && area<=15500 && peak<=60 && peak>=8;
}

function learn(f,lo,hi) {
  for(let y=y0;y<y0+height;y++)for(let x=x0;x<x0+width;x++) {
    const rgb=f.rgb(x,y);
    let off=rectOffset(x,y);
    for(let ch=0;ch<3;ch++,off++) {
      const v=rgb[ch];
      lo[off]=Math.min(v,lo[off]);
      hi[off]=Math.max(v,hi[off]);
    }
  }
}
function digest(f,lo,hi) {
  const data=Buffer.alloc(720*1280*3);
  let miss=0,peak=0;
  try {
    let k=0;
    for(let y=0;y<1280;y++) for(let x=0;x<720;x++) {
      const rgb=f.rgb(x,y);
      if(y>=y0 && y<y0+height && x>=x0 && x<x0+width) {
        let off=rectOffset(x,y);
        for(let ch=0;ch<3;ch++,off++) {
          const delta=Math.max(0,lo[off]-rgb[ch],rgb[ch]-hi[off]);
          miss+=Number(delta>0);
          peak=Math.max(peak,delta);
          data[k++]=lo[off];
        }
      } else {
        data[k++]=rgb[0];
        data[k++]=rgb[1];
        data[k++]=rgb[2];
      }
    }
    return {digest:sha(data),miss,peak};
  } finally {data.fill(0);}
}

export function lockFrames(frames,slots,box,zones) {
  need(localized(zones) && Array.isArray(slots) && slots.length===zones.samples &&
    slots.length<=18 && frames.length===18 && slots.every((v,i)=>Number.isInteger(v) &&
    v>=0 && v<frames.length && (!i || v>slots[i-1])) && box.length===4 &&
    box.every(Number.isSafeInteger) && box[1]===box[3] && box[1]>300 &&
    Math.abs(box[0]-box[2])>=80 && Math.abs(box[0]-box[2])<=99);
  const lo=Buffer.alloc(capacity,255),hi=Buffer.alloc(capacity);
  let retained=false;
  try {
    for(const png of frames) {
      const f=decode(png,{opaque:true});
      try{learn(f,lo,hi);} finally {f.clear();}
    }
    let varying=0;
    for(let i=0;i<capacity;i+=3) {
      const diff=Math.max(hi[i]-lo[i],hi[i+1]-lo[i+1],hi[i+2]-lo[i+2]);
      need(diff<=64);
      if(diff) {
        varying++;
        need(Math.max(hi[i],hi[i+1],hi[i+2])<=154);
      }
    }
    need(varying>=zones.regions[0] && varying<=15900);
    let first;
    for(const index of slots) {
      const f=decode(frames[index],{opaque:true});
      try {
        const current=digest(f,lo,hi);
        need(current.miss===0 && (!first || first===current.digest));
        first=current.digest;
      } finally {f.clear();}
    }
    const token=Object.freeze({});
    locks.set(token,{lo,hi,first,box:[...box],expires:performance.now()+37000,
      stats:{reads:0,stable:0,best:capacity,peak:255}});
    retained=true;
    return {token,first,second:first};
  } finally {
    if (!retained){lo.fill(0);hi.fill(0);}
  }
}
export function accepts(token,png,expected,box) {
  const r=locks.get(token);
  need(r && performance.now()<r.expires && expected===r.first &&
    box?.length===4 && r.box.every((v,i)=>v===box[i]) && r.stats.reads<12);
  const f=decode(png,{opaque:true});
  try {
    const result=digest(f,r.lo,r.hi);
    r.stats.reads++;
    if(result.digest!==expected)return false;
    r.stats.stable++;
    if(result.miss<r.stats.best) {
      r.stats.best=result.miss;
      r.stats.peak=result.peak;
    }
    return result.miss===0;
  } finally {f.clear();}
}
export function clearLock(token) {
  const r=locks.get(token);
  if(!r)return;
  r.lo.fill(0);r.hi.fill(0);
  locks.delete(token);
  return r.stats;
}
