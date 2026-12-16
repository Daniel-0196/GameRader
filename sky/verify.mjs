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
 * allowing SkyEngine to skip the second confirmation capture entirely (cuts verify from 4.1s -> ~1.0s!).
 */
export function isDecisiveAfter1(action, beforeFrame, after1, pxA = null, pxB = null) {
  const gMad = madDiff(thumbnailGray(beforeFrame), thumbnailGray(after1));
  if (gMad >= 8.5) return true;
  if (action === 'drag' && pxA && pxB) {
    const radius = Math.max(24, Math.round(Math.min(beforeFrame.width, beforeFrame.height) * 0.05));
    const fm = patchMetrics(beforeFrame, after1, pxA[0], pxA[1], radius);
    const tm = patchMetrics(beforeFrame, after1, pxB[0], pxB[1], radius);
    return fm.mad >= 22 && tm.mad >= 18 && fm.corr < 0.72;
  }
  if (action === 'tap' && pxA) {
    const radius = Math.max(28, Math.round(Math.min(beforeFrame.width, beforeFrame.height) * 0.055));
    const rm = patchMetrics(beforeFrame, after1, pxA[0], pxA[1], radius);
    if (rm.mad >= 22 && rm.changedRatio >= 0.30 && rm.corr < 0.72) return true;
    const blk = motionBlocks(beforeFrame, after1, 12, 20, 18);
    if (blk.activeCount >= 2 && blk.activeCount <= 16 && blk.meanMad >= 1.1) return true;
  }
  return false;
}

/**
 * Verify whether a drag (merge) genuinely altered the source & target tiles or advanced the screen.
 * Accepts either a single beforeFrame or an array of pre-action frames [fA, fB] from FrameRing;
 * taking the minimum diff across pre-action frames makes verification immune to looping tutorial hands!
 */
export function verifyDrag(beforeInput, after1, after2, fromPx, toPx) {
  const beforeFrames = Array.isArray(beforeInput) && beforeInput.length ? beforeInput : [beforeInput];
  const primaryBefore = beforeFrames[0];
  const tBefores = beforeFrames.map(f => thumbnailGray(f));
  const hBefores = beforeFrames.map(f => dHash64(f));
  const tA1 = thumbnailGray(after1);
  const tA2 = thumbnailGray(after2);
  const hA1 = dHash64(after1);
  const hA2 = dHash64(after2);

  // Use minimum global & hash distance across pre-action frames (defeats looping hand frames!)
  const gMad1 = Number(Math.min(...tBefores.map(tb => madDiff(tb, tA1))).toFixed(2));
  const gMad2 = Number(Math.min(...tBefores.map(tb => madDiff(tb, tA2))).toFixed(2));
  const hDist1 = Math.min(...hBefores.map(hb => hammingHex64(hb, hA1)));
  const hDist2 = Math.min(...hBefores.map(hb => hammingHex64(hb, hA2)));
  const afterStability = Number(madDiff(tA1, tA2).toFixed(2));

  const radius = Math.max(24, Math.round(Math.min(primaryBefore.width, primaryBefore.height) * 0.05));
  const minPatch = (after, px) => {
    let best = null;
    for (const bf of beforeFrames) {
      const m = patchMetrics(bf, after, px[0], px[1], radius);
      if (!best || m.mad < best.mad) best = m;
    }
    return best;
  };
  const from1 = minPatch(after1, fromPx);
  const from2 = minPatch(after2, fromPx);
  const to1 = minPatch(after1, toPx);
  const to2 = minPatch(after2, toPx);

  const checkFrame = (fromM, toM, gMad, hDist) => {
    const sourceChanged = (fromM.mad >= 16 && fromM.changedRatio >= 0.26 && fromM.corr < 0.78) ||
      (fromM.mad >= 24 && fromM.changedRatio >= 0.36);
    const targetChanged = (toM.mad >= 14 && toM.changedRatio >= 0.22 && toM.corr < 0.84) ||
      (toM.mad >= 22 && toM.changedRatio >= 0.32) ||
      // Same-color-family Lv.1->Lv.2 upgrade (e.g. yellow basket -> larger yellow basket):
      // source tile completely vanished (mad>=32, corr<0.35) + clear persistent global shift (gMad>=3.5)
      (fromM.mad >= 32 && fromM.corr < 0.35 && toM.mad >= 10 && toM.changedRatio >= 0.25 && toM.corr < 0.80 && gMad >= 3.5);
    // Require either non-trivial global/structural board change OR strong simultaneous source+target change
    // on a settled static board (quiet 2-tile open-board merges only change 2/63 cells => gMad ~0.8..1.9!).
    const globalBacked = gMad >= 2.0 || hDist >= 2 ||
      (fromM.mad >= 28 && toM.mad >= 26 && fromM.corr < 0.55) ||
      (fromM.mad >= 20 && fromM.corr < 0.30 && toM.mad >= 20 && toM.corr < 0.55 && afterStability < 1.5);
    const sceneAdvanced = gMad >= 11 && hDist >= 6 && sourceChanged;
    return {
      sourceChanged,
      targetChanged,
      sceneAdvanced,
      passed: (sourceChanged && targetChanged && globalBacked) || sceneAdvanced,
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
  // Detect localized tile spawns (e.g. tapping a generator spawns 1 new item in an adjacent cell),
  // IGNORING bottom info tooltip bar (y > 86%) so merely selecting a locked tile never fakes a spawn!
  const blk1 = motionBlocks(beforeFrame, after1, 12, 20, 18);
  const blk2 = motionBlocks(beforeFrame, after2, 12, 20, 18);
  const notBottomTooltip = blk => !blk.bboxNorm || blk.bboxNorm[1] < 840;
  const isOnlyBottomTooltip = blk => Boolean(blk.bboxNorm && blk.bboxNorm[1] >= 840);
  const spawn1 = blk1.activeCount >= 2 && blk1.activeCount <= 16 && blk1.meanMad >= 0.9 && notBottomTooltip(blk1);
  const spawn2 = blk2.activeCount >= 2 && blk2.activeCount <= 16 && blk2.meanMad >= 0.9 && afterStability < 1.6 && notBottomTooltip(blk2);
  // If tap changed ONLY the bottom tooltip banner (y >= 84%) and local tap ROI barely changed, do NOT mark verified!
  const tooltipOnly2 = isOnlyBottomTooltip(blk2) && gMad2 < 6.0;

  const changed1 = !isOnlyBottomTooltip(blk1) && (gMad1 >= 3.0 || hDist1 >= 3 || spawn1 || (roi1 && roi1.mad >= 15 && roi1.changedRatio >= 0.24 && roi1.corr < 0.80));
  const changed2 = !tooltipOnly2 && (gMad2 >= 3.0 || hDist2 >= 3 || spawn2 || (roi2 && roi2.mad >= 15 && roi2.changedRatio >= 0.24 && roi2.corr < 0.80));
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
