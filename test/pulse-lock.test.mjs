import {test} from 'node:test';
import assert from 'node:assert/strict';
import {crc32,deflateSync} from 'node:zlib';
import {lockFrames,clearLock,accepts,localized} from '../ops/pulse-lock.mjs';

function chunk(type,bytes) {
  const b=Buffer.alloc(bytes.length+12);
  b.writeUInt32BE(bytes.length);b.write(type,4);bytes.copy(b,8);
  b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);
  return b;
}
function png(level,change,fixed=false) {
  const header=Buffer.alloc(13);
  header.writeUInt32BE(720);header.writeUInt32BE(1280,4);
  header[8]=8;header[9]=6;
  const stride=720*4+1,raw=Buffer.alloc(stride*1280);
  for(let y=0;y<1280;y++)for(let x=0;x<720;x++) {
    const p=y*stride+4*x+1;
    const moving=x>=91 && x<204 && y>=92 && y<237 && ((x+y)%3!==0) &&
      !(fixed && x>=191 && y>=212 && y<232);
    raw[p]=moving?level:96;
    raw[p+1]=moving?level+2:138;
    raw[p+2]=52;raw[p+3]=255;
  }
  if(change) {
    const [x,y,c,v]=change;
    raw[y*stride+4*x+1+c]=v;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(raw,{level:1})),chunk('IEND',Buffer.alloc(0))]);
}
const box=[270,740,359,740];
const bounds=[91,92,113,145,10923];
const zones={samples:3,parts:[[...bounds,34]],bounds:Array(5).fill(bounds),regions:[10923,0,0,0,0,0]};
const frames=()=>[png(32),png(51),png(66),...Array(15).fill(png(48))];

test('a measured pulse binds the decision to a fresh colour range per channel and all other pixels',()=>{
  const {first,second,token}=lockFrames(frames(),[0,1,2],box,zones);
  assert.equal(first,second);
  assert.equal(JSON.stringify(token),'{}');
  assert.throws(()=>accepts({},png(40),first,box));
  assert.throws(()=>accepts(token,png(40),first,[100,400,190,400]));
  assert.throws(()=>accepts(token,png(40),'7'.repeat(64),box));
  assert.equal(accepts(token,png(40),first,box),true);
  // Top counter, source, prompt, a single fixed channel inside the animation,
  // newly enabled button elsewhere, and a new colour outside its range.
  for (const change of [[150,51,1,139],[270,740,1,140],[385,904,0,2],[100,101,1,132],
    [642,552,1,197],[100,100,0,67],[100,100,2,53]]) {
    assert.equal(accepts(token,png(40,change),first,box),false);
  }
  assert.throws(()=>accepts(token,png(40,[100,100,3,240]),first,box));
  const summary=clearLock(token);
  assert.equal(summary.reads,8);assert.equal(summary.best,0);
  assert.throws(()=>accepts(token,png(40),first,box));
});

test('one changed board pixel in the source batch or a non-local motion area precludes a lock',()=>{
  const batch=frames();
  batch[2]=png(66,[385,718,0,33]);
  assert.throws(()=>lockFrames(batch,[0,1,2],box,zones));
  for (const p of [{parts:[[10,10,120,135,13500,40]]},{parts:[[...bounds,99]]},
    {regions:[10923,1,0,0,0,0]},{samples:2}])assert.ok(!localized({...zones,...p}));
  batch[2]=png(132);
  assert.throws(()=>lockFrames(batch,[0,1,2],box,zones));
  assert.throws(()=>lockFrames(batch,[0,0,1],box,zones));
});

import {nearPose,holdout} from '../ops/pulse-lock.mjs';

test('compare one actual dim pose, never a new button or a collage of different phases',()=>{
  const size=120*150*3;
  const lo=Buffer.alloc(size,28),hi=Buffer.alloc(size,56);
  const prior=Buffer.alloc(size,33), sample=Buffer.from(prior);
  const observed=Array(18).fill(prior);
  assert.equal(nearPose(sample,observed,lo,hi),true);
  sample.fill(49,size/2);
  assert.equal(nearPose(sample,observed,lo,hi),false);
  sample.fill(33);
  sample[4000]=120;
  assert.equal(nearPose(sample,observed,lo,hi),false);
  sample[4000]=57;
  assert.equal(nearPose(sample,observed,lo,hi),false);
  sample[4000]=33;
  for(let k=2910;k<3210;k+=3) {
    sample[k]=42;
    hi[k]=41;
  }
  assert.equal(nearPose(sample,observed,lo,hi),true);
  sample[1900]=68;
  assert.equal(nearPose(sample,observed,lo,hi),false);
});

test('reading a static marginal counter requires equality over the full batch and on device readback',()=>{
  const pictures=[png(32,null,true),png(52,null,true),png(62,null,true),...Array(15).fill(png(48,null,true))];
  const b=[91,92,113,145,10400];
  const z={...zones,parts:[[...b,34]],bounds:Array(5).fill(b),regions:[10400,0,0,0,0,0]};
  const options=[[103,122,17,20]];
  const lock=()=>lockFrames(pictures,[0,1,2],box,z,true,options);
  const {first,token}=lock();
  assert.ok(accepts(token,pictures[0],first,box));
  assert.equal(accepts(token,png(32,[193,216,0,95],true),first,box),false);
  assert.equal(clearLock(token).stable,1);
  assert.throws(()=>lockFrames(pictures,[0,1,2],box,z,true,[[102,122,17,20]]));
  pictures[17]=png(48,[193,216,0,95],true);
  assert.throws(lock);
});

test('aperture proof seals every unchanged component of the dim area and requires four distinct captures',()=>{
  const data=[png(32,null,true),png(52,null,true),png(62,null,true),...Array(15).fill(png(48,null,true))];
  const b=[91,92,113,145,10400];
  const z={...zones,samples:4,parts:[[...b,34]],bounds:Array(5).fill(b),regions:[10400,0,0,0,0,0]};
  const anchor=[[103,122,17,20]];
  const {token,first}=lockFrames(data,[0,1,2,3],box,z,true,anchor,true);
  assert.ok(accepts(token,data[0],first,box));
  assert.equal(accepts(token,png(32,[193,216,0,95],true),first,box),false);
  assert.equal(accepts(token,png(32,[109,101,0,95],true),first,box),false);
  assert.equal(clearLock(token).stable,1);
  assert.throws(()=>lockFrames(data,[0,1,2,3],box,z,true,[],true));
  assert.throws(()=>lockFrames(data,[0,1,2],box,{...z,samples:3},true,anchor,true));
});

import {likelyClear} from '../ops/pulse-lock.mjs';
test('approximate frame sampling cannot count flat backgrounds or a covering hand',()=>{
  assert.equal(likelyClear(png(52),box),false);
  assert.equal(likelyClear(png(52),[270,740,800,740]),false);
  const image=(hand)=>{
    const header=Buffer.alloc(13);
    header.writeUInt32BE(720);header.writeUInt32BE(1280,4);
    header[8]=8;header[9]=2;
    const raw=Buffer.alloc(2161*1280);
    for(const x of [270,359])for(let y=711;y<770;y++)for(let i=x-29;i<x+30;i++){
      const offset=y*2161+1+3*i;
      raw.set((y<728||i<x-15)?[120,110,68]:[255,218,151],offset);
    }
    if(hand)for(let y=748;y<821;y++)raw.fill(255,y*2161+1+3*280,y*2161+1+3*352);
    return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
      chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
  };
  assert.equal(likelyClear(image(false),box),true);
  assert.equal(likelyClear(image(false),[359,740,270,740]),true);
  assert.equal(likelyClear(image(true),box),false);
});

test('a long batch binds the same pixels and can never exceed 30 frames',()=>{
  const batch=frames();
  batch[2]=png(64);
  batch.push(...Array(12).fill(batch[3]));
  const v=lockFrames(batch,[0,1,29],box,zones,true);
  assert.equal(accepts(v.token,batch[1],v.first,box),true);
  clearLock(v.token);
  batch.push(batch[0]);
  assert.throws(()=>lockFrames(batch,[0,1,29],box,zones,true));
});

test('region feedback reports only differential counts, never clears a mismatch',()=>{
  const b=[91,92,113,145,10400];
  const z={...zones,samples:4,parts:[[...b,34]],bounds:Array(5).fill(b),regions:[10400,0,0,0,0,0]};
  const pictures=[png(30,null,true),png(52,null,true),png(62,null,true),...Array(15).fill(png(48,null,true))];
  const {token,first}=lockFrames(pictures,[0,1,2,3],box,z,true,[[103,122,17,20]],true);
  for(const [x,y] of [[270,740],[351,825],[195,216],[140,620]])
    assert.equal(accepts(token,png(30,[x,y,0,98],true),first,box),false);
  assert.equal(accepts(token,pictures[1],first,box),true);
  const summary=clearLock(token);
  assert.deepEqual(summary.changes,[[1,0,0,0,0],[0,1,0,0,0],[0,0,1,0,2],[0,0,0,1,0],[0,0,0,0,0]]);
  assert.equal(summary.stable,1);
  assert.equal(summary.distances.length,1);
  assert.deepEqual(summary.distances[0].slice(0,12),Array(12).fill(0));
  assert.equal(summary.holdout[0],18);
  assert.deepEqual(summary.margin,[[1,0,0,1,2,1]]);
  assert.equal(clearLock(token),undefined);
});

test('leave one pose out without using it as evidence for itself or clearing a mismatch',()=>{
  const pics=Array.from({length:18},()=>Buffer.alloc(54000,32));
  assert.deepEqual(holdout(pics),[18,18,18,0,18,0,0]);
  for(let i=0;i<50;i++) {
    const k=(20*120+10+i)*3;
    pics[0][k]=34;
    pics[1][k]=33;
  }
  assert.deepEqual(holdout(pics),[18,17,18,1,18,1,1]);
  assert.equal(pics[0][(20*120+10)*3],34);
  pics[0][(50*120+56)*3]=33;
  assert.deepEqual(holdout(pics),[18,17,17,1,18,0,0]);
  assert.throws(()=>holdout(pics.slice(1)));
  assert.throws(()=>holdout([...pics,Buffer.alloc(44)]));
});

test('measure a dim one-level miss without treating it as an accepted readback',()=>{
  const b=[91,92,113,145,10400];
  const z={...zones,samples:4,parts:[[...b,34]],bounds:Array(5).fill(b),regions:[10400,0,0,0,0,0]};
  const pictures=[png(30,null,true),png(52,null,true),png(62,null,true),...Array(15).fill(png(48,null,true))];
  const {token,first}=lockFrames(pictures,[0,1,2,3],box,z,true,[[103,122,17,20]],true);
  assert.equal(accepts(token,png(30,[100,100,0,29],true),first,box),false);
  const {distances}=clearLock(token);
  assert.deepEqual(distances,[[1,1,0,0,0,0,0,1,0,0,1,1,1]]);
});

import {returnGap,readbackGap} from '../ops/pulse-lock.mjs';
test('readback timing keeps the first two windows and improves visibility without additional frames',()=>{
  const views=[0,0],twice=[0,0],actions=[0,0];
  for(const period of [1650,1800,2000,2100,2250,2400])for(let phase=0;phase<period;phase+=155)
    for(const ratio of [.83,1,1.15])for(const interval of [850,1000,1175]){
      const motion={tracked:5000*20/(period*ratio),votes:[[1,20],[1,20]]};
      for(const method of [0,1]){
        const samples=[];
        let now=phase,left=16500;
        for(let i=0;i<12;i++){
          const base=i?[43,129,81,204][i%4]:0;
          const ms=interval+[-68,23,51,72,-82,45][i%6];
          const delay=method?returnGap(samples,motion,base,now,left):base;
          assert.ok(delay>=0 && delay<=900);
          if(samples.filter(v=>v.visible).length<2 || left<2600)assert.equal(delay,base);
          if(left<ms+delay)break;
          now+=ms+delay;left-=ms+delay;
          samples.push({at:now,ms,visible:now%period<period*.238});
        }
        const count=samples.filter(v=>v.visible).length;
        views[method]+=count;
        twice[method]+=Number(count>=2);
        actions[method]+=samples.length;
      }
    }
  assert.ok(views[1]>views[0]*1.25);
  assert.equal(twice[1],twice[0]);
  assert.ok(actions[1]<=actions[0]);
  assert.equal(readbackGap({},129,0,2200),129);
});
