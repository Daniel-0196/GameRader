import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectMedia,selectedMedia} from '../ops/four-media.mjs';

test('no redirects, credentials or unverified artwork from the four public listings',async()=>{
  const calls=[];
  const result=await collectMedia(async(url,options)=>{
    calls.push({url,options});
    if(calls.length===2)throw Error('offline');
    if(calls.length===3)return new Response('PRIVATE',{headers:{'content-type':'image/svg+xml'}});
    if(calls.length===4)return new Response(Buffer.alloc(750001),{headers:{'content-type':'image/png'}});
    return new Response('PRIVATE',{headers:{'content-type':'image/jpeg'}});
  });
  assert.equal(calls.length,12);
  for(const {url,options} of calls){
    assert.equal(new URL(url).origin,'https://play-lh.googleusercontent.com');
    assert.equal(options.redirect,'error');
    assert.equal(options.credentials,'omit');
  }
  assert.deepEqual(result,{gossip:[],tasty:[],travel:[],foodstars:[]});
});
test('local manifest cannot supply raw markup, URLs or replace a verified caption',()=>{
  const fake={index:0,b64:Buffer.from('not an image').toString('base64'),type:'private',note:'<script>PRIVATE'};
  for(const value of [[fake],[fake,fake],['bad'],[null],[{...fake,b64:'data:image/png;base64,AA=='}]]){
    assert.deepEqual(selectedMedia('gossip',{gossip:value}),{logo:null,shots:[]});
    assert.deepEqual(selectedMedia('__proto__',{gossip:value}),{logo:null,shots:[]});
  }
});
