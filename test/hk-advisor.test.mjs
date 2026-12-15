import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {initBudget,budgetStatus} from '../budget.mjs';
import {reviewUnknown} from '../ops/hk-advisor.mjs';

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
  assert.ok(preview.every(x=>!x));
  assert.equal(budgetStatus(vault).spentMicros,10000);
  assert.equal(budgetStatus(vault).reservedMicros,0);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(vault,'last-layout.json')))),['at','game','scene']);
});
test('held replies halt paid inferences, leaving free observations untouched',async t=>{
  const {input,options,vault,calls}=fixture(t);
  options.request=async()=>{calls.push(1);throw Error('SECRET');};
  await reviewUnknown(input,options);
  await reviewUnknown(input,options);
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
});
test('redaction failure or a foreground change discards the image without reserving funds',async t=>{
  const {input,options,vault,calls,raw}=fixture(t);
  await reviewUnknown(input,{...options,redact:()=>{throw Error('SENSITIVE');}});
  assert.ok(raw.every(x=>!x));
  raw.writeUInt32BE(720,16);raw.writeUInt32BE(1280,20);
  let n=0;
  input.phone.foreground=async()=>++n===1;
  await reviewUnknown(input,options);
  assert.equal(n,2);
  assert.deepEqual(calls,[]);
  assert.equal(budgetStatus(vault).requests,0);
});
