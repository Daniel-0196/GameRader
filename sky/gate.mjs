// SkyDive / Freefall inspired ChangeGate, zero-wiping FrameRing, and anti-repeat StallGuard.
import { dHash64, hammingHex64, madDiff, motionBlocks, thumbnailGray } from './pixels.mjs';

/**
 * ChangeGate filters redundant static frames while forcing a periodic heartbeat
 * so the planner never operates on stale screen state.
 */
export class ChangeGate {
  constructor({ threshold = 1.5, settleThreshold = 0.85, heartbeatMs = 2500 } = {}) {
    this.threshold = threshold;
    this.settleThreshold = settleThreshold;
    this.heartbeatMs = heartbeatMs;
    this.lastThumb = null;
    this.lastKeptAt = 0;
    this.inspected = 0;
    this.filtered = 0;
  }

  check(frame, now = Date.now()) {
    this.inspected++;
    const thumb = frame?._preThumb || thumbnailGray(frame);
    const score = madDiff(this.lastThumb, thumb);
    const changed = this.lastThumb === null || score >= this.threshold;
    const settled = this.lastThumb !== null && score < this.settleThreshold;
    const heartbeat = !this.lastKeptAt || (now - this.lastKeptAt) >= this.heartbeatMs;
    const keep = changed || heartbeat;
    if (keep) {
      this.lastThumb = thumb;
      this.lastKeptAt = now;
    } else {
      this.filtered++;
    }
    return { keep, changed, settled, score: Number(score.toFixed(2)), thumb };
  }

  stats() {
    return {
      inspected: this.inspected,
      filtered: this.filtered,
      filterRatio: this.inspected ? Number((this.filtered / this.inspected).toFixed(3)) : 0,
    };
  }
}

/**
 * Bounded in-memory ring of recent frames. Evicted RGB buffers are zeroed immediately
 * to keep resident memory flat on 1 GiB RAM servers.
 */
export class FrameRing {
  constructor(capacity = 5) {
    this.capacity = Math.max(2, capacity);
    this.frames = [];
    this.seq = 0;
    this.changes = 0;
  }

  push(rawFrame, gateResult, now = Date.now()) {
    const entry = {
      seq: ++this.seq,
      at: now,
      width: rawFrame.width,
      height: rawFrame.height,
      origWidth: rawFrame.origWidth || rawFrame.width,
      origHeight: rawFrame.origHeight || rawFrame.height,
      rgb: rawFrame.rgb,
      thumb: gateResult.thumb,
      dhash: dHash64(rawFrame),
      changed: gateResult.changed,
      diffScore: gateResult.score,
    };
    if (entry.changed) this.changes++;
    this.frames.push(entry);
    while (this.frames.length > this.capacity) {
      const old = this.frames.shift();
      old.rgb.fill(0);
    }
    return entry;
  }

  newest() {
    return this.frames.at(-1) ?? null;
  }

  latest(n = 2) {
    return this.frames.slice(-n);
  }

  /**
   * Choose a clean pair for VLM when periodic localized animation (e.g. tutorial hand) is active.
   * Returns { primary, secondary, motion } where secondary is null if screen is static.
   */
  analyzeRecent() {
    if (!this.frames.length) return null;
    if (this.frames.length === 1) {
      return { primary: this.frames[0], secondary: null, motion: null };
    }
    const a = this.frames.at(-2);
    const b = this.frames.at(-1);
    const motion = motionBlocks(a, b);
    // If localized animation is active (tutorial hand / pulsing arrow), send both frames so VLM sees motion!
    if (motion.localized && motion.activeCount >= 2) {
      // Pick the frame with slightly lower overall local brightness anomaly as primary (less white-hand occlusion)
      return { primary: a, secondary: b, motion };
    }
    return { primary: b, secondary: null, motion };
  }

  clear() {
    while (this.frames.length) {
      const old = this.frames.pop();
      old.rgb.fill(0);
    }
  }
}

/**
 * Anti-repeat & self-correction tracker inspired by Freefall's loop._repeats.
 */
export class StallGuard {
  constructor() {
    this.history = [];
  }

  static signature(action) {
    if (!action) return 'none';
    const q = n => Math.round(n / 35) * 35; // 3.5% spatial bucket
    if (action.action === 'drag' && action.from && action.to) {
      return `drag:${q(action.from[0])},${q(action.from[1])}->${q(action.to[0])},${q(action.to[1])}`;
    }
    if (action.action === 'tap' && action.point) {
      return `tap:${q(action.point[0])},${q(action.point[1])}`;
    }
    return String(action.action || 'none');
  }

  record({ dhash, action, verified, stage, feedback }) {
    this.history.push({
      dhash,
      sig: StallGuard.signature(action),
      action: action.action,
      verified: Boolean(verified),
      stage,
      feedback: feedback || '',
    });
    if (this.history.length > 16) this.history.shift();
  }

  isRepeatedFailure(dhash, action) {
    const sig = StallGuard.signature(action);
    return this.history.some(h =>
      !h.verified && h.sig === sig && hammingHex64(h.dhash, dhash) <= 5,
    );
  }

  consecutiveFailures() {
    let n = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].verified) break;
      n++;
    }
    return n;
  }

  recentFeedback(dhash) {
    const relevant = this.history
      .filter(h => !h.verified && hammingHex64(h.dhash, dhash) <= 8)
      .slice(-3);
    if (!relevant.length) return '';
    return relevant.map(h => `Failed ${h.sig} (${h.stage}${h.feedback ? ': ' + h.feedback : ''})`).join('; ');
  }
}
