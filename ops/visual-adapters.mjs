// Offline projections only. Never import either SDK here, parse Python or
// execute output. No device methods, images, URLs or provider credentials.
import {decodeProposal,evaluate,referenceFor} from './visual-decision.mjs';

const size=[216,384];
function has(v,names){
  return v!==null && typeof v==='object' && !Array.isArray(v) &&
    Object.keys(v).length===names.length && names.every(k=>Object.hasOwn(v,k));
}
function fromPixels(p){
  if(!Array.isArray(p) || p.length!==2 || !size.every((s,i)=>Number.isFinite(p[i]) && p[i]>=0 && p[i]<=s-1))return;
  return size.map((s,i)=>Math.round(999*p[i]/(s-1)));
}
function auto(p){
  if(!Array.isArray(p) || p.length!==2 || !size.every((_,i)=>Number.isSafeInteger(p[i]) && p[i]>=0 && p[i]<1000))return;
  // Convert as the reference client would on the supplied physical frame.
  return fromPixels(size.map((s,i)=>Math.floor(p[i]*s/1000)));
}
function proposal(adapter,data){
  if(adapter==='merge-vision/v1')return decodeProposal(data);
  if(adapter==='midscene-centers' && has(data,['start','end']) &&
     has(data.start,['center']) && has(data.end,['center']))
    return {action:'drag',from:fromPixels(data.start.center),to:fromPixels(data.end.center)};
  if(adapter==='autoglm-swipe' && has(data,['action','start','end']) && data.action==='Swipe')
    return {action:'drag',from:auto(data.start),to:auto(data.end)};
  return null;
}

// A format test is deliberately not a signed receipt, a measured inference,
// a source of real-world coverage, or an input to the device controller.
export function gradeOffline(study,trace,adapter,projection){
  const ref=referenceFor(study,trace);
  const {verdict}=evaluate(ref,proposal(adapter,projection));
  return {schema:'visual-format/v1',mode:'offline',verdict};
}
