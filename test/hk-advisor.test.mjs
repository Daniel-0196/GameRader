import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,statSync,writeFileSync,rmSync} from 'node:fs';
import {initBudget,budgetStatus} from '../budget.mjs';
import {info,reviewUnknown} from '../ops/hk-advisor.mjs';

function checkReview(vault,stage) {
  const path=join(vault,'last-review.json');
  assert.equal(statSync(path).mode&0o777,0o600);
  const record=JSON.parse(readFileSync(path,'utf8'));
  assert.deepEqual(record,{game:'tasty',at:new Date(record.at).toISOString(),stage});
  assert.deepEqual(info(vault).review,record);
  return record;
}

function fixture(t){
  const vault=mkdtempSync(join(tmpdir(),'gr-layout-'));
  t.after(()=>rmSync(vault,{recursive:true,force:true}));
  const key='sk-'+'a'.repeat(32);
  const raw=Buffer.alloc(64,1),preview=Buffer.alloc(64,2);
  raw.writeUInt32BE(720,16);raw.writeUInt32BE(1280,20);
  initBudget(vault);
  writeFileSync(join(vault,'pilot-hk.key'),key,{mode:0o600});
  const input={game:{id:'tasty'},phone:{capture:async()=>raw,foreground:async()=>true},
    observation:{game:'tasty',current:{observed:false,reason:'unclassified',reading:'no-cue'}},
    left:()=>40000,active:()=>true};
  const calls=[];
  const options={vault,redact:f=>{assert.equal(f,raw);return preview;},
    request:async job=>{
      calls.push(job.key===key && job.png===preview && raw.every(x=>!x) && budgetStatus(vault).reservedMicros===100000);
      return {scene:'board',usage:{prompt_tokens:1500,completion_tokens:128,total_tokens:1628},raw:'PRIVATE'};
    }};
  return {vault,raw,preview,input,options,calls};
}
test('only the masked preview is submitted once with a committed hold, and no returned command',async t=>{
  const {input,options,preview,vault,calls}=fixture(t);
  assert.equal(await reviewUnknown(input,options),undefined);
  assert.deepEqual(calls,[true]);
  checkReview(vault,'success');
  assert.equal(info(vault).last.scene,'board');
  assert.ok(preview.every(x=>!x));
  assert.equal(budgetStatus(vault).spentMicros,10000);
  assert.equal(budgetStatus(vault).reservedMicros,0);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(vault,'last-layout.json')))),['at','game','scene']);
});
test('held replies halt paid inferences, leaving free observations untouched',async t=>{
  const {input,options,vault,calls}=fixture(t);
  options.request=async()=>{calls.push(1);throw Error('SECRET');};
  await reviewUnknown(input,options);
  const before=checkReview(vault,'request');
  assert.equal(info(vault).reason,'budget-blocked');
  await reviewUnknown(input,options);
  assert.deepEqual(info(vault).review,before);
  assert.equal(calls.length,1);
  assert.equal(budgetStatus(vault).reservedMicros,100000);
  assert.equal(budgetStatus(vault).requests,1);
});
test('unavailable credentials, mixed cues, wrong app, pause and insufficient time forbid calls',async t=>{
  const {input,options,vault,calls}=fixture(t);
  const current=input.observation.current;
  for(const change of [{reason:'screen-guard'},{guard:{}},{reading:'empty'},{reading:'mixed'},{observed:true}]){
    await reviewUnknown({...input,observation:{game:'tasty',current:{...current,...change}}},options);
  }
  for(const change of [{left:()=>10300},{active:()=>false},{game:{id:'gossip'}},{game:{id:'seaside'}}]){
    await reviewUnknown({...input,...change},options);
  }
  await reviewUnknown(input,{...options,vault:join(vault,'none')});
  writeFileSync(join(vault,'pause'),'stop');
  await reviewUnknown(input,options);
  assert.deepEqual(calls,[]);
  assert.equal(budgetStatus(vault).requests,0);
  assert.equal(existsSync(join(vault,'last-review.json')),false);
});
test('redaction failure or a foreground change discards the image without reserving funds',async t=>{
  const {input,options,vault,calls,raw}=fixture(t);
  await reviewUnknown(input,{...options,redact:()=>{throw Error('SENSITIVE');}});
  checkReview(vault,'redaction');
  assert.ok(raw.every(x=>!x));
  raw.writeUInt32BE(720,16);raw.writeUInt32BE(1280,20);
  let n=0;
  input.phone.foreground=async()=>++n===1;
  await reviewUnknown(input,options);
  checkReview(vault,'foreground');
  assert.equal(n,2);
  assert.deepEqual(calls,[]);
  assert.equal(budgetStatus(vault).requests,0);
});

test('deadline diagnostics preserve the original reservation boundary',async t=>{
  for(const afterHold of [false,true]){
    const {input,options,vault,calls}=fixture(t);
    let reads=0;
    input.left=()=>++reads===(afterHold?3:2)?11000:40000;
    await reviewUnknown(input,options);
    checkReview(vault,'deadline');
    assert.equal(budgetStatus(vault).reservedMicros,afterHold?100000:0);
    assert.equal(info(vault).stage,afterHold?'paused':'ready');
    assert.deepEqual(calls,[]);
  }
});
test('rejected receipts never disclose model output or release a hold',async t=>{
  const {input,options,vault}=fixture(t);
  options.request=async()=>({scene:'PRIVATE',usage:{}});
  await reviewUnknown(input,options);
  checkReview(vault,'receipt');
  assert.equal(info(vault).reason,'budget-blocked');
  assert.equal(info(vault).last,undefined);
  assert.equal(budgetStatus(vault).reservedMicros,100000);
});
test('malformed and unwritable review files do not affect the live path',async t=>{
  const {input,options,vault,calls}=fixture(t);
  const path=join(vault,'last-review.json');
  const first=info(vault);
  const sample={game:'tasty',at:new Date().toISOString(),stage:'foreground'};
  for(const text of ['{','x'.repeat(257),...['game','at','stage'].map(k=>JSON.stringify({...sample,[k]:'PRIVATE'}))]){
    writeFileSync(path,text,{mode:0o600});
    assert.deepEqual(info(vault),first);
  }
  writeFileSync(path,JSON.stringify({...sample,other:'PRIVATE'}));
  assert.deepEqual(info(vault),{...first,review:sample});
  rmSync(path);
  mkdirSync(path,{mode:0o700});
  const original=readdirSync(vault);
  await reviewUnknown(input,options);
  assert.deepEqual(calls,[true]);
  assert.equal(info(vault).stage,'ready');
  assert.equal(info(vault).last.scene,'board');
  assert.equal(info(vault).review,undefined);
  assert.deepEqual(readdirSync(vault).sort(),[...original,'last-layout.json'].sort());
});

test('only fixed HTTP error classes reach HK status, never exception text',async t=>{
  for (const [stage,expected] of [['http-403','http-403'],['PRIVATE','request']]) {
    const {input,options,vault}=fixture(t);
    options.request=async()=>{throw Object.assign(Error('PRIVATE'),{stage});};
    await reviewUnknown(input,options);
    checkReview(vault,expected);
    assert.equal(info(vault).reason,'budget-blocked');
    assert.ok(!JSON.stringify(info(vault)).includes('PRIVATE'));
  }
});

test('only an approved board receipt makes the separate, already masked crop available locally',async t=>{
  for(const scene of ['board','story','sensitive','event','loading','unknown','error']){
    const {input,options,preview,vault}=fixture(t);
    const pixels=Buffer.alloc(432*456*3,8);
    let count=0;
    input.onBoard=(receipt,data,capturedAt)=>{
      assert.equal(new Date(capturedAt).toISOString(),capturedAt);
      assert.ok(capturedAt<=receipt.at);
      count++;
      assert.equal(data,pixels);
      assert.deepEqual(receipt,info(vault).last);
      assert.equal(data[0],8);
      throw Error('local panel failure');
    };
    options.redact=(f,p,l,enabled)=>{assert.equal(enabled,true);return {small:preview,pixels};};
    options.request=async ({png})=>{
      assert.equal(png,preview);
      if(scene==='error')throw Error();
      return {scene,usage:{prompt_tokens:500,completion_tokens:16,total_tokens:516}};
    };
    await reviewUnknown(input,options);
    assert.equal(count,Number(scene==='board'));
    assert.ok(pixels.every(x=>x===0) && preview.every(x=>x===0));
    checkReview(vault,scene==='error'?'request':'success');
    assert.equal(budgetStatus(vault).requests,1);
  }
});
