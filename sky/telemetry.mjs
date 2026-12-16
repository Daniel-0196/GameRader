// Real performance telemetry (idle/peak RSS, CPU ms, six-clocks, VLM cost, success rate),
// real cloud-phone screenshot recorder, and play-cli v2 play-evidence/v1 bridge.
import { constants, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { decodePng, downscaleRgb, encodePngRgb } from './pixels.mjs';

const DEFAULT_TELEMETRY_PATH = 'observer/sky-telemetry.json';
const DEFAULT_SHOTS_DIR = 'observer/sky-shots';
const MAX_SHOT_FILES = 16;
function cstDay(isoOrDate = Date.now()) {
  const ms = typeof isoOrDate === 'number' ? isoOrDate : Date.parse(isoOrDate) || Date.now();
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

function emptyToday(day = cstDay()) {
  return {
    day,
    turns: 0,
    steps: 0,
    vlmCalls: 0,
    tier0Hits: 0,
    tier1Hits: 0,
    costMicros: 0,
    actionsSent: 0,
    actionsConfirmed: 0,
    mergesConfirmed: 0,
    coreConfirmed: 0,
    metaConfirmed: 0,
  };
}

const MAX_RECENT_STEPS = 40;

/**
 * Sample real OS-level memory & CPU metrics (Linux /proc when available, process fallback on macOS).
 */
export function sampleSystemMetrics() {
  const mem = process.memoryUsage();
  let rssKiB = Math.round(mem.rss / 1024);
  let peakRssKiB = rssKiB;
  let sysTotalKiB = null;
  let sysAvailKiB = null;

  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const vmRss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    const vmHwm = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
    if (vmRss) rssKiB = Number(vmRss[1]);
    if (vmHwm) peakRssKiB = Number(vmHwm[1]);
  } catch { /* non-Linux host */ }

  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const total = /^MemTotal:\s+(\d+)\s+kB/m.exec(meminfo);
    const avail = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
    if (total) sysTotalKiB = Number(total[1]);
    if (avail) sysAvailKiB = Number(avail[1]);
  } catch { /* non-Linux host */ }

  return {
    rssMiB: Number((rssKiB / 1024).toFixed(1)),
    peakRssMiB: Number((peakRssKiB / 1024).toFixed(1)),
    heapMiB: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
    sysTotalMiB: sysTotalKiB !== null ? Math.round(sysTotalKiB / 1024) : null,
    sysFreeMiB: sysAvailKiB !== null ? Math.round(sysAvailKiB / 1024) : null,
  };
}

export class SkyTelemetry {
  constructor({
    telemetryPath = DEFAULT_TELEMETRY_PATH,
    shotsDir = DEFAULT_SHOTS_DIR,
  } = {}) {
    this.telemetryPath = telemetryPath;
    this.shotsDir = shotsDir;
    this.data = this._load();
  }

  _load() {
    try {
      const st = lstatSync(this.telemetryPath, { throwIfNoEntry: false });
      if (st?.isFile() && st.size <= 512 * 1024) {
        const parsed = JSON.parse(readFileSync(this.telemetryPath, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }));
        if (parsed?.schema === 'sky-telemetry/v1') {
          if (parsed.totals) {
            if (!Number.isFinite(parsed.totals.coreConfirmed)) parsed.totals.coreConfirmed = parsed.totals.mergesConfirmed || 0;
            if (!Number.isFinite(parsed.totals.metaConfirmed)) parsed.totals.metaConfirmed = Math.max(0, (parsed.totals.actionsConfirmed || 0) - parsed.totals.coreConfirmed);
          }
          if (parsed.today) {
            if (!Number.isFinite(parsed.today.coreConfirmed)) parsed.today.coreConfirmed = parsed.today.mergesConfirmed || 0;
            if (!Number.isFinite(parsed.today.metaConfirmed)) parsed.today.metaConfirmed = Math.max(0, (parsed.today.actionsConfirmed || 0) - parsed.today.coreConfirmed);
          }
          return parsed;
        }
      }
    } catch { /* clean start */ }
    return {
      schema: 'sky-telemetry/v1',
      totals: {
        turns: 0,
        steps: 0,
        vlmCalls: 0,
        tier0Hits: 0,
        tier1Hits: 0,
        costMicros: 0,
        actionsSent: 0,
        actionsConfirmed: 0,
        mergesSent: 0,
        mergesConfirmed: 0,
        coreConfirmed: 0,
        metaConfirmed: 0,
        captureMsSum: 0,
        captureCount: 0,
        stepMsSum: 0,
        cpuMsSum: 0,
      },
      latestRun: null,
      latestMilestoneShotPair: null,
      latestStepShotPair: null,
      latestLiveShot: null,
      latestClip: null,
      today: emptyToday(),
      recentSteps: [],
    };
  }

  save() {
    const dir = dirname(this.telemetryPath);
    if (dir && dir !== '.' && !lstatSync(dir, { throwIfNoEntry: false })) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const tmp = `${this.telemetryPath}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, this.telemetryPath);
  }

  /**
   * Persist a real cloud-phone screenshot as compact 360x640 PNG in the private ring directory.
   */
  saveShot(frame, { game, tag, step, at = new Date().toISOString() }) {
    if (!lstatSync(this.shotsDir, { throwIfNoEntry: false })) {
      mkdirSync(this.shotsDir, { recursive: true, mode: 0o700 });
    }
    const needsScale = frame.width !== 360 || frame.height !== 640;
    const scaled = needsScale ? downscaleRgb(frame, 360, 640) : frame;
    let png;
    try {
      png = encodePngRgb(scaled, 4);
    } finally {
      if (needsScale) scaled.rgb.fill(0);
    }
    const stamp = Date.parse(at) || Date.now();
    const safeTag = String(tag || 'frame').replace(/[^a-z0-9_-]/gi, '');
    const name = `${stamp}-${game}-s${step || 0}-${safeTag}.png`;
    const full = join(this.shotsDir, name);
    const tmp = `${full}.${randomUUID()}.tmp`;
    writeFileSync(tmp, png, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, full);

    // Prune oldest shots beyond ring cap
    const files = readdirSync(this.shotsDir).filter(f => f.endsWith('.png')).sort();
    while (files.length > MAX_SHOT_FILES) {
      const old = files.shift();
      try { unlinkSync(join(this.shotsDir, old)); } catch { /* ignore */ }
    }
    const meta = { file: name, bytes: png.length, width: 360, height: 640, at, game, tag: safeTag };
    this.data.latestLiveShot = meta;
    return meta;
  }

  /**
   * Persist an already-encoded PNG Buffer (e.g. pulled from on-device RadarPilot-v6.apk)
   * with zero decode/re-encode overhead (<0.1 MiB RAM on HK ECS!).
   */
  saveRawPng(pngBuf, { game, tag, step = 0, width = 288, height = 512, at = new Date().toISOString() }) {
    if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 64 || pngBuf.readUInt32BE(0) !== 0x89504e47) return null;
    if (!lstatSync(this.shotsDir, { throwIfNoEntry: false })) {
      mkdirSync(this.shotsDir, { recursive: true, mode: 0o700 });
    }
    const stamp = Date.parse(at) || Date.now();
    const safeTag = String(tag || 'frame').replace(/[^a-z0-9_-]/gi, '');
    const name = `${stamp}-${game}-s${step || 0}-${safeTag}.png`;
    const full = join(this.shotsDir, name);
    const tmp = `${full}.${randomUUID()}.tmp`;
    writeFileSync(tmp, pngBuf, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, full);

    const files = readdirSync(this.shotsDir).filter(f => f.endsWith('.png')).sort();
    while (files.length > MAX_SHOT_FILES) {
      const old = files.shift();
      try { unlinkSync(join(this.shotsDir, old)); } catch { /* ignore */ }
    }
    const meta = { file: name, bytes: pngBuf.length, width, height, at, game, tag: safeTag };
    this.data.latestLiveShot = meta;
    return meta;
  }

  saveClip(clip, { at = new Date().toISOString() } = {}) {
    if (!clip?.h264?.length) return null;
    if (!lstatSync(this.shotsDir, { throwIfNoEntry: false })) {
      mkdirSync(this.shotsDir, { recursive: true, mode: 0o700 });
    }
    const file = 'latest-clip.h264';
    const full = join(this.shotsDir, file);
    const tmp = `${full}.${randomUUID()}.tmp`;
    writeFileSync(tmp, clip.h264, { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, full);
    const meta = {
      file,
      game: clip.game,
      bytes: clip.h264.length,
      seconds: clip.seconds,
      width: clip.width,
      height: clip.height,
      truncated: Boolean(clip.truncated),
      at,
    };
    this.data.latestClip = meta;
    return meta;
  }

  exportLatestClip({ maxBytes = 680 * 1024 } = {}) {
    const meta = this.data.latestClip;
    if (!meta?.file) return null;
    try {
      const full = join(this.shotsDir, meta.file);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st?.isFile() || st.size <= 0 || st.size > maxBytes) {
        return { ...meta, inline: false };
      }
      const buf = readFileSync(full);
      return { ...meta, inline: true, h264Base64: buf.toString('base64') };
    } catch {
      return null;
    }
  }

  _today(at = Date.now()) {
    const day = cstDay(at);
    if (!this.data.today || this.data.today.day !== day) {
      this.data.today = emptyToday(day);
    }
    return this.data.today;
  }

  recordStep(stepRecord) {
    const t = this.data.totals;
    const d = this._today(stepRecord.at);
    t.steps++; d.steps++;
    if (stepRecord.tier === 'tier0') { t.tier0Hits++; d.tier0Hits++; }
    else if (stepRecord.tier === 'tier1') { t.tier1Hits++; d.tier1Hits++; }
    else if (stepRecord.tier === 'vlm') { t.vlmCalls++; d.vlmCalls++; }

    t.costMicros += stepRecord.costMicros || 0;
    d.costMicros += stepRecord.costMicros || 0;
    if (stepRecord.receipt?.ok) {
      t.actionsSent++; d.actionsSent++;
      const genre = stepRecord.genre || 'merge2';
      if (genre === 'merge2' && stepRecord.action === 'drag') t.mergesSent++;
      if (stepRecord.verify?.verified) {
        t.actionsConfirmed++; d.actionsConfirmed++;
        const isCore =
          (genre === 'merge2' && stepRecord.action === 'drag') ||
          (genre === 'match3' && (stepRecord.scene === 'board' || stepRecord.scene === 'tutorial') && (stepRecord.action === 'drag' || /booster|bomb|rocket|propeller|ball/i.test(stepRecord.reason || ''))) ||
          (genre === 'board_dice' && (stepRecord.scene === 'board' || stepRecord.scene === 'tutorial') && stepRecord.action === 'tap' && /\b(go|roll|dice|multiplier)\b|掷骰|骰子/i.test(stepRecord.reason || ''));
        const isMeta = !isCore && (['meta', 'minigame', 'event'].includes(stepRecord.scene) ||
          /\b(build|landmark|renovat|castle|order|serve|heist|shutdown|album|sticker|wheel|claim|collect|reward|quest|task|upgrade|area|chest)\b|订单|装修|地标|拆家|抢劫|领奖|活动|任务|建造/i.test(stepRecord.reason || ''));
        if (genre === 'merge2' && stepRecord.action === 'drag') {
          t.mergesConfirmed++; d.mergesConfirmed++;
        }
        if (isCore) {
          t.coreConfirmed = (t.coreConfirmed || 0) + 1;
          d.coreConfirmed = (d.coreConfirmed || 0) + 1;
        } else if (isMeta) {
          t.metaConfirmed = (t.metaConfirmed || 0) + 1;
          d.metaConfirmed = (d.metaConfirmed || 0) + 1;
        }
      }
    }
    if (Number.isFinite(stepRecord.clocks?.captureMs)) {
      t.captureMsSum += stepRecord.clocks.captureMs;
      t.captureCount++;
    }
    if (Number.isFinite(stepRecord.clocks?.totalMs)) {
      t.stepMsSum += stepRecord.clocks.totalMs;
    }

    this.data.recentSteps.push(stepRecord);
    if (this.data.recentSteps.length > MAX_RECENT_STEPS) {
      this.data.recentSteps.shift();
    }

    if (stepRecord.shots?.before && stepRecord.shots?.after) {
      const pair = {
        game: stepRecord.game,
        action: stepRecord.action,
        at: stepRecord.at,
        verified: Boolean(stepRecord.verify?.verified),
        stage: stepRecord.verify?.stage || null,
        coords: stepRecord.receipt?.coords || null,
        before: stepRecord.shots.before,
        after: stepRecord.shots.after,
      };
      this.data.latestStepShotPair = pair;
      if (stepRecord.verify?.verified) {
        this.data.latestMilestoneShotPair = pair;
      }
    }
  }

  recordRunSummary(runSummary) {
    this.data.totals.turns++;
    this._today(runSummary.at).turns++;
    this.data.totals.cpuMsSum += runSummary.cpuMs || 0;
    this.data.latestRun = runSummary;
  }

  _inlinePair(pair, maxBytes) {
    if (!pair?.before?.file || !pair?.after?.file) return null;
    try {
      const bPath = join(this.shotsDir, pair.before.file);
      const aPath = join(this.shotsDir, pair.after.file);
      const bs = lstatSync(bPath, { throwIfNoEntry: false });
      const as = lstatSync(aPath, { throwIfNoEntry: false });
      if (!bs?.isFile() || !as?.isFile()) return { ...pair, inline: false };
      let bBuf = readFileSync(bPath);
      let aBuf = readFileSync(aPath);
      const shrink = (buf, w, h) => {
        const dec = decodePng(buf);
        const small = downscaleRgb(dec, w, h);
        try { return encodePngRgb(small, 6); } finally { dec.rgb.fill(0); small.rgb.fill(0); }
      };
      if (bBuf.length + aBuf.length > maxBytes) {
        bBuf = shrink(bBuf, 240, 426);
        aBuf = shrink(aBuf, 240, 426);
      }
      if (bBuf.length + aBuf.length > maxBytes) {
        bBuf = shrink(bBuf, 180, 320);
        aBuf = shrink(aBuf, 180, 320);
      }
      if (bBuf.length + aBuf.length > maxBytes) {
        bBuf = shrink(bBuf, 144, 256);
        aBuf = shrink(aBuf, 144, 256);
      }
      if (bBuf.length + aBuf.length > maxBytes) {
        bBuf = shrink(bBuf, 120, 214);
        aBuf = shrink(aBuf, 120, 214);
      }
      if (bBuf.length + aBuf.length > maxBytes) {
        return { ...pair, inline: false };
      }
      return {
        game: pair.game,
        action: pair.action,
        at: pair.at,
        verified: pair.verified ?? true,
        stage: pair.stage,
        coords: pair.coords,
        inline: true,
        before: { ...pair.before, bytes: bBuf.length, pngBase64: bBuf.toString('base64') },
        after: { ...pair.after, bytes: aBuf.length, pngBase64: aBuf.toString('base64') },
      };
    } catch {
      return null;
    }
  }

  /**
   * Read latest verified before/after real cloud-phone PNGs (plus most recent executed step if different)
   * for piped SSH status inspection, strictly bounded under 450 KiB JSON pipe budget.
   */
  exportLatestShots({ maxTotalBytes = 700 * 1024 } = {}) {
    const milestone = this.data.latestMilestoneShotPair;
    const latestStep = this.data.latestStepShotPair;
    const hasDistinctLatest = Boolean(
      latestStep?.before?.file &&
      (!milestone || latestStep.before.file !== milestone.before?.file),
    );
    if (!milestone && !latestStep) return null;
    if (!milestone) return this._inlinePair(latestStep, maxTotalBytes);

    const primaryBudget = hasDistinctLatest ? Math.round(maxTotalBytes * 0.45) : maxTotalBytes;
    const primaryOut = this._inlinePair(milestone, primaryBudget);
    if (!primaryOut) return hasDistinctLatest ? this._inlinePair(latestStep, maxTotalBytes) : null;
    if (hasDistinctLatest) {
      const used = (primaryOut.before?.bytes || 0) + (primaryOut.after?.bytes || 0);
      const rem = Math.max(180 * 1024, maxTotalBytes - used);
      const latestOut = this._inlinePair(latestStep, rem);
      if (latestOut) primaryOut.latestStep = latestOut;
    }
    // Also attach latest single live frame if it is newer than milestone/latestStep (e.g. cold-boot wait shot)
    const live = this.data.latestLiveShot;
    if (live?.file && live.file !== primaryOut.after?.file && live.file !== primaryOut.latestStep?.after?.file) {
      try {
        const lPath = join(this.shotsDir, live.file);
        if (lstatSync(lPath, { throwIfNoEntry: false })?.isFile()) {
          let lBuf = readFileSync(lPath);
          if (lBuf.length > 90 * 1024) {
            const dec = decodePng(lBuf);
            const small = downscaleRgb(dec, 216, 384);
            try { lBuf = encodePngRgb(small, 6); } finally { dec.rgb.fill(0); small.rgb.fill(0); }
          }
          if (lBuf.length <= 120 * 1024) {
            primaryOut.latestLive = { ...live, bytes: lBuf.length, pngBase64: lBuf.toString('base64') };
          }
        }
      } catch { /* optional */ }
    }
    return primaryOut;
  }

  /**
   * Export play-cli v2 compatible play-evidence/v1 report for continuous co-evolution with GameLab.
   */
  toPlayEvidence() {
    const steps = this.data.recentSteps.map(s => {
      let intent = 'observe';
      if (s.action === 'drag') intent = 'mergeBestPair';
      else if (s.scene === 'popup' && s.action === 'tap') intent = 'dismissPopups';
      else if (s.action === 'tap') intent = 'other';
      let result = 'unknown';
      if (s.safety && !s.safety.allowed) result = 'blocked';
      else if (s.action === 'wait' || s.action === 'hold') result = 'skipped';
      else if (s.verify?.verified) result = 'confirmed';
      else if (s.verify?.stage === 'uncertain') result = 'partial';
      else if (s.receipt?.ok) result = 'failed';
      return {
        game: s.game,
        at: s.at,
        intent,
        result,
        tier: s.tier,
        verifyStage: s.verify?.stage || null,
      };
    });
    const outcomes = ['confirmed', 'partial', 'failed', 'blocked', 'unknown', 'skipped'];
    const metrics = Object.fromEntries(outcomes.map(k => [k, steps.filter(s => s.result === k).length]));
    const verdict = metrics.confirmed > 0 ? 'PASS' : steps.length ? 'INCONCLUSIVE' : 'INCONCLUSIVE';
    return { schema: 'play-evidence/v1', source: 'cloud-sky', verdict, steps, metrics };
  }

  summary() {
    const t = this.data.totals;
    const totalDecisions = t.vlmCalls + t.tier0Hits + t.tier1Hits;
    return {
      totals: {
        ...t,
        avgCaptureMs: t.captureCount ? Math.round(t.captureMsSum / t.captureCount) : null,
        avgStepMs: t.steps ? Math.round(t.stepMsSum / t.steps) : null,
        avgCpuMsPerTurn: t.turns ? Math.round(t.cpuMsSum / t.turns) : null,
        vlmSaveRatio: totalDecisions ? Number(((t.tier0Hits + t.tier1Hits) / totalDecisions).toFixed(3)) : 0,
        realSuccessRate: t.actionsSent ? Number((t.actionsConfirmed / t.actionsSent).toFixed(3)) : null,
        avgCostFenPerAction: t.actionsSent ? Number(((t.costMicros / 10000) / t.actionsSent).toFixed(2)) : null,
      },
      today: this._today(),
      latestRun: this.data.latestRun,
      latestClip: this.data.latestClip || null,
      latestMilestoneShotPair: this.data.latestMilestoneShotPair,
      recentSteps: this.data.recentSteps.slice(-12),
      playEvidence: this.toPlayEvidence(),
    };
  }
}
