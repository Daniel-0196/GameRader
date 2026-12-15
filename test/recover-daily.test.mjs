import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {games,History} from '../history.mjs';
import {recoverDaily} from '../ops/recover-daily.mjs';

const day='2026-12-15', args=['--confirmed-missing',day];
const now=()=>new Date(day+'T10:05:00+08:00');
const hook='https://open.feishu.cn/open-apis/bot/v2/hook/00000000-0000-0000-0000-000000000000';
const sample={id:'9001',title:'Winter',detail:'',start:'',end:'Ends in 2 days'};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'gr-recover-'));
  const history=new History(join(dir,'radar.sqlite'));
  const db=history.db;
  t.after(()=>{history.close();rmSync(dir,{recursive:true,force:true});});
  for (const game of games) history.record(game,'store',now(),[sample]);
  for (const game of games.slice(0,3)) history.record(game,'screen',now(),[],'private-text');
  db.prepare("INSERT INTO delivery VALUES('US',?,'uncertain')").run(day);
  const calls=[];
  const env={RADAR_DATA:dir,RADAR_FEISHU_WEBHOOK:hook,RADAR_FEISHU_SECRET:'fixture-only'};
  const fetchImpl=async (url,init)=>{calls.push({url,init});return Response.json({code:0});};
  return {db,history,calls,env,run:(opt={},argv=args)=>recoverDaily(argv,{now,env,fetchImpl,...opt})};
}

test('one signed recovery under contention, never includes screen data or repeats a day',async t=>{
  const f=fixture(t);
  const results=await Promise.all([f.run(),f.run()]);
  assert.deepEqual(results[0],{ok:true,state:'sent',day,publicEvents:5,screensOmitted:3});
  assert.equal(results[1].ok,false);
  assert.equal(f.history.delivery(day),'sent');
  assert.equal((await f.run()).ok,false);
  assert.equal(f.calls.length,1);
  const [{url,init}]=f.calls;
  assert.equal(url,hook);
  assert.equal(init.redirect,'error');
  const payload=JSON.parse(init.body);
  assert.ok(payload.sign);
  assert.equal(payload.msg_type,'interactive');
  assert.match(payload.card.header.title.content,/2026-12-15/);
  assert.equal(init.body.match(/eventdetails\/9001/g).length,5);
  assert.doesNotMatch(init.body,/云手机|private-text|fixture-only/);
  assert.equal(f.db.prepare('SELECT result FROM delivery_recovery').get().result,'sent');
});

test('requires exact confirmation, local date at or after 10, US, signed expected host',async t=>{
  const f=fixture(t);
  for (const argv of [[],[day],args.slice().reverse(),[...args,'--force'],[args[0],'2026-12-14']])
    assert.equal((await f.run({},argv)).state,'confirmation');
  for (const at of ['2026-12-15T01:59:59Z','2026-12-15T16:00:00Z'])
    assert.equal((await f.run({now:()=>new Date(at)})).state,'confirmation');
  for (const patch of [{RADAR_COUNTRY:'GB'},{RADAR_FEISHU_SECRET:''},{RADAR_FEISHU_WEBHOOK:hook+'?unsafe'},
    {RADAR_FEISHU_WEBHOOK:hook.replace('feishu','other')},{RADAR_DATA:'.'}]) {
    assert.equal((await f.run({env:{...f.env,...patch}})).state,'config');
  }
  assert.equal(f.calls.length,0);
});

test('does not overwrite sent, pending, missing or reserved work',async t=>{
  const f=fixture(t);
  for (const state of ['sent','pending','other']) {
    f.db.prepare("UPDATE delivery SET state=?").run(state);
    assert.equal((await f.run()).state,'delivery-state');
    assert.equal(f.history.delivery(day),state);
  }
  f.db.exec('DELETE FROM delivery');
  assert.equal((await f.run()).state,'delivery-state');
  assert.equal(f.calls.length,0);
});

test('requires exactly five valid stores and three empty failed screens',async t=>{
  for (const sql of [
    "DELETE FROM observations WHERE source='screen' AND game='flambe'",
    "UPDATE observations SET payload='[{\"title\":\"secret\"}]' WHERE source='screen'",
    "UPDATE observations SET error='' WHERE source='screen'",
    "UPDATE observations SET payload='[]' WHERE source='store' AND game='flambe'",
    "UPDATE observations SET payload='malformed' WHERE source='store'",
    "UPDATE observations SET error='failed' WHERE source='store' AND game='flambe'",
    "UPDATE observations SET game='unverified' WHERE game='seaside'",
  ]) {
    const f=fixture(t);
    f.db.exec(sql);
    const result=await f.run();
    assert.deepEqual(result,{ok:false,state:'observations',claimed:false,accepted:false});
    assert.equal(f.calls.length,0);
    assert.equal(f.history.delivery(day),'uncertain');
  }
});

test('late clock change permanently consumes reservation without a send',async t=>{
  const f=fixture(t);
  let count=0;
  const result=await f.run({now:()=>count++ ? new Date('2026-12-16T03:00:00Z') : now()});
  assert.deepEqual(result,{ok:false,state:'guard',claimed:true,accepted:false});
  assert.equal((await f.run()).state,'reservation');
  assert.equal(f.calls.length,0);
});

test('failure diagnostics are finite and a lost result never authorizes another POST',async t=>{
  for (const [state,fn] of [
    ['provider-19021',()=>Response.json({code:19021,msg:hook})],
    ['http-429',()=>new Response(hook,{status:429})],
    ['invalid-response',()=>new Response(hook)],
    ['network',()=>{throw Error(hook);}],
    ['timeout',()=>{throw new DOMException(hook,'TimeoutError');}],
    ['invalid-response',()=>Response.json({msg:hook})]
  ]) {
    const f=fixture(t);
    const result=await f.run({fetchImpl:async()=>{f.calls.push(1);return fn();}});
    assert.deepEqual(result,{ok:false,state,claimed:true,accepted:false});
    assert.equal((await f.run()).state,'reservation');
    assert.equal(f.calls.length,1);
    assert.equal(f.history.delivery(day),'uncertain');
    assert.equal(f.db.prepare('SELECT result FROM delivery_recovery').get().result,state);
  }
});

test('a changed receipt while waiting is preserved, ambiguous acceptance never replays',async t=>{
  const f=fixture(t);
  const result=await f.run({fetchImpl:async()=>{
    f.db.exec("UPDATE delivery SET state='pending'");
    return Response.json({code:0});
  }});
  assert.deepEqual(result,{ok:false,state:'accepted-receipt-unknown',claimed:true,accepted:true});
  assert.equal(f.history.delivery(day),'pending');
  f.db.exec("UPDATE delivery SET state='uncertain'");
  assert.equal((await f.run()).state,'reservation');
  assert.equal(f.calls.length,0);
});

test('does not read a linked database',async t=>{
  const f=fixture(t);
  const root=mkdtempSync(join(tmpdir(),'gr-recover-link-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  symlinkSync(join(f.env.RADAR_DATA,'radar.sqlite'),join(root,'radar.sqlite'));
  assert.equal((await f.run({env:{...f.env,RADAR_DATA:root}})).state,'database');
  assert.equal(f.calls.length,0);
});
