import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,readFileSync,statSync,readdirSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateSync,inflateSync} from 'node:zlib';
import {rememberBoard,rememberEvent,privateBoard,panelPhoto} from '../ops/panel-crop.mjs';

function sample(t) {
  const cwd=process.cwd(),dir=mkdtempSync(join(tmpdir(),'gr-crop-'));
  t.after(()=>{process.chdir(cwd);rmSync(dir,{recursive:true,force:true});});
  process.chdir(dir);
  mkdirSync('observer',{mode:0o700});
  const game='tasty',at=new Date().toISOString();
  const data={device:{apps:[{game,version:'70.0.0',playInstalled:true}]},pilot:{enabled:true,mode:'autonomous'},
    advisor:{stage:'ready',last:{game,scene:'board',at},review:{game,at,stage:'success'}}};
  return {data,pixels:Buffer.alloc(432*456*3,92),file:'observer/latest-masked-board.v1'};
}
test('one private crop per report, exact dimensions, no metadata, no image link across receipts',t=>{
  const {data,pixels,file}=sample(t);
  const {last}=data.advisor;
  assert.equal(privateBoard(data),undefined);
  rememberBoard({...last,free:'PRIVATE'},pixels,data.device);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.doesNotMatch(readFileSync(file,'utf8'),/PRIVATE/);
  data.privateBoard=privateBoard(data);
  const photo=panelPhoto(data,'tasty');
  assert.equal(photo.at,last.at);
  const png=Buffer.from(photo.src.split(',')[1],'base64');
  assert.equal(png.readUInt32BE(16),432);
  assert.equal(png.readUInt32BE(20),456);
  const raw=inflateSync(png.subarray(41,-16));
  assert.equal(raw.length,(432*3+1)*456);
  assert.deepEqual([...raw.subarray(0,7)],[1,92,92,92,0,0,0]);
  assert.equal(panelPhoto(data,'gossip'),null);
  last.at=data.advisor.review.at=new Date(Date.parse(last.at)+1000).toISOString();
  assert.equal(panelPhoto(data,'tasty'),null);
  assert.equal(privateBoard(data),undefined);
  rememberBoard(last,pixels,data.device);
  assert.equal(readdirSync('observer').length,1);
  assert.equal(privateBoard(data).at,last.at);
  chmodSync(file,0o644);
  assert.equal(privateBoard(data),undefined);
});
test('ineligible scenes, stale apps, trailing content and corrupt buffers never appear',t=>{
  const {data,pixels}=sample(t);
  const {last}=data.advisor;
  for(const attr of [{scene:'sensitive'},{scene:'story'},{game:'travel'},{at:'raw'}]){
    assert.throws(()=>rememberBoard({...last,...attr},pixels,data.device));
  }
  assert.throws(()=>rememberBoard(last,pixels.subarray(0,-3),data.device));
  rememberBoard(last,pixels,data.device);
  const shot=privateBoard(data);
  for(const sub of ['<script>PRIVATE',shot.sub+' ',deflateSync(Buffer.alloc(pixels.length+456)).toString('base64'),
    Buffer.concat([Buffer.from(shot.sub,'base64'),Buffer.from('PRIVATE')]).toString('base64')]){
    assert.equal(panelPhoto({...data,privateBoard:{...shot,sub}},'tasty'),null);
  }
  data.advisor.review.stage='request';
  assert.equal(privateBoard(data),undefined);
  data.advisor.review.stage='success';
  data.device.apps[0].version='71.0.0';
  assert.equal(privateBoard(data),undefined);
  assert.throws(()=>rememberBoard(last,pixels,data.device));
});

test('a masked clock replaces the board only with the exact local receipt, never from another source',t=>{
  const {data,pixels,file}=sample(t);
  const {last}=data.advisor;
  const {game,at}=last;
  rememberBoard(last,pixels,data.device,at);
  assert.equal(privateBoard(data).capturedAt,at);
  assert.throws(()=>rememberBoard(last,pixels,data.device,new Date(Date.parse(at)+1).toISOString()));
  const features=['album','timer'],countdown={topic:'album',phase:'end',unit:1,seconds:640};
  const row={game,at,source:'foreground',modelCalls:0,executed:0,current:{observed:true,cost:'unknown',
    phase:'hint-event',features,countdown,raw:'PRIVATE'}};
  for(const wrong of [{source:'web'},{executed:1},{modelCalls:1},{game:'travel'},
    {current:{...row.current,guard:'consent'}},{current:{...row.current,features:['timer']}}])
    assert.throws(()=>rememberEvent({...row,...wrong},pixels,data.device));
  assert.equal(privateBoard(data).capturedAt,at);
  rememberEvent(row,pixels,data.device);
  assert.equal(privateBoard(data),undefined);
  data.experience=[{game,at,kind:'hint-event',features,countdown}];
  data.privateBoard=privateBoard(data);
  assert.equal(panelPhoto(data,game).scene,'event');
  assert.equal(readdirSync('observer').length,1);
  assert.doesNotMatch(readFileSync(file,'utf8'),/PRIVATE/);
  data.experience[0].countdown={...countdown,seconds:641};
  assert.equal(panelPhoto(data,game),null);
  assert.equal(privateBoard(data),undefined);
  data.experience[0].countdown=countdown;
  data.experience.push(data.experience[0]);
  assert.equal(privateBoard(data),undefined);
});

import {rememberEffect} from '../ops/panel-crop.mjs';
test('post image requires a specific ordered decision, submitted action and matching board measurements',t=>{
  const {data,pixels,file}=sample(t);
  const time=n=>new Date(1700000000000+n*1000).toISOString();
  const tutorial={traceAt:time(0),matchedAt:time(22),decidedAt:time(23),proposal:'merge',
    reservedAt:time(25),submittedAt:time(26),checkedAt:time(936)};
  const effect={stage:'source-clear-target-changed',samples:Array(3).fill([1,1,5,0,34,20,17,40])};
  const entry={game:'tasty',at:time(936),tutorial,effect,used:1,submitted:1,confirmed:1,raw:'PRIVATE'};
  data.pilot.games=[entry];
  const when=time(930);
  for(const bad of [{game:'gossip'},{used:0},{submitted:0},{confirmed:0},{tutorial:{...tutorial,proposal:'hold'}},
    {tutorial:{...tutorial,reservedAt:time(27)}},{tutorial:{...tutorial,submittedAt:time(931)}},
    {effect:{...effect,stage:'guard'}},{effect:{...effect,samples:effect.samples.slice(1,2)}}]){
    assert.throws(()=>rememberEffect({...entry,...bad},pixels,data.device,when));
  }
  for(const at of [time(10),time(830-5),time(937)])assert.throws(()=>rememberEffect(entry,pixels,data.device,at));
  rememberEffect(entry,pixels,data.device,when);
  const shot=data.privateBoard=privateBoard(data);
  assert.equal(shot.source,'effect');
  assert.equal(shot.capturedAt,when);
  assert.equal(panelPhoto(data,'tasty').after,true);
  assert.doesNotMatch(readFileSync(file,'utf8'),/PRIVATE|submittedAt|tutorial|samples/);
  assert.equal(readdirSync('observer').length,1);
  entry.effect={stage:'uncertain',samples:[[0,0,44,6,55,8,55,80],[0,1,44,7,55,8,56,80]]};
  assert.equal(panelPhoto(data,'tasty').after,true);
  entry.tutorial={...entry.tutorial,checkedAt:time(937)};
  assert.equal(privateBoard(data),undefined);
  assert.equal(panelPhoto(data,'tasty'),null);
});

test('rendering never substitutes a blacked out centre for a visible board',t=>{
  const {data,pixels}=sample(t);
  for(let y=185;y<351;y++)pixels.fill(0,(432*y+100)*3,(432*y+275)*3);
  rememberBoard(data.advisor.last,pixels,data.device);
  assert.equal(privateBoard(data),undefined);
  pixels.fill(80);
  rememberBoard(data.advisor.last,pixels,data.device);
  assert.equal(privateBoard(data).game,'tasty');
});
