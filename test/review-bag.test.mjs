import test from 'node:test';
import assert from 'node:assert/strict';
import {assess} from '../ops/review-bag.mjs';
import {fromPlay} from '../play.mjs';
import {example} from '../strategy/demo.mjs';
import {simulate} from '../strategy/simulate.mjs';

const observed = {hud:[98,99,99],dialog:55,title:23,source:20,target:34,uniform:true,nextLit:false,
  vacant:true,preview:[30,88],level:3,cues:['tap']};

test('new level evidence requires both readings, empty source, changed dialog, label and matching upgrade',()=>{
  const evidence=assess([observed,observed]);
  assert.equal(evidence.state,'level-3-evidence');
  assert.equal(evidence.executed,0);
  for (const change of [{vacant:false},{preview:[85,88]},{level:2},{level:null},
      {dialog:99},{title:99},{cues:['old']},{source:99},{target:95}]) {
    assert.notEqual(assess([observed,{...observed,...change}]).state,'level-3-evidence');
  }
  const old = {...observed,vacant:false,source:99,dialog:100,title:100};
  assert.equal(assess([old,old]).state,'prior-guide');
  assert.throws(()=>assess([observed,{...old,hud:[99,80,99]}]));
  assert.throws(()=>assess([observed,{...observed,cues:['hidden text']}]));
  assert.throws(()=>fromPlay(evidence));
});

test('demo runs are strictly separate from GameLab execution reports, including when energy is limited',()=>{
  for (const [energy,ids] of [[16,[2,1,4,3]],[8,[2,1,4]],[3,[2,1]]]) {
    const run = simulate(example(energy));
    assert.deepEqual(run.completed,ids);
    assert.ok(run.final.energy>=3);
    assert.equal(run.executed,0);
    assert.throws(()=>fromPlay(run));
  }
});

test('two matching new instructions and highlights verify advancement separately from the exact item level',()=>{
  const next={...observed,nextLit:true,cues:['merge','adjacent-boxes'],level:null,preview:[51,70]};
  const result=assess([next,next]);
  assert.equal(result.guide,'adjacent-boxes');
  assert.equal(result.state,'changed');
  assert.equal(result.executed,0);
  for (const change of [{nextLit:false},{cues:['merge']},{vacant:false},{source:95},{target:90}]) {
    assert.equal(assess([next,{...next,...change}]).guide,'unknown');
  }
});
