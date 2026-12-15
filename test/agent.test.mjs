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
