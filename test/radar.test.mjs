import {test} from 'node:test';
import assert from 'node:assert/strict';
import { History } from '../history.mjs';
import { handler, tick, settings } from '../radar.mjs';
import { qwenHK } from '../vision.mjs';

const env = {RADAR_DASHBOARD_TOKEN: 'a'.repeat(48)};
const day = '2026-12-14';
const row = {id:'1234',title:'Winter Pass',detail:'',start:'',end:'Ends on 12/18',url:''};
const config = settings(env);
const at = time => () => new Date(day + 'T' + time + ':00+08:00');

test('invalid secrets or unintended cloud game settings prevent startup',()=>{
  assert.throws(()=>settings({}));
  assert.throws(()=>settings({...env,RADAR_SCREEN_GAMES:'royal'}));
  assert.throws(()=>settings({...env,RADAR_SCREEN_GAMES:'seaside'}));
  assert.equal(config.screen.size,0);
});

test('offline is the screen default and only the configured HK reader is accepted', () => {
  const base = {...env, RADAR_SCREEN_GAMES:'flambe', RADAR_ALI_KEY_ID:'mock', RADAR_ALI_KEY_SECRET:'mock',
    RADAR_PHONE_ID:'acp-mock'};
  assert.deepEqual([...settings(base).screen], ['flambe']);
  assert.throws(() => settings({...base, RADAR_SCREEN_BACKEND:'custom'}));
  const external = {...base, RADAR_SCREEN_BACKEND:'qwen-hk', RADAR_DATA:'./data',
    RADAR_VISION_KEY:'mock', RADAR_VISION_MODEL:'qwen3-vl-plus', RADAR_VISION_URL:qwenHK};
  assert.deepEqual([...settings(external).screen], ['flambe']);
  assert.throws(() => settings({...external, RADAR_VISION_URL:'https://example.invalid'}));
  assert.throws(() => settings({...external, RADAR_VISION_KEY:''}));
});

test('screens receive only the current store results for their own game', async t => {
  const db = new History(':memory:');
  t.after(() => db.close());
  db.record({id:'flambe'}, 'store', new Date('2026-12-13T03:00Z'), [{...row, id:'4567'}]);
  const seen = {};
  await tick(db, {...config, screen:new Set(['flambe','seaside'])}, {
    now:at('09:10'), env,
    get:async game => game.id === 'seaside' ? [] : [{...row,title:game.id}],
    inspect:async (game,{storeEvents}) => { seen[game.id] = storeEvents.map(e=>e.title); return []; },
  });
  assert.deepEqual(seen, {flambe:['flambe'],seaside:[]});
});

test('scheduler retries only failed games, sends once at 10 and never invokes unconfigured phone',async t=>{
  const db = new History(':memory:');
  t.after(()=>db.close());
  const reads = [], sent = [];
  const run = time => tick(db,config,{
    env:{...env,RADAR_FEISHU_WEBHOOK:'stub'}, now:at(time),
    get:async g=>{reads.push(g.id);if(reads.length===1)throw Error('private');return [row];},
    inspect:async()=>assert.fail('phone disabled'),send:async text=>{sent.push(text);return true;},
  });
  await run('09:09');
  assert.equal(reads.length,0);
  await run('09:10');
  await run('09:15');
  assert.equal(reads.length,5);
  assert.equal(db.report(day).entries.filter(e=>e.error).length,1);
  await run('09:30');
  await run('09:50');
  assert.equal(reads.length,6);
  assert.equal(sent.length,0);
  await run('10:00');
  await run('14:20');
  assert.equal(sent.length,1);
  assert.match(sent[0], /Winter Pass/);
  assert.doesNotMatch(sent[0], /private/);
  assert.equal(db.report(day).entries.length,5);
});

test('late launch supports independent store and authorized screenshot but does not send before configured',async t=>{
  const db = new History(':memory:');
  t.after(()=>db.close());
  let captures=0;
  const run = () => tick(db,{...config,screen:new Set(['flambe'])},{
    env, now:at('16:50'),get:async()=>[row],
    inspect:async g=>{captures++;assert.equal(g.id,'flambe');return [row];},
  });
  await run();
  await run();
  assert.equal(captures,1);
  assert.equal(db.delivery(day),undefined);
  assert.equal(db.report(day).entries.length,6);
});

test('dashboard HTTP handler requires authentication and only serves known dates',async t=>{
  const db = new History(':memory:');
  t.after(()=>db.close());
  await tick(db,config,{env,now:at('11:00'),get:async()=>[row]});
  const route = handler(db,config.token,at('11:00'));
  function request(url,method='GET',auth=false){
    const res = {setHeader(){},writeHead(status){this.status=status},end(text){this.text=text}};
    const headers = auth ? {authorization:'Basic '+Buffer.from('radar:'+config.token).toString('base64')} : {};
    route({method,url,headers},res);
    return res;
  }
  assert.equal(request('/healthz').status,200);
  assert.equal(request('/').status,401);
  assert.equal(request('/','POST',true).status,405);
  assert.equal(request('/?day=2026-12-12','GET',true).status,404);
  assert.match(request('/?day='+day,'GET',true).text,/Winter Pass/);
  assert.match(request('/','GET',true).text,/play-evidence\.json/);
  const path='/play-evidence.json';
  assert.equal(request(path).status,401);
  assert.equal(request(path+'?day=1999-10-01','GET',true).status,404);
  const before=JSON.parse(request(path,'GET',true).text);
  assert.equal(before.verdict,'INCONCLUSIVE');
  assert.deepEqual(before.steps,[]);
  db.record({id:'flambe'},'screen',at('11:00')(),[{...row,id:'screen-'+'a'.repeat(24)}]);
  const result=request(path+'?day='+day,'GET',true);
  assert.equal(result.status,200);
  assert.deepEqual(JSON.parse(result.text).steps,[{game:'flambe',intent:'observe',result:'confirmed'}]);
  assert.doesNotMatch(result.text,/Winter Pass|screen-|http|RADAR|token/);
});

test('late first webhook activation posts exactly one linked card from the saved report', async t => {
  const db = new History(':memory:');
  t.after(() => db.close());
  const messages = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    messages.push(JSON.parse(options.body));
    return Response.json({code: 0});
  });
  const now = at('14:30');
  await tick(db, config, { env, now, get: async () => [row] });
  const opts = { env: { ...env, RADAR_FEISHU_WEBHOOK:
    'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-1234-4123-8123-123456789abc' }, now,
    get: async () => assert.fail('must not fetch store twice') };
  await tick(db, config, opts);
  await tick(db, config, opts);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].msg_type, 'interactive');
  assert.match(JSON.stringify(messages[0].card), /eventdetails\/1234/);
  assert.equal(db.delivery(day), 'sent');
});
