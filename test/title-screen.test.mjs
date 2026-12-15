import {test} from 'node:test';
import assert from 'node:assert/strict';
import {crc32,deflateSync} from 'node:zlib';
import {inspectTitle,releaseTitle,matchTitle} from '../ops/title-screen.mjs';

function chunk(type,bytes) {
  const b=Buffer.alloc(bytes.length+12);
  b.writeUInt32BE(bytes.length);b.write(type,4);bytes.copy(b,8);
  b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);
  return b;
}

function png(change='') {
  const header=Buffer.alloc(13);
  header.writeUInt32BE(720);header.writeUInt32BE(1280,4);
  header[8]=8;header[9]=2;
  const stride=720*3+1,raw=Buffer.alloc(stride*1280,90);
  for(let y=0;y<1280;y++) {
    raw[y*stride]=0;
    if(change==='modal' && y>=260 && y<500)raw.fill(216,y*stride+640,y*stride+1330);
    if(change==='light' && y>=240 && y<255)raw.fill(212,y*stride+240,y*stride+364);
  }
  if(change==='button')raw[810*stride+1+355*3]=98;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(raw,{level:1})),chunk('IEND',Buffer.alloc(0))]);
}
const box=[280,790,160,64];
function testCase(second='light') {
  const shots=[png(),png(second)];
  let at=0;
  const phone={checkIdle:async()=>true,visibleGame:async()=>'foodstars',launchState:async()=>'target',
    foreground:async g=>g.id==='foodstars',capture:async()=>shots[at++]};
  const context={phone,active:()=>true,wait:async()=>{},left:()=>35000,
    device:{apps:[{game:'foodstars',playInstalled:true,version:'1.60.0'}]}};
  return {shots,context};
}
const measure=()=>({stage:'matched',box});

test('the ticket binds an exact button and the surrounding screen and expires on first use',async()=>{
  const {shots,context}=testCase();
  const proof=await inspectTitle(context,measure);
  assert.equal(proof.stage,'matched');
  assert.ok(shots.every(b=>!b.some(Boolean)));
  assert.deepEqual(proof.box,box);
  assert.equal(matchTitle({},png(),proof.first,box),false);
  assert.equal(matchTitle(proof.ticket,png('light'),proof.first,box),true);
  assert.equal(matchTitle(proof.ticket,png(),proof.first,box),false);
  for(const change of ['button','modal','shift','released','digest']){
    const p=await inspectTitle(testCase().context,measure);
    if(change==='released')releaseTitle(p.ticket);
    const v=matchTitle(p.ticket,png(change),change==='digest'?'a'.repeat(64):p.first,
      change==='shift'?[281,...box.slice(1)]:box);
    assert.equal(v,false,change);
    assert.equal(matchTitle(p.ticket,png(),p.first,box),false);
  }
});
test('a new overlay, a one-pixel change in Play or an OCR hold cannot yield a ticket',async()=>{
  for(const change of ['button','modal']) {
    const {shots,context}=testCase(change);
    const p=await inspectTitle(context,measure);
    assert.deepEqual(p,{stage:change==='button'?'moved':'scene'});
    assert.ok(shots.every(b=>!b.some(Boolean)));
  }
  const {shots,context}=testCase();
  const p=await inspectTitle(context,()=>({stage:'price',ocr:'SECRET',box}));
  assert.deepEqual(p,{stage:'price'});
  assert.ok(shots.every(b=>!b.some(Boolean)));
});
test('verify identity, time, foreground and idle before using title frames',async()=>{
  for(const change of ['version','focus','idle','time','policy']) {
    const {context,shots}=testCase();
    if(change==='version')context.device.apps[0].version='1.61.0';
    if(change==='focus')context.phone.foreground=async()=>false;
    if(change==='idle')context.phone.checkIdle=async()=>false;
    if(change==='time')context.left=()=>9300;
    if(change==='policy')context.active=()=>false;
    const p=await inspectTitle(context,measure);
    assert.equal(p.ticket,undefined);
    assert.ok(shots.every(b=>b.some(Boolean)));
  }
});

test('the document proof is bound to Gossip Harbor and cannot be used to enter Foodstars',async()=>{
  const create=()=>{
    const {context}=testCase();
    context.id='gossip';
    context.device.apps=[{game:'gossip',version:'4.14.0',playInstalled:true}];
    context.phone.visibleGame=async()=>'gossip';
    context.phone.foreground=async g=>g.id==='gossip';
    return inspectTitle(context,(_data,_python,id)=>{
      assert.equal(id,'gossip');
      return {stage:'matched',box:[205,840,310,73]};
    });
  };
  const a=await create();
  assert.equal(a.stage,'matched');
  assert.equal(matchTitle(a.ticket,png(),a.first,a.box,'foodstars'),false);
  assert.equal(matchTitle(a.ticket,png(),a.first,a.box,'gossip'),false);
  const b=await create();
  assert.equal(matchTitle(b.ticket,png(),b.first,b.box,'gossip'),true);
});

test('retain a bounded title diagnostic without copying exception or OCR strings',async()=>{
  for(const code of ['EPIPE','ETIMEDOUT','SECRET']){
    const result=await inspectTitle(testCase().context,()=>{throw Object.assign(Error('PRIVATE'),{code});});
    assert.deepEqual(result,{stage:'unavailable',note:code==='EPIPE'?'pipe':code==='ETIMEDOUT'?'timeout':'worker'});
  }
  const blocked=await inspectTitle(testCase().context,()=>({stage:'price',note:'near-number',ocr:'PRIVATE'}));
  assert.deepEqual(blocked,{stage:'price',note:'near-number'});
  const unknown=await inspectTitle(testCase().context,()=>({stage:'choice',note:'PRIVATE'}));
  assert.deepEqual(unknown,{stage:'choice'});
});

test('charge diagnosis preserves categories only and never grants a Play ticket',async()=>{
  const scan=[1,7,2,0,0,1,0,0];
  const result=await inspectTitle(testCase().context,()=>({stage:'price',note:'charge-unit',scan,ocr:'SECRET'}));
  assert.deepEqual(result,{stage:'price',note:'charge-unit',scan});
  for(const bad of [[...scan,'PRIVATE'],[8,2,1,0,1,2,0,9],[],null]){
    const held=await inspectTitle(testCase().context,()=>({stage:'price',note:'charge-unit',scan:bad}));
    assert.deepEqual(held,{stage:'price',note:'charge-unit'});
  }
});

test('extended unit assessment is non-actionable and has a fixed schema',async()=>{
  const scan=[1,67,1,0,1,2,0,0,0,2,1,88,0,1,0,0,1,0,0];
  const run=x=>inspectTitle(testCase().context,()=>({stage:'price',note:'charge-unit',scan:x}));
  assert.deepEqual(await run(scan),{stage:'price',note:'charge-unit',scan});
  for(const bad of [[...scan,1],scan.slice(1),scan.with(8,'PRIVATE'),scan.with(9,60),scan.with(18,4)])
    assert.deepEqual(await run(bad),{stage:'price',note:'charge-unit'});
});

test('a focused amount probe never returns a capability or a raw character',async()=>{
  const scan=[1,62,1,0,1,3,0,0,0,1,0,73,0,1,1,0,3,0,0,1,0,2,0,0];
  const run=x=>inspectTitle(testCase().context,()=>({stage:'price',note:'charge-unit',scan:x,text:'PRIVATE'}));
  assert.deepEqual(await run(scan),{stage:'price',note:'charge-unit',scan});
  for(const bad of [scan.with(19,'PRIVATE'),scan.with(23,3),scan.slice(0,23)])
    assert.deepEqual(await run(bad),{stage:'price',note:'charge-unit'});
});
