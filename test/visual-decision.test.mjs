import {test} from 'node:test';
import assert from 'node:assert/strict';
import {decodeProposal,evaluate,checkedTrial,referenceFor,version} from '../ops/visual-decision.mjs';

const time=ms=>new Date(1700000000000+ms).toISOString();
const study={game:'tasty',sourceAt:time(0),at:time(100),stage:'measured',
  detail:{grid:[42,340,900,6,6],pairs:[[3,4,3,5,93,6,9,2]],tokens:Array(3).fill({tags:['merge','pair']})}};
const trace={game:'tasty',stage:'tracked',studyAt:study.at,at:time(200),candidates:1,
  grid:study.detail.grid,pair:[3,4,3,5],
  motion:{frames:63,clear:10,outside:2,votes:[[1,10,356,444],[1,15,355,441]],direction:1}};
const ref=referenceFor(study,trace);
const drag={action:'drag',from:[496,441],to:[621,441]};
test('strict visual contract keeps only drag, wait or hold, rejects dual instructions and non-integer points',()=>{
  assert.deepEqual(decodeProposal(JSON.stringify(drag)),drag);
  assert.deepEqual(decodeProposal('{"to":[621,441],"from":[496,441],"action":"drag"}'),drag);
  for(const action of ['hold','wait'])assert.deepEqual(decodeProposal(JSON.stringify({action})),{action});
  for(const s of ['{}','null','{"action":"tap"}','{"action":"wait","note":"PRIVATE"}',
    '{"action":"hold","action":"drag","from":[1,2],"to":[3,4]}',
    '{"action":"drag","from":[0,0],"from":[1,2],"to":[3,4]}','{"action":"wait"}\nmore',
    JSON.stringify({...drag,to:[1000,41]}),JSON.stringify({...drag,to:[1.4,20]}),
    JSON.stringify({...drag,from:drag.to}),JSON.stringify({...drag,to:[42]}),JSON.stringify({...drag,to:['1',23]}),
    JSON.stringify({...drag,cost:0}),' {"action":"wait"} '.repeat(25)])
    assert.equal(decodeProposal(s),null,s);
});
test('independent geometry marks exact, reversed, different and off-grid separately in either direction',()=>{
  assert.deepEqual(evaluate(ref,drag),{verdict:'matched',predicted:[[3,4],[3,5]]});
  const other=referenceFor(study,{...trace,motion:{...trace.motion,direction:-1,
    votes:[[-1,13,447,357],[-1,16,444,356]]}});
  assert.equal(evaluate(other,drag).verdict,'reversed');
  assert.equal(evaluate(other,{...drag,from:drag.to,to:drag.from}).verdict,'matched');
  assert.equal(evaluate(ref,{...drag,to:[746,441]}).verdict,'different');
  for(const p of [[0,0],[999,999],[558,441],[500,442]])
    assert.equal(evaluate(ref,{...drag,to:p}).verdict,'off-grid');
  for(const [a,outcome] of [['hold','abstained'],['wait','wait'],['tap','invalid']])
    assert.equal(evaluate(ref,{action:a}).verdict,outcome);
  assert.equal(evaluate(ref,null).verdict,'invalid');
});
test('reject mismatched receipts, duplicate pairs, inconsistent teaching gestures and missing evidence',()=>{
  for(const row of [{game:'foodstars'},{stage:'guard'},{studyAt:time(101)},{grid:[52,340,900,6,6]},
    {motion:{...trace.motion,direction:-1}},{motion:{...trace.motion,clear:0}},{candidates:2},
    {pair:[2,4,2,5]},{motion:{...trace.motion,votes:[[1,8,356,442]]}}])
    assert.throws(()=>referenceFor(study,{...trace,...row}));
  for(const detail of [{tokens:[{tags:['pay']}]},{pairs:[...study.detail.pairs,...study.detail.pairs]}])
    assert.throws(()=>referenceFor({...study,detail:{...study.detail,...detail}},trace));
});
test('output drops every private field, refuses self-declared success, unusable times and unbounded charges',()=>{
  const row={...ref,...evaluate(ref,drag),schema:version,mode:'shadow',model:'qwen3-vl-plus',
    at:time(300),feeMicros:10000,ms:702,request:'PRIVATE',proof:'PRIVATE',raw:'PRIVATE',executed:1};
  assert.doesNotMatch(JSON.stringify(checkedTrial(row)),/PRIVATE|executed|grid|proof|raw/);
  const control={method:'glove-v1',predicted:ref.expected,verdict:'matched',ms:345};
  assert.deepEqual(checkedTrial({...row,control:{...control,private:'PRIVATE',from:[12,4]}}).control,control);
  for(const patch of [{verdict:'reversed'},{verdict:'wait'},{ms:-1},{ms:5001},{method:'PRIVATE'},
      {predicted:[[3,4],[3,6]]},{predicted:null}])
    assert.throws(()=>checkedTrial({...row,control:{...control,...patch}}));
  for(const patch of [{predicted:[[3,5],[3,4]]},{expected:[[3,4],[3,6]]},{ms:-2},{mode:'live'},
     {at:time(0)},{feeMicros:0},{feeMicros:110000},{model:'PRIVATE'},{verdict:'hold'}])
    assert.throws(()=>checkedTrial({...row,...patch}));
});
