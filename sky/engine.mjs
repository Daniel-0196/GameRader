// SkyEngine — Unified Low-Footprint Autonomous Mobile Game Agent.
// Architecture:
//   Layer 0: Fast Private-ADB + Pure-Node FrameRing + ChangeGate (0 VLM, ~0.5ms CPU)
//   Layer 1: Hard Code-Enforced OS & Financial/Account Safety Gate
//   Layer 2: Tier-0 Compiled Skill Cache + Tier-1 Local Merge-Pair CV Scanner (0 VLM)
//   Layer 3: Tier-2 On-Demand HK Qwen3-VL-Plus (1-2 compact frames, native [0..999] grounding)
//   Layer 4: Real ADB Execution + Dual-Frame Visual Verification + Self-Correction + Play-CLI Bridge
import { setTimeout as wait } from 'node:timers/promises';
import { SkyAtlas } from './atlas.mjs';
import { SKY_GAMES, SKY_PRIMARY_IDS, skyGameById, skyGenreMeta } from './catalog.mjs';
import { ChangeGate, FrameRing, StallGuard } from './gate.mjs';
import { findLocalMatch3Swap } from './match3.mjs';
import { SkyMemory } from './memory.mjs';
import { createSkyPhone } from './phone.mjs';
import { assessMergePairCandidate, findActiveRegionNorm, findAllLocalMergePairs, findBoardAnimationTarget, findLocalMergePair, frameStats, madDiff, trackPointerMotion } from './pixels.mjs';
import { isRustCoreActive } from './rust-bridge.mjs';
import { sampleSystemMetrics, SkyTelemetry } from './telemetry.mjs';
import { runV6HybridTurn } from './v6-bridge.mjs';
import { isDecisiveAfter1, normToPx, verifyDrag, verifyTap } from './verify.mjs';
import { canUseVlm, DEFAULT_VAULT, evaluateSafety, planWithVlm } from './vlm.mjs';

export const RADARPILOT_VERSION = 'v6.1.0';
const BLOCK_COOLDOWN_MS = 45 * 60_000;
const BLANK_APP_COOLDOWN_MS = 6 * 60 * 60_000;
const PROBE_CACHE_MS = 20 * 60_000;
const ICEBREAK_CORE_TARGET = 3;
const STAMINA_EMPTY_RE = /\b(0\s*(?:energy|dice|rolls?|lives?|hearts?)|out\s+of\s+(?:energy|dice|lives?)|no\s+(?:energy|dice|lives?)\s+left|energy\s*[:=]?\s*0\b|dice\s*[:=]?\s*0\b|lives?\s*[:=]?\s*0\b)\b|体力不足|没体力|能量不足|骰子不足|没有骰子|体力耗尽/i;

export function isStaminaDepleted(plan) {
  if (!plan) return false;
  const res = String(plan.progress?.resources || '');
  const reason = String(plan.reason || '');
  if (STAMINA_EMPTY_RE.test(res)) return true;
  if ((plan.action === 'hold' || plan.risk === 'payment' || plan.risk === 'ad') && STAMINA_EMPTY_RE.test(reason)) {
    return true;
  }
  return false;
}

/**
 * Pick the next game under Scheme A (Two-Stage Milestone Icebreaker + Stamina-Drain Cycle):
 * 1. Keep active continuous focus lock (up to 20 min) while game is still eligible.
 * 2. Stage 1 (Icebreaker): prioritize eligible primary games with coreConfirmed < 3 so all 6 games
 *    reach active core gameplay before normal rotation.
 * 3. Stage 2 (Stamina-Drain): once all 6 games are icebroken, fairly rotate by oldest lastRunAt.
 */
export function selectNextGame(installedIds, memory, now = Date.now(), { focusWindowMs = 0, icebreakPriority = true } = {}) {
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

  // Respect active continuous focus slot if locked game is still eligible
  const activeFocus = focusWindowMs > 0 ? memory.getFocus(now) : null;
  if (activeFocus && pool.includes(activeFocus.game)) {
    return skyGameById(activeFocus.game);
  }

  // Scheme A Stage 1: prioritize eligible games that haven't yet cleared core icebreaker (<3 core moves)
  const icebreakPool = icebreakPriority
    ? pool.filter(id => {
      const g = memory.game(id);
      const core = g.coreConfirmed ?? (g.genre === 'merge2' ? (g.mergesConfirmed || 0) : 0);
      return core < ICEBREAK_CORE_TARGET;
    })
    : [];
  const pickPool = icebreakPool.length ? icebreakPool : pool;

  pickPool.sort((a, b) => {
    const ta = Date.parse(memory.game(a).lastRunAt || 0) || 0;
    const tb = Date.parse(memory.game(b).lastRunAt || 0) || 0;
    return ta - tb;
  });
  const chosen = skyGameById(pickPool[0]);
  if (chosen && focusWindowMs > 0) {
    memory.setFocus(chosen.id, focusWindowMs, now);
  }
  return chosen;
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
  atlasPath,
  maxSteps = 5,
  maxVlmCalls = 4,
  targetGameId = null,
  minTurnIntervalMs = 0,
  focusWindowMs = 0,
  recordClip = true,
} = {}) {
  const turnStart = performance.now();
  const cpuStart = process.cpuUsage();
  const idleMetrics = sampleSystemMetrics();

  const memory = new SkyMemory(memoryPath);
  const atlas = new SkyAtlas(atlasPath || (memoryPath ? memoryPath.replace(/[^/]+$/, 'sky-atlas.json') : undefined));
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
      : selectNextGame(installedIds, memory, Date.now(), { focusWindowMs });

    if (!game) {
      memory.save();
      return { stage: 'no-game', executed: 0, confirmed: 0, vlmCalls: 0 };
    }

    const launchRes = await phone.launch(game);

    // Hybrid 1+2 Fast-Path: if on-device RadarPilot-v6.1 APK is running on the cloud phone,
    // delegate high-speed gameplay to the phone (<10ms capture, <5ms gesture, personal OpenAI API)
    // while HK ECS records real H.264 clip, audits with Qwen Manager, and handles 7x24 rotation!
    if (typeof phone.probeV6Pilot === 'function') {
      const v6 = await phone.probeV6Pilot();
      if (v6?.active && v6?.ready !== false) {
        return await runV6HybridTurn({
          phone,
          game,
          memory,
          telemetry,
          maxSteps,
          vault,
          active,
          left,
          sleep,
          cpuStart,
          runStartMs: runStart,
        });
      }
    }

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
    }

    const excludedLocalPairs = new Set();
    const excludedAtlasIds = new Set();
    // Hydrate StallGuard from persistent recent failures (last 20 min) so consecutive focus bursts
    // NEVER repeat the exact same failed drag/tap across process restarts!
    for (const f of memory.recentFailures(game.id)) {
      const coordDesc = f.action === 'drag' && f.from && f.to
        ? `drag [${f.from}]->[${f.to}]`
        : f.point ? `tap [${f.point}]` : f.action;
      stall.record({
        dhash: f.dhash,
        action: { action: f.action, from: f.from, to: f.to, point: f.point },
        verified: false,
        stage: f.stage || 'prior_burst_fail',
        feedback: `PRIOR BURST ALREADY FAILED ${coordDesc} on this exact screen — DO NOT REPEAT! Choose a DIFFERENT pair, OR tap a glowing generator/spawner (lightning bolt), customer order, or meta/menu button.`,
      });
    }
    let tier1FailedHash = null;
    let parseRetries = 0;
    let repeatRetries = 0;
    let transientErrors = 0;
    let vlmConsecutiveFails = 0;
    let consecutiveDragFails = 0;
    let dragVetoRetries = 0;
    let pulseTapTriedHash = null;
    let pendingReverseDrag = null;
    const followupQueue = [];
    let lastStepVerified = false;

    for (let step = 1; firstFrame && step <= maxSteps; step++) {
      if (!active() || left() < 11_000) {
        stopReason = 'time_budget';
        break;
      }
      const stepT0 = performance.now();
      const clocks = { captureMs: 0, gateMs: 0, vlmMs: 0, actMs: 0, verifyMs: 0, totalMs: 0 };
      const gMem = memory.game(game.id);
      try {

      let view = null;
      let primary = null;
      let pointerFrames = [];
      let pointerHint = null;
      let feedback = '';
      let tier = null;
      let plan = null;
      let stepCostMicros = 0;
      let tokens = null;

      // 0a. SkyDive Multi-Action Followup Queue (0 capture, 0 VLM, ~1.4s/step!)
      const genreMeta = skyGenreMeta(game.genre);
      if (followupQueue.length && ring.newest()) {
        const nextF = followupQueue.shift();
        const cur = ring.newest();
        if (!stall.isRepeatedFailure(cur.dhash, nextF)) {
          primary = cur;
          tier = 'tier0';
          plan = nextF;
        }
      }

      // 0a-2. RadarPilot Rust SIMD Online Sprite Atlas — Priority High-Value Zero-VLM Hits
      //       (Ready customer orders, Monopoly GO / Shutdown / Heist targets in <0.3ms, ¥0.00!)
      if (!plan && !pendingReverseDrag && ring.newest()) {
        const cur = ring.newest();
        const highHit = atlas.match(game.id, cur, { allowedKinds: ['order', 'minigame', 'dice_roll'], excludeIds: excludedAtlasIds });
        if (highHit) {
          const candidate = {
            scene: highHit.sprite.scene || 'board',
            risk: 'safe',
            action: 'tap',
            from: null,
            to: null,
            point: highHit.point,
            durationMs: 260,
            confidence: Math.min(0.96, highHit.ncc),
            reason: `tier1_atlas_${highHit.sprite.kind}:${highHit.sprite.reason}`,
            grid: null,
            event: null,
            _atlasSpriteId: highHit.sprite.id,
          };
          if (!stall.isRepeatedFailure(cur.dhash, candidate)) {
            primary = cur;
            tier = 'tier1';
            plan = candidate;
          }
        }
      }

      // 0b. SkyDive Tier-1 Open-Board Fast Path (0 capture, 0 VLM!)
      //     For Merge-2 with >= 2 disjoint pairs & phone.volley: fires ALL 2..4 merges in ONE 1.3s volley!
      if (!plan && !pendingReverseDrag && gMem.grid?.verified && ring.newest() && (game.genre === 'merge2' || game.genre === 'match3') && (!gMem.lastScene || gMem.lastScene === 'board' || gMem.lastScene === 'tutorial')) {
        const cur = ring.newest();
        const spotlight = findActiveRegionNorm(cur, null);
        if (!spotlight && cur.dhash !== tier1FailedHash) {
          if (game.genre === 'merge2') {
            const pairs = findAllLocalMergePairs(cur, gMem.grid, excludedLocalPairs, 4);
            if (pairs.length >= 2 && typeof phone.volley === 'function' && left() > 14_000) {
              // Execute entire disjoint merge volley in ONE ADB round-trip (~0.6s/merge, ¥0.00!)
              const devW = cur.origWidth || cur.width;
              const devH = cur.origHeight || cur.height;
              const volleyActs = pairs.map(p => {
                const fPx = normToPx(p.from, devW, devH);
                const tPx = normToPx(p.to, devW, devH);
                return { kind: 'drag', x1: fPx[0], y1: fPx[1], x2: tPx[0], y2: tPx[1], durationMs: 320 };
              });
              const beforeShot = telemetry.saveShot(cur, { game: game.id, tag: 'before-volley', step });
              const vReceipt = await phone.volley(game, volleyActs, {
                text: `Rust 0元二合 ${pairs.length} 连发`,
                tier: 'T1-Rust',
              });
              clocks.actMs = vReceipt?.actMs || 0;
              const verT0 = performance.now();
              await sleep(420);
              const afterV = await phone.capture(game);
              clocks.verifyMs = Math.round(performance.now() - verT0);
              const afterShot = telemetry.saveShot(afterV, { game: game.id, tag: 'after-volley', step });
              let okInVolley = 0;
              for (let pi = 0; pi < pairs.length; pi++) {
                const p = pairs[pi];
                const vf = normToPx(p.from, cur.width, cur.height);
                const vt = normToPx(p.to, cur.width, cur.height);
                const ver = verifyDrag([cur], afterV, afterV, vf, vt);
                const subRec = {
                  at: vReceipt?.sentAt || new Date().toISOString(),
                  game: game.id,
                  genre: game.genre,
                  step: step + pi,
                  tier: 'tier1',
                  scene: 'board',
                  action: 'drag',
                  normCoords: { from: p.from, to: p.to },
                  reason: `tier1_volley_${pi + 1}/${pairs.length}(${p.fromCell}->${p.toCell},ncc=${p.ncc})`,
                  confidence: Math.min(0.95, p.ncc),
                  safety: { allowed: true, passive: false, code: 'ok' },
                  receipt: { ok: Boolean(vReceipt?.ok), kind: 'drag', coords: [volleyActs[pi].x1, volleyActs[pi].y1, volleyActs[pi].x2, volleyActs[pi].y2], durationMs: 320, sentAt: vReceipt?.sentAt, actMs: Math.round(clocks.actMs / pairs.length) },
                  verify: ver,
                  shots: { before: beforeShot, after: afterShot },
                  costMicros: 0,
                  tokens: null,
                  clocks: { ...clocks, totalMs: Math.round((performance.now() - stepT0) / pairs.length) },
                };
                memory.recordOutcome(game.id, { dhash: cur.dhash, scene: 'board', prevScene: gMem.lastScene, action: 'drag', from: p.from, to: p.to, durationMs: 320, verified: ver.verified, stage: ver.stage, reason: subRec.reason });
                telemetry.recordStep(subRec);
                try { telemetry.save(); } catch { /* live stream best effort */ }
                stepResults.push(subRec);
                if (ver.verified) {
                  okInVolley++;
                } else {
                  excludedLocalPairs.add(p.pairKey);
                }
              }
              ring.push(afterV, gate.check(afterV));
              if (okInVolley === 0) {
                tier1FailedHash = cur.dhash;
                lastStepVerified = false;
              } else {
                tier1FailedHash = null;
                lastStepVerified = true;
                stepHistoryText.push(`s${step}:volley(${okInVolley}/${pairs.length} OK)`);
              }
              step += pairs.length - 1;
              continue;
            }
            const fastMove = pairs[0] || null;
            if (fastMove) {
              const candidate = {
                scene: 'board',
                risk: 'safe',
                action: 'drag',
                from: fastMove.from,
                to: fastMove.to,
                point: null,
                durationMs: 340,
                confidence: Math.min(0.95, fastMove.ncc),
                reason: `tier1_fast_merge(${fastMove.fromCell}->${fastMove.toCell},ncc=${fastMove.ncc})`,
                grid: null,
                event: null,
                _localPairKey: fastMove.pairKey,
              };
              if (!stall.isRepeatedFailure(cur.dhash, candidate)) {
                primary = cur;
                tier = 'tier1';
                plan = candidate;
              }
            }
          } else {
            const fastMove = findLocalMatch3Swap(cur, gMem.grid, excludedLocalPairs);
            if (fastMove) {
              const candidate = {
                scene: 'board',
                risk: 'safe',
                action: 'drag',
                from: fastMove.from,
                to: fastMove.to,
                point: null,
                durationMs: 220,
                confidence: Math.min(0.95, 0.72 + fastMove.score / 250),
                reason: `tier1_match3_${fastMove.shape}(${fastMove.fromCell}<->${fastMove.toCell},score=${fastMove.score})`,
                grid: null,
                event: null,
                _localPairKey: fastMove.swapKey,
              };
              if (!stall.isRepeatedFailure(cur.dhash, candidate)) {
                primary = cur;
                tier = 'tier1';
                plan = candidate;
              }
            }
          }
        }
      }

      // 0c. RadarPilot Rust SIMD Online Sprite Atlas — Fallback Zero-VLM Meta / Dismiss / Generator Hits
      //     (After Merge-2 / Match-3 check: tap learned meta buttons, Close/Continue, or spawn from generator!)
      if (!plan && !pendingReverseDrag && ring.newest() && !findActiveRegionNorm(ring.newest(), null)) {
        const cur = ring.newest();
        const lowHit = atlas.match(game.id, cur, { allowedKinds: ['meta_btn', 'dismiss', 'generator'], excludeIds: excludedAtlasIds });
        if (lowHit) {
          const candidate = {
            scene: lowHit.sprite.scene || 'board',
            risk: 'safe',
            action: 'tap',
            from: null,
            to: null,
            point: lowHit.point,
            durationMs: 260,
            confidence: Math.min(0.95, lowHit.ncc),
            reason: `tier1_atlas_${lowHit.sprite.kind}:${lowHit.sprite.reason}`,
            grid: null,
            event: null,
            _atlasSpriteId: lowHit.sprite.id,
            _atlasBurstTaps: (lowHit.sprite.kind === 'generator' && (lowHit.sprite.hits || 0) >= 2 && lowHit.ncc >= 0.94) ? 2 : 1,
          };
          if (!stall.isRepeatedFailure(cur.dhash, candidate)) {
            primary = cur;
            tier = 'tier1';
            plan = candidate;
          }
        }
      }

      if (!plan) {
        // 1. SkyDive Zero-Redundancy Frame Acquisition:
        //    When Step N-1 just succeeded & settled into ring.newest(), reuse it immediately (0ms capture)!
        //    Only capture a 2nd motion frame on Step 1 OR immediately after a failed step to detect animations!
        const needMotionSample = step === 1 || !lastStepVerified || !ring.newest();
        if (needMotionSample) {
          await sleep(260);
          if (!active() || left() < 10_000) { stopReason = 'time_budget'; break; }

          const fB = await phone.capture(game);
          clocks.captureMs += fB.captureMs || 0;
          const gStart2 = performance.now();
          const gateB = gate.check(fB);
          ring.push(fB, gateB);
          clocks.gateMs += Math.round(performance.now() - gStart2);

          if (gateB.score > 18 && left() > 14_000) {
            await sleep(550);
            const fC = await phone.capture(game);
            clocks.captureMs += fC.captureMs || 0;
            ring.push(fC, gate.check(fC));
          }

          view = ring.analyzeRecent();
          const ptrOpts = (game.genre === 'merge2' || game.genre === 'match3') && (!gMem.lastScene || gMem.lastScene === 'board' || gMem.lastScene === 'tutorial')
            ? { minYRatio: 0.29, maxYRatio: 0.88 }
            : { minYRatio: 0.08, maxYRatio: 0.92 };
          if (view.motion?.localized && left() > 15_000) {
            await sleep(480);
            const fSpan = await phone.capture(game);
            clocks.captureMs += fSpan.captureMs || 0;
            const keptSpan = ring.push(fSpan, gate.check(fSpan));
            pointerFrames = ring.latest(3).filter(f => f.seq >= view.primary.seq);
            pointerHint = trackPointerMotion(pointerFrames, ptrOpts);
            view = { primary: view.primary, secondary: keptSpan, motion: view.motion };
          } else if (view.secondary) {
            pointerFrames = [view.primary, view.secondary];
            pointerHint = trackPointerMotion(pointerFrames, ptrOpts);
          }
          primary = view.primary;
        } else {
          primary = ring.newest();
          view = { primary, secondary: null, motion: null };
        }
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

        // Tier-1b: Board-Only Animated Hand / Sparkling Generator Tap Reflex (0 VLM, 0 hallucination!)
        // Strictly scans inside the playable board (y = 300..860), ignoring top-banner animated NPCs/snow!
        const boardAnim = (game.genre === 'merge2' && pointerFrames.length >= 2)
          ? findBoardAnimationTarget(pointerFrames[0], pointerFrames[pointerFrames.length - 1])
          : (game.genre === 'merge2' && ring.latest(2).length === 2)
            ? findBoardAnimationTarget(ring.latest(2)[0], ring.latest(2)[1])
            : null;
        const animTarget = boardAnim?.point || (
          pointerHint?.kind === 'pulse' && Array.isArray(pointerHint.center) && pointerHint.center[1] >= 290
            ? [Math.max(80, Math.min(920, pointerHint.center[0] - 22)), Math.max(290, Math.min(870, pointerHint.center[1] - 18))]
            : null
        );
        if (
          !plan &&
          animTarget &&
          primary.dhash !== pulseTapTriedHash &&
          (consecutiveDragFails >= 1 || (boardAnim && boardAnim.activeCells >= 2 && !gMem.grid?.verified) || (pointerHint?.kind === 'pulse' && pointerHint.samples >= 3))
        ) {
          const [tx, ty] = animTarget;
          const pulseCand = {
            scene: 'tutorial',
            risk: 'safe',
            action: 'tap',
            from: null,
            to: null,
            point: [tx, ty],
            durationMs: 260,
            confidence: 0.93,
            reason: `tier1_generator_hand_tap:[${tx},${ty}]`,
            grid: null,
            event: null,
            _isPulseTap: true,
          };
          if (!stall.isRepeatedFailure(primary.dhash, pulseCand)) {
            pulseTapTriedHash = primary.dhash;
            tier = 'tier1';
            plan = pulseCand;
          }
        }

        // Tier-2: On-Demand Qwen3-VL-Plus Multimodal Grounding (Genre-Aware + Meta-Play + Self-Evolved Tips)
        if (!plan) {
          // Zero-VLM in-loop black/blank screen guard (prevents burning VLM on Unity/GPU black screens after splash!)
          if (frameStats(primary).isBlank) {
            let recovered = null;
            for (let bTry = 0; bTry < 2 && active() && left() > 16_000; bTry++) {
              await sleep(4500);
              try {
                const probe = await phone.capture(game);
                const gProbe = gate.check(probe);
                ring.push(probe, gProbe);
                if (!frameStats(probe).isBlank) {
                  recovered = ring.newest();
                  break;
                }
              } catch { /* transient capture */ }
            }
            if (recovered) {
              primary = recovered;
              view = { primary: recovered, secondary: null, motion: null };
            } else {
              stopReason = 'app_blank_or_not_ready';
              memory.recordBlocker(game.id, 'app_blank', 'Black/blank screen persisted mid-turn (GPU/loading stall)');
              break;
            }
          }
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
            lastScene: gMem.lastScene,
            frames: framesForVlm,
            motionHint: view.motion,
            pointerHint,
            learnedGrid: gMem.grid,
            tips: gMem.tips,
            lastProgress: gMem.progress,
            feedback: consecutiveDragFails >= 2
              ? `DRAG IS DISABLED ON THIS SCREEN (${consecutiveDragFails} drags failed — NO identical merge pair exists!). You MUST choose action="tap" on a pulsing hand target, glowing generator/seed bag (lightning bolt), gold coins, customer order, or meta button! ${feedback}`.trim()
              : feedback,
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
          // Queue any validated multi-action followups returned by this single VLM call!
          if (Array.isArray(plan.followups) && plan.followups.length) {
            followupQueue.length = 0;
            for (const fAct of plan.followups) followupQueue.push(fAct);
          }
        }
      }

      // 3. Code-Enforced Safety Gate
      const safety = evaluateSafety(plan, gMem);
      if (!safety.allowed) {
        // Low-confidence parse/decision retries once with exploratory self-correction instead of aborting turn
        if (safety.code === 'low_confidence' && parseRetries < 2 && vlmCalls < maxVlmCalls && left() > 16_000) {
          parseRetries++;
          stall.record({
            dhash: primary.dhash,
            action: { action: 'hold' },
            verified: false,
            stage: 'low_confidence_retry',
            feedback: 'Previous decision had low confidence; inspect Image 1 carefully and choose ONE clear safe button, merge pair, swap, or wait.',
          });
          lastStepVerified = false;
          continue;
        }
        if (isStaminaDepleted(plan)) {
          stopReason = 'stamina_depleted';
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
          break;
        }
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
        if (waitCount >= 4 || left() < 18_000) {
          try { telemetry.saveShot(ring.newest() || primary, { game: game.id, tag: 'live-wait', step }); } catch { /* best effort */ }
          stopReason = 'waiting_scene';
          break;
        }
        // Zero-VLM ChangeGate wait loop: poll every 3s up to 18s until splash/loading screen actually transitions!
        const waitStart = performance.now();
        let transitioned = false;
        while (active() && performance.now() - waitStart < 18_000 && left() > 16_000) {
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
          // If title/splash stayed static for 18s and waitCount === 1, give VLM one nudge to tap Play/Start/center
          // instead of immediately giving up on tap-to-start title screens!
          if (waitCount === 1 && left() > 22_000 && (plan.scene === 'title' || plan.scene === 'unknown')) {
            stall.record({
              dhash: (ring.newest() || primary).dhash,
              action: { action: 'wait' },
              verified: false,
              stage: 'static_title_nudge',
              feedback: 'Screen stayed completely static for 18s — DO NOT choose action="wait" again! Tap the visible Play/Start/Accept/Guest button or center-lower screen [500, 720] to enter the game.',
            });
            lastStepVerified = false;
            continue;
          }
          try { telemetry.saveShot(ring.newest() || primary, { game: game.id, tag: 'live-wait', step }); } catch { /* best effort */ }
          stopReason = 'waiting_scene';
          break;
        }
        lastStepVerified = false;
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
        if (isStaminaDepleted(plan)) {
          stopReason = 'stamina_depleted';
          break;
        }
        memory.recordBlocker(game.id, 'model_hold', plan.reason);
        stopReason = 'model_hold';
        break;
      }

      // 4. Anti-Repeat Self-Correction (redirect VLM to a DIFFERENT target instead of immediately quitting!)
      if (stall.isRepeatedFailure(primary.dhash, plan)) {
        followupQueue.length = 0;
        if (repeatRetries < 2 && vlmCalls < maxVlmCalls && left() > 16_000) {
          repeatRetries++;
          const tried = plan.action === 'drag' ? `[${plan.from}]->[${plan.to}]` : `[${plan.point}]`;
          stall.record({
            dhash: primary.dhash,
            action: { action: 'hold' },
            verified: false,
            stage: 'repeat_redirect',
            feedback: `YOU ALREADY TRIED ${plan.action} ${tried} AND IT FAILED! Pick a COMPLETELY DIFFERENT target on screen (e.g. a glowing button like Day 1/Play/Tasks/Hammer/GO/Serve/X, a generator/spawner, a different item pair, or action="back").`,
          });
          lastStepVerified = false;
          continue;
        }
        stopReason = 'repeat_stall';
        break;
      }

      // 4b. Pre-Execution Merge-2 Visual Drag Sanity Gate (0.05ms — blocks dumb empty-tile / unrelated-item drags for VLM & followups!)
      let dragAssess = null;
      if (game.genre === 'merge2' && plan.action === 'drag' && plan.from && plan.to && (tier === 'vlm' || plan._isFollowup)) {
        dragAssess = assessMergePairCandidate(primary, plan.from, plan.to);
        if ((consecutiveDragFails >= 2 || !dragAssess.valid) && dragVetoRetries < 3 && vlmCalls < maxVlmCalls && left() > 16_000) {
          dragVetoRetries++;
          consecutiveDragFails++;
          // Immediately fall back to board-only animated hand/sparkle generator tap (ignoring top NPCs/snow!)
          const recent2 = ring.latest(2);
          const bAnim = recent2.length === 2 ? findBoardAnimationTarget(recent2[0], recent2[1]) : null;
          if (bAnim?.point && primary.dhash !== pulseTapTriedHash) {
            const [tx, ty] = bAnim.point;
            const tapFallback = {
              scene: 'tutorial', risk: 'safe', action: 'tap', from: null, to: null, point: [tx, ty],
              durationMs: 260, confidence: 0.93, reason: `veto_to_generator_tap:[${tx},${ty}]`, grid: null, event: null, _isPulseTap: true,
            };
            if (!stall.isRepeatedFailure(primary.dhash, tapFallback)) {
              pulseTapTriedHash = primary.dhash;
              tier = 'tier1';
              plan = tapFallback;
            }
          }
          if (plan.action === 'drag') {
            const vetoMsg = consecutiveDragFails >= 2
              ? `DRAG VETOED (${dragAssess.code || 'banned'}): NO identical pair exists here! You MUST choose action="tap" on the pulsing tutorial hand's tile, glowing generator/spawner/seed bag, coins, or customer order!`
              : `DRAG VETOED BEFORE TOUCH (${dragAssess.code}, fromStd=${dragAssess.fromStd}, toStd=${dragAssess.toStd}, ncc=${dragAssess.ncc}): [${plan.from}] and [${plan.to}] are NOT two identical items (one is empty or completely different)! Either pick a REAL identical pair OR action="tap" a glowing generator/pulsing hand/order!`;
            stall.record({
              dhash: primary.dhash,
              action: plan,
              verified: false,
              stage: 'drag_veto_' + (dragAssess.code || 'banned'),
              feedback: vetoMsg,
            });
            lastStepVerified = false;
            continue;
          }
        }
      }

      // 5. Start hardware H.264 recording RIGHT BEFORE first real action (0 dead startup seconds!)
      if (!clipHandle && recordClip && typeof phone.startClip === 'function' && left() > 16_000) {
        clipHandle = phone.startClip(game, { seconds: 22, bitRate: 180000, size: '272x480', maxBytes: 720 * 1024 });
      }
      // Save real BEFORE screenshot & execute real ADB action (using full device origWidth x origHeight!)
      const beforeShot = telemetry.saveShot(primary, { game: game.id, tag: `before-${plan.action}`, step });
      let receipt = null;
      let pxFrom = null, pxTo = null, pxPt = null;
      let verFrom = null, verTo = null, verPt = null;
      const devW = primary.origWidth || primary.width;
      const devH = primary.origHeight || primary.height;

      const hudLabel = {
        text: `${game.name}: ${plan.reason || plan.action}`,
        tier: tier === 'vlm' ? `VLM ${clocks.vlmMs ? (clocks.vlmMs / 1000).toFixed(1) + 's' : ''}`.trim() : (tier === 'tier1' ? 'Rust 0元' : 'T0 0元'),
      };
      if (plan.action === 'drag') {
        pxFrom = normToPx(plan.from, devW, devH);
        pxTo = normToPx(plan.to, devW, devH);
        verFrom = normToPx(plan.from, primary.width, primary.height);
        verTo = normToPx(plan.to, primary.width, primary.height);
        // Genre-tuned swipe duration: crisp 260ms for Match-3 swaps, steady 420ms for Merge-2 drags
        const baseDur = game.genre === 'match3' ? Math.min(320, plan.durationMs || genreMeta.swipeMs) : (plan.durationMs || 420);
        const dur = feedback ? Math.min(620, baseDur + 80) : baseDur;
        receipt = await phone.drag(game, pxFrom[0], pxFrom[1], pxTo[0], pxTo[1], dur, hudLabel);
      } else if (plan.action === 'tap') {
        pxPt = normToPx(plan.point, devW, devH);
        verPt = normToPx(plan.point, primary.width, primary.height);
        if (plan._atlasBurstTaps >= 2 && typeof phone.volley === 'function') {
          const taps = Array.from({ length: plan._atlasBurstTaps }, () => ({ kind: 'tap', x: pxPt[0], y: pxPt[1] }));
          receipt = await phone.volley(game, taps, hudLabel);
        } else {
          receipt = await phone.tap(game, pxPt[0], pxPt[1], hudLabel);
        }
      } else if (plan.action === 'back') {
        receipt = await phone.back(game);
      }
      clocks.actMs = receipt?.actMs || 0;

      // 6. SkyDive Single-Frame Decisive Fast-Verify (saves ~1.8s/step on 90%+ clear transitions!)
      const verT0 = performance.now();
      const settleMs = plan.action === 'drag' ? (game.genre === 'match3' ? 320 : 380) : 260;
      await sleep(settleMs);
      const after1 = await phone.capture(game);
      const decisive = isDecisiveAfter1(
        plan.action,
        primary,
        after1,
        plan.action === 'drag' ? verFrom : verPt,
        plan.action === 'drag' ? verTo : null,
      );
      let after2 = null;
      if (!decisive) {
        await sleep(360);
        after2 = await phone.capture(game);
      }
      const settledAfter = after2 || after1;

      let verify;
      if (plan.action === 'drag') {
        const preFrames = pointerFrames.length >= 2
          ? pointerFrames
          : view?.secondary
            ? [primary, view.secondary]
            : [primary];
        verify = verifyDrag(preFrames, after1, settledAfter, verFrom, verTo);
      } else {
        verify = verifyTap(primary, after1, settledAfter, verPt);
      }
      clocks.verifyMs = Math.round(performance.now() - verT0);
      clocks.totalMs = Math.round(performance.now() - stepT0);

      const afterShot = telemetry.saveShot(settledAfter, {
        game: game.id,
        tag: `after-${plan.action}-${verify.verified ? 'ok' : verify.stage}`,
        step,
      });

      // Push settled frame into ring & zero intermediate buffer (only if separate after2 was taken)
      if (after2) after1.rgb.fill(0);
      ring.push(settledAfter, gate.check(settledAfter));
      lastStepVerified = Boolean(verify.verified);
      if (!verify.verified) followupQueue.length = 0;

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
        tier1FailedHash = primary.dhash;
      } else if (verify.verified) {
        tier1FailedHash = null;
      }
      // Online Sprite Atlas reinforcement / learning / pruning!
      if (plan._atlasSpriteId) {
        if (verify.verified) {
          atlas.reinforce(game.id, plan._atlasSpriteId);
        } else {
          excludedAtlasIds.add(plan._atlasSpriteId);
          atlas.penalize(game.id, plan._atlasSpriteId);
        }
      } else if (verify.verified && tier === 'vlm' && plan.action === 'tap' && plan.point) {
        atlas.learn(game.id, primary, { point: plan.point, scene: plan.scene, reason: plan.reason, genre: game.genre });
      }
      // Queue a 0-VLM reversed-direction self-correction drag ONLY when source & target actually look similar (never reverse-drag unrelated items!)
      if (
        !verify.verified &&
        game.genre === 'merge2' &&
        tier === 'vlm' &&
        plan.action === 'drag' &&
        !plan._isReverseReflex &&
        (verify.globalMad?.[1] ?? 99) < 5 &&
        (!dragAssess || (dragAssess.valid && (dragAssess.ncc ?? 0) >= 0.45))
      ) {
        pendingReverseDrag = {
          scene: plan.scene,
          risk: 'safe',
          action: 'drag',
          from: plan.to,
          to: plan.from,
          point: null,
          durationMs: 520,
          confidence: plan.confidence,
          reason: `reverse_drag_reflex:${plan.reason.slice(0, 48)}`,
          grid: null,
          event: null,
          _isReverseReflex: true,
        };
      }
      if (verify.verified) {
        vlmConsecutiveFails = 0;
        consecutiveDragFails = 0;
        dragVetoRetries = 0;
        repeatRetries = 0;
        pulseTapTriedHash = null;
      } else if (tier === 'vlm') {
        vlmConsecutiveFails++;
        if (plan.action === 'drag') consecutiveDragFails++;
      }

      const feedbackNote = !verify.verified && plan._isReverseReflex
        ? `BOTH directions between [${plan.from}] and [${plan.to}] failed — those two tiles are NOT a valid merge pair! Pick a DIFFERENT pair OR tap a generator/spawner/order/meta button (Day 1, Tasks, Hammer, Play, Serve, X).`
        : (!verify.verified && vlmConsecutiveFails >= 2)
          ? `${verify.feedback} Try a COMPLETELY DIFFERENT interaction type (if drag failed, tap a generator/button/X; if tap failed, tap a different visible button or arrow target!).`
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
      try { telemetry.save(); } catch { /* live stream best effort */ }
      stepResults.push(rec);
      stepHistoryText.push(
        `s${step}:${plan.action}(${plan.scene})=>${verify.verified ? 'OK:' + verify.stage : 'FAIL:' + verify.stage}`,
      );

      // Only genuine consecutive VLM failures (>= 5) abort a turn; cheap 0-RMB Tier-1 / reverse probes never kill a session!
      if (vlmConsecutiveFails >= 5) {
        stopReason = 'consecutive_failures';
        break;
      }
      } catch (stepErr) {
        // Hard security / takeover / deadline errors still stop immediately; transient ADB hiccups recover cleanly!
        const code = stepErr?.code || '';
        const fatal = ['HUMAN_TAKEOVER', 'ROUTE_MISMATCH', 'IDENTITY_MISMATCH', 'PHONE_LOCKED_OR_ASLEEP', 'SESSION_INACTIVE', 'DEADLINE', 'DEVICE_POLICY'].includes(code);
        if (fatal || transientErrors >= 2 || left() < 18_000) {
          throw stepErr;
        }
        transientErrors++;
        followupQueue.length = 0;
        lastStepVerified = false;
        await sleep(1200);
        try {
          const st = await phone.getState();
          if (st.pkg !== game.pkg && !st.sensitive) await phone.launch(game);
          const fresh = await phone.capture(game);
          ring.push(fresh, gate.check(fresh));
        } catch { /* next step will re-check */ }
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
          const confirmedInTurn = stepResults.filter(s => s.verify?.verified).length;
          const prevClipGame = telemetry.data.latestClip?.game;
          // Only overwrite an existing clip for this same game if this burst actually had verified progress!
          try {
            if (confirmedInTurn > 0 || prevClipGame !== game?.id) {
              savedClip = telemetry.saveClip(clip);
            }
          } finally {
            clip.h264.fill(0);
          }
        }
      } catch { /* best effort clip capture */ }
    }
    try { phone.closeSession?.(); } catch { /* ignore */ }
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
    transportMode: typeof phone.getTransportMode === 'function' ? phone.getTransportMode() : 'mock',
    pilotVersion: RADARPILOT_VERSION,
    rustCore: isRustCoreActive(),
    atlasSprites: atlas.count(game.id),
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
  if (focusWindowMs > 0) {
    memory.recordFocusBurst(game.id, {
      actionsSent: executed,
      actionsConfirmed: confirmed,
      vlmCalls,
      costMicros: totalCostMicros,
    });
    if (['app_blank_or_not_ready', 'model_hold', 'stamina_depleted'].includes(stopReason) || (stopReason === 'waiting_scene' && confirmed === 0) || stopReason.startsWith('safety_')) {
      memory.clearFocus();
    }
  }
  memory.save();
  atlas.save();
  telemetry.save();

  return {
    schema: 'sky-turn/v1',
    ...runSummary,
    steps: stepResults,
    memory: memory.summary()[game.id],
  };
}
