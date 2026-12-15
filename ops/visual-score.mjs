// Offline statistics. A single checked result contains both forecasts, so
// pairing cannot silently mix runs, drop abstentions, or substitute labels.
import {checkedTrial,referenceFor} from './visual-decision.mjs';

const stages=['samples','mask','obscured','timing','focus','pending','request','complete'];
const verdicts=['matched','reversed','different','off-grid','wait','abstained','invalid'];
const valid=ok=>{if(!ok)throw Error('Unavailable paired comparison');};
const time=s=>typeof s==='string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;

function summary(samples) {
  const latency=samples.map(s=>s.ms).sort((a,b)=>a-b);
  const n=latency.length;
  const medianMs=n?(latency[Math.floor((n-1)/2)]+latency[Math.floor(n/2)])/2:null;
  return {samples:n,verdicts:Object.fromEntries(verdicts.map(v=>[v,samples.filter(r=>r.verdict===v).length])),
    medianMs,feeMicros:samples.reduce((sum,row)=>sum+(row.feeMicros??0),0)};
}

export function scoreVision(status){
  valid(status && typeof status==='object' && !Array.isArray(status));
  const {visualReview,handTrace,boardStudy}=status;
  valid(visualReview!==undefined || (Array.isArray(status.pilot?.games) && status.device?.apps?.length));
  if(visualReview!==undefined)valid(visualReview?.mode==='shadow' && visualReview.limit===3 &&
    !visualReview.unavailable && Array.isArray(visualReview.trials) && visualReview.trials.length<=3);
  const trials=visualReview?.trials??[],complete=[],sources=new Set();
  let prior;
  for(const r of trials) {
    valid(stages.includes(r?.stage) && time(r.at) && time(r.traceAt) && r.traceAt<=r.at &&
      (!prior || prior<r.traceAt));
    prior=r.at;
    if(['pending','request'].includes(r.stage))valid(r===trials.at(-1));
    if(r.stage!=='complete')continue;
    const row=checkedTrial(r);
    valid(!sources.has(row.sourceAt));
    sources.add(row.sourceAt);
    if(handTrace?.at===row.traceAt || boardStudy?.at===row.studyAt){
      const ref=referenceFor(boardStudy,handTrace);
      valid(['studyAt','sourceAt','traceAt','frames','votes'].every(k=>ref[k]===row[k]) &&
        JSON.stringify(ref.expected)===JSON.stringify(row.expected));
    }
    complete.push(row);
  }
  const pairs=complete.filter(r=>r.control);
  const count=(q,c)=>pairs.filter(r=>(r.verdict==='matched')===q && (r.control.verdict==='matched')===c).length;
  return {schema:'visual-score/v1',mode:'shadow',game:'tasty',limit:3,
    attempts:trials.length,stages:Object.fromEntries(stages.map(s=>[s,trials.filter(t=>t.stage===s).length])),
    completed:summary(complete),paired:{
      samples:pairs.length,distinctDirectedPairs:new Set(pairs.map(r=>JSON.stringify(r.expected))).size,
      qwen:summary(pairs),glove:summary(pairs.map(r=>r.control)),
      bothMatched:count(true,true),onlyQwenMatched:count(true,false),
      onlyGloveMatched:count(false,true),neitherMatched:count(false,false)
    },deviceActionsFromForecast:0};
}
