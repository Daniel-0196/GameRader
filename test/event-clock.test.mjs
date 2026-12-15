import {test} from 'node:test';
import assert from 'node:assert/strict';
import {countdown,cleanCountdown,repeatedCountdown} from '../event-clock.mjs';
import {diagnosePrompts} from '../prompts.mjs';

const text='Sticker Album event ends in 01:05:23';
const c={phase:'end',seconds:3923,unit:1,topic:'album'};
const parse=(a,b=a)=>diagnosePrompts([a,b],{eventTime:true}).countdown;
test('event clock needs matching layouts and preserves displayed precision without retaining source text',()=>{
  assert.deepEqual(parse(text),c);
  assert.equal(diagnosePrompts([text,text]).countdown,undefined);
  assert.deepEqual(parse('Event starts in: 2d 1h 15m'),{phase:'start',unit:60,seconds:177300,topic:'event'});
  assert.deepEqual(parse('Season pass time remaining 3 hours 2 minutes 1 second'),
    {phase:'left',unit:1,seconds:10921,topic:'season'});
  assert.deepEqual(parse('Event Time left 12h 30m'),{phase:'left',unit:60,seconds:45000,topic:'event'});
  assert.deepEqual(cleanCountdown({...c,untrusted:'PRIVATE'}),c);
  for(const bad of [{seconds:0},{seconds:0.5},{seconds:86400*91},{unit:60},{topic:'PRIVATE'},{phase:'PRIVATE'}])
    assert.equal(cleanCountdown({...c,...bad}),undefined);
});
test('reject product timers, ambiguous clocks, other OCR and sensitive prompts',()=>{
  for(const s of ['Ends in 01:02:03','Generator event ends in 5h','Event ends in 5h 40m 5m',
    'Event ends in 01:60:00','Event ends in 23:59','Event ends in 3d 25h','Event ends in 00:00:00',
    'Event ends in 91d','Story 01:00:00 '+text,text+' sale',text+' buy',text+' payment',text+' login',
    text+' Ends in 2h',text+' 5m',text+' 02:00:00',text+' order',text+' workshop',text+' $1',text+' loading',
    'Event time remaining 1month','Event ends in 99m','Event ends in 2days3days','Event ends in 3s 12h'])
    assert.equal(parse(s),undefined,s);
  assert.equal(parse(text,text.replace('23','24')),undefined);
  assert.equal(parse(text,text.replace('ends','starts')),undefined);
  assert.equal(countdown([text],['timer']),undefined);
});
test('only comparable two-frame readings produce a historical clock',()=>{
  const second={...c,seconds:c.seconds-1};
  assert.deepEqual(repeatedCountdown(c,second,750),second);
  assert.deepEqual(repeatedCountdown(c,c,900),c);
  for(const value of [{seconds:c.seconds+1},{seconds:c.seconds-5},{topic:'event'},{phase:'left'}])
    assert.equal(repeatedCountdown(c,{...c,...value},900),undefined);
  for(const span of [20000,-123,undefined,Infinity])assert.equal(repeatedCountdown(c,second,span),undefined);
});
