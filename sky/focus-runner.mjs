#!/usr/bin/env node
// SkyEngine Continuous 10-Minute Single-Game Focus Runner.
// Chains back-to-back HK cloud-phone bursts (~95s each) on ONE focused game for the full
// slot (~8.5 min active gameplay, 0% idle gap!), then triggers the single-game inline-screenshot
// Feishu mini report (and automatic full-round Card 2.0 summary on 6/6 games completion).
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SSH_CONFIG = join(homedir(), '.ssh', 'gamerader-hk', 'config');
const NOTIFY_SCRIPT = fileURLToPath(new URL('./notify.mjs', import.meta.url));

function parseArgs(argv) {
  const get = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
  };
  return {
    minutes: Math.max(1, Math.min(12, Number(get('--minutes', '8.5')) || 8.5)),
    maxBursts: Math.max(1, Math.min(12, Number(get('--max-bursts', '10')) || 10)),
    sshConfig: get('--ssh-config', DEFAULT_SSH_CONFIG),
    skipNotify: argv.includes('--no-notify'),
  };
}

function runOneBurst(sshConfig) {
  const raw = execFileSync('ssh', [
    '-T',
    '-F', sshConfig,
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=6',
    'gamerader-hk', 'watch',
  ], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 145_000,
  });
  return JSON.parse(raw);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const startMs = Date.now();
  const deadlineMs = startMs + opts.minutes * 60_000;

  const session = {
    game: null,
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

  // Run continuously back-to-back until the full ~8.5-min focus window completes!
  while (session.bursts < opts.maxBursts && attempts < opts.maxBursts + 6) {
    if (session.bursts > 0 && Date.now() >= deadlineMs - 20_000) {
      session.stopWhy = 'window_complete';
      break;
    }
    attempts++;
    let out;
    try {
      out = runOneBurst(opts.sshConfig);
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
      // Previous game's focus slot ended and HK already ran Burst 1 of the new game!
      // If we still have >= 4 min left in our wall-clock budget, adopt the new game so report & screenshot match 100%!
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
        // Do NOT send a mismatched report pairing old game's title with the newly rotated game's screenshot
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
      sky.stopReason === 'model_hold'
    ) {
      session.stopWhy = sky.stopReason;
      break;
    }
    if (zeroConfirmedStreak >= 3) {
      session.stopWhy = 'zero_progress_3x';
      break;
    }
  }

  session.elapsedMs = Date.now() - startMs;

  let notifyOut = null;
  if (!opts.skipNotify && session.bursts > 0) {
    try {
      const rawN = execFileSync(process.execPath, [
        NOTIFY_SCRIPT,
        '--mode', 'auto',
        '--session-json', JSON.stringify(session),
      ], {
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH || ''}` },
      });
      notifyOut = JSON.parse(rawN);
    } catch (err) {
      notifyOut = { error: String(err?.message || err).slice(0, 120) };
    }
  }

  console.log(JSON.stringify({ session, notify: notifyOut }));
}

main().catch(err => {
  console.error('SkyFocusRunner error:', err?.message || err);
  process.exitCode = 1;
});
