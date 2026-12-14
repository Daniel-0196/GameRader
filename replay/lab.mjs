import {fromPlay} from '../play.mjs';

// Read the original report only inside the lab. Autonomous drag actions have
// no explicit product receipt, so count revisions separately from merge proof.
export function summariseLab(report) {
  const lab = fromPlay(report);
  if (lab.mode === 'autonomous') {
    const drags = lab.steps.filter(s => s.intent === 'cellDrag');
    return {intent:'cellDrag', steps:drags.length,
      changed:drags.filter(s => s.effect === 'board').length};
  }
  const merges = lab.steps.filter(s => s.intent === 'mergeBestPair');
  return {intent:'mergeBestPair', steps:merges.length,
    confirmed:merges.filter(s => s.result === 'confirmed').length};
}
