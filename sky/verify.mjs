// Independent post-action visual verification across two settled frames.
// Never trusts ADB exit code alone; proves actual tile/UI state transitions
// and generates actionable self-correction feedback when an action had no effect.
import { dHash64, hammingHex64, madDiff, motionBlocks, patchMetrics, thumbnailGray } from './pixels.mjs';

export function normToPx(normPt, width, height) {
  return [
    Math.max(10, Math.min(width - 10, Math.round((normPt[0] / 1000) * width))),
    Math.max(32, Math.min(height - 30, Math.round((normPt[1] / 1000) * height))),
  ];
}

/**
 * Fast check on after1: returns true when an unmistakable change has already settled,
 * allowing SkyEngine to shorten the second confirmation wait (saving ~300-600ms/step).
 */
export function isDecisiveAfter1(action, beforeFrame, after1, pxA = null, pxB = null) {
  const gMad = madDiff(thumbnailGray(beforeFrame), thumbnailGray(after1));
  if (gMad >= 16) return true;
  if (action === 'drag' && pxA && pxB) {
    const radius = Math.max(24, Math.round(Math.min(beforeFrame.width, beforeFrame.height) * 0.05));
    const fm = patchMetrics(beforeFrame, after1, pxA[0], pxA[1], radius);
    const tm = patchMetrics(beforeFrame, after1, pxB[0], pxB[1], radius);
    return fm.mad >= 25 && tm.mad >= 22 && fm.corr < 0.65;
  }
  return false;
}

/**
 * Verify whether a drag (merge) genuinely altered the source & target tiles or advanced the screen.
 * Requires persistent change across BOTH settled after-frames (defeats looping tutorial hands!).
 */
export function verifyDrag(beforeFrame, after1, after2, fromPx, toPx) {
  const tBefore = thumbnailGray(beforeFrame);
  const tA1 = thumbnailGray(after1);
  const tA2 = thumbnailGray(after2);
  const hBefore = dHash64(beforeFrame);
  const hA1 = dHash64(after1);
  const hA2 = dHash64(after2);

  const gMad1 = Number(madDiff(tBefore, tA1).toFixed(2));
  const gMad2 = Number(madDiff(tBefore, tA2).toFixed(2));
  const hDist1 = hammingHex64(hBefore, hA1);
  const hDist2 = hammingHex64(hBefore, hA2);
  const afterStability = Number(madDiff(tA1, tA2).toFixed(2));

  const radius = Math.max(28, Math.round(Math.min(beforeFrame.width, beforeFrame.height) * 0.05));
  const from1 = patchMetrics(beforeFrame, after1, fromPx[0], fromPx[1], radius);
  const from2 = patchMetrics(beforeFrame, after2, fromPx[0], fromPx[1], radius);
  const to1 = patchMetrics(beforeFrame, after1, toPx[0], toPx[1], radius);
  const to2 = patchMetrics(beforeFrame, after2, toPx[0], toPx[1], radius);

  const checkFrame = (fromM, toM, gMad, hDist) => {
    const sourceChanged = (fromM.mad >= 14 && fromM.changedRatio >= 0.25 && fromM.corr < 0.80) ||
      (fromM.mad >= 22 && fromM.changedRatio >= 0.35);
    const targetChanged = (toM.mad >= 12 && toM.changedRatio >= 0.20 && toM.corr < 0.86) ||
      (toM.mad >= 20 && toM.changedRatio >= 0.30);
    const sceneAdvanced = gMad >= 11 && hDist >= 6 && sourceChanged;
    return {
      sourceChanged,
      targetChanged,
      sceneAdvanced,
      passed: (sourceChanged && targetChanged) || sceneAdvanced,
    };
  };

  const c1 = checkFrame(from1, to1, gMad1, hDist1);
  const c2 = checkFrame(from2, to2, gMad2, hDist2);
  const verified = c1.passed && c2.passed;

  let stage = 'unchanged';
  let feedback = '';
  if (verified) {
    stage = (c1.sceneAdvanced && c2.sceneAdvanced && !(c1.sourceChanged && c1.targetChanged))
      ? 'scene-advanced'
      : 'source-clear-target-changed';
  } else if (c1.passed || c2.passed || (c1.sourceChanged && c2.sourceChanged)) {
    stage = 'uncertain';
    feedback = `Partial change only (fromMad=${from2.mad}, toMad=${to2.mad}, globalMad=${gMad2}); check exact item centers or drag duration.`;
  } else {
    stage = 'unchanged';
    feedback = `Drag [${fromPx[0]},${fromPx[1]}]->[${toPx[0]},${toPx[1]}] produced no persistent board change (fromCorr=${from2.corr}, toCorr=${to2.corr}, globalMad=${gMad2}); re-check exact item centers or dismiss blocking overlay.`;
  }

  return {
    verified,
    stage,
    globalMad: [gMad1, gMad2],
    dhashDist: [hDist1, hDist2],
    afterStability,
    from: { mad: from2.mad, changedRatio: from2.changedRatio, corr: from2.corr, edgeDrop: Number((from2.beforeEdge - from2.afterEdge).toFixed(1)) },
    to: { mad: to2.mad, changedRatio: to2.changedRatio, corr: to2.corr, edgeDrop: Number((to2.beforeEdge - to2.afterEdge).toFixed(1)) },
    feedback,
  };
}

/**
 * Verify whether a tap or back action produced a real UI/screen change across both settled frames.
 */
export function verifyTap(beforeFrame, after1, after2, ptPx = null) {
  const tBefore = thumbnailGray(beforeFrame);
  const tA1 = thumbnailGray(after1);
  const tA2 = thumbnailGray(after2);
  const hBefore = dHash64(beforeFrame);
  const hA1 = dHash64(after1);
  const hA2 = dHash64(after2);

  const gMad1 = Number(madDiff(tBefore, tA1).toFixed(2));
  const gMad2 = Number(madDiff(tBefore, tA2).toFixed(2));
  const hDist1 = hammingHex64(hBefore, hA1);
  const hDist2 = hammingHex64(hBefore, hA2);
  const afterStability = Number(madDiff(tA1, tA2).toFixed(2));

  const radius = Math.max(30, Math.round(Math.min(beforeFrame.width, beforeFrame.height) * 0.055));
  const roi1 = ptPx ? patchMetrics(beforeFrame, after1, ptPx[0], ptPx[1], radius) : null;
  const roi2 = ptPx ? patchMetrics(beforeFrame, after2, ptPx[0], ptPx[1], radius) : null;
  // Also detect localized tile spawns (e.g. tapping a generator spawns 1 new item in an adjacent cell!)
  const blk1 = motionBlocks(beforeFrame, after1, 12, 20, 18);
  const blk2 = motionBlocks(beforeFrame, after2, 12, 20, 18);
  const spawn1 = blk1.activeCount >= 2 && blk1.meanMad >= 0.8;
  const spawn2 = blk2.activeCount >= 2 && blk2.meanMad >= 0.8 && afterStability < 3.5;

  const changed1 = gMad1 >= 3.0 || hDist1 >= 3 || spawn1 || (roi1 && roi1.mad >= 15 && roi1.changedRatio >= 0.24 && roi1.corr < 0.80);
  const changed2 = gMad2 >= 3.0 || hDist2 >= 3 || spawn2 || (roi2 && roi2.mad >= 15 && roi2.changedRatio >= 0.24 && roi2.corr < 0.80);
  const verified = Boolean(changed1 && changed2);
  const stage = verified ? (spawn2 && gMad2 < 3.0 ? 'tile-spawned' : 'screen-changed') : (changed1 || changed2 ? 'uncertain' : 'unchanged');
  const feedback = verified
    ? ''
    : `Tap ${ptPx ? `[${ptPx[0]},${ptPx[1]}]` : 'back'} did not persistently change the screen (globalMad=${gMad2}, dhashDist=${hDist2}); try a different interactive target or wait.`;

  return {
    verified,
    stage,
    globalMad: [gMad1, gMad2],
    dhashDist: [hDist1, hDist2],
    afterStability,
    ...(roi2 ? { roi: { mad: roi2.mad, changedRatio: roi2.changedRatio, corr: roi2.corr } } : {}),
    feedback,
  };
}
