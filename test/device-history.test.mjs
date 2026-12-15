import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,statSync,readdirSync,rmSync,chmodSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {experience,updateExperience,cleaned,deviceEvidence} from '../ops/device-history.mjs';

const date=n=>new Date(Date.UTC(2026,11,15,9,10,n)).toISOString();
const game='tasty',at=date(0);
const countdown={phase:'end',topic:'album',unit:60,seconds:3600};
const observation={game,at,source:'foreground',executed:0,modelCalls:0,
  current:{observed:true,cost:'unknown',phase:'hint-event',features:['album','timer'],countdown,text:'PRIVATE'}};
const entry={game,at,kind:'hint-event',features:['album','timer'],countdown};
const data={advisor:{stage:'ready',last:{at,game,scene:'board'},review:{at,game,stage:'success'}},
  boardStudy:{at:date(21),sourceAt:at,stage:'measured',game},
  handTrace:{at:date(31),game,studyAt:date(21),stage:'tracked',motion:{frames:71,direction:1,votes:[[1],[1]]}},
  pilot:{games:[{at:date(38),game:'gossip',rounds:2,submitted:0,confirmed:0,used:0,fact:'blocked',outcome:'guard',reason:'data'}]}};
function folder(t){
  const cwd=process.cwd(),dir=mkdtempSync(join(tmpdir(),'gr-history-'));
  process.chdir(dir);t.after(()=>{process.chdir(cwd);rmSync(dir,{recursive:true,force:true});});
  mkdirSync('observer',{mode:0o700});
  return 'observer/device-history.v1';
}
test('project only approved linked observations, no public data, player text or speculative actions',()=>{
  assert.deepEqual(deviceEvidence(data,[observation]).map(x=>x.kind),
    ['hint-event','scene-board','board-measured','motion-right','terms-guard']);
  assert.deepEqual(deviceEvidence({session:{latest:data},events:[entry]},[observation]),[entry]);
  assert.deepEqual(deviceEvidence({},[{...observation,source:'public'},{...observation,executed:1},null]),[]);
  const stale=structuredClone(data);
  stale.handTrace.studyAt=at;
  stale.advisor.review.at=date(5);
  assert.deepEqual(deviceEvidence(stale).map(x=>x.kind),['board-measured','terms-guard']);
  assert.deepEqual(cleaned([{...entry,game:'PRIVATE'},entry,{...entry,extra:'PRIVATE',countdown:{...countdown,key:'PRIVATE'}},
    {...entry,kind:'PRIVATE'},{...entry,at:'PRIVATE'},null]),[entry]);
  assert.deepEqual(cleaned([{...entry,features:['timer']}])[0].countdown,undefined);
  assert.deepEqual(cleaned([{...entry,kind:'scene-board'}]),[{game,at,kind:'scene-board'}]);
});
test('deduplication, private atomic file and bounded retention across ticks',t=>{
  const f=folder(t);
  updateExperience(data,[observation]);
  updateExperience(data,[observation]);
  assert.equal(statSync(f).mode&0o777,0o600);
  assert.equal(readdirSync('observer').length,1);
  assert.doesNotMatch(readFileSync(f,'utf8'),/PRIVATE|sub":|base64|pixels/);
  assert.equal(experience({},[]).length,5);
  const rows=Array.from({length:100},(_,n)=>({...observation,at:date(n+60)}));
  updateExperience({},rows);
  assert.equal(experience({},[]).length,96);
  assert.equal(experience({},[])[0].at,date(64));
  assert.equal(experience({},[]).at(-1).at,date(159));
  chmodSync(f,0o644);
  assert.deepEqual(experience({},[]),[]);
  assert.throws(()=>updateExperience(data,[]));
  chmodSync(f,0o600);writeFileSync(f,'SECRET');
  assert.throws(()=>updateExperience(data,[]));
  assert.equal(readFileSync(f,'utf8'),'SECRET');
});

test('blank title observations are distinct from input and from background returns',()=>{
  const row={game:'gossip',at,rounds:14,used:0,submitted:1,confirmed:0,fact:'unknown',
    outcome:'review',intro:'unverified',surfaceChecked:true,surface:{kind:'light',fixed:true}};
  const marks=()=>deviceEvidence({pilot:{games:[row]}}).map(r=>r.kind);
  assert.deepEqual(marks(),['display-light']);
  row.surface.returned=true;
  assert.deepEqual(marks(),['return-light']);
  row.surface.fixed=false;
  assert.deepEqual(marks(),[]);
  row.surface.fixed=true;
  row.submitted=0;
  assert.deepEqual(marks(),[]);
});

test('a dropped motion plan remains a single preflight miss after subsequent rounds',t=>{
  folder(t);
  const s=structuredClone(data);
  s.stillBoard={game,traceAt:date(31),stage:'ready',matchedAt:date(40),at:date(55),
    readback:[12,0,54000,255],audit:[0,0,0,0,0]};
  s.pilot.games.push({game,at:date(55),used:0,confirmed:0,submitted:0,rounds:5,
    outcome:'technical',reason:'foreground',fact:'merge',decision:'merge',
    tutorial:{proposal:'merge',traceAt:date(31),matchedAt:date(40),decidedAt:date(43)}});
  updateExperience(s);
  updateExperience(s);
  const rows=experience(data).filter(e=>e.game===game);
  assert.deepEqual(rows.slice(-2).map(r=>r.kind),['proposal-merge','preflight-miss']);
  assert.ok(!rows.some(r=>r.kind.startsWith('sent-')));
});
