import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectMedia,selectedLogo} from '../ops/four-media.mjs';

test('no redirects, credentials or unverified artwork from the four public listings',async()=>{
  const calls=[];
  const result=await collectMedia(async(url,options)=>{
    calls.push({url,options});
    if(calls.length===2)throw Error('offline');
    if(calls.length===3)return new Response('PRIVATE',{headers:{'content-type':'image/svg+xml'}});
    if(calls.length===4)return new Response(Buffer.alloc(750001),{headers:{'content-type':'image/png'}});
    return new Response('PRIVATE',{headers:{'content-type':'image/jpeg'}});
  });
  assert.equal(calls.length,4);
  for(const {url,options} of calls){
    assert.equal(new URL(url).origin,'https://play-lh.googleusercontent.com');
    assert.equal(options.redirect,'error');
    assert.equal(options.credentials,'omit');
  }
  assert.deepEqual(result,{gossip:[],tasty:[],travel:[],foodstars:[]});
});
test('logo manifest cannot supply markup, foreign URLs or screenshot fallbacks',()=>{
  const fake={index:0,b64:Buffer.from('not an image').toString('base64'),type:'private',note:'<script>PRIVATE'};
  for(const value of [[fake],[fake,fake],['bad'],[null],[{...fake,b64:'data:image/png;base64,AA=='}]]){
    assert.equal(selectedLogo('gossip',{gossip:value}),null);
    assert.equal(selectedLogo('__proto__',{gossip:value}),null);
  }
});
