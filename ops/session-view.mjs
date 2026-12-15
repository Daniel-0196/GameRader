// Read-only projection for operators. Each join must cite the exact earlier
// record. Never use arrival order, a cumulative counter, or "closest in time".
import {validCellChecks} from './cell-effect.mjs';
const iso=t=>typeof t==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(t) &&
  Number.isFinite(Date.parse(t)) && new Date(t).toISOString()===t;
const follows=(t,prev)=>iso(t) && t>=prev;
const stages=new Set(['measured','guard','unavailable','lost-focus','deadline','processing','grid','prompt',
  'prompt-changed','pair','video','decoder','motion','tracked','animation','foreground','timeout',
  'inspect','ready','conflict','outside','mismatch','decoration','calibration','encoding']);
const after=new Set(['source-clear-target-changed','same-pair','obscured','guard','uncertain']);
function measure(row,key,source) {
  if(row?.game!=='tasty' || row[key]!==source || !follows(row.at,source) || !stages.has(row.stage))return;
  return {at:row.at,stage:row.stage};
}
// This describes an abandoned candidate only. A partial read, a changed
// foreground, or an unacknowledged reservation must not be classified as
// a failed visual match. Reconstruct from linked records on every read.
function expired(row,still,item) {
  const {readback,audit,changes}=still;
  if(row.used!==0 || row.submitted!==0 || row.confirmed!==0 || row.outcome!=='technical' ||
     row.reason!=='foreground' || row.fact!=='merge' || row.decision!=='merge' ||
     item.proposal!=='merge' || item.reservedAt || item.submittedAt || item.checkedAt ||
     !follows(row.at,item.decidedAt) || row.at>still.at || Date.parse(still.at)-Date.parse(row.at)>2500 ||
     !Array.isArray(readback) || readback.length!==4 || readback[0]!==12 ||
     !readback.every((n,i)=>Number.isSafeInteger(n) && n>=0 && n<=[12,12,54000,255][i]) ||
     !Array.isArray(audit) || audit.length!==5 || !audit.every(n=>Number.isSafeInteger(n) && n>=0 && n<=12) ||
     audit.reduce((a,b)=>a+b,0)!==readback[1])return;
  const [reads,fixed]=readback;
  const view={at:still.at,reads,fixed};
  if(changes===undefined)return view;
  if(!Array.isArray(changes) || changes.length!==reads || !changes.every(c=>
    Array.isArray(c) && c.length===5 && c.every((n,i)=>Number.isSafeInteger(n) && n>=0 && n<=[921600,921600,18000,921600,255][i]) &&
    c[0]+c[1]+c[2]+c[3]<=921600 && !!c[2]===!!c[4]) ||
    changes.filter(x=>x.every(n=>n===0)).length!==fixed)return;
  const [pair,pointer,counter,outside]=[0,1,2,3].map(i=>changes.filter(c=>c[i]>0).length);
  return {...view,pair,pointer,counter,outside};
}
function follow(out,row,still) {
  const item=row?.tutorial;
  if(!item || item.traceAt!==out.hand.at || item.matchedAt!==still.matchedAt ||
    !follows(item.matchedAt,out.hand.at) || item.matchedAt>still.at || !follows(item.decidedAt,item.matchedAt))return;
  if(!['observe','hold','wait','merge','story','terms','google-login'].includes(item.proposal))return;
  out.model={at:item.decidedAt,decision:item.proposal==='merge'?'merge':'declined'};
  const skipped=expired(row,still,item);
  if(skipped)out.preflight=skipped;
  if(item.proposal!=='merge' || !follows(item.reservedAt,item.decidedAt) || !Number.isSafeInteger(row.used) || row.used<1 || row.used>20)return;
  out.reservedAt=item.reservedAt;
  if(!follows(item.submittedAt,item.reservedAt) || !Number.isSafeInteger(row.submitted) || row.submitted<1 || row.submitted>row.used+2)return;
  out.submittedAt=item.submittedAt;
  if(!follows(item.checkedAt,item.submittedAt) || !after.has(row.effect?.stage) ||
    !Array.isArray(row.effect.samples) || row.effect.samples.length>6)return;
  // Only the effect recorded by the validated pilot ledger can be referenced.
  // The count alone is never evidence, even following a submitted gesture.
  if(row.effect.stage==='source-clear-target-changed' && (!Number.isSafeInteger(row.confirmed) ||
    row.confirmed<1 || row.confirmed>row.submitted || !validCellChecks(row.effect.samples)))return;
  out.effect={at:item.checkedAt,stage:row.effect.stage,samples:row.effect.samples.length};
}
function series(sourceAt,data) {
  const {boardStudy,handTrace,stillBoard,pilot}=data;
  const out={sourceAt};
  const board=measure(boardStudy,'sourceAt',sourceAt);
  if(!board)return out;
  out.board=board;
  if(board.stage!=='measured')return out;
  const hand=measure(handTrace,'studyAt',board.at);
  if(!hand)return out;
  out.hand=hand;
  if(!['tracked','animation'].includes(hand.stage))return out;
  const still=measure(stillBoard,'traceAt',hand.at);
  if(!still)return out;
  out.batch=still;
  if(still.stage==='ready' && Array.isArray(pilot?.games)) {
    const rows=pilot.games.filter(r=>r?.game==='tasty');
    if(rows.length===1)follow(out,rows[0],stillBoard);
  }
  return out;
}

export function timeline(data) {
  const {advisor,boardStudy}=data??{};
  const {last,review}=advisor??{};
  const result={schema:'tutorial-view/v1',game:'tasty'};
  if(advisor?.stage==='ready' && last?.game==='tasty' && last.scene==='board' && iso(last.at) &&
    review?.stage==='success' && review.game===last.game && follows(review.at,last.at) &&
    Date.parse(review.at)-Date.parse(last.at)<2500)result.latest=series(last.at,data);
  if(boardStudy?.game==='tasty' && iso(boardStudy.sourceAt) && follows(boardStudy.at,boardStudy.sourceAt) &&
    (!result.latest || boardStudy.at<result.latest.sourceAt)) {
    const previous=series(boardStudy.sourceAt,data);
    if(previous.board)result.previous=previous;
  }
  if(result.latest || result.previous)return result;
}
