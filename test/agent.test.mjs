import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {available,daily,enroll,sample,save,summary,queue} from '../ops/agent.mjs';
import {triage,fromPlay} from '../play.mjs';
import {snapshot} from '../ops/daily-status.mjs';
import {diagnosePrompts} from '../prompts.mjs';
import {entryStudy} from '../ops/agent.mjs';

const pin='a'.repeat(64);
const cfg=['RADAR_PRIVATE_WINDOW=unattended','RADAR_PHONE_TRANSPORT=private-adb',
  'RADAR_SCREEN_GAMES=flambe,yumtopia,seaside','RADAR_DEVICE_SHA256='+pin].join('\n');
function folder(t) {
  const cwd=process.cwd(), dir=mkdtempSync(join(tmpdir(),'gr-observe-'));
  process.chdir(dir);
  t.after(()=>{process.chdir(cwd);rmSync(dir,{recursive:true,force:true});});
  mkdirSync('recording');
}

function fixture(game='yumtopia') {
  const images=[];
  return {images,env:{RADAR_SCREEN_GAMES:'flambe,yumtopia,seaside'},active:()=>true,
    phone:{checkIdle:async()=>true,visibleGame:async()=>game,foreground:async g=>g.id===game,
      capture:async()=>{
        const image=Buffer.alloc(48,1);
        image.writeUInt32BE(720,16);
        image.writeUInt32BE(1280,20);
        images.push(image);
        return image;
      }},
    prompts:()=>['merge'],sleep:async()=>{},
    inspect:()=>({phase:'adjacent-boxes',cost:'free',text:'private'})};
}

test('no credential enrollment or device switch',t=>{
  folder(t);
  for (const invalid of [cfg+'\nRADAR_VISION_KEY=private',cfg+',malformed',cfg.replace('seaside','other'),
    cfg.replace('unattended','manual'),cfg.replace(pin,'abc')]) assert.throws(()=>enroll(invalid));
  assert.equal(enroll(cfg).offline,true);
  assert.doesNotMatch(JSON.stringify(enroll(cfg)),new RegExp(pin));
  assert.throws(()=>enroll(cfg.replace(pin,'f'.repeat(64))));
  assert.equal(statSync('observer/device.conf').mode&0o777,0o600);
});

test('no device access during the daily scan or a manual pause, including dangling links',t=>{
  folder(t);
  const at=s=>available(new Date('2026-12-15T'+s+':00+08:00'));
  assert.equal(at('09:06'),true);
  for (const time of ['09:07','09:10','09:24','09:26']) assert.equal(at(time),false);
  assert.equal(at('09:27'),true);
  symlinkSync('missing','recording/pause');
  assert.equal(at('10:00'),false);
});

test('observations produce GameLab retest hints without recording a merge or exposing raw data',async t=>{
  folder(t);
  writeFileSync('recording/tutorial-1.reserved','tutorial-1.reserved\n');
  enroll(cfg);
  const f=fixture(), row=await sample(f);
  assert.deepEqual(row,{source:'foreground',game:'yumtopia',
    current:{observed:true,phase:'adjacent-boxes',cost:'free'},
    intent:'observe',result:'confirmed',retest:'mergeBestPair',executed:0,modelCalls:0});
  assert.equal(f.images.length,2);
  assert.ok(f.images.every(b=>b.every(x=>x===0)));
  save({...row,current:{...row.current,text:'private'},raw:'private'});
  assert.throws(()=>save({...row,executed:1}));
  assert.throws(()=>save({...row,current:{...row.current,phase:'private'}}));
  const state=summary();
  assert.equal(state.previous,'reserved-unknown');
  assert.deepEqual(readdirSync('recording'),['tutorial-1.reserved']);
  assert.equal(state.last.status,'adjacent-boxes');
  assert.doesNotMatch(JSON.stringify(state),/private|aaaaaaaaaaaa/);
  const file='observer/'+readdirSync('observer').find(s=>s.endsWith('.json'));
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.doesNotMatch(readFileSync(file,'utf8'),/private|aaaaaaaaaaaa/);
});

test('entry evidence is limited to verified visible games and cleared on focus loss',async()=>{
  const f=fixture('foodstars');
  const args={phone:f.phone,device:cohort(4),active:()=>true,inspect:()=>({stage:'review'})};
  assert.equal((await entryStudy({...args,wanted:'tasty'})).stage,'not-visible');
  await assert.rejects(entryStudy({...args,device:cohort(2)}));
  assert.equal(f.images.length,0);
  assert.equal((await entryStudy(args)).stage,'screen');
  let count=0;
  f.phone.foreground=async()=>++count===1;
  await assert.rejects(entryStudy(args));
  assert.equal(f.images.length,2);
  assert.ok(f.images.every(frame=>frame.every(v=>v===0)));
});
test('unexpected selected foreground is never captured on behalf of another title',async()=>{
  const f=fixture('tasty');
  f.expected='gossip';
  f.env.RADAR_SCREEN_GAMES='gossip,tasty';
  const row=await sample(f);
  assert.equal(row.game,null);
  assert.equal(row.current.reason,'foreground');
  assert.equal(f.images.length,0);
});

test('one-sided consent, account, payment, energy and loading cues take precedence over an order', async()=>{
  const f=fixture('tasty');
  f.env.RADAR_SCREEN_GAMES='tasty';
  for (const text of ['Sign-in','Log-in','Accept','Allow','Permissions','Purchases','Free trial','energy','loading']) {
    f.prompts=()=>diagnosePrompts(['order','order '+text]);
    const row=await sample(f);
    assert.equal(row.current.reason,text==='energy'?'energy-hint':text==='loading'?'loading':'screen-guard');
  }
});

test('other games use matching generic cues only, never Yumtopia templates',async()=>{
  const f=fixture('seaside');
  f.inspect=()=>{throw Error('wrong detector');};
  f.prompts=()=>['event'];
  const row=await sample(f);
  assert.deepEqual(row.current,{observed:true,phase:'hint-event',cost:'unknown'});
  assert.equal(row.retest,'routeTo');
  f.prompts=()=>['order','merge'];
  assert.equal((await sample(f)).current.reason,'unclassified');
  f.prompts=()=>f.images.length===4?['merge']:['event'];
  assert.equal((await sample(f)).current.reason,'disagreement');
});

test('no screenshots from unrelated apps, blocked focus, recent activity, or while paused',async()=>{
  for (const change of [f=>f.phone.visibleGame=async()=>'private',
    f=>f.env.RADAR_SCREEN_GAMES='seaside',f=>f.phone.foreground=async()=>false,
    f=>f.active=()=>false, f=>f.phone.checkIdle=async()=>{throw Error('private');}]) {
    const f=fixture();change(f);
    const row=await sample(f);
    assert.equal(row.result,'blocked');
    assert.equal(f.images.length,0);
    assert.doesNotMatch(JSON.stringify(row),/private/);
  }
});

test('sensitive frames, costs, lost focus or pause prevent a positive receipt',async()=>{
  for (const change of [f=>f.prompts=()=>['hold'],f=>f.prompts=()=>['energy'],
    f=>f.inspect=()=>({phase:'generator',cost:'premium'}),f=>f.inspect=()=>{throw Error('private');},
    f=>f.sleep=async()=>{f.phone.foreground=async()=>false;},
    f=>f.active=()=>!f.images.length]) {
    const f=fixture();change(f);
    const row=await sample(f);
    assert.equal(row.result,'blocked');
    assert.equal(f.images.length,1);
    assert.ok(f.images[0].every(x=>x===0));
    assert.doesNotMatch(JSON.stringify(row),/private/);
  }
});

test('daily audit reads aggregate figures only, and absent databases stay absent',t=>{
  folder(t);
  const day='2026-12-15';
  assert.equal(daily(day).unavailable,true);
  assert.deepEqual(readdirSync('.'),['recording']);
  const db=new DatabaseSync('radar.sqlite');
  db.exec("CREATE TABLE observations(source,day,error,payload); CREATE TABLE delivery(day,state);"+
    "INSERT INTO observations VALUES ('screen','2026-12-15','private','private'),('screen','2026-12-15','','private');"+
    "INSERT INTO delivery VALUES ('2026-12-15','sent'),('2026-12-14','private')");
  db.close();
  assert.equal(JSON.stringify(daily(day)),JSON.stringify({day,rows:[{source:'screen',total:2,ok:1}],delivery:['sent']}));
});

test('history rotates only files owned by the observer',async t=>{
  folder(t);enroll(cfg);
  writeFileSync('observer/local.json','{}');
  const row=await sample(fixture());
  for(let i=0;i<98;i++) save(row,new Date(1797200000000+i));
  assert.equal(summary().retained,96);
  assert.equal(readFileSync('observer/local.json','utf8'),'{}');
  assert.ok(statSync('observer/device.conf').isFile());
  assert.equal(queue().repeated,95);
});

test('separate an OCR guard from an energy hint without storing the text',async()=>{
  for (const [tag,reason] of [['hold','screen-guard'],['energy','energy-hint']]) {
    const f=fixture('seaside');
    f.prompts=()=>[tag];
    const row=await sample(f);
    assert.deepEqual(row.current,{observed:false,reason});
    assert.equal(row.executed,0);
    assert.equal(f.images.length,1);
  }
});

test('status and queue revalidate OCR categories, with decisions across recurring checks',async t=>{
  folder(t);enroll(cfg);
  const f=fixture('seaside');
  f.prompts=()=>({tags:['hold'],guard:{psm11:'currency',psm6:'none',agree:true,text:'private'}});
  const row=await sample(f);
  const now=Date.now();
  for (const minutes of [15,0]) save(row,new Date(now-minutes*60000));
  const {last,plan}=summary();
  assert.deepEqual(last.guard,{psm11:'currency',psm6:'none',agree:false});
  assert.equal(plan.nextCheck,'reviewGuard');
  assert.equal(plan.streak,2);
  assert.equal(queue().repeated,1);
  assert.doesNotMatch(JSON.stringify(summary()),/private/);
  assert.throws(()=>save({...row,current:{...row.current,guard:{psm11:'private',psm6:'none'}}}));
  assert.throws(()=>save({...row,current:{...row.current,reason:'idle'}}));
  assert.equal(summary().retained,2);
});

test('account risk details stay redacted from the live sample through status and never unlock input',async t=>{
  folder(t);enroll(cfg);
  const f=fixture('seaside');
  f.prompts=()=>diagnosePrompts(['Tap the block PRIVATE','Warning PRIVATE']);
  const row=await sample(f);
  assert.equal(row.current.reason,'screen-guard');
  assert.equal(row.executed,0);
  assert.equal(f.images.length,1);
  assert.ok(f.images[0].every(x=>x===0));
  save(row);
  assert.deepEqual(summary().last.guard,{psm11:'account-risk',psm6:'account-risk',agree:true,
    risk11:'block-word',risk6:'warning-notice',riskAgree:false});
  assert.doesNotMatch(JSON.stringify(summary()),/PRIVATE/);
  assert.throws(()=>save({...row,current:{...row.current,guard:{...row.current.guard,risk6:'PRIVATE'}}}));
  assert.equal(summary().retained,1);
  f.prompts=()=>diagnosePrompts(['Verification PRIVATE','Warning PRIVATE']);
  save(await sample(f),new Date(Date.now()+10));
  assert.equal(queue().repeated,0);
  assert.equal(queue().entries[0].blocked,2);
});

test('private snapshot reads committed WAL entries only and leaves no files',t=>{
  folder(t);
  const day='2026-12-15';
  const db=new DatabaseSync('radar.sqlite');
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;"+
      "CREATE TABLE observations(source,day,error,payload); CREATE TABLE delivery(day,state);"+
      "PRAGMA wal_checkpoint(TRUNCATE);"+
      "INSERT INTO observations VALUES ('store','2026-12-15','','private');"+
      "INSERT INTO delivery VALUES ('2026-12-15','sent'); BEGIN IMMEDIATE;"+
      "INSERT INTO observations VALUES ('screen','2026-12-15','','uncommitted')");
    const files=()=>['radar.sqlite','radar.sqlite-wal'].map(f=>readFileSync(f));
    const before=files();
    assert.ok(before[1].length>32);
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot(day,process.cwd()+'/recording'))),
      {day,rows:[{source:'store',total:1,ok:1}],delivery:['sent']});
    assert.deepEqual(files(),before);
    assert.deepEqual(readdirSync('recording'),[]);
  } finally { db.close(); }
});

test('snapshot rejects linked WALs, rollback journals and damaged data',t=>{
  folder(t);
  const day='2026-12-15', root=process.cwd()+'/recording';
  writeFileSync('radar.sqlite','bad data');
  assert.throws(()=>snapshot(day,root));
  assert.deepEqual(readdirSync('recording'),[]);
  writeFileSync('radar.sqlite-journal','');
  assert.throws(()=>snapshot(day,root),/unavailable/);
  rmSync('radar.sqlite-journal');
  symlinkSync('radar.sqlite','radar.sqlite-wal');
  assert.throws(()=>snapshot(day,root),/unavailable/);
  assert.equal(daily(day).unavailable,true);
});

test('cloud cues nominate specific lab retests without claiming a successful gesture',async t=>{
  folder(t);enroll(cfg);
  const merge=await sample(fixture()), blocked=fixture();
  blocked.prompts=()=>['hold'];
  const rows=[merge,merge,await sample(blocked),merge,await sample(fixture('other'))];
  rows.forEach((row,i)=>save(row,new Date(1797200000000+i)));
  const q=queue();
  assert.deepEqual(q,{schema:'observer-review/v1',samples:5,repeated:1,skipped:1,entries:[
    {game:'yumtopia',retest:'uiSnapshot',segments:1,blocked:1},
    {game:'yumtopia',retest:'mergeBestPair',segments:2,blocked:0}]});
  const lab=fromPlay({schemaVersion:1,verdict:'PASS',ok:true,steps:[{ok:true,ui:{ok:true}}]});
  assert.deepEqual(triage(lab,q).review.map(r=>r.labEvidence),['confirmed','missing']);
  assert.throws(()=>triage(lab,{...q,repeated:2}));
  assert.throws(()=>triage(lab,{...q,entries:[q.entries[0],q.entries[0]]}));
  q.entries[1].retest='submitReadyOrder';
  assert.throws(()=>triage(lab,q));
});

test('audit reports only allowed issue and one-shot recovery labels from newer senders',t=>{
  folder(t);
  const day='2026-12-15';
  const db=new DatabaseSync('radar.sqlite');
  try {
    db.exec("CREATE TABLE observations(source,day,error,payload); CREATE TABLE delivery(day,state);"+
      "CREATE TABLE delivery_issue(market,day,reason); CREATE TABLE delivery_recovery(market,day,result);"+
      "INSERT INTO delivery_issue VALUES('US','2026-12-15','http-429');"+
      "INSERT INTO delivery_recovery VALUES('US','2026-12-15','sent');");
    assert.equal(daily(day).originalFailure,'http-429');
    assert.equal(daily(day).recovery,'sent');
    db.exec("UPDATE delivery_issue SET reason='private'; UPDATE delivery_recovery SET result='private';");
    assert.doesNotMatch(JSON.stringify(daily(day)),/private/);
  } finally { db.close(); }
});

import {phoneGames,phoneIds} from '../phone-catalog.mjs';
import {cleanInventory,refreshInventory} from '../ops/agent.mjs';
import {games as storeGames} from '../history.mjs';

test('a private inventory is separate from foreground evidence and never a permission to launch',async t=>{
  folder(t);enroll(cfg);
  assert.equal(phoneIds.length,10);
  assert.equal(new Set(phoneGames.map(g=>g.pkg)).size,phoneIds.length);
  for (const g of storeGames.slice(0,3)) assert.equal(phoneGames.find(x=>x.id===g.id)?.pkg,g.pkg);
  assert.throws(()=>enroll(cfg+',gossip'));
  const apps=phoneIds.map(game=>({game,playInstalled:game==='seaside',version:game==='seaside'?'1.2':null,raw:'PRIVATE'}));
  const phone={inventory:async()=>apps,spaceMiB:async()=>{throw Error('PRIVATE')}};
  const data=await refreshInventory(phone,()=>true);
  assert.equal(data.freeMiB,null);
  assert.deepEqual(summary().device,data);
  assert.deepEqual(summary().coverage,[]);
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE|pkg/);
  assert.equal(statSync('observer/inventory.v1').mode&0o777,0o600);
  for(const patch of [{apps:apps.slice(1)},{apps:[apps[1],...apps.slice(1)]},
      {apps:[{...apps[0],version:'PRIVATE'},...apps.slice(1)]},{freeMiB:-5},{at:'PRIVATE'}]) {
    assert.throws(()=>cleanInventory({...data,...patch}));
  }
  await assert.rejects(refreshInventory(phone,()=>false));
  const f=fixture('gossip');
  assert.equal((await sample(f)).current.reason,'foreground');
  assert.equal(f.images.length,0);
  f.env.RADAR_SCREEN_GAMES='gossip';
  f.inspect=()=>{throw Error('unexpected template');};
  const row=await sample(f);
  save(row);
  assert.equal(row.current.phase,'hint-merge');
  assert.equal(summary().coverage[0].stable,1);
  assert.equal(summary().coverage[0].withFrame,1);
  assert.equal(summary().device.apps.find(g=>g.game==='gossip').playInstalled,false);
  assert.equal(queue().entries[0].game,'gossip');
  assert.equal(summary().plan.labCheck,'verifyConsumptionAndUpgrade');
});

import {choose,rotate,focusStatus} from '../ops/focus.mjs';
import {selectedIds} from '../phone-catalog.mjs';
const cohort=(n=0)=>({at:new Date().toISOString(),freeMiB:18000,
  apps:selectedIds.map((game,i)=>({game,playInstalled:i<n,version:i<n?'1.2':null}))});
function activate() {
  writeFileSync('observer/focus-four.v1',JSON.stringify({at:Date.now(),ids:selectedIds}),{mode:0o600});
}
test('selected four require known source, enough space, a fresh device check and a persistent opt-in',async t=>{
  folder(t);enroll(cfg);
  assert.equal(focusStatus(),null);
  assert.equal(choose(cohort(),[],[],false).stage,'expired');
  assert.equal(choose({...cohort(),freeMiB:1024},[],[],true).stage,'no-space');
  assert.equal(choose({...cohort(),freeMiB:null},[],[],true).stage,'check-storage');
  for (const patch of [{playInstalled:null},{version:'1.2'},{playInstalled:true}]) {
    const data=cohort();
    Object.assign(data.apps[0],patch);
    assert.equal(choose(data,[],[],true).stage,'check-source');
  }
  let count=0;
  const phone={freeListing:async(g,claim)=>{claim();count++;return 'submitted';}};
  const params={active:()=>true,device:cohort(),rows:[],phone};
  await assert.rejects(rotate(params));
  activate();
  await assert.rejects(rotate({...params,active:()=>false}));
  await assert.rejects(rotate({...params,device:{...cohort(),at:new Date(0).toISOString()}}));
  assert.equal((await rotate(params)).stage,'submitted');
  assert.deepEqual(focusStatus().reserved,['gossip']);
  assert.equal((await rotate(params)).stage,'verify-install');
  assert.equal(count,1);
  assert.equal(choose(cohort(1),[],['gossip'],true).game,'tasty');
  assert.equal(choose(cohort(3),[],[],true).game,'foodstars');
});
test('a completed install cannot advance past a Play account prompt',async t=>{
  folder(t);enroll(cfg);activate();
  let calls=0;
  const phone={freeListing:async(g,reserve)=>{calls++;reserve();return 'submitted';},
    visibleGame:async()=>null,explainListing:async()=>({titles:1,installs:0,transfer:'open',guards:['account']})};
  const step=data=>rotate({active:()=>true,device:data,rows:[],phone});
  assert.equal((await step(cohort())).stage,'submitted');
  assert.equal((await step(cohort(1))).detail,'guard');
  assert.equal((await step(cohort(1))).detail,'guard');
  assert.equal(calls,1);
  phone.explainListing=async()=>({titles:1,installs:0,transfer:'open',guards:['other']});
  assert.equal((await step(cohort(1))).game,'tasty');
  assert.equal(calls,2);
});
test('only confirmed device incompatibility can retire a listing without an install reservation',async t=>{
  folder(t);enroll(cfg);activate();
  const device=cohort(2),log=[];
  const info={verdict:'metadata',window:[0,0,720,1208],titles:1,publishers:1,installs:0,
    reasons:['device','incompatible','play-games'],guards:['other']};
  const phone={freeListing:async(g,reserve,refresh)=>{
    log.push(g.id);
    if (g.id==='travel') return 'metadata';
    await refresh();reserve();return 'submitted';
  }};
  const step=()=>rotate({active:()=>true,device,phone,rows:[],refresh:async()=>device,sleep:async()=>{}});
  assert.equal((await step()).detail,'metadata');
  for(const patch of [{titles:0},{publishers:2},{installs:1},{guards:['account']},{verdict:'blocked'},
      {reasons:[]},{reasons:['device','incompatible','age']},{reasons:['region']},{reasons:['device']}]) {
    phone.explainListing=async()=>({...info,...patch});
    assert.equal((await step()).game,'travel');
    assert.deepEqual(focusStatus().unsupported,[]);
  }
  let n=0;
  phone.explainListing=async()=>++n===1?info:null;
  assert.equal((await step()).detail,'metadata');
  assert.deepEqual(log,['travel']);
  phone.explainListing=async()=>info;
  assert.equal((await step()).stage,'submitted');
  assert.deepEqual(log,['travel','foodstars']);
  const {unsupported,reserved}=focusStatus();
  assert.deepEqual(unsupported,['travel']);
  assert.deepEqual(reserved,['foodstars']);
  assert.equal((await step()).stage,'verify-install');
  const installed=cohort(2);
  installed.apps[3]=cohort(4).apps[3];
  assert.deepEqual(choose(installed,[],reserved,true,unsupported),{game:'gossip',stage:'check-app'});
});

test('an unrecognized store page holds across sessions, without saving raw content',async t=>{
  folder(t);enroll(cfg);activate();
  let calls=0;
  const params={active:()=>true,device:cohort(),rows:[],phone:{freeListing:async()=>{calls++;return 'PRIVATE';}}};
  for (let i=0;i<2;i++) assert.equal((await rotate(params)).stage,'check-page');
  assert.equal(calls,1);
  assert.doesNotMatch(JSON.stringify(summary()),/PRIVATE/);
  assert.deepEqual(focusStatus().reserved,[]);
});
test('guarded titles stay suspended after other games fill the history',t=>{
  folder(t);enroll(cfg);activate();
  const row={source:'foreground',executed:0,modelCalls:0};
  const base=Date.now()-110000;
  save({...row,game:'gossip',current:{observed:false,reason:'screen-guard'}},new Date(base));
  for(let i=1;i<=97;i++)
    save({...row,game:'tasty',current:{observed:true,phase:'hint-order',cost:'unknown'}},new Date(base+i*1000));
  const stats=summary();
  assert.equal(stats.retained,96);
  assert.equal(stats.coverage.find(r=>r.game==='gossip').last,'screen-guard');
  assert.equal(stats.coverage.find(r=>r.game==='tasty').checks,95);
});
test('after an interrupted launch only a matching visible game can resume observations',async t=>{
  folder(t);enroll(cfg);activate();
  let visible=false,launches=0,reads=0;
  const phone={visibleGame:async()=>visible?'gossip':null,launch:async()=>{launches++;return true;},
    foreground:async()=>visible,launchState:async()=>visible?'target':'google-service'};
  const step=()=>rotate({active:()=>true,rows:[],phone,device:cohort(4),sleep:async()=>{},
    observe:async game=>{reads++;return {game,current:{observed:true}};}});
  assert.equal((await step()).detail,'google-service');
  assert.equal((await step()).detail,'google-service');
  assert.deepEqual([launches,reads],[1,0]);
  visible=true;
  assert.equal((await step()).stage,'observed');
  assert.deepEqual([launches,reads],[1,1]);
});
test('one more read of an unclassified foreground is bounded and exports only a label',async t=>{
  folder(t);enroll(cfg);activate();
  const f=fixture('gossip');
  f.env.RADAR_SCREEN_GAMES='gossip';
  f.prompts=()=>diagnosePrompts(['PRIVATE','PRIVATE'],{explain:true});
  const rows=[];
  let now=Date.now();
  const step=()=>rotate({active:()=>true,rows,phone:f.phone,now:()=>now,
    device:{...cohort(1),at:new Date(now).toISOString()},observe:async expected=>{
      const row=save(await sample({...f,expected}));
      rows.push(row);
      return row;
    }});
  now+=15000000;
  assert.equal((await step()).stage,'blocked');
  assert.equal(summary().coverage[0].reading,'no-cue');
  f.prompts=()=>diagnosePrompts(['',''],{explain:true});
  assert.equal((await step()).stage,'blocked');
  assert.equal(summary().coverage[0].reading,'empty');
  assert.equal((await step()).stage,'manual-review');
  assert.equal(rows.length,2);
  assert.doesNotMatch(JSON.stringify(summary()),/PRIVATE/);
  assert.deepEqual(diagnosePrompts(['Accept','Accept'],{explain:true}).tags,['hold']);
});
test('rotate verified Play installs in order, leaving guarded games untouched',async t=>{
  folder(t);enroll(cfg);activate();
  const rows=[],device=cohort(4),log=[];
  const phone={visibleGame:async()=>null,launch:async g=>{log.push(g.id);return true;},foreground:async()=>true};
  const first=await rotate({active:()=>true,rows,phone,device,sleep:async ms=>log.push(ms),
    observe:async()=>({game:'gossip',current:{observed:false,reason:'screen-guard'}})});
  assert.deepEqual(log,['gossip',63000]);
  assert.equal(first.stage,'blocked');
  for (const game of selectedIds) {
    assert.deepEqual(choose(device,rows,[],false),{game,stage:'check-app'});
    rows.push({game,at:new Date().toISOString(),current:{observed:false,reason:'screen-guard'}});
  }
  assert.equal(choose(device,rows,[],true).stage,'manual-review');
});

test('only four matching readings from a selected game can contribute semantic features',async t=>{
  folder(t);enroll(cfg);
  for(const [game,words,features] of [
    ['gossip','Orders - Ends in 3d',['orders','timer']],
    ['tasty','Winter album workshop',['album','workshop']],
    ['travel','Generator ready in 32s',['generator','cooldown']],
    ['foodstars','Season pass daily goals',['season','milestone']],
  ]) {
    const f=fixture(game);
    f.env.RADAR_SCREEN_GAMES=game;
    f.prompts=()=>diagnosePrompts([words+' PRIVATE',words]);
    const row=await sample(f);
    assert.equal(row.current.observed,true);
    assert.deepEqual(row.current.features,features);
    save(row);
    assert.throws(()=>save({...row,current:{...row.current,features:['PRIVATE']}}));
    assert.deepEqual(summary().coverage.find(r=>r.game===game).features,features);
    f.prompts=()=>diagnosePrompts([words+' consent',words]);
    assert.equal((await sample(f)).current.reason,'screen-guard');
    f.prompts=()=>diagnosePrompts([words,'']);
    assert.equal((await sample(f)).current.reason,'unclassified');
    f.prompts=()=>{const s=f.images.length%2?'Workshop':'Generator';return diagnosePrompts([s,s]);};
    assert.equal((await sample(f)).current.reason,'disagreement');
  }
  assert.doesNotMatch(JSON.stringify(summary()),/PRIVATE/);
});

test('a check-focus diagnostic cannot reserve, launch or tap',async t=>{
  folder(t);enroll(cfg);activate();
  const phone={freeListing:async()=>{throw Error();}};
  const params={active:()=>true,device:cohort(),rows:[],phone};
  assert.equal((await rotate(params)).stage,'check-focus');
  let reads=0;
  phone.inspectListing=async g=>{reads++;assert.equal(g.id,'gossip');return 'page-ready';};
  const result=await rotate(params);
  assert.equal(result.detail,'page-ready');
  assert.equal(reads,1);
  assert.deepEqual(focusStatus().reserved,[]);
});

test('compact Play requires a validated visible page then new detail and inventory checks',async t=>{
  folder(t);enroll(cfg);activate();
  let now=Date.now(),taps=0,checks=0;
  const fresh=()=>({...cohort(),at:new Date(now).toISOString()});
  const phone={freeListing:async()=>'window',inspectListing:async()=>'layout'};
  const step=()=>rotate({active:()=>true,device:fresh(),phone,rows:[],now:()=>now,refresh:async()=>{checks++;return fresh();}});
  assert.equal((await step()).detail,'window');
  phone.freeListing=async(g,reserve,refresh)=>{
    assert.equal(g.id,'gossip');
    now+=63000;await refresh();reserve();taps++;return 'submitted';
  };
  assert.equal((await step()).detail,'window');
  assert.equal(taps,0);
  phone.inspectListing=async()=>'page-ready';
  assert.equal((await step()).stage,'submitted');
  assert.equal((await step()).stage,'verify-install');
  assert.deepEqual([taps,checks],[1,1]);
});
test('risk on a compact page stops the pending request',async t=>{
  folder(t);enroll(cfg);activate();
  const phone={freeListing:async()=>'window',inspectListing:async()=>'blocked-account'};
  const step=()=>rotate({active:()=>true,device:cohort(),phone,rows:[],refresh:async()=>cohort()});
  assert.equal((await step()).detail,'window');
  assert.equal((await step()).detail,'blocked-account');
  phone.inspectListing=async()=>'page-ready';
  assert.equal((await step()).detail,'blocked-account');
  assert.deepEqual(focusStatus().reserved,[]);
});
test('a prior focus wait never substitutes for fresh app, storage and page checks',async t=>{
  folder(t);enroll(cfg);activate();
  let now=Date.now(),taps=0;
  const fresh=()=>({...cohort(),at:new Date(now).toISOString()});
  const phone={freeListing:async()=>{throw Error('foreground');}};
  const step=()=>rotate({active:()=>true,device:fresh(),phone,rows:[],now:()=>now,refresh:async()=>fresh()});
  assert.equal((await step()).stage,'check-focus');
  phone.inspectListing=async()=>'store-window';
  assert.equal((await step()).detail,'store-window');
  phone.inspectListing=async()=>'page-ready';
  phone.freeListing=async(g,reserve,refresh)=>{
    now+=63000;await refresh();reserve();taps++;return 'submitted';
  };
  assert.equal((await step()).stage,'submitted');
  assert.equal((await step()).stage,'verify-install');
  assert.equal(taps,1);
});

test('a single manual terms submission never grants ongoing input', t=>{
  folder(t);enroll(cfg);activate();
  assert.deepEqual(summary().entry,[]);
  writeFileSync('observer/entry-foodstars-terms.reserved','PRIVATE');
  assert.deepEqual(summary().entry,[{game:'foodstars',terms:'unconfirmed'}]);
  writeFileSync('observer/entry-foodstars-terms.sent','PRIVATE');
  assert.deepEqual(summary().entry,[{game:'foodstars',terms:'submitted'}]);
  assert.doesNotMatch(JSON.stringify(summary()),/PRIVATE/);
});

import {cycle,nextTitle,onBudget,scheduled,enabledFor} from '../ops/pilot.mjs';
const runPilot=(patch={})=>{
  const phone={visibleGame:async()=>'gossip',launchState:async()=>'target',
    executeProposal:async(g,p,reserve)=>{reserve();return true;}};
  const device=cohort(4);
  device.apps[0].version='4.14.0'; device.apps[1].version='70.0.0';device.apps[3].version='1.60.0';
  return cycle({device,phone,active:()=>true,wait:async()=>{},left:()=>100000,
    think:k=>({stage:'decided',action:k,ms:55}),read:async id=>({game:id,stage:'screen',proof:'a'.repeat(64),
      summary:{kind:'story',box:[210,821,180,31],layouts:[{flags:['play']},{flags:['play']}]}}),
    ...patch});
};
test('a model decision alone is insufficient for pilot input',async t=>{
  folder(t);enroll(cfg);activate();
  assert.equal(scheduled(),false);
  assert.equal(enabledFor(focusStatus()),false);
  const result=await runPilot({think:k=>({stage:'decided',action:k==='observe'?k:'terms',ms:101})});
  assert.equal(result.outcome,'mismatch');
  assert.equal(result.used,0);
  assert.equal(result.submitted,0);
  assert.equal(nextTitle([result,{game:'tasty',at:new Date(0).toISOString()}]).game,'tasty');
});
test('a prior consent reservation cannot be replayed and each game has a separate 20-step budget',t=>{
  folder(t);enroll(cfg);
  writeFileSync('observer/entry-foodstars-terms.reserved','done');
  assert.equal(onBudget({game:'foodstars',fact:'terms'}),false);
  assert.equal(onBudget({game:'gossip',fact:'terms'}),true);
  for (const fact of ['story','merge']) {
    assert.equal(onBudget({game:'gossip',fact,used:20}),false);
    assert.equal(onBudget({game:'tasty',fact,used:19}),true);
  }
});
test('server pilot writes a reservation before input and does not replay a lost receipt',async t=>{
  folder(t);enroll(cfg);
  const phone={visibleGame:async()=>'gossip',launchState:async()=>'target',executeProposal:async(g,p,reserve)=>{
    reserve();throw Error('lost');
  }};
  const row=await runPilot({phone});
  assert.equal(row.used,1);
  assert.equal(row.submitted,0);
  assert.equal(row.outcome,'review');
  assert.ok(readdirSync('observer').includes('pilot-gossip-1.reserved'));
});
test('two identical observations and an agreeing model produce a bounded submitted receipt',async t=>{
  folder(t);enroll(cfg);
  const row=await runPilot();
  assert.deepEqual([row.used,row.submitted,row.confirmed,row.calls],[1,1,0,2]);
  assert.equal(row.outcome,'submitted');
  assert.equal(JSON.stringify(row).includes('a'.repeat(64)),false);
  assert.equal((await runPilot()).submitted,1);
});
test('a payment warning prevents the story action even if a model proposes it',async t=>{
  folder(t);enroll(cfg);
  const row=await runPilot({read:async game=>({game,proof:'b'.repeat(64),stage:'screen',
    summary:{kind:'story',layouts:[{flags:['purchase']},{flags:['play']}]}})});
  assert.equal(row.outcome,'guard');assert.equal(row.used,0);
});
test('the second classification cannot shift the action target',async t=>{
  folder(t);enroll(cfg);
  let i=0;
  const row=await runPilot({read:async game=>({game,proof:'b'.repeat(64),stage:'screen',
    summary:{kind:'story',box:[230,900+i++,90,25],layouts:[{flags:['play']},{flags:['play']}]}})});
  assert.equal(row.outcome,'held');assert.equal(row.used,0);
});

// Recreate the timer each tick via runPilot. Only the simulated foreground,
// clock and receipts survive. Frames agree within a tick, but their hashes
// vary between ticks even if the action and target are identical.
function pilotTimer(t,{lost=false}={}) {
  folder(t);enroll(cfg);
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-15T04:00:00.000Z')});
  let foreground='gossip',sequence=0;
  const inputs=[],reads=[];
  const phone={
    visibleGame:async()=>foreground,
    launch:async game=>{foreground=game.id;return true;},
    launchState:async game=>game.id===foreground?'target':'other-window',
    executeProposal:async(game,proposal,reserve)=>{
      reserve();
      inputs.push(game.id);
      if (lost && inputs.length===1) throw Error('receipt lost');
      return true;
    }
  };
  async function tick(ms=90000,gossip='story') {
    t.mock.timers.tick(ms);
    const proof=(++sequence).toString(16).padStart(64,'0');
    return runPilot({phone,
      think:fact=>({stage:'decided',action:fact==='loading'?'wait':fact,ms:12}),
      read:async game=>{
        reads.push(game);
        const kind=game==='gossip'?gossip:'loading';
        return {game,stage:'screen',proof,summary:{kind,
          box:kind==='merge'?[180,510,310,510]:[210,821,180,31],
          layouts:[{flags:['play']},{flags:['play']}]}};
      }});
  }
  return {tick,inputs,reads};
}

async function assertOtherTitlesRotate({tick,reads}) {
  const start=reads.length;
  for (let i=0;i<8;i++) await tick();
  for (const id of ['tasty','foodstars']) {
    assert.ok(reads.slice(start).filter(game=>game===id).length>=2,id+' must keep receiving observations');
  }
}

test('a lost receipt cannot trigger another input after rotation, even with fresh frame hashes',async t=>{
  const timer=pilotTimer(t,{lost:true});
  const first=await timer.tick();
  assert.deepEqual([first.used,first.submitted,first.confirmed],[1,0,0]);
  await assertOtherTitlesRotate(timer);
  assert.deepEqual(timer.inputs,['gossip']);
});

test('the same story target after input is not evidence of progress and cannot be replayed',async t=>{
  const timer=pilotTimer(t);
  const sent=await timer.tick();
  assert.equal(sent.outcome,'submitted');
  const checked=await timer.tick();
  assert.deepEqual([checked.game,checked.used,checked.submitted,checked.confirmed],['gossip',1,1,0]);
  assert.notEqual(checked.outcome,'changed');
  await assertOtherTitlesRotate(timer);
  assert.deepEqual(timer.inputs,['gossip']);
});

for (const [fault,file,bytes] of [
  ['orphaned reservation','pilot-gossip-1.reserved','reserved\n'],
  ['truncated ledger','pilot-gossip.json','{"game":"gossip",']
]) {
  test('pilot keeps both healthy titles active after a ledger failure ('+fault+')',async t=>{
    const timer=pilotTimer(t);
    writeFileSync('observer/'+file,bytes,{mode:0o600,flag:'wx'});
    await assertOtherTitlesRotate(timer);
    assert.deepEqual(timer.inputs,[]);
  });
}

test('cooldown ticks do not count a submission or round and do not delay the first post-check',async t=>{
  const timer=pilotTimer(t);
  const first=await timer.tick();
  assert.equal(first.outcome,'submitted');
  const before=timer.reads.length;
  for (const ms of [0,5000,59999]) {
    const waiting=await timer.tick(ms,'merge');
    assert.deepEqual([waiting.game,waiting.outcome,waiting.rounds,waiting.used,waiting.submitted,waiting.confirmed],
      ['gossip','waiting',first.rounds,1,1,0]);
    assert.equal(timer.reads.length,before);
  }
  const checked=await timer.tick(1,'merge');
  assert.deepEqual([checked.game,checked.outcome,checked.rounds,checked.used,checked.submitted,checked.confirmed],
    ['gossip','changed',first.rounds+1,1,1,1]);
  assert.ok(timer.reads.length>before);
  assert.deepEqual(timer.inputs,['gossip']);
});

import {observerLock} from '../ops/agent.mjs';
import {spawnSync} from 'node:child_process';
test('observer lock excludes a second tick and is automatically released on process death',t=>{
  folder(t);enroll(cfg);
  const release=observerLock();
  assert.equal(typeof release,'function');
  assert.equal(observerLock(),null);
  release();
  const url=new URL('../ops/agent.mjs',import.meta.url);
  const result=spawnSync(process.execPath,['--input-type=module','-e',
    "import {observerLock} from "+JSON.stringify(url.href)+";if(!observerLock())process.exit(2);process.kill(process.pid,'SIGKILL');"],{timeout:4000});
  assert.equal(result.signal,'SIGKILL');
  const again=observerLock();
  assert.equal(typeof again,'function');
  again();
});
test('interrupted consent and login writes do not reset their individual slots',async t=>{
  const timer=pilotTimer(t);
  writeFileSync('observer/pilot-gossip-terms.reserved','reserved\n',{mode:0o600,flag:'wx'});
  await assertOtherTitlesRotate(timer);
  assert.deepEqual(timer.inputs,[]);
});

test('a guard reports only known shared and mismatched signals, never OCR or coordinates',async t=>{
  folder(t);enroll(cfg);
  const result=await runPilot({think:k=>({stage:'decided',action:k==='observe'?k:'hold',ms:10}),
    read:async game=>({game,proof:'d'.repeat(64),stage:'screen',summary:{kind:'blocked',
      layouts:[{flags:['terms','age','PRIVATE'],labels:[['agree',468,565],['PRIVATE']]},
        {flags:['terms'],labels:[['agree',458,565]]}]}})});
  assert.deepEqual(result.cues,{both:['agree','terms'],one:['age']});
  assert.equal(result.reason,'age');
  assert.equal(result.submitted,0);
  assert.doesNotMatch(JSON.stringify(result.cues),/PRIVATE|468|565/);
});
test('a missing post-action frame cannot be reported as a newly observed story',async t=>{
  const timer=pilotTimer(t);
  await timer.tick();
  t.mock.timers.tick(66000);
  const result=await runPilot({phone:{visibleGame:async()=>'tasty'}});
  assert.equal(result.outcome,'review');
  assert.equal(result.fact,'observe');
  assert.equal(result.cues,undefined);
  assert.equal(result.confirmed,0);
  await assertOtherTitlesRotate(timer);
  assert.deepEqual(timer.inputs,['gossip']);
});

test('observer locking stays relative to a private inherited working directory',t=>{
  folder(t);enroll(cfg);
  const cwd=process.cwd;
  process.cwd=()=>{throw Error('no absolute paths');};
  try {
    const release=observerLock();
    assert.equal(typeof release,'function');
    assert.equal(observerLock(),null);
    release();
  } finally {process.cwd=cwd;}
});
test('observer locking refuses a symlink',t=>{
  folder(t);enroll(cfg);
  symlinkSync('device.conf','observer/observer.flock');
  assert.equal(observerLock(),null);
});

test('an unknown interaction can still yield a separate two-frame event observation without input',async t=>{
  folder(t);enroll(cfg);
  const f=fixture('gossip');
  f.env.RADAR_SCREEN_GAMES='gossip';
  f.prompts=()=>diagnosePrompts(['Event ends in','Event ends in']);
  const result=await runPilot({
    think:k=>({stage:'decided',action:k==='observe'?k:'hold',ms:15}),
    read:async game=>({game,stage:'screen',proof:'a'.repeat(64),summary:{kind:'unknown',layouts:[{},{}]}}),
    record:async expected=>save(await sample({...f,expected}))
  });
  assert.equal(result.outcome,'guard');
  assert.equal(result.submitted,0);
  assert.equal(f.images.length,2);
  assert.ok(f.images.every(image=>image.every(v=>v===0)));
  assert.equal(summary().coverage.find(item=>item.game==='gossip').stable,1);
  assert.deepEqual(summary().coverage.find(item=>item.game==='gossip').features,['timer']);
});
test('no observation retry for sensitive or interrupted screens, and no decision from a failed retry',async t=>{
  const timer=pilotTimer(t);
  let attempts=0;
  for(const [game,kind] of [['gossip','blocked'],['tasty','unknown'],['foodstars','loading']]) {
    const result=await runPilot({
      phone:{visibleGame:async()=>game,launchState:async()=>'target'},
      think:k=>({stage:'decided',action:k==='observe'?k:k==='loading'?'wait':'hold',ms:15}),
      left:()=>game==='foodstars'?17000:80000,
      read:async id=>({game:id,stage:'screen',proof:'a'.repeat(64),
        summary:{kind,layouts:[{},{}]}}),
      record:async id=>{attempts++;throw Error('observation unavailable');}
    });
    assert.equal(result.submitted,0);
    assert.equal(result.outcome,kind==='loading'?'waiting':'guard');
    assert.equal(attempts,game==='gossip'?0:1);
  }
  assert.equal(timer.inputs.length,0);
});

import {info as hkInfo,provision} from '../ops/hk-advisor.mjs';
import {initBudget as createHKGrant,budgetStatus as hkBudget,reserveBudget as holdHK} from '../budget.mjs';
import {fileURLToPath as fromFile} from 'node:url';

function emptyVault(t){
  folder(t);
  const d=join(process.cwd(),'vault');
  mkdirSync(d,{mode:0o700});
  return d;
}
const mockKey=()=>Buffer.from('sk-'+'X'.repeat(32));

test('the HK prompt waits through blank, masked and wrong-plan pastes without echoing',()=>{
  const check=fromFile(new URL('./hk-prompt-check.py',import.meta.url));
  const p=spawnSync('/usr/bin/python3',['-I','-B',check,process.execPath],{timeout:12000});
  assert.equal(p.status,0);
});
test('HK setup detects input failure before initializing anything and publishes once',t=>{
  const d=emptyVault(t);
  assert.equal(hkInfo(d).reason,'needs-key');
  for(const bad of ['','sk-***','sk-sp-'+'X'.repeat(32),'PRIVATE']){
    const b=Buffer.from(bad);
    assert.equal(provision(d,()=>b),'INPUT_FORMAT');
    assert.ok(b.every(x=>x===0));
  }
  assert.equal(provision(d,()=>{throw Error('PRIVATE');}),'TERMINAL');
  assert.deepEqual(readdirSync(d),[]);
  const key=mockKey();
  assert.equal(provision(d,()=>key),'READY');
  assert.ok(key.every(x=>x===0));
  assert.equal(hkInfo(d).stage,'ready');
  assert.equal(hkBudget(d).requests,0);
  assert.equal(statSync(join(d,'pilot-hk.key')).mode&0o777,0o600);
  assert.equal(provision(d,()=>assert.fail()),'ALREADY_READY');
  assert.doesNotMatch(JSON.stringify(hkInfo(d)),/sk-|PRIVATE/);
});
test('HK setup can fill only the missing key of an untouched grant preserving every budget field',t=>{
  const d=emptyVault(t);
  const start=createHKGrant(d,new Date(Date.now()-120000));
  assert.equal(hkInfo(d).reason,'resume-key');
  assert.equal(provision(d,mockKey),'READY');
  assert.deepEqual(hkBudget(d),start);
});
test('an existing hold, partial key, or interrupted budget cannot be replaced',t=>{
  const d=emptyVault(t);
  createHKGrant(d);
  writeFileSync(join(d,'pilot-hk.key'),'x',{mode:0o600});
  assert.equal(hkInfo(d).reason,'key-file');
  assert.equal(provision(d,mockKey),'CHECK_KEY_FILE');
  holdHK(d);
  assert.equal(provision(d,mockKey),'CHECK_BUDGET_BLOCKED');
  assert.equal(hkBudget(d).reservedMicros,100000);
  const other=join(d,'other');
  mkdirSync(other,{mode:0o700});
  writeFileSync(join(other,'qwen-budget.sqlite'),'',{mode:0o600});
  assert.equal(provision(other,mockKey),'CHECK_LEDGER');
  assert.equal(statSync(join(other,'qwen-budget.sqlite')).size,0);
});
test('a concurrent HK enrollment cannot replace or reinitialize an existing credential',t=>{
  const d=emptyVault(t);
  const r=provision(d,()=>{
    assert.equal(provision(d,mockKey),'READY');
    return mockKey();
  });
  assert.equal(r,'STATE_CHANGED');
  assert.equal(hkInfo(d).stage,'ready');
});

// A grant may appear between two timer ticks. An initial revisit only refreshes
// evidence for the held game. It cannot start another app or authorize an input.
async function enrollmentRound(t) {
  folder(t);enroll(cfg);
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-15T07:30:00Z')});
  const log=[];
  const phone={
    visibleGame:async()=>'gossip',launchState:async()=>'target',
    launch:async()=>{log.push('launch');return true;},
    executeProposal:async()=>{log.push('tap');return true;}
  };
  const read=async game=>{
    log.push('read-'+game);
    return {game,stage:'screen',proof:'b'.repeat(64),summary:{kind:'unknown',layouts:[{},{}]}};
  };
  const think=k=>({stage:'decided',action:k==='unknown'?'hold':k,ms:15});
  const row=await runPilot({phone,read,think});
  assert.deepEqual([row.game,row.fact,row.reason,row.outcome],['gossip','unknown','unknown','guard']);
  log.length=0;
  t.mock.timers.tick(60000);
  const firstReview={
    advisor:{stage:'ready',budget:{startedAt:new Date().toISOString(),canReserve:true,
      requests:0,spentMicros:0,reservedMicros:0}},
    last:{game:row.game,at:row.at,current:{observed:false,reason:'unclassified',reading:'no-cue'}}
  };
  t.mock.timers.tick(1000);
  const step=(args={})=>runPilot({phone,read,think,firstReview,record:async id=>log.push('review-'+id),...args});
  return {log,phone,step,firstReview};
}

test('fresh grant rechecks the held foreground once then restores rotation',async t=>{
  const {step,log}=await enrollmentRound(t);
  const result=await step();
  assert.deepEqual([result.game,result.submitted,result.used],['gossip',0,0]);
  assert.deepEqual(log,['read-gossip','review-gossip']);
  assert.equal((await step()).game,'tasty');
});
test('enrollment never launches a game if foreground has changed',async t=>{
  const {step,phone,log}=await enrollmentRound(t);
  phone.visibleGame=async()=>'foodstars';
  const result=await step();
  assert.deepEqual([result.game,result.outcome,result.reason],['gossip','held','foreground']);
  assert.deepEqual(log,[]);
});
test('a free action detected during the one-time review cannot be submitted',async t=>{
  const {step,log}=await enrollmentRound(t);
  const result=await step({read:async game=>({game,stage:'screen',proof:'a'.repeat(64),
      summary:{kind:'story',box:[240,880,150,30],layouts:[{},{}]}})});
  assert.deepEqual([result.outcome,result.used,result.submitted],['held',0,0]);
  assert.deepEqual(log,[]);
});
for (const skip of ['late','previous-call','held-charge','guard','already-reviewed','wrong-title','not-ready']) {
  test('no special enrollment turn for '+skip,async t=>{
    const {step,firstReview}=await enrollmentRound(t);
    const {advisor,last}=firstReview;
    if (skip==='late') t.mock.timers.tick(900001);
    if (skip==='previous-call') advisor.budget.requests=1;
    if (skip==='held-charge') advisor.budget.reservedMicros=100000;
    if (skip==='guard') last.current.guard={};
    if (skip==='already-reviewed') advisor.review={};
    if (skip==='wrong-title') last.game='tasty';
    if (skip==='not-ready') advisor.stage='paused';
    assert.equal((await step()).game,'tasty');
  });
}

test('neither a stale hand trace nor a serialized candidate can authorize a model action',async t=>{
  folder(t);enroll(cfg);
  const candidate={game:'tasty',prior:new Date(0).toISOString(),first:pin,second:pin,box:[196,520,280,520]};
  for (const tutorial of [{},{...candidate},null,false]) {
    const row=await runPilot({tutorial,think:()=>assert.fail(),read:()=>assert.fail()});
    assert.deepEqual(row,{outcome:'held',reason:'unstable'});
  }
  assert.ok(!readdirSync('observer').some(k=>k.endsWith('.reserved')));
});

test('guarded entry evidence distinguishes a low-confidence symbol from a priced choice without allowing new actions',async t=>{
  folder(t);enroll(cfg);
  const layout={flags:['purchase'],labels:[['play',234,678,120,44,94,1]],spend:true,
    evidence:[['symbol',0,0],['play',2,1]]};
  const summary={kind:'blocked',layouts:[layout,{...layout,evidence:[['amount',2,0],['play',2,1]]}],
    buttons:[[140,673,450,90,'green']],detail:[[1,layout.labels,false],[1,layout.labels,false]]};
  const result=await runPilot({think:k=>({stage:'decided',action:k==='observe'?k:'hold',ms:111}),
    read:async game=>({game,proof:'b'.repeat(64),stage:'screen',summary})});
  assert.equal(result.outcome,'guard');
  assert.equal(result.submitted,0);
  assert.equal(result.barrier.targets,1);
  assert.deepEqual(result.barrier.named,['play','play']);
  assert.deepEqual(result.barrier.reports[0][0],['symbol',0,0]);
  assert.doesNotMatch(JSON.stringify(result.barrier),/234|678|673|450/);
});

for(const option of ['normal','expired','receipt','wrong foreground','spent','unsafe']) {
  test('time-short Tasty read gives at most one fresh foreground review, '+option,async t=>{
    folder(t);enroll(cfg);
    t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-15T07:30:00Z')});
    const advisor={stage:'ready',budget:{canReserve:true,reservedMicros:0,requests:1}};
    let visible='gossip',requests=0;
    const phone={visibleGame:async()=>visible,launchState:async()=>'target',launch:async g=>{visible=g.id;return true;},
      executeProposal:()=>assert.fail()};
    const run=()=>runPilot({advisor,phone,read:async game=>({game,stage:'screen',proof:'d'.repeat(64),
      summary:{kind:game==='tasty'?'unknown':'blocked',layouts:[{},{}]}}),
      think:fact=>({stage:'decided',action:fact==='observe'?fact:'hold',ms:31}),
      record:async()=>{requests++;return {layoutTimeShort:true};}});
    await run();
    t.mock.timers.tick(1000);
    const g=await run();
    assert.equal(g.game,'tasty');
    assert.equal(g.deferred,true);
    assert.equal(requests,1);
    if(option==='spent')advisor.budget.reservedMicros=100000;
    if(option==='receipt')advisor.review={at:g.at,stage:'success'};
    if(option==='unsafe')advisor.stage='paused';
    if(option==='wrong foreground')visible='foodstars';
    t.mock.timers.tick(option==='expired'?21*60000:900000);
    const next=await run();
    assert.equal(requests,option==='normal'?2:1);
    assert.equal(next.game,['normal','wrong foreground'].includes(option)?'tasty':'foodstars');
    assert.equal(next.deferred,undefined);
    assert.equal(next.submitted,0);
    if (next.game==='tasty')assert.equal((await run()).game,'foodstars');
  });
}

test('high confidence over a notice button does not itself authorize accepting anything',async t=>{
  folder(t);enroll(cfg);
  const layout={flags:['data'],labels:[],spend:false,evidence:[['personal',2,0]]};
  const notice={basis:1,probes:[[2,96,1,6,1,1]],registered:[[0,0,0],[0,0,0]],text:'PRIVATE'};
  const summary={kind:'blocked',layouts:[layout,layout],buttons:[[150,800,240,86,'blue']],detail:[],notice};
  const result=await runPilot({think:k=>({stage:'decided',action:k==='observe'?k:'terms',ms:1}),
    read:async game=>({game,proof:'a'.repeat(64),stage:'screen',summary})});
  assert.deepEqual(result.barrier.notice.probes,notice.probes);
  assert.equal(result.outcome,'guard');assert.equal(result.submitted,0);
  assert.doesNotMatch(JSON.stringify(result.barrier),/PRIVATE|240|800/);
});

test('two actual foreground frames required for a clock, failure in mask does not alter a decision',async t=>{
  folder(t);enroll(cfg);
  const e=fixture('tasty');e.env.RADAR_SCREEN_GAMES='tasty';
  let seconds=21,seen=0;
  e.prompts=()=>{
    const s='Sticker album event ends in 1:10:'+seconds--;
    return diagnosePrompts([s,s],{eventTime:true});
  };
  e.onEvent=img=>{seen++;assert.equal(img,e.images.at(-1));throw Error('no preview');};
  const r=await sample(e);
  assert.equal(seen,1);
  assert.deepEqual(save(r).current.countdown,{phase:'end',topic:'album',unit:1,seconds:4220});
  assert.equal(r.executed,0);
  assert.equal(r.modelCalls,0);
  assert.ok(e.images.every(i=>!i.some(Boolean)));
  assert.throws(()=>save({...r,current:{...r.current,countdown:{phase:'PRIVATE'}}}));
  const s='Event starts in 1:10:00';
  let round=0;
  e.prompts=()=>diagnosePrompts(Array(2).fill(++round===1?s:s+' Privacy'),{eventTime:true});
  assert.equal((await sample(e)).current.reason,'screen-guard');
  assert.equal(seen,1);
  e.prompts=()=>diagnosePrompts([s,s],{eventTime:true});
  let foreground=0;
  e.phone.foreground=async()=>++foreground<4;
  const changed=await sample(e);
  assert.equal(changed.current.observed,false);
  assert.equal(changed.current.countdown,undefined);
  assert.ok(e.images.every(i=>!i.some(Boolean)));
});

test('recently blocked launches yield to gameplay while older entries and pending actions keep priority',()=>{
  const now=Date.now();
  const blocked=(game,age)=>({game,at:new Date(now-age*60000).toISOString(),rounds:3,
    fact:'blocked',outcome:'guard',decision:'hold',reason:game==='foodstars'?'purchase':'data',barrier:{}});
  const a=blocked('foodstars',72),b=blocked('gossip',56);
  const board={game:'tasty',at:new Date(now-41*60000).toISOString(),rounds:3,outcome:'guard',fact:'unknown'};
  assert.equal(nextTitle([b,a,board],now),board);
  assert.equal(nextTitle([b,a,board],now+18*60000),a);
  assert.equal(nextTitle([b,a],now),a);
  assert.equal(nextTitle([a,{...b,outcome:'pending'},board],now).game,'gossip');
  assert.equal(nextTitle([{...a,rounds:1},b,board],now).game,'foodstars');
  assert.equal(nextTitle([b,a,{...board,reason:'ledger'}],now),a);
});

function foodTitle(t) {
  folder(t);enroll(cfg);
  for(const key of ['reserved','sent'])writeFileSync('observer/entry-foodstars-terms.'+key,'done',{mode:0o600});
  const layouts=[{flags:['play','accepted'],labels:[['agree']],evidence:[['agree',0,0],['play',2,1]]},
    {flags:['play','purchase'],spend:true,evidence:[['symbol',0,0],['play',2,0]]}];
  const barrier={targets:0,named:[],reports:layouts.map(s=>s.evidence)};
  const row={game:'foodstars',at:new Date(Date.now()-73000).toISOString(),rounds:4,used:0,submitted:0,
    confirmed:0,fact:'blocked',decision:'hold',outcome:'guard',reason:'purchase',calls:8,ms:400,
    cues:{both:['play'],one:['agree','purchase','spend']},barrier};
  const file='observer/pilot-foodstars.json';
  writeFileSync(file,JSON.stringify(row),{mode:0o600});
  const sent=[];
  const phone={visibleGame:async()=>'foodstars',launchState:async()=>'target',
    executeProposal:async(g,p,reserve)=>{assert.equal(g.id,'foodstars');reserve();sent.push(p.kind);return true;}};
  const read=async game=>({game,stage:'screen',proof:'a'.repeat(64),
    summary:{kind:'blocked',layouts,buttons:[],detail:[]}});
  const verifyTitle=async()=>({stage:'matched',ticket:{},box:[280,790,160,64],first:'c'.repeat(64),second:'c'.repeat(64)});
  const later=()=>{
    const current=JSON.parse(readFileSync(file));
    writeFileSync(file,JSON.stringify({...current,at:new Date(Date.now()-70000).toISOString()}));
  };
  const think=k=>({stage:'decided',action:k==='blocked'?'hold':k,ms:2});
  return {ctx:{phone,read,verifyTitle,think},sent,later};
}
test('the on-host model must choose Play, then only two new game readings confirm entry',async t=>{
  const {ctx,sent,later}=foodTitle(t);
  const action=await runPilot(ctx);
  assert.deepEqual([action.intro,action.used,action.submitted,action.confirmed],['sent',1,1,0]);
  assert.deepEqual(sent,['play']);
  assert.doesNotMatch(JSON.stringify(action),/cccccccc|ticket|\bbox\b/);
  assert.equal(onBudget({...action,fact:'play'}),false);
  assert.equal((await runPilot(ctx)).outcome,'waiting');
  later();
  const effect=await runPilot({...ctx,read:async game=>({game,stage:'screen',proof:'b'.repeat(64),
    summary:{kind:'story',layouts:[{flags:['play']},{flags:['play']}]}})});
  assert.deepEqual([effect.intro,effect.outcome,effect.confirmed],['departed','changed',1]);
  assert.deepEqual(sent,['play']);
});
test('new title animations and an unchanged Play label do not count as entering the game',async t=>{
  const {ctx,sent,later}=foodTitle(t);
  await runPilot(ctx);
  later();
  const result=await runPilot({...ctx,read:async game=>({...await ctx.read(game),proof:'d'.repeat(64)})});
  assert.deepEqual([result.intro,result.confirmed],['same',0]);
  assert.deepEqual(sent,['play']);
});
test('Play does not run if OCR finds a price, or the policy chooses to hold',async t=>{
  const {ctx,sent}=foodTitle(t);
  const result=await runPilot({...ctx,verifyTitle:async()=>({stage:'price'})});
  assert.deepEqual([result.intro,result.used],['price',0]);
  const file='observer/pilot-foodstars.json';
  writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file)),intro:undefined}));
  const held=await runPilot({...ctx,think:k=>({stage:'decided',action:k==='play'?'hold':k,ms:2})});
  assert.equal(held.intro,'declined');
  assert.deepEqual(sent,[]);
});
test('a title hint cannot replace the prior terms receipt or a second full-screen evidence check',async t=>{
  const {sent,ctx}=foodTitle(t);
  rmSync('observer/entry-foodstars-terms.sent');
  assert.equal(onBudget({game:'foodstars',used:0,submitted:0,fact:'play'}),false);
  writeFileSync('observer/entry-foodstars-terms.sent','done',{mode:0o600});
  const result=await runPilot({...ctx,read:async game=>({game,stage:'screen',proof:'d'.repeat(64),
    summary:{kind:'blocked',buttons:[],detail:[],layouts:[{flags:['play','purchase'],evidence:[['amount',2,0]]},
      {flags:['play'],evidence:[['play',2,0]]}]}})});
  assert.equal(result.outcome,'guard');
  assert.deepEqual(sent,[]);
});

test('Gossip terms need fresh document proof and cannot reuse the approved action',async t=>{
  folder(t);enroll(cfg);
  const evidence=['personal','collect','document','agree','accept'].map(k=>[k,2,0]);
  const layouts=[0,1].map(()=>({flags:['privacy','terms','accepted','data'],
    labels:[['agree'],['accept']],evidence}));
  const notice={basis:1,probes:[[2,96,1,6,3,1],[1,25,1,7,4,1],[2,95,1,6,0,1]],registered:[[0,0,0],[0,0,0]]};
  const read=async game=>({game,proof:'a'.repeat(64),stage:'screen',
    summary:{kind:'blocked',layouts,buttons:[[200,840,310,81,'green']],detail:[],notice}});
  let n=0;
  const verifyTitle=async({id})=>{
    assert.equal(id,'gossip');
    n++;
    return {stage:'matched',ticket:{},box:[200,840,310,81],first:'e'.repeat(64),second:'e'.repeat(64)};
  };
  const ctx={read,verifyTitle};
  const a=await runPilot(ctx);
  assert.deepEqual([a.game,a.fact,a.intro,a.submitted,a.used],['gossip','terms','sent',1,0]);
  assert.equal(onBudget({game:'gossip',fact:'terms'}),false);
  const path='observer/pilot-gossip.json';
  writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path)),at:new Date(Date.now()-80000).toISOString()}));
  const b=await runPilot(ctx);
  assert.deepEqual([b.outcome,b.intro,b.confirmed,n],['unchanged','same',0,1]);
});

for(const mode of ['valid','other','stale','guard','title','event','loading','pending']){
  test('fresh passive evidence after Play is scoped to the confirmed receipt, '+mode,async t=>{
    const {ctx,sent,later}=foodTitle(t);
    await runPilot(ctx);
    later();
    if(mode==='pending'){
      const file='observer/pilot-foodstars.json';
      writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file)),outcome:'pending',submitted:0}));
    }
    let samples=0;
    const record=async (game,fact,options)=>{
      assert.deepEqual(options,{localOnly:true});
      samples++;
      return {source:'foreground',at:new Date(Date.now()-(mode==='stale'?60000:0)).toISOString(),
        game:mode==='other'?'gossip':game,executed:0,modelCalls:0,
        current:mode==='guard'?{observed:false,reason:'screen-guard'}:
          {observed:true,phase:mode==='event'?'hint-event':'hint-merge',cost:'unknown'}};
    };
    const layouts=[0,1].map(()=>({flags:['play'],labels:mode==='title'?[['play']]:[]}));
    const read=async game=>({game,stage:'screen',proof:'b'.repeat(64),
      summary:{kind:mode==='loading'?'loading':'unknown',layouts}});
    const r=await runPilot({...ctx,read,record});
    assert.equal(r.confirmed,Number(mode==='valid'));
    assert.equal(samples,['pending','loading','title'].includes(mode)?0:1);
    assert.deepEqual(sent,['play']);
    assert.equal(r.used,1);
    assert.equal(r.outcome,mode==='valid'?'changed':'review');
  });
}

test('read only rotation records fresh hints locally without unlocking the last operation',async t=>{
  folder(t);enroll(cfg);
  const first=await runPilot();
  const path='observer/pilot-gossip.json';
  writeFileSync(path,JSON.stringify({...JSON.parse(readFileSync(path)),outcome:'review',at:new Date(0).toISOString()}));
  const log=[];
  const phone={visibleGame:async()=>'gossip',launchState:async()=>'target',
    executeProposal:async()=>log.push('unexpected')};
  const read=async game=>({game,stage:'screen',proof:'d'.repeat(64),
    summary:{kind:'unknown',layouts:[{flags:[]},{flags:[]}]}});
  const record=async (id,fact,o)=>log.push([id,fact,o.localOnly]);
  const a=await runPilot({phone,read,record});
  assert.deepEqual([a.game,a.outcome,a.used,a.submitted,a.confirmed],['gossip','review',first.used,1,0]);
  assert.deepEqual(log,[['gossip','unknown',true]]);
});

for(const mode of ['dark','detail','invalid','account','missing']){
  test('one local screen probe after a verified title submission, no replay: '+mode,async t=>{
    const {ctx,sent,later}=foodTitle(t);
    await runPilot(ctx);
    later();
    const surface=mode==='dark'?[0,0,100,0,0,0,0,0,0]:[100,38,2,2,60,31,0,0,0];
    const read=async game=>({game,stage:'screen',proof:'f'.repeat(64),
      summary:{kind:'unknown',layouts:[{flags:[]},{flags:[]}],surface}});
    const held=await runPilot({...ctx,read});
    assert.deepEqual([held.outcome,held.intro,held.confirmed],['review','unverified',0]);
    assert.equal(nextTitle([held,{game:'gossip',at:new Date(0).toISOString()}]).game,'foodstars');
    let calls=0;
    const inspected=await runPilot({...ctx,read:async g=>{
      const a=await read(g);
      if(++calls===2){
        if(mode==='invalid')a.summary.surface[1]=999;
        if(mode==='account')a.summary.layouts[0].flags=['privacy-risk'];
        if(mode==='missing')a.game='gossip';
      }
      return a;
    }});
    assert.equal(inspected.surface?.kind,['dark','detail'].includes(mode)?mode:undefined);
    assert.equal(inspected.surfaceChecked,true);
    assert.equal(inspected.confirmed,0);
    assert.equal(inspected.outcome,'review');
    assert.equal(nextTitle([inspected,{game:'gossip',at:new Date(0).toISOString()}]).game,'gossip');
    assert.deepEqual(sent,['play']);
  });
}

for(const option of ['visible','returned','guard','moved','changing','dark','no-ack','activity']){
  test('only acknowledged consent and a stable new tutorial can settle a blank return, '+option,async t=>{
    folder(t);enroll(cfg);
    const path='observer/pilot-gossip.json';
    const values=option==='dark'?[0,0,100,0,0,0,0,0,0]:[241,58,5,94,0,1,0,0,0];
    if(option==='activity')values[8]=1;
    writeFileSync('observer/pilot-gossip-terms.reserved','reserved',{mode:0o600});
    writeFileSync(path,JSON.stringify({game:'gossip',at:new Date(0).toISOString(),rounds:2,
      used:0,submitted:option==='no-ack'?0:1,confirmed:0,fact:'unknown',decision:'hold',
      outcome:'review',reason:'review',calls:1,ms:444,intro:'unverified',proof:'b'.repeat(64),
      surfaceChecked:true,surface:{kind:'light',first:values,second:values,fixed:true}}),{mode:0o600});
    const calls=[];
    const phone={visibleGame:async()=>option==='visible'?'gossip':'tasty',
      launch:async()=>{calls.push('launch');return true;},launchState:async()=>'target',
      executeProposal:async()=>calls.push('input')};
    let n=0;
    const read=async game=>({game,stage:'screen',proof:(++n===2 && option==='changing'?'d':'f').repeat(64),
      summary:{kind:'story',box:[201,n===2 && option==='moved'?790:740,211,56],
        layouts:[{flags:['play']},{flags:option==='guard'?['purchase']:['play']}]}});
    const row=await runPilot({phone,read});
    assert.deepEqual([row.outcome,row.confirmed],option==='returned'?['changed',1]:['review',0]);
    assert.equal(row.used,0);
    assert.deepEqual(calls,option==='visible'?[]:['launch']);
    assert.equal(onBudget({game:'gossip',fact:'terms'}),false);
  });
}

test('a prior incomplete amount crop gives the next turn back to the ongoing tutorial',t=>{
  foodTitle(t);
  const f=JSON.parse(readFileSync('observer/pilot-foodstars.json'));
  const when=Date.parse(f.at)+88000;
  const row={...f,intro:'price',introNote:'charge-unit',
    unit:[1,67,1,0,1,2,0,0,0,1,0,79,0,1,1,0,1,0,0,0]};
  const tutorial={game:'tasty',at:new Date(when-40000).toISOString(),outcome:'guard',fact:'unknown',reason:'unknown'};
  assert.equal(nextTitle([row,tutorial],when).game,'tasty');
  assert.equal(nextTitle([row,tutorial],when+92*60000).game,'foodstars');
});

for (const variant of ['unchanged','different','missing','sensitive','untrusted','verified','shade']){
  test('inspect a repeated blank launcher only on the acknowledged return, remain read-only / '+variant,async t=>{
    folder(t);enroll(cfg);
    const white=[241,58,5,94,0,1,0,0,0];
    writeFileSync('observer/pilot-gossip-terms.reserved','reserved',{mode:0o600});
    const prior={game:'gossip',at:new Date(0).toISOString(),rounds:2,used:0,submitted:1,confirmed:0,
      fact:'unknown',decision:'hold',outcome:'review',reason:'review',calls:1,ms:444,intro:'unverified',
      proof:'b'.repeat(64),surfaceChecked:true,surface:{first:white,second:white,fixed:true}};
    writeFileSync('observer/pilot-gossip.json',JSON.stringify(prior),{mode:0o600});
    const checks=[];
    const phone={visibleGame:async()=>variant==='unchanged'?'gossip':'tasty',launch:async()=>true,
      launchState:async()=>'target',executeProposal:async()=>assert.fail(),
      inspectBlankReturn:async(g,proof)=>{
        checks.push(g.id);
        assert.equal(proof,'f'.repeat(64));
        if(variant==='missing')throw Error('PRIVATE');
        if(variant==='shade')return {tone:'plain',owner:'secondary',extra:'PRIVATE'};
        return variant==='untrusted'?'PRIVATE':'launcher-blank';
      }};
    let n=0;
    const read=async game=>({game,stage:'screen',proof:(++n===2 && variant==='different'?'d':'f').repeat(64),
      summary:{kind:variant==='sensitive'?'blocked':'unknown',surface:white,
        layouts:[{flags:[]},{flags:[]}]}});
    const result=await runPilot({phone,read});
    assert.deepEqual([result.outcome,result.confirmed,result.used,result.submitted],['review',0,0,1]);
    assert.deepEqual(checks,['untrusted','verified','missing','shade'].includes(variant)?['gossip']:[]);
    assert.equal(result.surface?.inspected,variant==='verified'?'launcher-blank':variant==='shade'?'details':undefined);
    assert.equal(result.surface?.tone,variant==='shade'?'plain':undefined);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE|ffffffff/);
    assert.equal(onBudget({game:'gossip',fact:'terms'}),false);
  });
}
