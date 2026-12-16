#!/usr/bin/env node
// RadarPilot Scheme A Focus Runner — Two-Stage Milestone Icebreaker + Stamina-Drain Cycle.
//   Stage 1 (破冰攻坚): While any of the 6 primary games has coreConfirmed < 3 (and isn't in
//     6h app_blank cooldown), runs up to 18 min continuous bursts on that game with fast-fail
//     (2 zero-progress bursts -> immediate stop, zero wasted VLM!).
//   Stage 2 (体力清仓): Once all 6 games are icebroken, honors a 3-hour stamina recharge cadence
//     per game (0 ADB / ¥0.00 skip while recharging), then drains the full energy/dice bar in
//     one continuous <=18 min stretch before rotating.
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SSH_CONFIG = join(homedir(), '.ssh', 'gamerader-hk', 'config');
const NOTIFY_SCRIPT = fileURLToPath(new URL('./notify.mjs', import.meta.url));
const PRIMARY_ROSTER = ['tasty', 'foodstars', 'flambe', 'yumtopia', 'royalmatch', 'monopolygo'];
const ICEBREAK_CORE_TARGET = 3;
const BLANK_COOLDOWN_MS = 6 * 60 * 60_000;

function parseArgs(argv) {
  const get = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
  };
  return {
    mode: get('--mode', 'scheme-a'), // 'scheme-a' | 'force'
    minutes: Math.max(1, Math.min(25, Number(get('--minutes', '18')) || 18)),
    maxBursts: Math.max(1, Math.min(18, Number(get('--max-bursts', '14')) || 14)),
    fastFail: Math.max(1, Math.min(4, Number(get('--fast-fail', '2')) || 2)),
    staminaCycleMin: Math.max(15, Math.min(720, Number(get('--stamina-cycle-min', '180')) || 180)),
    sshConfig: get('--ssh-config', DEFAULT_SSH_CONFIG),
    skipNotify: argv.includes('--no-notify'),
    wantKimi: argv.includes('--kimi-review'),
  };
}

function sshJson(sshConfig, cmd, timeout = 30_000) {
  const raw = execFileSync('ssh', [
    '-T',
    '-F', sshConfig,
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=6',
    'gamerader-hk', cmd,
  ], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout,
  });
  return JSON.parse(raw);
}

/**
 * Evaluate Scheme A phase from live HK status (0 ADB calls, ¥0.00 cost!).
 */
export function evaluateSchemeA(status, { nowMs = Date.now(), staminaCycleMin = 180 } = {}) {
  const games = status?.sky?.games || {};
  const icebroken = [];
  const needIcebreak = [];
  const blankCooling = [];

  for (const id of PRIMARY_ROSTER) {
    const g = games[id] || {};
    const core = g.coreConfirmed ?? (g.genre === 'merge2' ? (g.mergesConfirmed || 0) : 0);
    if (core >= ICEBREAK_CORE_TARGET) {
      icebroken.push(id);
      continue;
    }
    const blk = g.lastBlocker;
    const age = blk?.at ? nowMs - Date.parse(blk.at) : Infinity;
    if (blk?.code === 'app_blank' && (g.consecutiveBlocks || 0) >= 2 && age >= 0 && age < BLANK_COOLDOWN_MS) {
      blankCooling.push(id);
    } else {
      needIcebreak.push(id);
    }
  }

  if (needIcebreak.length > 0) {
    return {
      phase: 'stage1_icebreak',
      phaseLabel: `阶段1·破冰攻坚 (${icebroken.length}/6已破冰)`,
      shouldRun: true,
      icebroken,
      needIcebreak,
      blankCooling,
      nextEligibleInMin: 0,
    };
  }

  // Stage 2: all eligible games are icebroken -> check 3-hour stamina recharge cycle across oldest game
  const cycleMs = staminaCycleMin * 60_000;
  let oldestRunMs = Infinity;
  let oldestGame = PRIMARY_ROSTER[0];
  for (const id of PRIMARY_ROSTER) {
    const t = Date.parse(games[id]?.lastRunAt || 0) || 0;
    if (t < oldestRunMs) {
      oldestRunMs = t;
      oldestGame = id;
    }
  }
  const ageMs = nowMs - oldestRunMs;
  if (oldestRunMs > 0 && ageMs >= 0 && ageMs < cycleMs) {
    return {
      phase: 'stage2_stamina',
      phaseLabel: `阶段2·体力清仓 (每${Math.round(staminaCycleMin / 60)}h轮换)`,
      shouldRun: false,
      icebroken,
      needIcebreak: [],
      blankCooling,
      nextGame: oldestGame,
      nextEligibleInMin: Math.ceil((cycleMs - ageMs) / 60_000),
    };
  }

  return {
    phase: 'stage2_stamina',
    phaseLabel: `阶段2·体力清仓 (每${Math.round(staminaCycleMin / 60)}h轮换)`,
    shouldRun: true,
    icebroken,
    needIcebreak: [],
    blankCooling,
    nextGame: oldestGame,
    nextEligibleInMin: 0,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const startMs = Date.now();
  const deadlineMs = startMs + opts.minutes * 60_000;

  let schemeA = { phase: 'stage1_icebreak', phaseLabel: '阶段1·破冰攻坚', shouldRun: true };
  if (opts.mode === 'scheme-a') {
    try {
      const preStatus = sshJson(opts.sshConfig, 'status', 25_000);
      schemeA = evaluateSchemeA(preStatus, { nowMs: startMs, staminaCycleMin: opts.staminaCycleMin });
      if (!schemeA.shouldRun) {
        console.log(JSON.stringify({ skipped: true, reason: 'stamina_recharge_wait', schemeA }));
        return;
      }
    } catch { /* proceed if status check transiently failed */ }
  }

  const session = {
    game: null,
    schemePhase: schemeA.phase,
    schemeLabel: schemeA.phaseLabel,
    bursts: 0,
    stepsExecuted: 0,
    actionsSent: 0,
    actionsConfirmed: 0,
    vlmCalls: 0,
    costMicros: 0,
    elapsedMs: 0,
    lastStopReason: null,
    stopWhy: 'window_complete',
  };

  let zeroConfirmedStreak = 0;
  let sshErrStreak = 0;
  let attempts = 0;

  while (session.bursts < opts.maxBursts && attempts < opts.maxBursts + 6) {
    if (session.bursts > 0 && Date.now() >= deadlineMs - 20_000) {
      session.stopWhy = 'window_complete';
      break;
    }
    attempts++;
    let out;
    try {
      out = sshJson(opts.sshConfig, 'watch', 145_000);
      sshErrStreak = 0;
    } catch (err) {
      session.lastStopReason = 'ssh_error:' + String(err?.message || '').slice(0, 48);
      sshErrStreak++;
      if (sshErrStreak >= 3) {
        session.stopWhy = 'ssh_error';
        break;
      }
      await new Promise(r => setTimeout(r, 4000));
      continue;
    }

    if (out?.stage === 'busy') {
      await new Promise(r => setTimeout(r, 10_000));
      continue;
    }

    const sky = out?.sky;
    if (!sky || !sky.game) {
      session.lastStopReason = out?.stage || 'no_sky_result';
      session.stopWhy = 'non_sky';
      break;
    }

    if (!session.game) {
      session.game = sky.game;
    } else if (sky.game !== session.game) {
      if (Date.now() < deadlineMs - 4 * 60_000) {
        session.game = sky.game;
        session.bursts = 0;
        session.stepsExecuted = 0;
        session.actionsSent = 0;
        session.actionsConfirmed = 0;
        session.vlmCalls = 0;
        session.costMicros = 0;
        zeroConfirmedStreak = 0;
      } else {
        session.stopWhy = 'rotated_to_' + sky.game;
        opts.skipNotify = true;
        break;
      }
    }

    session.bursts++;
    session.stepsExecuted += sky.stepsExecuted || 0;
    session.actionsSent += sky.actionsSent || 0;
    session.actionsConfirmed += sky.actionsConfirmed || 0;
    session.vlmCalls += sky.vlmCalls || 0;
    session.costMicros += sky.costMicros || 0;
    session.lastStopReason = sky.stopReason || 'completed';

    if ((sky.actionsConfirmed || 0) === 0) {
      zeroConfirmedStreak++;
    } else {
      zeroConfirmedStreak = 0;
    }

    if (
      sky.stopReason?.startsWith('vlm_unavailable') ||
      sky.stopReason?.startsWith('safety_') ||
      sky.stopReason === 'app_blank_or_not_ready' ||
      sky.stopReason === 'model_hold' ||
      sky.stopReason === 'stamina_depleted'
    ) {
      session.stopWhy = sky.stopReason;
      break;
    }
    if (zeroConfirmedStreak >= opts.fastFail) {
      session.stopWhy = `fast_fail_${opts.fastFail}x`;
      break;
    }
  }

  session.elapsedMs = Date.now() - startMs;

  let notifyOut = null;
  if (!opts.skipNotify && session.bursts > 0) {
    try {
      const notifyArgs = [
        NOTIFY_SCRIPT,
        '--mode', 'auto',
        '--session-json', JSON.stringify(session),
      ];
      if (opts.wantKimi) notifyArgs.push('--kimi-review');
      const rawN = execFileSync(process.execPath, notifyArgs, {
        encoding: 'utf8',
        timeout: 90_000,
        env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH || ''}` },
      });
      notifyOut = JSON.parse(rawN);
    } catch (err) {
      notifyOut = { error: String(err?.message || err).slice(0, 120) };
    }
  }

  console.log(JSON.stringify({ session, schemeA, notify: notifyOut }));
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch(err => {
    console.error('RadarPilot FocusRunner error:', err?.message || err);
    process.exitCode = 1;
  });
}
