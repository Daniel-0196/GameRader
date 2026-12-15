import {test} from 'node:test';
import assert from 'node:assert/strict';
import {settings,observe} from '../ops/guide-status.mjs';
import {diagnosePrompts} from '../prompts.mjs';
import {games} from '../history.mjs';

test('the status reader accepts only offline private non-secret configuration',()=>{
  const input = ['RADAR_SCREEN_GAMES="flambe,yumtopia"','RADAR_DEVICE_SHA256='+'a'.repeat(64),
    'RADAR_PHONE_TRANSPORT=private-adb','RADAR_PRIVATE_WINDOW=unattended'].join('\n');
  assert.equal(settings(input).RADAR_SCREEN_GAMES,'flambe,yumtopia');
  for (const bad of ['RADAR_SCREEN_BACKEND=qwen-hk','RADAR_VISION_KEY=private',
    'RADAR_SCREEN_GAMES=yumtopia','PATH=/tmp','RADAR_DEVICE_SHA256=123'])
    assert.throws(()=>settings(input+'\n'+bad),/unavailable/);
  assert.throws(()=>settings(input.replace('yumtopia','seaside')));
});

function setup() {
  const images=[];
  const f={images,active:()=>true,sleep:async()=>{},prompts:()=>['instruction'],
    inspect:()=>({phase:'generator',cost:'unknown',text:'private'}),
    phone:{checkIdle:async()=>true,foreground:async game=>game.id==='yumtopia',
      capture:async()=>{
        const b=Buffer.alloc(32,1); b.writeUInt32BE(720,16); b.writeUInt32BE(1280,20);
        images.push(b);
        return b;
      }}};
  return f;
}

test('two matching frames identify only the current cue, never the previous outcome',async()=>{
  const f=setup();
  assert.deepEqual(await observe(f),{observed:true,phase:'generator',cost:'unknown'});
  assert.equal(f.images.length,2);
  assert.ok(f.images.every(b=>b.equals(Buffer.alloc(b.length))));
  f.inspect=()=>({phase:f.images.length===3?'order':'generator',cost:'free'});
  assert.deepEqual(await observe(f),{observed:false,reason:'disagreement'});
});

test('guard, changed foreground, pauses and detector failures prevent further reads',async()=>{
  for (const edit of [f=>f.phone.foreground=async()=>false,f=>f.active=()=>false,
    f=>f.prompts=()=>['energy'],f=>f.inspect=()=>({phase:'unknown',cost:'unknown'}),
    f=>f.inspect=()=>({phase:'order',cost:'premium'}),f=>f.inspect=()=>{throw Error('private');},
    f=>{let paused=false;f.active=()=>!paused;f.sleep=async()=>{paused=true;};}]) {
    const f=setup();edit(f);
    const result=await observe(f);
    assert.equal(result.observed,false);
    assert.doesNotMatch(JSON.stringify(result),/private/);
    assert.ok(f.images.length<=1 && f.images.every(b=>b.equals(Buffer.alloc(b.length))));
  }
});

test('a repeated weak OCR hit never reaches the board detector or produces positive evidence',async()=>{
  const f=setup();
  f.target=games.find(g=>g.id==='seaside');
  f.phone.foreground=async g=>g===f.target;
  f.inspect=()=>assert.fail('no detector on a guard');
  f.prompts=()=>diagnosePrompts(['Merge $ PRIVATE','merge']);
  for (let i=1;i<=3;i++) {
    assert.deepEqual(await observe(f),{observed:false,reason:'screen-guard',
      guard:{psm11:'currency',psm6:'none',agree:false}});
    assert.equal(f.images.length,i);
    assert.ok(f.images.at(-1).every(x=>x===0));
  }
});

test('a second-frame guard suppresses the previous cue and drops any untrusted attributes',async()=>{
  const f=setup();
  f.prompts=()=>f.images.length===1?diagnosePrompts(['Merge','Merge']):{
    tags:['hold','merge'],guard:{psm11:'link',psm6:'link',agree:false,text:'private'}};
  assert.deepEqual(await observe(f),{observed:false,reason:'screen-guard',
    guard:{psm11:'link',psm6:'link',agree:true}});
  assert.ok(f.images.length===2 && f.images.every(b=>b.every(x=>x===0)));
});

test('malformed diagnostic output stops without logging any data',async()=>{
  for (const evidence of [
    {tags:['hold'],guard:{psm11:'private',psm6:'none'}},
    {tags:['merge'],guard:{psm11:'sign-in',psm6:'sign-in'}}, {}, null,
  ]) {
    const f=setup();
    f.prompts=()=>evidence;
    assert.deepEqual(await observe(f),{observed:false,reason:'screen'});
    assert.equal(f.images.length,1);
    assert.ok(f.images[0].every(x=>x===0));
  }
});
