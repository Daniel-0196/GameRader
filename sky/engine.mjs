// SkyEngine — Unified Low-Footprint Autonomous Mobile Game Agent.
// Architecture:
//   Layer 0: Fast Private-ADB + Pure-Node FrameRing + ChangeGate (0 VLM, ~0.5ms CPU)
//   Layer 1: Hard Code-Enforced OS & Financial/Account Safety Gate
//   Layer 2: Tier-0 Compiled Skill Cache + Tier-1 Local Merge-Pair CV Scanner (0 VLM)
//   Layer 3: Tier-2 On-Demand HK Qwen3-VL-Plus (1-2 compact frames, native [0..999] grounding)
//   Layer 4: Real ADB Execution + Dual-Frame Visual Verification + Self-Correction + Play-CLI Bridge
import { setTimeout as wait } from 'node:timers/promises';
import { SKY_GAMES, SKY_PRIMARY_IDS, skyGameById, skyGenreMeta } from './catalog.mjs';
import { ChangeGate, FrameRing, StallGuard } from './gate.mjs';
import { findLocalMatch3Swap } from './match3.mjs';
import { SkyMemory } from './memory.mjs';
import { createSkyPhone } from './phone.mjs';
import { findActiveRegionNorm, findLocalMergePair, frameStats, madDiff, trackPointerMotion } from './pixels.mjs';
import { sampleSystemMetrics, SkyTelemetry } from './telemetry.mjs';
import { isDecisiveAfter1, normToPx, verifyDrag, verifyTap } from './verify.mjs';
import { canUseVlm, DEFAULT_VAULT, evaluateSafety, planWithVlm } from './vlm.mjs';

const BLOCK_COOLDOWN_MS = 45 * 60_000;
const BLANK_APP_COOLDOWN_MS = 6 * 60 * 60_000;
const PROBE_CACHE_MS = 20 * 60_000;

/**
 * Pick the next game to advance across the 6-game primary roster:
 * 1. Prioritize installed primary games (Tasty Travels, Foodstars, Flambé, Yumtopia, Royal Match, Monopoly GO!).
 * 2. Apply adaptive cooldown: 6h for persistently blank/broken APKs (app_blank >= 2), 45m for normal blockers (>= 3).
 * 3. Fairly rotate across eligible installed games by oldest lastRunAt (1 game per 30-min cadence!).
 */
export function selectNextGame(installedIds, memory, now = Date.now()) {
  const primaryInstalled = SKY_PRIMARY_IDS.filter(id => installedIds.includes(id));
  const fallbackInstalled = SKY_GAMES.map(g => g.id).filter(id => !SKY_PRIMARY_IDS.includes(id) && installedIds.includes(id));
  const candidates = primaryInstalled.length ? primaryInstalled : fallbackInstalled;
  if (!candidates.length) return null;

  const eligible = candidates.filter(id => {
    const g = memory.game(id);
    if (!g.lastBlocker?.at) return true;
    const age = now - Date.parse(g.lastBlocker.at);
    if (age < 0) return true;
    if (g.lastBlocker.code === 'app_blank' && g.consecutiveBlocks >= 2 && age < BLANK_APP_COOLDOWN_MS) {
      return false;
    }
    if (g.consecutiveBlocks >= 3 && age < BLOCK_COOLDOWN_MS) {
      return false;
    }
    return true;
  });
  const pool = eligible.length ? eligible : candidates;
  pool.sort((a, b) => {
    const ta = Date.parse(memory.game(a).lastRunAt || 0) || 0;
    const tb = Date.parse(memory.game(b).lastRunAt || 0) || 0;
    return ta - tb;
  });
  return skyGameById(pool[0]);
}

/**
 * Wait until launched app reaches foreground and stops showing a blank/splash screen.
 */
async function waitForAppReady(phone, game, { active, left, sleep, maxWaitMs = 18_000 }) {
  const start = performance.now();
  let lastFrame = null;
  while (active() && performance.now() - start < maxWaitMs && left() > 20_000) {
    try {
      const st = await phone.getState();
      if (st.pkg === game.pkg && !st.sensitive) {
        const frame = await phone.capture(game);
        const stats = frameStats(frame);
        if (!stats.isBlank) {
          if (lastFrame) lastFrame.rgb.fill(0);
          return frame;
        }
        if (lastFrame) lastFrame.rgb.fill(0);
        lastFrame = frame;
      }
    } catch { /* app still transitioning */ }
    await sleep(900);
  }
  return lastFrame;
}

export async function runSkyTurn({
  env,
  device,
  active = () => true,
  left = () => 95_000,
  sleep = wait,
  phone: injectedPhone = null,
  vlmPlanner = planWithVlm,
  vlmReadyCheck = canUseVlm,
  vault = DEFAULT_VAULT,
  memoryPath,
  telemetryPath,
  shotsDir,
  maxSteps = 5,
  maxVlmCalls = 4,
  targetGameId = null,
  minTurnIntervalMs = 0,
  recordClip = true,
} = {}) {
  const turnStart = performance.now();
  const cpuStart = process.cpuUsage();
  const idleMetrics = sampleSystemMetrics();

  const memory = new SkyMemory(memoryPath);
  const telemetry = new SkyTelemetry({ telemetryPath, shotsDir });
  const gate = new ChangeGate({ threshold: 1.5, settleThreshold: 0.85, heartbeatMs: 2500 });
  const ring = new FrameRing(3);
  const stall = new StallGuard();

  // Enforce 30-minute turn cadence on scheduled timer ticks with zero ADB/VLM overhead
  if (minTurnIntervalMs > 0) {
    const lastTs = memory.lastGlobalRunAt();
    const age = Date.now() - lastTs;
    if (lastTs > 0 && age >= 0 && age < minTurnIntervalMs) {
      return {
        stage: 'cadence_wait',
        skipped: true,
        nextEligibleInSec: Math.ceil((minTurnIntervalMs - age) / 1000),
        executed: 0,
        confirmed: 0,
        vlmCalls: 0,
      };
    }
  }

  const phone = injectedPhone || createSkyPhone({ env, active, remaining: left, sleep });
  let installedIds = (device?.apps || [])
    .filter(a => a.playInstalled === true && a.version)
    .map(a => a.game);

  const stepResults = [];
  const stepHistoryText = [];
  let vlmCalls = 0;
  let totalCostMicros = 0;
  let stopReason = 'completed';
  let captureBenchmark = null;
  let waitCount = 0;
  let game = null;
  let clipHandle = null;
  let savedClip = null;

  try {
    if (!injectedPhone) {
      await phone.beginSession();
      // Probe all 6 target games (cached 20m) so newly installed games join rotation automatically
      const cachedProbe = memory.getInstalled();
      const probeAge = cachedProbe.at ? Date.now() - Date.parse(cachedProbe.at) : Infinity;
      let probedApps = cachedProbe.apps;
      if (typeof phone.probeInstalled === 'function' && (!probedApps.length || probeAge < 0 || probeAge >= PROBE_CACHE_MS)) {
        try {
          probedApps = await phone.probeInstalled(SKY_GAMES);
          memory.setInstalled(probedApps);
        } catch { /* fallback to device.apps */ }
      }
      if (probedApps.length) {
        const merged = new Set(installedIds);
        for (const a of probedApps) if (a.installed) merged.add(a.id);
        installedIds = [...merged];
      }
    }

    game = targetGameId
      ? (installedIds.includes(targetGameId) ? skyGameById(targetGameId) : null)
      : selectNextGame(installedIds, memory);

    if (!game) {
      memory.save();
      return { stage: 'no-game', executed: 0, confirmed: 0, vlmCalls: 0 };
    }

    const launchRes = await phone.launch(game);
    let firstFrame = await waitForAppReady(phone, game, {
      active,
      left,
      sleep,
      maxWaitMs: launchRes.alreadyForeground ? 5000 : 16_000,
    });
    // Autonomous anomaly recovery: if app is frozen on a blank white/black screen (e.g. hung Unity activity),
    // force-stop & cold-relaunch once and wait for real content!
    if (firstFrame && frameStats(firstFrame).isBlank && typeof phone.forceRestart === 'function' && left() > 35_000) {
      firstFrame.rgb.fill(0);
      firstFrame = null;
      await phone.forceRestart(game);
      firstFrame = await waitForAppReady(phone, game, {
        active,
        left,
        sleep,
        maxWaitMs: 22_000,
      });
      if (firstFrame && !frameStats(firstFrame).isBlank) {
        memory.addMilestone(game.id, 'recovered_blank', 'Cold-restarted frozen blank app');
      }
    }
    if (!firstFrame || frameStats(firstFrame).isBlank) {
      if (firstFrame) {
        try { telemetry.saveShot(firstFrame, { game: game.id, tag: 'blank-diag', step: 0 }); } catch { /* best effort */ }
        firstFrame.rgb.fill(0);
      }
      firstFrame = null;
      stopReason = 'app_blank_or_not_ready';
      memory.recordBlocker(game.id, 'app_blank', 'Foreground stuck on blank/splash screen');
    } else {
      if (firstFrame.benchmark) captureBenchmark = firstFrame.benchmark;
      const g0 = gate.check(firstFrame);
      ring.push(firstFrame, g0);
      // Record real hardware-encoded H.264 gameplay clip concurrently (0% HK server CPU!)
      if (recordClip && typeof phone.startClip === 'function' && left() > 25_000) {
        clipHandle = phone.startClip(game, { seconds: 16, bitRate: 180000, size: '272x480', maxBytes: 720 * 1024 });
      }
    }

    const excludedLocalPairs = new Set();
    let tier1FailedHash = null;
    let parseRetries = 0;
    let pendingReverseDrag = null;

    for (let step = 1; firstFrame && step <= maxSteps; step++) {
      if (!active() || left() < 16_000) {
        stopReason = 'time_budget';
        break;
      }
      const stepT0 = performance.now();
      const clocks = { captureMs: 0, gateMs: 0, vlmMs: 0, actMs: 0, verifyMs: 0, totalMs: 0 };
      const gMem = memory.game(game.id);

      // 0. Open-board Zero-VLM Fast Path: on an active board with a verified grid,
      //    check the already-settled newest frame directly before spending another ADB capture!
      let view = null;
      let primary = null;
      let pointerFrames = [];
      let pointerHint = null;
      let feedback = '';
      let tier = null;
      let plan = null;
      let stepCostMicros = 0;
      let tokens = null;

      // 0. Open-board Zero-VLM Fast Path: on any bright non-spotlight screen with a verified board grid,
      //    run the genre-appropriate Tier-1 local CV solver (Merge-2 OR Match-3!) with 0 VLM calls!
      const genreMeta = skyGenreMeta(game.genre);
      if (!pendingReverseDrag && gMem.grid?.verified && ring.newest() && (game.genre === 'merge2' || game.genre === 'match3')) {
        const cur = ring.newest();
        const spotlight = findActiveRegionNorm(cur, null);
        if (!spotlight && cur.dhash !== tier1FailedHash) {
          const fastMove = game.genre === 'match3'
            ? findLocalMatch3Swap(cur, gMem.grid, excludedLocalPairs)
            : findLocalMergePair(cur, gMem.grid, excludedLocalPairs);
          if (fastMove) {
            const isM3 = game.genre === 'match3';
            const candidate = {
              scene: 'board',
              risk: 'safe',
              action: 'drag',
              from: fastMove.from,
              to: fastMove.to,
              point: null,
              durationMs: isM3 ? 260 : 460,
              confidence: isM3 ? Math.min(0.95, 0.72 + fastMove.score / 250) : Math.min(0.95, fastMove.ncc),
              reason: isM3
                ? `tier1_match3_${fastMove.shape}(${fastMove.fromCell}<->${fastMove.toCell},score=${fastMove.score})`
                : `tier1_fast_merge(${fastMove.fromCell}->${fastMove.toCell},ncc=${fastMove.ncc})`,
              grid: null,
              event: null,
              _localPairKey: isM3 ? fastMove.swapKey : fastMove.pairKey,
            };
            if (!stall.isRepeatedFailure(cur.dhash, candidate)) {
              primary = cur;
              feedback = '';
              tier = 'tier1';
              plan = candidate;
            }
          }
        }
      }

      if (!plan) {
        // 1. Reuse previous settled frame in FrameRing as Frame A; capture Frame B ~340ms later
        //    so ChangeGate detects both settle transitions AND localized tutorial hand animations
        //    with only 1 ADB capture per step!
        await sleep(340);
        if (!active() || left() < 13_000) { stopReason = 'time_budget'; break; }

        const fB = await phone.capture(game);
        clocks.captureMs += fB.captureMs || 0;
        const gStart2 = performance.now();
        const gateB = gate.check(fB);
        ring.push(fB, gateB);
        clocks.gateMs += Math.round(performance.now() - gStart2);

        // If whole screen is mid-transition (heavy diff > 18), wait briefly once to settle
        if (gateB.score > 18 && left() > 15_000) {
          await sleep(750);
          const fC = await phone.capture(game);
          clocks.captureMs += fC.captureMs || 0;
          ring.push(fC, gate.check(fC));
        }

        view = ring.analyzeRecent();
        // If a localized tutorial pointer/arrow animation is active, capture a 3rd frame ~620ms later
        // so 3-frame foreground tracking maps the exact slide trajectory or pulsing pointer center!
        if (view.motion?.localized && left() > 16_000) {
          await sleep(620);
          const fSpan = await phone.capture(game);
          clocks.captureMs += fSpan.captureMs || 0;
          const keptSpan = ring.push(fSpan, gate.check(fSpan));
          pointerFrames = ring.latest(3).filter(f => f.seq >= view.primary.seq);
          pointerHint = trackPointerMotion(pointerFrames);
          view = { primary: view.primary, secondary: keptSpan, motion: view.motion };
        } else if (view.secondary) {
          pointerFrames = [view.primary, view.secondary];
          pointerHint = trackPointerMotion(pointerFrames);
        }
        primary = view.primary;
        feedback = stall.recentFeedback(primary.dhash);

        // 2. Hierarchical Planner: Reverse-Drag Reflex -> Tier-0 Skill -> Tier-1 Local Merge CV -> Tier-2 On-Demand VLM
        if (pendingReverseDrag && !stall.isRepeatedFailure(primary.dhash, pendingReverseDrag)) {
          tier = 'tier0';
          plan = pendingReverseDrag;
          pendingReverseDrag = null;
        } else {
          pendingReverseDrag = null;
        }

        // Tier-0: Compiled Skill Cache (0 VLM calls, 0 RMB)
        if (!plan && !feedback) {
          const compiled = memory.lookupSkill(game.id, primary.dhash);
          if (compiled) {
            tier = 'tier0';
            plan = {
              scene: compiled.scene,
              risk: 'safe',
              action: compiled.action,
              from: null,
              to: null,
              point: compiled.point,
              durationMs: 460,
              confidence: 0.95,
              reason: `tier0:${compiled.reason}`,
              grid: null,
              event: null,
            };
          }
        }

        // Tier-1: Cross-game Local Board CV Solver (Merge-2 pair matcher OR Match-3 swap solver, 0 VLM!)
        if (!plan && gMem.grid?.verified && (game.genre === 'merge2' || game.genre === 'match3') && !view.motion?.localized && primary.dhash !== tier1FailedHash && !findActiveRegionNorm(primary, null)) {
          const isM3 = game.genre === 'match3';
          const localMove = isM3
            ? findLocalMatch3Swap(primary, gMem.grid, excludedLocalPairs)
            : findLocalMergePair(primary, gMem.grid, excludedLocalPairs);
          if (localMove) {
            const candidate = {
              scene: 'board',
              risk: 'safe',
              action: 'drag',
              from: localMove.from,
              to: localMove.to,
              point: null,
              durationMs: isM3 ? 260 : 480,
              confidence: isM3 ? Math.min(0.95, 0.72 + localMove.score / 250) : Math.min(0.95, localMove.ncc),
              reason: isM3
                ? `tier1_match3_${localMove.shape}(${localMove.fromCell}<->${localMove.toCell},score=${localMove.score})`
                : `tier1_local_merge(${localMove.fromCell}->${localMove.toCell},ncc=${localMove.ncc})`,
              grid: null,
              event: null,
              _localPairKey: isM3 ? localMove.swapKey : localMove.pairKey,
            };
            if (!stall.isRepeatedFailure(primary.dhash, candidate)) {
              tier = 'tier1';
              plan = candidate;
            }
          }
        }

        // Tier-2: On-Demand Qwen3-VL-Plus Multimodal Grounding (Genre-Aware + Meta-Play + Self-Evolved Tips)
        if (!plan) {
          if (vlmCalls >= maxVlmCalls) {
            stopReason = 'vlm_turn_cap';
            break;
          }
          const vlmStatus = vlmReadyCheck(vault);
          if (!vlmStatus.ready) {
            stopReason = 'vlm_unavailable:' + vlmStatus.reason;
            break;
          }
          tier = 'vlm';
          const framesForVlm = view.secondary ? [view.primary, view.secondary] : [view.primary];
          const vlmRes = await vlmPlanner({
            gameName: game.name,
            gameGenre: game.genre,
            frames: framesForVlm,
            motionHint: view.motion,
            pointerHint,
            learnedGrid: gMem.grid,
            tips: gMem.tips,
            lastProgress: gMem.progress,
            feedback,
            stepHistory: stepHistoryText,
            vault,
          });
          vlmCalls++;
          clocks.vlmMs = vlmRes.vlmMs;
          stepCostMicros = vlmRes.feeMicros || 0;
          totalCostMicros += stepCostMicros;
          tokens = vlmRes.tokens;
          plan = vlmRes.decision;

          // Continuously learn board grid, live progression, Mobile-Agent-E Tips, and LiveOps events!
          if (plan.grid && game.genre !== 'board_dice') memory.recordGrid(game.id, plan.grid);
          if (plan.progress) memory.recordProgress(game.id, plan.progress);
          if (plan.tip) memory.recordTip(game.id, plan.tip);
          if (plan.event) {
            memory.recordEvent(game.id, plan.event);
            telemetry.saveShot(primary, { game: game.id, tag: 'event', step });
          }
        }
      }

      // 3. Code-Enforced Safety Gate
      const safety = evaluateSafety(plan, gMem);
      if (!safety.allowed) {
        memory.recordBlocker(game.id, safety.code, plan.reason);
        clocks.totalMs = Math.round(performance.now() - stepT0);
        const rec = {
          at: new Date().toISOString(),
          game: game.id,
          step,
          tier,
          scene: plan.scene,
          action: plan.action,
          risk: plan.risk,
          reason: plan.reason,
          safety,
          costMicros: stepCostMicros,
          tokens,
          clocks,
        };
        telemetry.recordStep(rec);
        stepResults.push(rec);
        stopReason = 'safety_' + safety.code;
        break;
      }

      if (plan.action === 'wait') {
        waitCount++;
        clocks.totalMs = Math.round(performance.now() - stepT0);
        const rec = {
          at: new Date().toISOString(),
          game: game.id,
          step,
          tier,
          scene: plan.scene,
          action: 'wait',
          reason: plan.reason,
          safety,
          costMicros: stepCostMicros,
          tokens,
          clocks,
        };
        telemetry.recordStep(rec);
        stepResults.push(rec);
        if (waitCount >= 3 || left() < 20_000) {
          try { telemetry.saveShot(ring.newest() || primary, { game: game.id, tag: 'live-wait', step }); } catch { /* best effort */ }
          stopReason = 'waiting_scene';
          break;
        }
        // Zero-VLM ChangeGate wait loop: poll every 3s up to 24s until splash/loading screen actually transitions!
        const waitStart = performance.now();
        let transitioned = false;
        while (active() && performance.now() - waitStart < 24_000 && left() > 18_000) {
          await sleep(3000);
          try {
            const poll = await phone.capture(game);
            const gPoll = gate.check(poll);
            const diffFromWait = madDiff(primary.thumb, gPoll.thumb);
            ring.push(poll, gPoll);
            if (diffFromWait >= 4.0) {
              transitioned = true;
              break;
            }
          } catch { /* transient capture during load */ }
        }
        if (!transitioned) {
          try { telemetry.saveShot(ring.newest() || primary, { game: game.id, tag: 'live-wait', step }); } catch { /* best effort */ }
          stopReason = 'waiting_scene';
          break;
        }
        continue;
      }

      if (plan.action === 'hold') {
        clocks.totalMs = Math.round(performance.now() - stepT0);
        const rec = {
          at: new Date().toISOString(),
          game: game.id,
          step,
          tier,
          scene: plan.scene,
          action: 'hold',
          reason: plan.reason,
          safety,
          costMicros: stepCostMicros,
          tokens,
          clocks,
        };
        telemetry.recordStep(rec);
        stepResults.push(rec);
        // Self-correction retry once when VLM produced malformed/incomplete coordinates
        if (plan.retryableParse && parseRetries < 1 && vlmCalls < maxVlmCalls && left() > 16_000) {
          parseRetries++;
          stall.record({
            dhash: primary.dhash,
            action: { action: 'hold' },
            verified: false,
            stage: 'parse_retry',
            feedback: `${plan.reason} — if dragging provide BOTH from:[x1,y1] and to:[x2,y2] (>=40 apart); if tapping a single item/button use action="tap" with point:[x,y].`,
          });
          continue;
        }
        memory.recordBlocker(game.id, 'model_hold', plan.reason);
        stopReason = 'model_hold';
        break;
      }

      // 4. Anti-Repeat Check
      if (stall.isRepeatedFailure(primary.dhash, plan)) {
        stopReason = 'repeat_stall';
        break;
      }

      // 5. Save real BEFORE screenshot & execute real ADB action (using full device origWidth x origHeight!)
      const beforeShot = telemetry.saveShot(primary, { game: game.id, tag: `before-${plan.action}`, step });
      let receipt = null;
      let pxFrom = null, pxTo = null, pxPt = null;
      let verFrom = null, verTo = null, verPt = null;
      const devW = primary.origWidth || primary.width;
      const devH = primary.origHeight || primary.height;

      if (plan.action === 'drag') {
        pxFrom = normToPx(plan.from, devW, devH);
        pxTo = normToPx(plan.to, devW, devH);
        verFrom = normToPx(plan.from, primary.width, primary.height);
        verTo = normToPx(plan.to, primary.width, primary.height);
        // Genre-tuned swipe duration: crisp 260ms for Match-3 swaps, steady 480ms for Merge-2 drags
        const baseDur = game.genre === 'match3' ? Math.min(340, plan.durationMs || genreMeta.swipeMs) : (plan.durationMs || genreMeta.swipeMs);
        const dur = feedback ? Math.min(720, baseDur + 100) : baseDur;
        receipt = await phone.drag(game, pxFrom[0], pxFrom[1], pxTo[0], pxTo[1], dur);
      } else if (plan.action === 'tap') {
        pxPt = normToPx(plan.point, devW, devH);
        verPt = normToPx(plan.point, primary.width, primary.height);
        receipt = await phone.tap(game, pxPt[0], pxPt[1]);
      } else if (plan.action === 'back') {
        receipt = await phone.back(game);
      }
      clocks.actMs = receipt?.actMs || 0;

      // 6. SkyDive Fast-Settle & Dual-Frame Independent Visual Verification
      const verT0 = performance.now();
      await sleep(plan.action === 'drag' ? 560 : 460);
      const after1 = await phone.capture(game);
      const decisive = isDecisiveAfter1(
        plan.action,
        primary,
        after1,
        plan.action === 'drag' ? verFrom : verPt,
        plan.action === 'drag' ? verTo : null,
      );
      await sleep(decisive ? 300 : 500);
      const after2 = await phone.capture(game);

      let verify;
      if (plan.action === 'drag') {
        const preFrames = pointerFrames.length >= 2
          ? pointerFrames
          : view?.secondary
            ? [primary, view.secondary]
            : [primary];
        verify = verifyDrag(preFrames, after1, after2, verFrom, verTo);
      } else {
        verify = verifyTap(primary, after1, after2, verPt);
      }
      clocks.verifyMs = Math.round(performance.now() - verT0);
      clocks.totalMs = Math.round(performance.now() - stepT0);

      const afterShot = telemetry.saveShot(after2, {
        game: game.id,
        tag: `after-${plan.action}-${verify.verified ? 'ok' : verify.stage}`,
        step,
      });

      // Push settled frame into ring & zero intermediate buffer
      after1.rgb.fill(0);
      ring.push(after2, gate.check(after2));

      // 7. Update Memory, Self-Correction Guard, and Telemetry
      const prevScene = gMem.lastScene;
      memory.recordOutcome(game.id, {
        dhash: primary.dhash,
        scene: plan.scene,
        prevScene,
        action: plan.action,
        from: plan.from,
        to: plan.to,
        point: plan.point,
        durationMs: plan.durationMs,
        verified: verify.verified,
        stage: verify.stage,
        reason: plan.reason,
      });
      if (!verify.verified && plan._localPairKey) {
        excludedLocalPairs.add(plan._localPairKey);
        // After 1 failed Tier-1 move on this exact board (e.g. locked clones / non-swappable blocker),
        // hand off immediately to Tier-2 VLM to handle meta/spawners/boosters/orders!
        tier1FailedHash = primary.dhash;
      } else if (verify.verified) {
        tier1FailedHash = null;
      }
      // Queue a 0-VLM reversed-direction self-correction drag for Merge-2 only (Match-3 swaps are symmetric!)
      if (!verify.verified && game.genre === 'merge2' && tier === 'vlm' && plan.action === 'drag' && !plan._isReverseReflex && (verify.globalMad?.[1] ?? 99) < 5) {
        pendingReverseDrag = {
          scene: plan.scene,
          risk: 'safe',
          action: 'drag',
          from: plan.to,
          to: plan.from,
          point: null,
          durationMs: 560,
          confidence: plan.confidence,
          reason: `reverse_drag_reflex:${plan.reason.slice(0, 48)}`,
          grid: null,
          event: null,
          _isReverseReflex: true,
        };
      }
      const feedbackNote = !verify.verified && plan._isReverseReflex
        ? `BOTH directions between [${plan.from}] and [${plan.to}] failed — those two tiles are NOT a valid merge pair! Find a DIFFERENT pair of identical items (including grey/covered items 1-3 tiles away or diagonal) or a tap target.`
        : verify.feedback;
      stall.record({
        dhash: primary.dhash,
        action: plan,
        verified: verify.verified,
        stage: verify.stage,
        feedback: feedbackNote,
      });

      const rec = {
        at: receipt?.sentAt || new Date().toISOString(),
        game: game.id,
        genre: game.genre,
        step,
        tier,
        scene: plan.scene,
        action: plan.action,
        normCoords: plan.action === 'drag' ? { from: plan.from, to: plan.to } : plan.point ? { point: plan.point } : null,
        reason: plan.reason,
        confidence: plan.confidence,
        progress: plan.progress || null,
        event: plan.event || null,
        safety,
        receipt,
        verify,
        shots: { before: beforeShot, after: afterShot },
        costMicros: stepCostMicros,
        tokens,
        clocks,
      };
      telemetry.recordStep(rec);
      stepResults.push(rec);
      stepHistoryText.push(
        `s${step}:${plan.action}(${plan.scene})=>${verify.verified ? 'OK:' + verify.stage : 'FAIL:' + verify.stage}`,
      );

      if (stall.consecutiveFailures() >= 3) {
        stopReason = 'consecutive_failures';
        break;
      }
    }
  } catch (err) {
    stopReason = 'error:' + (err?.code || err?.message || 'unknown').slice(0, 48);
  } finally {
    // Guarantee every turn (even wait/hold/cap) leaves at least one live screenshot of this game!
    if (game && ring.newest() && !stepResults.some(s => s.shots?.after)) {
      try { telemetry.saveShot(ring.newest(), { game: game.id, tag: 'live-end', step: stepResults.length }); } catch { /* best effort */ }
    }
    ring.clear();
    if (clipHandle) {
      try {
        clipHandle.stop?.();
        const clip = await clipHandle.finish();
        if (clip?.h264) {
          try { savedClip = telemetry.saveClip(clip); } finally { clip.h264.fill(0); }
        }
      } catch { /* best effort clip capture */ }
    }
  }

  if (!game) {
    return { stage: 'error', stopReason, executed: 0, confirmed: 0, vlmCalls: 0 };
  }

  const endMetrics = sampleSystemMetrics();
  const cpuDiff = process.cpuUsage(cpuStart);
  const cpuMs = Math.round((cpuDiff.user + cpuDiff.system) / 1000);
  const elapsedMs = Math.round(performance.now() - turnStart);
  const executed = stepResults.filter(s => s.receipt?.ok).length;
  const confirmed = stepResults.filter(s => s.verify?.verified).length;

  const runSummary = {
    at: new Date().toISOString(),
    game: game.id,
    stopReason,
    elapsedMs,
    cpuMs,
    idleRssMiB: idleMetrics.rssMiB,
    peakRssMiB: endMetrics.peakRssMiB,
    endRssMiB: endMetrics.rssMiB,
    sysTotalMiB: endMetrics.sysTotalMiB,
    sysFreeMiB: endMetrics.sysFreeMiB,
    captureMode: phone.getCaptureMode(),
    captureBenchmark,
    gateStats: gate.stats(),
    stepsExecuted: stepResults.length,
    actionsSent: executed,
    actionsConfirmed: confirmed,
    vlmCalls,
    costMicros: totalCostMicros,
    clip: savedClip,
  };

  telemetry.recordRunSummary(runSummary);
  memory.touchRun(game.id, runSummary.at);
  memory.save();
  telemetry.save();

  return {
    schema: 'sky-turn/v1',
    ...runSummary,
    steps: stepResults,
    memory: memory.summary()[game.id],
  };
}
