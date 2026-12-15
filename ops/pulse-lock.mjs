// A narrow dim animation on the 720x1280 Tasty tutorial. Locked pixels
// are always exact. For subpixel motion verify the nearest observed pose,
// spatial support, dimness, and the independent text and button checks.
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

function learn(f,lo,hi,sample) {
  for(let y=y0;y<y0+height;y++)for(let x=x0;x<x0+width;x++) {
    const rgb=f.rgb(x,y);
    let off=rectOffset(x,y);
    for(let ch=0;ch<3;ch++,off++) {
      const v=rgb[ch];
      if(sample)sample[off]=v;
      lo[off]=Math.min(v,lo[off]);
      hi[off]=Math.max(v,hi[off]);
    }
  }
}
// One temporary normalized reference, never serialized. A change count
// says *where* a preflight failed. Equality still uses the full digest.
function changes(data,reference,[x,y,u]) {
  const a=Math.min(x,u),b=Math.max(x,u);
  const counts=[0,0,0,0,0];
  for(let p=0;p<data.length;p+=3) {
    const delta=Math.max(Math.abs(data[p]-reference[p]),Math.abs(data[p+1]-reference[p+1]),
      Math.abs(data[p+2]-reference[p+2]));
    if(!delta)continue;
    const col=(p/3)%720,row=Math.floor(p/2160);
    if(row>=y0 && row<y0+height && col>=x0 && col<x0+width){
      counts[2]++;
      counts[4]=Math.max(counts[4],delta);
    } else if(row>=y-42 && row<=y+42 && col>=a-42 && col<=b+42)counts[0]++;
    else if(row>=y-50 && row<=y+150 && col>=a-65 && col<=b+150)counts[1]++;
    else counts[3]++;
  }
  return counts;
}

function digest(f,lo,hi,sample,sealed,reference,box,init=false) {
  const data=Buffer.alloc(720*1280*3);
  let miss=0,peak=0;
  try {
    let k=0;
    for(let y=0;y<1280;y++) for(let x=0;x<720;x++) {
      const rgb=f.rgb(x,y);
      if(y>=y0 && y<y0+height && x>=x0 && x<x0+width) {
        let off=rectOffset(x,y);
        for(let ch=0;ch<3;ch++,off++) {
          if(sample)sample[off]=rgb[ch];
          const delta=Math.max(0,lo[off]-rgb[ch],rgb[ch]-hi[off]);
          miss+=Number(delta>0);
          peak=Math.max(peak,delta);
          data[k++]=sealed?.[off]?rgb[ch]:lo[off];
        }
      } else {
        data[k++]=rgb[0];
        data[k++]=rgb[1];
        data[k++]=rgb[2];
      }
    }
    if(init)reference.set(data);
    return {digest:sha(data),miss,peak,...(reference && !init?{diff:changes(data,reference,box)}:{})};
  } finally {data.fill(0);}
}

// Even a dim state must be close to one actual capture as a whole. Do
// not accept arbitrary mixtures of phases, bright additions, or changes in
// places that never animated. A single new isolated colour is not motion.
export function nearPose(sample,observed,lo,hi,audit=[]) {
  const miss=reason=>{audit[reason]=(audit[reason]||0)+1;return false;};
  need(sample.length===capacity && observed.length>=16);
  let off=0;
  for(let k=0;k<capacity;k++) {
    const v=sample[k];
    const excess=Math.max(0,lo[k]-v,v-hi[k]);
    if (!excess)continue;
    off++;
    if(excess>22 || off>1600 || v>66 || hi[k]>66)return miss(0);
    const x=Math.floor(k/3)%width,y=Math.floor(k/(3*width));
    if(x<2 || x>=width-2 || y<1 || y>=height-2)return miss(1);
    let min=lo[k],max=hi[k],moving=false;
    for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
      const p=k+(j*width+i)*3;
      moving ||= hi[p]>lo[p];
      min=Math.min(min,lo[p]);max=Math.max(max,hi[p]);
    }
    if(!moving || v<min || v>max)return miss(2);
  }
  if(off>0 && off<20)return miss(3);
  for(const prior of observed) {
    let diff=0,significant=0,strong=0,err=0,peak=0;
    for(let k=0;k<capacity;k+=3) {
      const d=Math.max(Math.abs(sample[k]-prior[k]),Math.abs(sample[k+1]-prior[k+1]),
        Math.abs(sample[k+2]-prior[k+2]));
      diff+=Number(d>0);
      significant+=Number(d>8);
      strong+=Number(d>20);
      err+=d;
      peak=Math.max(peak,d);
      if(peak>33 || diff>5200 || significant>200 || strong>32 || err>14000)break;
    }
    if(closePose(diff,significant,strong,err,peak))return true;
  }
  return miss(4);
}

// Diagnostics for the moving part of the dim patch. Each frame is held
// out in turn. The reference therefore cannot explain a colour by seeing
// that very colour in the sample under test. No coordinates leave here.
function residual(sample,observed,lo,hi) {
  let count=0,peak=0,flatChannel=0,flatPixel=0,unsupported=0,edge=0,bright=0;
  for(let k=0;k<capacity;k++){
    const v=sample[k],extra=Math.max(0,lo[k]-v,v-hi[k]);
    if(!extra)continue;
    count++;peak=Math.max(peak,extra);
    if(lo[k]===hi[k])flatChannel++;
    const base=k-k%3;
    if([0,1,2].every(c=>lo[base+c]===hi[base+c]))flatPixel++;
    if(v>66 || hi[k]>66)bright++;
    const x=Math.floor(k/3)%width,y=Math.floor(k/(3*width));
    if(x<2 || x>=width-2 || y<1 || y>=height-2){edge++;continue;}
    let moving=false;
    for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
      const p=k+(j*width+i)*3;
      if(hi[p]!==lo[p])moving=true;
    }
    if(!moving)unsupported++;
  }
  let nearest,compatible=0;
  for(const other of observed) {
    let diff=0,significant=0,strong=0,err=0,max=0;
    for(let k=0;k<capacity;k+=3){
      const d=Math.max(Math.abs(sample[k]-other[k]),Math.abs(sample[k+1]-other[k+1]),Math.abs(sample[k+2]-other[k+2]));
      if(d>0)diff++;
      if(d>8)significant++;
      if(d>20)strong++;
      err+=d;max=Math.max(max,d);
    }
    if(!nearest || err<nearest[3])nearest=[diff,significant,strong,err,max];
    if(closePose(diff,significant,strong,err,max))compatible++;
  }
  return [count,peak,flatChannel,flatPixel,unsupported,edge,bright,...nearest,compatible];
}

function closePose(diff,significant,strong,err,peak){
  return peak<=33 && diff<=5200 && significant<=200 && strong<=32 && err<=14000;
}

export function holdout(observed) {
  need(Array.isArray(observed) && observed.length>=18 && observed.length<=30 &&
    observed.every(b=>Buffer.isBuffer(b) && b.length===capacity));
  const lo=Buffer.alloc(capacity),hi=Buffer.alloc(capacity);
  const totals=[observed.length,0,0,0,0,0,0];
  try {
    for(let i=0;i<observed.length;i++){
      const other=observed.filter((_,j)=>i!==j);
      lo.fill(255);hi.fill(0);
      for(const frame of other)for(let k=0;k<capacity;k++){
        if(frame[k]<lo[k])lo[k]=frame[k];
        if(frame[k]>hi[k])hi[k]=frame[k];
      }
      const a=residual(observed[i],other,lo,hi);
      if(nearPose(observed[i],other,lo,hi))totals[1]++;
      if(!a[3])totals[2]++;
      if(a[0]>=20 && a[0]<=256 && a[1]===1)totals[3]++;
      if(a[12])totals[4]++;
      if(a[0]>=20 && a[0]<=256 && a[1]===1 && !a[3] && !a[5] && !a[6] && a[12]){
        totals[5]++;
        if(!a[4])totals[6]++;
      }
    }
    return totals;
  } finally {lo.fill(0);hi.fill(0);}
}

// This quick sample can only ask for more frames. The tap/drag proof is
// still constructed by the independent decoder over the *entire* batch.
export function likelyClear(png,box) {
  const [x,y,u,v]=box;
  if(![x,y,u,v].every(Number.isSafeInteger) || y!==v || y<300 || y>1020 ||
      Math.min(x,u)<65 || Math.max(x,u)>590 || Math.abs(x-u)<80 || Math.abs(x-u)>99)return false;
  const f=decode(png,{opaque:true});
  try {
    // A white hand covers the lower part of the objects even when the two
    // upper halves happen to look alike. Check both directions of travel.
    let white=0;
    for(let j=y+12;j<y+95;j+=3)for(let i=Math.min(x,u)-10;i<Math.max(x,u)+104;i+=3) {
      const [r,g,b]=f.rgb(i,j);
      if(Math.min(r,g,b)>=195 && ++white>155)return false;
    }
    // Coarse, offset-tolerant comparison on a sparse grid. The independent
    // image matcher will check complete objects, variance and identity.
    for(let dy=-3;dy<=3;dy++)for(let dx=-3;dx<=3;dx++) {
      let bad=0,light=0,dark=0;
      for(let j=-28;j<=28;j+=4)for(let i=-28;i<=28;i+=4) {
        const [r,g,b]=f.rgb(x+i,y+j);
        const [a,c,d]=f.rgb(u+i+dx,v+j+dy);
        if(Math.max(Math.abs(r-a),Math.abs(g-c),Math.abs(b-d))>30)bad++;
        if(r+g+b>=570)light++;
        if(r+g+b<=480)dark++;
      }
      if(bad<=30 && light>=40 && dark>=8)return true;
    }
    return false;
  } finally {f.clear();}
}

export function lockFrames(frames,slots,box,zones,coherent=false,anchors=[],spotlight=false,motion) {
  need(localized(zones) && Array.isArray(slots) && slots.length===zones.samples &&
    slots.length<=frames.length && frames.length>=18 && frames.length<=30 && slots.every((v,i)=>Number.isInteger(v) &&
    v>=0 && v<frames.length && (!i || v>slots[i-1])) && box.length===4 &&
    box.every(Number.isSafeInteger) && box[1]===box[3] && box[1]>300 &&
    Math.abs(box[0]-box[2])>=80 && Math.abs(box[0]-box[2])<=99);
  const lo=Buffer.alloc(capacity,255),hi=Buffer.alloc(capacity),observed=[];
  need(Array.isArray(anchors) && anchors.length<=12 && (coherent || !anchors.length));
  need(!spotlight || (coherent && anchors.length>0 && slots.length>=4));
  const sealed=anchors.length?Buffer.alloc(capacity):null;
  const reference=Buffer.alloc(720*1280*3);
  let retained=false;
  try {
    for(const png of frames) {
      const f=decode(png,{opaque:true});
      const sample=coherent?Buffer.alloc(capacity):null;
      if(sample)observed.push(sample);
      try{learn(f,lo,hi,sample);} finally {f.clear();}
    }
    // Re-evaluate stationary counters directly from the input PNGs.
    // Keep them in the digest so no later pose can alter even one channel.
    for(const rect of anchors) {
      need(rect.length===4 && rect.every(Number.isSafeInteger));
      const [x,y,w,h]=rect;
      need(x>=80 && x+w===width && w>0 && y>=105 && h>0 && h<=35 && y+h<=height);
      for(let r=y;r<y+h;r++)for(let i=(r*width+x)*3;i<(r+1)*width*3;i++) {
        need(lo[i]===hi[i]);
        sealed[i]=1;
      }
    }
    let varying=0;
    for(let i=0;i<capacity;i+=3) {
      const diff=Math.max(hi[i]-lo[i],hi[i+1]-lo[i+1],hi[i+2]-lo[i+2]);
      need(diff<=64);
      // When a clipped numeral is protected by the tutorial aperture,
      // seal every static pixel in the surrounding HUD, not only the glyph.
      if(spotlight && !diff && !sealed[i])sealed.fill(2,i,i+3);
      if(diff) {
        varying++;
        need(Math.max(hi[i],hi[i+1],hi[i+2])<=(coherent?66:154));
      }
    }
    need(varying>=zones.regions[0] && varying<=15900);
    let first;
    for(const index of slots) {
      const f=decode(frames[index],{opaque:true});
      try {
        const current=digest(f,lo,hi,null,sealed,!first?reference:null,box,!first);
        need(current.miss===0 && (!first || first===current.digest));
        first=current.digest;
      } finally {f.clear();}
    }
    const token=Object.freeze({});
    const evaluation=spotlight?{holdout:holdout(observed),distances:[],margin:[]}:{};
    locks.set(token,{lo,hi,observed,sealed,reference,first,box:[...box],expires:performance.now()+37000,
      timing:[],motion:spotlight?motion:undefined,
      stats:{reads:0,stable:0,best:capacity,peak:255,audit:[0,0,0,0,0],changes:[],...evaluation}});
    retained=true;
    return {token,first,second:first};
  } finally {
    if (!retained){reference.fill(0);lo.fill(0);hi.fill(0);for (const s of observed)s.fill(0);}
  }
}
export function accepts(token,png,expected,box,timing) {
  const r=locks.get(token);
  need(r && performance.now()<r.expires && expected===r.first &&
    box?.length===4 && r.box.every((v,i)=>v===box[i]) && r.stats.reads<12);
  const f=decode(png,{opaque:true});
  const sample=r.observed.length?Buffer.alloc(capacity):null;
  try {
    const result=digest(f,r.lo,r.hi,sample,r.sealed,r.reference,box);
    r.stats.reads++;
    r.stats.changes.push(result.diff);
    if(r.motion && Number.isFinite(timing?.at) && Number.isFinite(timing.ms) && timing.ms>0)
      r.timing.push({at:timing.at,ms:timing.ms,visible:!result.diff[0] && !result.diff[1] && !result.diff[3]});
    // A large new area outside the demonstrated gesture is a new scene.
    // Even if it disappears, an old proposal cannot become current again.
    if(result.diff[3]>1024)r.stale=true;
    if(r.stats.margin && result.diff[2] && !result.diff[0] && !result.diff[1] && !result.diff[3]) {
      // Split a failed stationary-pixel check into explicit OCR rectangles,
      // contacts with the measured moving boundary and remote changes.
      let pin=0,rim=0,other=0;
      for(let k=0;k<capacity;k+=3) {
        if(!r.sealed[k] || (sample[k]===r.lo[k] && sample[k+1]===r.lo[k+1] && sample[k+2]===r.lo[k+2]))continue;
        if(r.sealed[k]===1){pin++;continue;}
        const x=(k/3)%width,y=Math.floor(k/(3*width));
        let adjacent=false;
        if(x>0 && x<width-1 && y>0 && y<height-1) {
          for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++)
            if(!r.sealed[k+3*(dx+dy*width)])adjacent=true;
        }
        if(adjacent)rim++;else other++;
      }
      const probe=residual(sample,r.observed,r.lo,r.hi);
      r.stats.margin.push([pin,rim,other,probe[0],probe[1],probe[12]]);
    }
    if(r.stale || result.digest!==expected)return false;
    r.stats.stable++;
    if(result.miss<r.stats.best) {
      r.stats.best=result.miss;
      r.stats.peak=result.peak;
    }
    if(r.stats.distances)r.stats.distances.push(residual(sample,r.observed,r.lo,r.hi));
    return sample?nearPose(sample,r.observed,r.lo,r.hi,r.stats.audit):result.miss===0;
  } finally {f.clear();sample?.fill(0);}
}
export function clearLock(token) {
  const r=locks.get(token);
  if(!r)return;
  r.lo.fill(0);r.hi.fill(0);r.sealed?.fill(0);r.reference.fill(0);
  for (const s of r.observed)s.fill(0);
  locks.delete(token);
  return r.stats;
}

// Estimate the interval between unobstructed views from this batch only.
// A timing prediction can postpone a capture but can never authorize input.
// Include every frame in the subsequent independent decoder and policy.
export function phaseDelay(samples,motion,base,now) {
  if(samples.length<4 || !motion?.tracked || motion.votes?.length<2)return base;
  const recent=samples.slice(-12);
  if(!recent.some(s=>s.visible))return base;
  const widths=motion.votes.map(v=>v[1]);
  const initial=5000*widths.reduce((a,b)=>a+b,0)/(motion.tracked*widths.length);
  if(!(initial>=1300 && initial<=3100))return base;
  const latencies=recent.slice(-5).map(s=>s.ms).sort((a,b)=>a-b);
  const latency=latencies[Math.floor(latencies.length/2)];
  if(latency<90 || latency>1450)return base;
  const due=now+latency;
  const weights=new Float64Array(21);
  let total=0;
  // Use both clear and obstructed observations. Multiple plausible hand
  // periods vote on the best point to sample in the next 900 ms.
  for(let period=Math.max(1350,initial*.74);period<Math.min(3100,initial*1.27);period+=25) {
    for(let p=0;p<period;p+=65) {
      let error=2.0*Math.abs((period-initial)/initial);
      for(const hit of recent){
        const phase=Math.abs((due+p-hit.at)%period)/period;
        const dist=Math.min(phase,1-phase);
        const cost=hit.visible?(dist-.088)*14:(.15-dist)*14;
        error+=Math.min(1.8,Math.max(0,cost));
      }
      const weight=Math.exp(-error*1.8);
      total+=weight;
      for(let i=0;i<weights.length;i++){
        const delta=Math.abs(i*45-p)/period;
        weights[i]+=weight*Math.max(0,1-6*Math.min(delta,1-delta));
      }
    }
  }
  let k=0;
  for(let i=1;i<weights.length;i++)if(weights[i]-.004*i*total>weights[k]-.004*k*total)k=i;
  if(weights[k]<.26*total || weights[k]-weights[Math.round(base/45)]<.13*total)return base;
  return k*45;
}

// Timing only. Retain the original cadence until two fully unobstructed
// views have been seen. All deadlines and input checks remain independent.
export function returnGap(samples,motion,base,now,left){
  if(left<2600 || samples.filter(s=>s.visible).length<2)return base;
  return phaseDelay(samples,motion,base,now);
}
export function readbackGap(token,base,now,left) {
  const r=locks.get(token);
  if(!r?.motion || r.stale || r.timing.length!==r.stats.reads)return base;
  return returnGap(r.timing,r.motion,base,now,Math.min(left,r.expires-now));
}
