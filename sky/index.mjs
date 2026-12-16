// Facade connecting SkyEngine to ops/agent.mjs, observer history, and status output.
import { closeSync, constants, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { budgetStatus } from '../budget.mjs';
import { cleaned as cleanDeviceRows } from '../ops/device-history.mjs';
import { RADARPILOT_VERSION, runSkyTurn } from './engine.mjs';
import { SkyMemory } from './memory.mjs';
import { SkyTelemetry } from './telemetry.mjs';
import { DEFAULT_VAULT } from './vlm.mjs';

export { runSkyTurn } from './engine.mjs';

const HISTORY_PATH = 'observer/device-history.v1';

function readLiveBudget(vault = DEFAULT_VAULT) {
  try {
    const b = budgetStatus(vault);
    return {
      limitRmb: Number((b.limitMicros / 1_000_000).toFixed(2)),
      spentRmb: Number((b.spentMicros / 1_000_000).toFixed(2)),
      availableRmb: Number((b.availableMicros / 1_000_000).toFixed(2)),
      reservedRmb: Number((b.reservedMicros / 1_000_000).toFixed(2)),
      requests: b.requests,
      expiresAt: b.expiresAt,
      halted: b.halted,
      expired: b.expired,
      canReserve: b.canReserve,
    };
  } catch {
    return null;
  }
}

export function skySummary({ memoryPath = 'observer/sky-memory.json', telemetryPath = 'observer/sky-telemetry.json', shotsDir = 'observer/sky-shots', vault = DEFAULT_VAULT } = {}) {
  const hasMem = Boolean(lstatSync(memoryPath, { throwIfNoEntry: false })?.isFile());
  const hasTel = Boolean(lstatSync(telemetryPath, { throwIfNoEntry: false })?.isFile());
  if (!hasMem && !hasTel) return undefined;
  const mem = new SkyMemory(memoryPath);
  const tel = new SkyTelemetry({ telemetryPath, shotsDir });
  return {
    engine: 'sky-engine/v1',
    pilotVersion: RADARPILOT_VERSION,
    budget: readLiveBudget(vault),
    installed: mem.getInstalled(),
    games: mem.summary(),
    telemetry: tel.summary(),
  };
}

export function skyShots({ telemetryPath = 'observer/sky-telemetry.json', shotsDir = 'observer/sky-shots' } = {}) {
  if (!lstatSync(telemetryPath, { throwIfNoEntry: false })?.isFile()) return undefined;
  const tel = new SkyTelemetry({ telemetryPath, shotsDir });
  return tel.exportLatestShots({ maxTotalBytes: 720 * 1024 }) || undefined;
}

export function skyClip({ telemetryPath = 'observer/sky-telemetry.json', shotsDir = 'observer/sky-shots' } = {}) {
  if (!lstatSync(telemetryPath, { throwIfNoEntry: false })?.isFile()) return undefined;
  const tel = new SkyTelemetry({ telemetryPath, shotsDir });
  return tel.exportLatestClip({ maxBytes: 750 * 1024 }) || undefined;
}

/**
 * Append verified SkyEngine events into observer/device-history.v1 while preserving
 * all existing historical records and schema validation rules.
 */
export function appendSkyHistory(turnResult, historyPath = HISTORY_PATH) {
  if (!turnResult?.steps?.length) return;
  const additions = [];
  for (const s of turnResult.steps) {
    const at = s.at;
    const game = s.game;
    if (!at || !['tasty', 'foodstars', 'gossip'].includes(game)) continue;
    if (s.scene === 'board' || s.scene === 'tutorial') {
      additions.push({ game, at, kind: 'scene-board' });
    } else if (s.scene === 'story') {
      additions.push({ game, at, kind: 'scene-story' });
    } else if (s.scene === 'event') {
      additions.push({ game, at, kind: 'scene-event' });
    }
    if (s.receipt?.ok) {
      if (s.action === 'drag') {
        additions.push({ game, at, kind: 'sent-merge' });
        if (s.verify?.verified) {
          additions.push({ game, at: new Date(Date.parse(at) + 1).toISOString(), kind: 'post-cells' });
        }
      } else if (s.action === 'tap') {
        const sentKind = s.scene === 'terms' ? 'sent-terms'
          : s.scene === 'title' ? 'sent-play'
          : s.scene === 'story' ? 'sent-story'
          : null;
        if (sentKind) additions.push({ game, at, kind: sentKind });
        if (s.verify?.verified) {
          additions.push({ game, at: new Date(Date.parse(at) + 1).toISOString(), kind: 'post-changed' });
        }
      }
    } else if (s.safety && !s.safety.allowed) {
      const guardKind = s.safety.code === 'risk_payment' ? 'paid-guard'
        : s.safety.code === 'terms_limit' ? 'terms-guard'
        : 'entry-guard';
      additions.push({ game, at, kind: guardKind });
    }
  }
  if (!additions.length) return;

  let existing = [];
  try {
    if (lstatSync(historyPath, { throwIfNoEntry: false })?.isFile()) {
      const raw = JSON.parse(readFileSync(historyPath, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }));
      existing = cleanDeviceRows(raw);
    }
  } catch { existing = []; }

  const merged = cleanDeviceRows([...existing, ...additions]);
  let tmp = null;
  try {
    tmp = `${historyPath}.${randomUUID()}`;
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(merged)); } finally { closeSync(fd); }
    renameSync(tmp, historyPath);
    tmp = null;
  } finally {
    if (tmp) try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}
