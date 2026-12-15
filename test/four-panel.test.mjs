import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {writeFileSync,readFileSync,rmSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {selectedIds} from '../phone-catalog.mjs';

test('device report ignores even valid legacy store metadata and contains no public screenshot or activity',t=>{
  const base=mkdtempSync(join(tmpdir(),'gr-four-'));
  t.after(()=>rmSync(base,{force:true,recursive:true}));
  const p=join(base,'phone.json'),s=join(base,'store.json'),h=join(base,'four.html');
  const at='2026-12-15T03:38:00.000Z';
  const apps=selectedIds.map(game=>({game,playInstalled:game==='tasty',version:game==='tasty'?'1.2':null}));
  writeFileSync(p,JSON.stringify({device:{at,apps},raw:'PRIVATE',coverage:[{game:'tasty',at,checks:3,withFrame:2,stable:1,
    last:'hint-feature',features:['album','PRIVATE']}]}));
  const e={id:'4',url:'https://play.google.com/store/apps/eventdetails/4?hl=en&gl=US',title:'Future activity'};
  writeFileSync(s,JSON.stringify([{game:'gossip',events:[e,{...e,title:'<script>PRIVATE</script>'},
    {...e,url:'https://PRIVATE.test/',title:'bad-link'}]}]));
  const run=output=>spawnSync(process.execPath,[fileURLToPath(new URL('../ops/four-panel.mjs',import.meta.url)),p,s,output],{encoding:'utf8'});
  const result=run(h);
  assert.equal(result.status,0);
  assert.deepEqual(JSON.parse(result.stdout),{games:4,deviceScreenshots:0,verifiedInstallations:1,checks:3,frames:2,stable:1,paused:0});
  const html=readFileSync(h,'utf8');
  assert.doesNotMatch(html,/Future activity|官方截图|公开活动|play\.google\.com|eventdetails|<img/);
  assert.match(html,/实机记录曾出现相册提示/);
  assert.match(html,/暂无实机截图/);
  assert.doesNotMatch(html,/PRIVATE|bad-link|<script/);
  assert.notEqual(run(s).status,0);
});

import {collectFour} from '../ops/four-store.mjs';
test('only the four selected titles are read, and only an incomplete public page is retried',async()=>{
  const calls=[];
  let pauses=0;
  const items=await collectFour(async({id},{country})=>{
    calls.push(id);
    assert.equal(country,'US');
    if (id==='travel' && calls.length===3) throw Error('transient');
    if (id==='foodstars') return [];
    return [{id:'1',title:'demo',detail:'PRIVATE'}];
  },async()=>pauses++);
  assert.deepEqual(calls,['gossip','tasty','travel','travel','foodstars','foodstars']);
  assert.equal(pauses,2);
  assert.equal(items[3].events,null);
  assert.equal(items[2].events[0].title,'demo');
  assert.doesNotMatch(JSON.stringify(items),/PRIVATE/);
});

test('reports only linked measurements and balances from the trusted projection',t=>{
  const base=mkdtempSync(join(tmpdir(),'gr-cohort-'));
  t.after(()=>rmSync(base,{force:true,recursive:true}));
  const p=join(base,'phone.json'),s=join(base,'store.json'),h=join(base,'four.html');
  const at=i=>new Date(Date.UTC(2026,11,15,8,0,i)).toISOString(),game='tasty';
  const snapshot={
    pilot:{model:'SmolLM2-135M-Instruct-Q8_0',enabled:true,limit:20,mode:'autonomous',updated:at(2),games:[]},
    advisor:{stage:'ready',last:{game,scene:'board',at:at(1)},review:{game,stage:'success',at:at(2)},
      budget:{requests:2,limitMicros:30000000,spentMicros:20000,reservedMicros:0,availableMicros:29980000}},
    boardStudy:{game,at:at(12),sourceAt:at(1),stage:'measured'},
    handTrace:{game,at:at(25),stage:'animation',studyAt:at(12),motion:{frames:71,direction:1,votes:[[1],[1]]}},
    stillBoard:{game,at:at(57),traceAt:at(25),stage:'decoration'},
    session:{latest:{model:{at:at(26),decision:'PRIVATE'},submittedAt:at(29)}}};
  writeFileSync(s,'[]');
  function render() {
    writeFileSync(p,JSON.stringify(snapshot));
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('../ops/four-panel.mjs',import.meta.url)),p,s,h],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    return readFileSync(h,'utf8');
  }
  const first=render();
  assert.match(first,/71 帧 · 2 次向右/);
  assert.match(first,/背景读数待核/);
  assert.match(first,/无提交回执/);
  assert.match(first,/预算余额 29.98 元/);
  assert.doesNotMatch(first,/PRIVATE|已提交，等待复核/);
  Object.assign(snapshot.stillBoard,{stage:'ready',matchedAt:at(41),
    readback:[12,3,50,1],audit:[0,0,3,0,0]});
  snapshot.pilot.games=[{game,used:0,confirmed:0,submitted:0,rounds:5,
    outcome:'technical',reason:'foreground',fact:'merge',decision:'merge',at:at(57),
    tutorial:{proposal:'merge',traceAt:at(25),matchedAt:at(41),decidedAt:at(45)}}];
  const held=render();
  assert.match(held,/发送前核对了 12 帧，其中 3 帧的固定区域一致/);
  assert.doesNotMatch(held,/已提交，等待复核/);
  snapshot.advisor.budget.availableMicros=20000000;
  snapshot.advisor.last.at=snapshot.advisor.review.at=at(60);
  snapshot.handTrace.motion.frames='<script>PRIVATE';
  const next=render();
  assert.doesNotMatch(next,/背景读数待核|预算余额|向右|PRIVATE/);
  assert.match(next,/上一轮的测量未计入本轮/);
});

import {deflateSync} from 'node:zlib';
test('piped status shows just the linked private board with clear credit, no decorative graphics or tracking',t=>{
  const base=mkdtempSync(join(tmpdir(),'gr-picture-'));
  t.after(()=>rmSync(base,{force:true,recursive:true}));
  const s=join(base,'store.json'),h=join(base,'four.html'),m=join(base,'photos.json');
  writeFileSync(s,'[]');
  writeFileSync(m,JSON.stringify({tasty:[{index:0,b64:'<script>PRIVATE',src:'https://PRIVATE.com'}]}));
  const at='2026-12-15T09:01:09.010Z',game='tasty';
  const snapshot={device:{apps:[{game,playInstalled:true,version:'70.0.0'}]},
    pilot:{model:'SmolLM2-135M-Instruct-Q8_0',enabled:true,mode:'autonomous',games:[]},
    advisor:{stage:'ready',last:{game,scene:'board',at},review:{game,stage:'success',at}},
    privateBoard:{game,at,sub:deflateSync(Buffer.alloc((1+432*3)*456,1)).toString('base64')}};
  function render(){
    const r=spawnSync(process.execPath,[fileURLToPath(new URL('../ops/four-panel.mjs',import.meta.url)),'-',s,h,m],
      {input:JSON.stringify(snapshot),encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    assert.doesNotMatch(r.stdout,/privateBoard|base64|PRIVATE/);
    return readFileSync(h,'utf8');
  }
  const first=render();
  assert.match(first,/云手机实拍 · 17:01 · 已脱敏/);
  assert.match(first,/src="data:image\/png;base64,/);
  assert.doesNotMatch(first,/Google Play 官方|商店截图|官方截图|公开活动|eventdetails|图中玩法|参考图/);
  assert.match(first,/img-src data:/);
  assert.doesNotMatch(first,/<svg|<meter|<script|PRIVATE|<img[^>]+src="http|↗/);
  assert.equal((first.match(/<article id=/g)||[]).length,4);
  assert.ok(first.indexOf('云手机实拍')<first.indexOf('查看运行记录'));
  const original=snapshot.privateBoard;
  const checkedAt='2026-12-15T09:01:21.000Z';
  snapshot.pilot.games.push({game,at:checkedAt,confirmed:1,submitted:1,used:1,
    tutorial:{proposal:'merge',traceAt:at,matchedAt:at,decidedAt:at,reservedAt:at,submittedAt:at,checkedAt},
    effect:{stage:'source-clear-target-changed',samples:Array(3).fill([1,1,5,0,34,20,17,40])}});
  snapshot.privateBoard={...original,source:'effect',at:checkedAt,capturedAt:'2026-12-15T09:01:19.012Z'};
  assert.match(render(),/已脱敏 · 合成操作后/);
  snapshot.pilot.games=[];
  assert.doesNotMatch(render(),/已脱敏 · 合成操作后|data:image/);
  snapshot.privateBoard=original;
  const countdown={topic:'season',phase:'end',unit:60,seconds:5400};
  snapshot.experience=[{game,at,kind:'hint-event',features:['timer','season'],countdown,raw:'PRIVATE'},
    {game,at:'2026-12-15T09:02:09.020Z',kind:'proposal-merge'},
    {game,at:'2026-12-15T09:03:09.030Z',kind:'<script>PRIVATE'}];
  const checked={stage:'complete',schema:'merge-vision/v1',mode:'shadow',model:'qwen3-vl-plus',game,
    at:'2026-12-15T09:03:10.000Z',sourceAt:at,studyAt:'2026-12-15T09:02:00.000Z',
    traceAt:'2026-12-15T09:03:00.000Z',frames:63,votes:2,expected:[[3,4],[3,5]],predicted:[[3,5],[3,4]],
    verdict:'reversed',ms:1246,feeMicros:10000,metadata:'PRIVATE'};
  snapshot.visualReview={mode:'shadow',limit:3,trials:[checked]};
  const timed=render();
  assert.match(timed,/起点和终点相反/);
  assert.match(timed,/模型选择第 3 行第 5 格到第 4 格/);
  assert.match(timed,/实机引导为第 3 行第 4 格到第 5 格/);
  assert.doesNotMatch(timed,/与引导一致|PRIVATE/);
  checked.control={method:'glove-v1',verdict:'matched',predicted:[[3,4],[3,5]],ms:341,private:'PRIVATE'};
  assert.match(render(),/同图对照 · 本地手势识别与引导一致 · 341 毫秒/);
  assert.doesNotMatch(render(),/PRIVATE/);
  checked.verdict='matched';
  assert.doesNotMatch(render(),/视觉模型判断|与引导一致|PRIVATE/);
  delete snapshot.visualReview;
  assert.match(timed,/实机时间线/);
  assert.match(timed,/赛季活动提示，当时显示距结束 1 小时 30 分/);
  assert.match(timed,/模型建议合成/);
  assert.doesNotMatch(timed,/设备已收到合成动作|原格腾空|PRIVATE/);
  snapshot.privateBoard.source='clock';snapshot.privateBoard.countdown=countdown;
  const event=render();
  assert.match(event,/云手机活动局部/);
  assert.doesNotMatch(event,/云手机棋盘局部/);
  delete snapshot.privateBoard.source;delete snapshot.privateBoard.countdown;
  snapshot.advisor.last.at='2026-12-15T09:06:01.010Z';
  const next=render();
  assert.doesNotMatch(next,/云手机实拍|data:image|<img/);
});

test('entry holds identify the gate, while a Play or terms receipt never claims the tutorial is over',t=>{
  const base=mkdtempSync(join(tmpdir(),'gr-title-'));
  t.after(()=>rmSync(base,{force:true,recursive:true}));
  const h=join(base,'report.html');
  const at='2026-12-15T16:44:15.012Z';
  const render=patch=>{
    const row={game:'foodstars',rounds:2,used:0,submitted:0,confirmed:0,fact:'blocked',decision:'hold',
      reason:'purchase',outcome:'guard',intro:'price',introNote:'version-position',at,...patch};
    const data={device:{at,apps:[{game:row.game,playInstalled:true,version:row.game==='foodstars'?'1.60.0':'4.14.0'}]},
      pilot:{updated:at,model:'SmolLM2-135M-Instruct-Q8_0',enabled:true,mode:'autonomous',limit:20,games:[row]}};
    const r=spawnSync(process.execPath,[fileURLToPath(new URL('../ops/four-panel.mjs',import.meta.url)),'-',h],
      {input:JSON.stringify(data),encoding:'utf8'});
    assert.equal(r.status,0);
    return readFileSync(h,'utf8');
  };
  assert.match(render({}),/位置或清晰度/);
  assert.doesNotMatch(render({introNote:'<script>PRIVATE'}),/PRIVATE/);
  assert.match(render({intro:'sent',used:1,fact:'play',decision:'play',submitted:1,outcome:'submitted'}),/已发送 Play 操作/);
  assert.match(render({intro:'sent',game:'gossip',fact:'terms',decision:'terms',submitted:1,outcome:'submitted'}),/已发送协议操作/);
});
