import {test} from 'node:test';
import assert from 'node:assert/strict';
import {crc32,deflateSync} from 'node:zlib';
import {classifyLayout,proposeGesture,validKey} from '../ops/hk-screen.mjs';

// Synthetic transport fixtures only. Every call injects an offline fetch.
const key='sk-'+'x'.repeat(32);
const usage={prompt_tokens:200,completion_tokens:6,total_tokens:206};
const chunk=(type,payload=Buffer.alloc(0))=>{
  const out=Buffer.alloc(payload.length+12);
  out.writeUInt32BE(payload.length);
  out.write(type,4);
  payload.copy(out,8);
  out.writeUInt32BE(crc32(out.subarray(4,-4)),out.length-4);
  return out;
};
function fixture({width=216,height=384,color=2,depth=8,interlace=0,metadata=false,filter=0,
  padding=0,trailing=false}={}) {
  const header=Buffer.from([0,0,0,0,0,0,0,0,depth,color,0,0,interlace]);
  header.writeUInt32BE(width,0);
  header.writeUInt32BE(height,4);
  const raw=Buffer.alloc((1+width*(color===6?4:3))*height+padding);
  raw[0]=filter;
  const data=deflateSync(raw);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    ...(metadata?[chunk('tEXt',Buffer.from('PRIVATE'))]:[]),
    chunk('IDAT',data.subarray(0,5)),chunk('IDAT',data.subarray(5)),
    ...(trailing?[chunk('IDAT',Buffer.from('PRIVATE'))]:[]),chunk('IEND')]);
}
const png=fixture();
const message={role:'assistant',content:'{"scene":"board"}'};
const choice={message,finish_reason:'stop'};
const valid={choices:[choice],usage};
const reply=value=>new Response(JSON.stringify(value),{status:200,headers:{'Content-Type':'application/json'}});
const safe=e=>e instanceof Error && e.message==='HK_SCREEN_UNAVAILABLE' && !e.cause &&
  !e.stack.includes(key) && !e.stack.includes('PRIVATE');
const invoke=(fetchImpl,patch={})=>classifyLayout({key,png,...patch,fetchImpl});

test('one fixed Hong Kong request, one normalized classification, no free text',async()=>{
  const requests=[];
  const before=Buffer.from(png);
  const result=await invoke(async(url,request)=>{
    requests.push({url,...request});
    return reply({...valid,usage:{...usage,details:'PRIVATE'},extra:'PRIVATE'});
  });
  assert.deepEqual(result,{scene:'board',usage});
  assert.deepEqual(png,before);
  assert.equal(requests.length,1);
  const [r]=requests,body=JSON.parse(r.body);
  assert.equal(r.url,'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.deepEqual([r.method,r.redirect,r.credentials],['POST','error','omit']);
  assert.equal(r.headers.Authorization,'Bearer '+key);
  assert.equal(r.headers['Content-Type'],'application/json');
  assert.ok(r.signal instanceof AbortSignal);
  assert.deepEqual([body.model,body.n,body.stream,body.enable_thinking,body.max_tokens],
    ['qwen3-vl-plus',1,false,false,128]);
  assert.deepEqual(body.response_format,{type:'json_object'});
  assert.equal(body.tools,undefined);
  assert.equal(body.messages.length,2);
  for (const word of ['不可信','原文','命令','坐标']) assert.ok(body.messages[0].content.includes(word));
  assert.equal((r.body.match(/data:image/g)||[]).length,1);
  assert.equal(body.messages[1].content[0].image_url.url,'data:image/png;base64,'+png.toString('base64'));
  assert.ok(!r.body.includes(key));
});

test('all six labels accepted with JSON whitespace, no other response shape',async()=>{
  for (const scene of ['board','story','event','loading','sensitive','unknown']) {
    const content=' \n { "scene" : "'+scene+'" } \t';
    const value={choices:[{...choice,message:{...message,content}}],usage};
    assert.deepEqual(await invoke(async()=>reply(value),{png:fixture({color:6})}),{scene,usage});
  }
  for (const content of ['{"scene":"PRIVATE"}','{"scene":"board","scene":"story"}',
    '{"scene":"board","x":1}','{"scene":"board"} PRIVATE','{"scene":"board"}{}',
    '["story"]','null','{"scene":null}',null,42,{},' '.repeat(256)+message.content])
    await assert.rejects(invoke(async()=>reply({choices:[{...choice,message:{...message,content}}],usage})),safe);
});

test('accepted keys reach the Bearer header unchanged, including punctuation and padding',async()=>{
  const token='sk-'+'aZ7_-.~+/'.repeat(4);
  for (const candidate of [token,token+'=',token+'==','sk-'+'A'.repeat(24),
    'sk-'+'A'.repeat(24)+'==','sk-'+'B'.repeat(128),
    'sk-'+'B'.repeat(126)+'==','sk-'+'_'.repeat(23)+'8']) {
    assert.equal(validKey(candidate),true);
    let calls=0;
    const result=await invoke(async(_,request)=>{
      calls++;
      assert.ok(request.headers.Authorization==='Bearer '+candidate);
      assert.ok(!request.body.includes(candidate));
      return reply(valid);
    },{key:candidate});
    assert.equal(calls,1);
    assert.deepEqual(result,{scene:'board',usage});
  }
});

test('reject malformed keys and invalid PNG data before calling fetch',async()=>{
  let calls=0;
  const fetchImpl=async()=>{calls++;return reply(valid);};
  for (const bad of [undefined,null,1,'','abc','sk-short','sk-'+'a'.repeat(23),'sk-'+'a'.repeat(129),
    'sk-'+'A'.repeat(23)+'==','sk-'+'B'.repeat(127)+'==','sk-'+'-._~+/'.repeat(4),
    'sk-sp-'+'a'.repeat(32),key+key,key+' '+key,key+'...',key+'...x',
    key+'===',key+'=x',key+'==x',key+'!',key+'*',key+'\r\nPRIVATE',' '+key,key+'\n',key+'\r',
    ...[' ', '\t', '\u200b', '\ufeff', '\0', '汉', '\n', '\r', '='].map(c=>key.slice(0,10)+c+key.slice(10))]) {
    assert.equal(validKey(bad),false);
    await assert.rejects(invoke(fetchImpl,{key:bad}),safe);
  }
  const corrupt=Buffer.from(png);
  corrupt[30]^=1;
  for (const bad of [null,'PRIVATE',Buffer.alloc(300001),Buffer.alloc(58),corrupt,png.subarray(0,-12),
    Buffer.concat([png,Buffer.from('PRIVATE')]),fixture({width:215}),fixture({height:383}),fixture({color:3}),
    fixture({interlace:1}),fixture({depth:16}),fixture({metadata:true}),fixture({filter:5}),
    fixture({padding:1}),fixture({padding:-1}),fixture({trailing:true})])
    await assert.rejects(invoke(fetchImpl,{png:bad}),safe);
  assert.equal(calls,0);
});

test('reject nonterminal responses, tool calls, refusal and invalid token counts',async()=>{
  for (const patch of [{error:{message:'PRIVATE'}},{choices:[]},{choices:[choice,choice]},
    {choices:[{...choice,finish_reason:'length'}]},
    ...[{role:'user'},{tool_calls:[{}]},{function_call:{}},{refusal:'PRIVATE'},{reasoning_content:'PRIVATE'}]
      .map(fields=>({choices:[{...choice,message:{...message,...fields}}]})),
    {usage:null},{usage:{}},...[
      {total_tokens:207},{completion_tokens:129,total_tokens:329},{completion_tokens:0,total_tokens:200},
      {prompt_tokens:-1,total_tokens:5},{prompt_tokens:'200'},{prompt_tokens:1.5,total_tokens:7.5},
      {prompt_tokens:2**53,total_tokens:2**53+6}].map(p=>({usage:{...usage,...p}}))])
    await assert.rejects(invoke(async()=>reply({...valid,...patch})),safe);
});

test('network errors, redirects, invalid UTF-8 and oversized bodies are redacted with no retries',async()=>{
  for (const produce of [()=>{throw Error(key+' PRIVATE');},()=>new Response('PRIVATE',{status:429}),
    ()=>new Response('PRIVATE',{status:302}),()=>new Response('PRIVATE'),
    ()=>new Response(Buffer.from([0xff])),()=>new Response(' '.repeat(65536)+JSON.stringify(valid)),
    ()=>({ok:true,status:200,redirected:true,body:reply(valid).body}),
    ()=>({ok:true,status:200,url:'https://example.invalid/',body:reply(valid).body})]) {
    let calls=0;
    await assert.rejects(invoke(async()=>{calls++;return produce();}),safe);
    assert.equal(calls,1);
  }
});

test('ten-second deadline covers both the response headers and body',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const stall of [()=>new Promise(()=>{}),()=>new Response(new ReadableStream({}))]) {
    let signal,count=0;
    const pending=invoke(async(_,options)=>{signal=options.signal;count++;return stall();});
    const rejected=assert.rejects(pending,safe);
    await Promise.resolve();
    t.mock.timers.tick(9999);
    assert.equal(signal.aborted,false);
    t.mock.timers.tick(1);
    await rejected;
    assert.equal(signal.aborted,true);
    assert.equal(count,1);
  }
});

test('retain only known response categories for a failed HK review',async()=>{
  for (const [status,stage] of [[401,'http-401'],[403,'http-403'],[429,'http-429'],[503,'http-5xx'],
    [400,'http-400'],[404,'http-404'],[200,'receipt'],[418,'request']]) {
    await assert.rejects(invoke(async()=>new Response('PRIVATE',{status})),e=>safe(e) && e.stage===stage);
  }
});

test('the shadow prompt has exactly three masked thumbnails in temporal order, no device telemetry or answer',async()=>{
  const images=[png,fixture({color:6}),fixture({filter:1})];
  let calls=0;
  const request=(content,photos=images)=>proposeGesture({key,images:photos,expected:'PRIVATE',fetchImpl:async(url,opts)=>{
    calls++;
    const body=JSON.parse(opts.body);
    assert.equal(url,'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.equal(body.model,'qwen3-vl-plus');
    const messages=body.messages[1].content;
    assert.equal(messages.length,4);
    for(let i=0;i<3;i++)assert.equal(messages[i].image_url.url,'data:image/png;base64,'+images[i].toString('base64'));
    assert.doesNotMatch(body.messages[0].content+messages[3].text,/左右|向右|向左|第\d行|PRIVATE|tasty|46,338/i);
    return reply({choices:[{finish_reason:'stop',message:{role:'assistant',content}}],usage});
  }});
  const decision={action:'drag',from:[140,718],to:[328,719]};
  assert.deepEqual(await request(JSON.stringify(decision)),{decision,usage});
  assert.deepEqual(await request('{"action":"tap","at":[31,9]}'),{decision:null,usage});
  for(const bad of [images.slice(0,2),[...images,png],[png,png,fixture({metadata:true})],[png,png,Buffer.alloc(0)]])
    await assert.rejects(request('{}',bad),safe);
  assert.equal(calls,2);
});
