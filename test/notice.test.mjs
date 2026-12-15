import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {notices,noticeStudy,noticeTarget,summarize} from '../ops/notice.mjs';

function fixture(t) {
  const folder=mkdtempSync(join(tmpdir(),'gr-entry-')),before=process.cwd();
  t.after(()=>{process.chdir(before);rmSync(folder,{recursive:true,force:true});});
  process.chdir(folder);mkdirSync('observer');
  const at=new Date().toISOString(),game='gossip',images=[];
  const row={game,at,decision:'hold',fact:'blocked',outcome:'guard',reason:'data'};
  const phone={visibleGame:async()=>game,launchState:async()=>'target',checkIdle:async()=>true,
    foreground:async g=>g.id===game,capture:async()=>{
      const frame=Buffer.alloc(60,5);
      frame.writeUInt32BE(720,16);frame.writeUInt32BE(1280,20);
      images.push(frame);return frame;
    }};
  const item={choice:'other',words:12,conf:40,tags:['notice','data','agree'],text:'PRIVATE'};
  const page={basis:'surface',labels:[item,item],symbols:[[0,0,0],[0,0,0]],controls:1,
    squares:0,button:Array(4).fill({...item,choice:'accept',words:1,tags:['agree']})};
  const data={stage:'measured',frames:[page,page],sameFrame:true,sameRegion:true};
  return {ctx:{device:{apps:[{game,version:'4.14.0',playInstalled:true}]},
    pilot:{enabled:true,updated:at,games:[row]},active:()=>true,left:()=>70000,wait:async()=>{},phone},images,data};
}
test('two memory-only frames give a separate observation with no instruction or text field',async t=>{
  const {ctx,images,data}=fixture(t);
  let stream;
  const r=await noticeStudy(ctx,b=>{stream=b;return data;});
  assert.equal(r.stage,'measured');
  assert.deepEqual(notices(),[r]);
  assert.equal(images.length,2);
  assert.ok([...images,stream].every(b=>b.every(v=>!v)));
  const path='observer/notice-gossip.json';
  assert.equal(statSync(path).mode&0o777,0o600);
  assert.doesNotMatch(readFileSync(path,'utf8'),/PRIVATE|proof|gesture/);
  assert.equal(await noticeStudy(ctx,()=>assert.fail()),undefined);
  assert.equal(noticeTarget(ctx),undefined);
});
test('never take over another game or a pending postcheck; reject raw labels',async t=>{
  const {ctx,images,data}=fixture(t);
  assert.ok(noticeTarget(ctx));
  assert.equal(noticeTarget(ctx,Date.now()+1300000),undefined);
  assert.equal(noticeTarget({...ctx,pilot:{...ctx.pilot,games:[...ctx.pilot.games,{outcome:'submitted'}]}}),undefined);
  ctx.phone.visibleGame=async()=>'foodstars';
  assert.equal(await noticeStudy(ctx,()=>assert.fail()),undefined);
  assert.equal(images.length,0);
  data.frames[0].button[0].choice='PRIVATE';
  assert.throws(()=>summarize(data));
});

test('classify only relative price context and never expose the crop or raw digits',t=>{
  const {data}=fixture(t);
  const probe={tags:['amount','symbol'],digits:true,confidence:28,text:'PRIVATE'};
  data.frames[0].marks={relation:'apart',digits:true,probes:Array(4).fill(probe),value:'PRIVATE'};
  const result=summarize(data).frames[0].marks;
  assert.equal(result.probes.length,4);
  assert.equal(result.relation,'apart');
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|text|value/);
  for(const bad of [{relation:'PRIVATE'},{digits:2},{probes:[probe]},{probes:Array(4).fill({...probe,tags:['PRIVATE']})}]){
    const input=structuredClone(data);
    Object.assign(input.frames[0].marks,bad);
    assert.throws(()=>summarize(input));
  }
});
