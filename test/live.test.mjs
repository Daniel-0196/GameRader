import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {observer} from '../live/observe.mjs';
import {supervise} from '../live/stream.mjs';
import {check} from '../live/check.mjs';

const frame = {scene:'open', fold:[], open:[30], socket:[31], empty:[], us:1000, batch:1};
function observe(t, ms, delta = {}, now = ms) {
  t.push({...frame,ms,...delta},now);
}
function warm(t, ms=0) {
  for (const d of [0,65,130]) observe(t,ms+d);
}

test('one live hypothesis expires on silence even with no later receipt', () => {
  const t = observer();
  warm(t);
  const copy = t.current(140);
  assert.deepEqual(copy.pair,[30,31]);
  copy.pair[0] = 3;
  assert.deepEqual(t.current(350).pair,[30,31]);
  assert.equal(t.current(351), null);
  assert.deepEqual(t.finish(400).windows,[
    {intent:'mergeBestPair', pair:[30,31], samples:1, startMs:130, endMs:350, reason:'expired'},
  ]);
  assert.throws(() => t.current(500));
});

test('ambiguity, motion, batch, stale or different candidate require new observations', () => {
  for (const delta of [{socket:[]},{open:[30,34]},{batch:2},{scene:'blocked'},{scene:'outside'},
    {scene:'drag'},{scene:'result'},{open:[2],socket:[3]}]) {
    const t = observer();
    warm(t);
    observe(t,180,delta);
    assert.equal(t.current(180),null);
    observe(t,250);
    observe(t,325);
    assert.equal(t.current(325),null);
    observe(t,400);
    assert.deepEqual(t.current(400).pair,[30,31]);
    assert.equal(t.finish(500).windows.length,2);
  }
  const t = observer();
  warm(t);
  observe(t,140,{},400);
  assert.equal(t.current(400),null);
  observe(t,450);
  observe(t,515);
  assert.equal(t.current(515),null);
  assert.equal(t.finish(520).stale,1);
});

test('no backdated, future, malformed, or repeated observations accumulate stability', () => {
  const t = observer();
  observe(t,110);
  observe(t,110);
  observe(t,200);
  assert.equal(t.current(240),null);
  assert.throws(() => observe(t,201,{},230));
  assert.throws(() => observe(t,301,{},300));
  assert.throws(() => observe(t,310,{open:[31]}));
  assert.throws(() => observe(t,107,{},320));
});

function fixture() {
  const env = {RADAR_PHONE_TRANSPORT:'private-adb',RADAR_PRIVATE_WINDOW:'unattended',
    RADAR_SCREEN_BACKEND:'offline',RADAR_SCREEN_GAMES:'yumtopia',RADAR_DEVICE_SHA256:'a'.repeat(64),
    MAA_PYTHON:'/venv/bin/python',GR_CLIP_DIR:'/private/clips'};
  const png = Buffer.alloc(26,42);
  png.writeUInt32BE(720,16);
  png.writeUInt32BE(1280,20);
  const options = {env,active:()=>true,recognise:()=>['merge'],phone:{
    checkIdle:async()=>true,foreground:async g=>g.id==='yumtopia',capture:async()=>png,
  },run:async ({guard,requireTutorial}) => {
    assert.ok(requireTutorial && await guard());
    return {frames:105,executed:0};
  }};
  return {options,png};
}

test('admit only the authorized app, private idle transport, clear OCR and offline settings', async () => {
  const {options,png} = fixture();
  assert.deepEqual(await check(options),{source:'live-observation',frames:105,executed:0});
  assert.ok(png.every(b=>!b));
  for (const edit of [{RADAR_PHONE_TRANSPORT:'openapi'},{RADAR_SCREEN_BACKEND:'qwen-hk'},
      {RADAR_SCREEN_GAMES:'flambe'},{RADAR_PRIVATE_WINDOW:''},{RADAR_DEVICE_SHA256:''},
      {RADAR_VISION_KEY:'secret'}]) {
    const result = await check({...options,env:{...options.env,...edit}});
    assert.equal(result.stopped,'configuration');
  }
  for (const hints of [['hold','merge'],['unknown'],[],['loading'],['continue']]) {
    const x = fixture();
    assert.equal((await check({...x.options,recognise:()=>hints})).stopped,'screen');
    assert.ok(x.png.every(b=>!b));
  }
  for (const method of ['checkIdle','foreground','capture']) {
    const x = fixture();
    x.options.phone[method] = async()=>{ throw Error('secret'); };
    const result = await check(x.options);
    assert.ok(result.stopped && !JSON.stringify(result).includes('secret'));
  }
});

function child() {
  return Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough(),
    stderr:new PassThrough(),kill(){this.killed=true;}});
}
const now = () => Number(process.hrtime.bigint()/1000000n);

async function transport(fault) {
  const decoder=child(), input=child();
  let checks=0, active=true;
  const jobs=[];
  const later=(delay,fn)=>jobs.push(setTimeout(fn,delay));
  const run=supervise({
    worker:()=>{later(5,()=>decoder.stdout.write('{"ready":true}\n'));return decoder;},
    requireTutorial:true,
    active:()=>active,
    guard:async()=>{ checks++; return !(fault==='focus' && checks===2 || fault==='final' && checks>=3); },
    source:()=>{
      later(3,()=>input.stdout.write(Buffer.alloc(2048)));
      if (fault==='pause') later(230,()=>{active=false;});
      if (fault==='error') later(250,()=>decoder.emit('error',Error('secret')));
      if (fault==='unknown') later(240,()=>decoder.stdout.write(JSON.stringify({...frame,scene:'outside',ms:now()})+'\n'));
      for (const ms of [12,90,170,255,325]) later(ms,()=>decoder.stdout.write(JSON.stringify({...frame,ms:now()})+'\n'));
      later(390,()=>{input.stdout.end(); input.emit('close',0);});
      later(410,()=>{decoder.stdout.end();decoder.emit('close',0);});
      return input;
    },
  });
  try {return await run;} finally {jobs.forEach(clearTimeout);}
}
test('pause, decoder failure, unknown scene and failed focus or final guard reject every partial result', async () => {
  const ok=await transport();
  assert.equal(ok.windows.length,1);
  assert.equal(ok.executed,0);
  await Promise.all(['pause','error','unknown','focus','final'].map(reason =>
    assert.rejects(transport(reason),{message:'Stream not verified'})));
});
