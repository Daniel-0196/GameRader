import {test} from 'node:test';
import assert from 'node:assert/strict';
import {gradeOffline} from '../ops/visual-adapters.mjs';
import {checkedTrial} from '../ops/visual-decision.mjs';

const game='tasty',grid=[42,340,900,6,6];
const when=n=>new Date(Date.UTC(2026,11,14,16,0,n)).toISOString();
const study={game,at:when(10),sourceAt:when(0),stage:'measured',
  detail:{grid,pairs:[[3,4,3,5,95,6,9,1]],tokens:Array(3).fill({tags:['merge']})}};
const trace={game,at:when(20),studyAt:study.at,stage:'tracked',grid,candidates:1,pair:[3,4,3,5],
  motion:{frames:70,clear:12,outside:3,votes:[[1,12,357,445],[1,17,357,445]],direction:1}};
const tag=(adapter,r)=>gradeOffline(study,trace,adapter,r);
const mid={start:{center:[107,169]},end:{center:[134,169]}};
const glm={action:'Swipe',start:[496,441],end:[621,441]};
const common='{"action":"drag","from":[496,441],"to":[621,441]}';

test('SDK projections and common grammar grade the same cells, never replay actions or create receipts',()=>{
  for(const [adapter,p] of [['midscene-centers',mid],['autoglm-swipe',glm],['merge-vision/v1',common]]){
    const out=tag(adapter,p);
    assert.deepEqual(out,{schema:'visual-format/v1',mode:'offline',verdict:'matched'});
    assert.throws(()=>checkedTrial(out));
  }
  assert.equal(tag('midscene-centers',{start:mid.end,end:mid.start}).verdict,'reversed');
  assert.equal(tag('autoglm-swipe',{...glm,start:glm.end,end:glm.start}).verdict,'reversed');
  assert.throws(()=>gradeOffline(study,{...trace,studyAt:when(1)},'autoglm-swipe',glm));
});
test('mixed coordinates, executable text, extra fields, off-frame points and unknown contracts fail closed',()=>{
  for(const item of [null,glm,common,{...mid,cmd:'PRIVATE'},{...mid,start:{center:[216,170]}},
    {...mid,end:{center:[134,384]}},{...mid,end:{center:[134,169],script:'PRIVATE'}}])
    assert.equal(tag('midscene-centers',item).verdict,'invalid');
  for(const item of [undefined,mid,'do(action="Swipe", start=[496,441], end=[621,441])',
    {...glm,action:'Tap'},{...glm,action:'Swipe',extra:'PRIVATE'},{...glm,start:[NaN,534]},
    {...glm,start:[1000,200]},{...glm,end:[620.7,441]}])
    assert.equal(tag('autoglm-swipe',item).verdict,'invalid');
  assert.equal(tag('unknown',common).verdict,'invalid');
  assert.equal(tag('merge-vision/v1','{"action":"wait"}').verdict,'wait');
});
