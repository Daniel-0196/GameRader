// Evidence only. A prediction is deliberately not a device command or a proof.
// Providers see the ordered, masked frames. The referee alone sees the lattice,
// the candidate cells and the independently measured tutorial trajectory.
export const version='merge-vision/v1';
const verdicts=['matched','reversed','different','off-grid','wait','abstained','invalid'];
const isTime=t=>typeof t==='string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(t) &&
  Number.isFinite(Date.parse(t)) && new Date(t).toISOString()===t;
const integer=(v,min,max)=>Number.isSafeInteger(v) && v>=min && v<=max;
const list=(v,n)=>Array.isArray(v) && v.length===n && Object.keys(v).length===n;
const point=p=>list(p,2) && p.every(n=>integer(n,0,999));
const same=(a,b)=>list(a,2) && list(b,2) && a[0]===b[0] && a[1]===b[1];
const need=b=>{if(!b)throw Error('Unavailable visual evaluation');};
const tile=t=>list(t,2) && integer(t[0],1,6) && integer(t[1],1,7);
const pair=p=>list(p,2) && p.every(tile) && !same(...p);

// Accept no other fields, duplicate keys, embedded prose, percentages, arbitrary
// tools or executable input. Unknown output is counted as invalid, not a drag.
export function decodeProposal(s){
  if(typeof s!=='string'||s.length>256)return null;
  const simple=/^\s*\{\s*"action"\s*:\s*"(wait|hold)"\s*\}\s*$/.exec(s);
  if(simple)return {action:simple[1]};
  if(!/^\s*\{[ \n\t\r\[\]{}0-9,:"a-z]+\}\s*$/.test(s))return null;
  const names=[...s.matchAll(/"([a-z]+)"\s*:/g)].map(m=>m[1]).sort();
  if(names.join()!=='action,from,to')return null;
  try {
    const v=JSON.parse(s);
    if(v.action!=='drag' || !point(v.from) || !point(v.to) || same(v.from,v.to))return null;
    return {action:'drag',from:v.from,to:v.to};
  } catch {return null;}
}

export function referenceFor(study,trace){
  need(study?.game==='tasty' && study.stage==='measured' && trace?.game===study.game &&
    ['animation','tracked'].includes(trace.stage) && trace.studyAt===study.at &&
    [study.sourceAt,study.at,trace.at].every(isTime) && study.sourceAt<=study.at && study.at<=trace.at &&
    Date.parse(trace.at)-Date.parse(study.at)<=31*60000);
  const {motion:m,grid,pair:p}=trace;
  const d=study.detail;
  need(list(grid,5)&&grid.every(Number.isSafeInteger) && integer(grid[0],5,85) && integer(grid[1],256,410) &&
    integer(grid[2],760,990) && list(d?.grid,5) && d.grid.every(Number.isSafeInteger) &&
    grid.slice(0,3).every((v,i)=>Math.abs(v-d.grid[i])<=[6,6,15][i]));
  need(trace.candidates===1&&list(p,4) && pair([p.slice(0,2),p.slice(2)]) && p[0]===p[2] && p[1]+1===p[3]);
  const good=d.pairs.filter(r=>list(r,8)&&integer(r[4],92,100)&&integer(r[5],0,12)&&integer(r[6],0,13));
  need(good.length===1 && p.every((v,i)=>v===good[0][i]));
  need(list(d.tokens,3) && d.tokens.every(t=>Array.isArray(t.tags) && t.tags.includes('merge') &&
    t.tags.every(s=>['merge','pair','item','make','move'].includes(s))));
  need(integer(m?.frames,40,360)&&integer(m.clear,4,m.frames)&&integer(m.outside,0,120)&&
    [-1,1].includes(m.direction)&&Array.isArray(m.votes)&&integer(m.votes.length,2,5) &&
    m.votes.every(v=>list(v,4) && v[0]===m.direction && integer(v[1],5,m.frames) &&
      integer(v[2],0,719) && integer(v[3],0,719) && (v[3]-v[2])*m.direction>=grid[2]*.057 &&
      (v[3]-v[2])*m.direction<=grid[2]*.128));
  const expected=[p.slice(0,2),p.slice(2)];
  if(m.direction===-1)expected.reverse();
  return {game:study.game,sourceAt:study.sourceAt,studyAt:study.at,traceAt:trace.at,
    grid:grid.slice(0,3),expected,frames:m.frames,votes:m.votes.length};
}

function locate(coordinate,grid){
  if(!point(coordinate))return;
  const [x,y,scale]=grid;
  const px=coordinate[0]*719/999,py=coordinate[1]*1279/999;
  const pitch=scale/10;
  const u=(px-x)/pitch,v=(py-y)/pitch;
  const cell=[Math.floor(v)+1,Math.floor(u)+1];
  if(!tile(cell) || Math.abs(u+.5-cell[1])>.42 || Math.abs(v+.5-cell[0])>.42)return;
  return cell;
}
function grade(expected,predicted){
  if(same(expected[0],predicted[0]) && same(expected[1],predicted[1]))return 'matched';
  if(same(expected[1],predicted[0]) && same(expected[0],predicted[1]))return 'reversed';
  return 'different';
}
export function evaluate(ref,decision) {
  const {grid,expected}=ref;
  need(pair(expected));
  const out={verdict:'invalid'};
  if(!decision || typeof decision!=='object')return out;
  if(['wait','hold'].includes(decision.action) && Object.keys(decision).length===1)
    return {verdict:decision.action==='wait'?'wait':'abstained'};
  if(decision.action!=='drag' || Object.keys(decision).length!==3 || !point(decision.from) ||
     !point(decision.to) || same(decision.from,decision.to))return out;
  const predicted=[locate(decision.from,grid),locate(decision.to,grid)];
  if(!pair(predicted))return {verdict:'off-grid'};
  return {verdict:grade(expected,predicted),predicted};
}

// A paired control is optional for old receipts and a missing worker. Both
// annotations use the same trace and the referee checks them independently.
function checkedControl(expected,control){
  const {method,ms,verdict,predicted}=control;
  need(method==='glove-v1' && integer(ms,0,5000) && ['matched','reversed','different','wait','off-grid'].includes(verdict));
  if(['matched','reversed','different'].includes(verdict))
    need(pair(predicted) && grade(expected,predicted)===verdict);
  else need(predicted===undefined);
  return {method,ms,verdict,...(predicted?{predicted:predicted.map(c=>c.slice())}:{})};
}

// A consumer receives only a redacted outcome. Never project pixels, identifiers,
// model text, unevaluated coordinates or the provider request into a report.
export function checkedTrial(row){
  const {game,at,sourceAt,studyAt,traceAt,frames,votes,expected,verdict,predicted,ms,feeMicros}=row;
  need(game==='tasty' && row.schema===version && row.model==='qwen3-vl-plus' && row.mode==='shadow' &&
    [sourceAt,studyAt,traceAt,at].every(isTime) && sourceAt<=studyAt && studyAt<=traceAt && traceAt<=at &&
    Date.parse(at)-Date.parse(traceAt)<=120000 && Date.parse(traceAt)-Date.parse(studyAt)<=31*60000 &&
    integer(frames,40,360) && integer(votes,2,5) && integer(ms,0,30000) &&
    integer(feeMicros,10000,100000) && feeMicros%10000===0 && pair(expected) &&
    expected[0][0]===expected[1][0] && Math.abs(expected[0][1]-expected[1][1])===1 &&
    verdicts.includes(verdict));
  if(['matched','reversed','different'].includes(verdict))
    need(pair(predicted) && grade(expected,predicted)===verdict);
  else need(predicted===undefined);
  return {schema:version,game,at,sourceAt,studyAt,traceAt,frames,votes,model:row.model,mode:'shadow',
    expected:expected.map(c=>c.slice()),verdict,...(predicted?{predicted:predicted.map(c=>c.slice())}:{}),ms,feeMicros,
    ...(row.control!==undefined?{control:checkedControl(expected,row.control)}:{})};
}

const maskCategories=new Set(['regions','labels','spend','density','cue','area','guard','incomplete','prompt','worker']);
export const maskCategory=k=>maskCategories.has(k)?k:undefined;
export function visibilityResult(v){
  const allow=new Set([...maskCategories,'covered','clear','unavailable']);
  need(allow.has(v?.still) && allow.has(v?.video) && (v.video==='unavailable' || ['clear','covered'].includes(v.still)));
  return {still:v.still,video:v.video};
}
