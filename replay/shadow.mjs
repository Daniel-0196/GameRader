// Offline only. Work forward from frame observations, not the replay's event
// list or future annotations. A visual change is never a delivery receipt.
import {lstatSync, readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const clipIds = ['pilot', 'kitchen', 'guide1', 'merge1', 'guide2', 'sample'];
const states = new Set(['outside', 'blocked', 'transition', 'warming', 'candidate', 'upgrade', 'skipped']);
const natural = n => Number.isSafeInteger(n) && n >= 0;
const requireValid = ok => { if (!ok) throw Error('Invalid tutorial replay'); };
const same = (a,b) => a && b && a[0] === b[0] && a[1] === b[1];
const deadlineMs = 5000;

function validate(clip) {
  requireValid(clip && typeof clip.sha256 === 'string' && /^[a-f0-9]{64}$/.test(clip.sha256) &&
    natural(clip.durationMs) && clip.durationMs <= 2_000_000 && Array.isArray(clip.frames) &&
    clip.frames.length > 0 && clip.frames.length <= 2000 && clip.frames[0]?.ms === 0);
  let last = -1, samples = 0;
  for (const f of clip.frames) {
    requireValid(natural(f?.ms) && f.ms > last && f.ms < clip.durationMs && states.has(f.state));
    last = f.ms;
    if (f.state !== 'skipped') samples++;
    if (f.state === 'candidate' || f.state === 'upgrade') {
      requireValid(Array.isArray(f.pair) && f.pair.length === 2 &&
        f.pair.every(n => natural(n) && n < 63));
      const [a,b] = f.pair;
      requireValid(b === a+7 || (a%7 < 6 && b === a+1));
    } else requireValid(!Object.hasOwn(f,'pair'));
  }
  requireValid(samples > 0);
  return samples;
}

// One pending suggestion at a time. Waiting for motion or occlusion to clear
// must not reset the deadline or reissue a prior suggestion.
function follow({id, frames, durationMs}) {
  const suggestions = [];
  let pending, lastUpgrade, last, warmStart, warmCount = 0;
  let blockedFrames = 0, duplicateWindows = 0, visualUpgrades = 0;
  const stop = (reason, ms) => ({id, suggestions, visualUpgrades, duplicateWindows,
    blockedFrames, stop:{reason,ms}});
  function timeout(ms) {
    if (!pending && !lastUpgrade) return;
    const deadline = (pending ?? lastUpgrade).ms + deadlineMs;
    if (ms > deadline) return stop(pending ? 'upgrade-timeout' : 'next-guide-timeout',deadline);
  }
  for (const frame of frames) {
    const {state,ms,pair} = frame;
    const expired = timeout(ms);
    if (expired) return expired;
    if (state === 'skipped') continue;
    const gap = ms - (last?.ms ?? 0);
    if (gap > 500) return stop('observation-gap',ms);
    const continuous = gap <= 220;
    const repeated = continuous && last?.state === state && same(last.pair,pair);
    const warmed = continuous && warmCount >= 2 && ms - warmStart >= 120;
    if (state === 'warming') {
      if (!continuous || !warmCount) { warmStart = ms; warmCount = 0; }
      warmCount++;
    } else warmCount = 0;
    last = frame;
    if (state === 'blocked') blockedFrames++;
    if (state === 'outside' && pending) return stop('guide-lost',ms);
    if (repeated || (state !== 'candidate' && state !== 'upgrade')) continue;
    // The tracker requires three observations spanning at least 120 ms.
    // Reject fragments that begin in the middle of an already stable run.
    if (!warmed) return stop('missing-stability',ms);
    if (state === 'upgrade') {
      if (!same(pending?.pair,pair)) return stop('unmatched-upgrade',ms);
      pending.visualUpgradeMs = ms;
      visualUpgrades++;
      pending = undefined;
      lastUpgrade = frame;
      continue;
    }
    if (pending) {
      if (!same(pending.pair,pair)) return stop('changed-without-upgrade',ms);
      duplicateWindows++;
      continue;
    }
    if (lastUpgrade && lastUpgrade.pair[1] !== pair[0]) return stop('unrelated-pair',ms);
    pending = {intent:'mergeBestPair',ms,pair:[...pair],visualUpgradeMs:null};
    suggestions.push(pending);
  }
  const expired = timeout(durationMs);
  if (expired) return expired;
  if (durationMs - last.ms > 500) return stop('observation-gap',durationMs);
  return stop(pending ? 'awaiting-upgrade' :
    lastUpgrade ? 'awaiting-next-guide' : 'no-candidate', durationMs);
}

export function shadow(report) {
  requireValid(report?.schema === 'tutorial-replay/v1' && report.source === 'replay' &&
    report.game === 'yumtopia' && report.executed === 0 && Array.isArray(report.clips) &&
    report.clips.length > 0 && report.clips.length <= clipIds.length);
  let previous = -1, analysedFrames = 0;
  const seen = new Set();
  const clips = report.clips.map(clip => {
    const index = clipIds.indexOf(clip?.id);
    requireValid(index > previous && !seen.has(clip.sha256) &&
      (clip.id !== 'sample' || report.clips.length === 1));
    previous = index;
    seen.add(clip.sha256);
    analysedFrames += validate(clip);
    // Never carry pending decisions, clocks or upgrades between recordings.
    return follow(clip);
  });
  requireValid(analysedFrames === report.analysedFrames);
  const sum = fn => clips.reduce((n,c) => n + fn(c),0);
  const stats = {analysedFrames, suggestions:sum(c=>c.suggestions.length),
    visualUpgrades:sum(c=>c.visualUpgrades), followUps:sum(c=>Math.max(0,c.suggestions.length-1)),
    duplicateWindows:sum(c=>c.duplicateWindows), blockedFrames:sum(c=>c.blockedFrames)};
  return {schema:'tutorial-shadow/v1', source:'replay', game:'yumtopia', executed:0, modelCalls:0, stats, clips};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    requireValid(process.argv.length === 3);
    const path = process.argv[2], file = lstatSync(path);
    requireValid(file.isFile() && file.size <= 8*1024*1024);
    console.log(JSON.stringify(shadow(JSON.parse(readFileSync(path,'utf8'))),null,2));
  } catch {
    console.error('Expected one local tutorial-replay/v1 JSON file');
    process.exitCode = 2;
  }
}
