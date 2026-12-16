// Cross-game persistent Experience Store, Tier-0 Skill Compiler, and Event Tracker.
// Stored under observer/sky-memory.json (mode 0600, atomic rename).
import { constants, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { hammingHex64 } from './pixels.mjs';

const DEFAULT_PATH = 'observer/sky-memory.json';
const MAX_SKILLS_PER_GAME = 32;
const MAX_FAILURES_PER_GAME = 24;
const MAX_EVENTS_PER_GAME = 32;
const MAX_MILESTONES_PER_GAME = 40;

function emptyGame(gameId) {
  return {
    game: gameId,
    stage: 'onboarding', // onboarding | tutorial | active_play | blocked
    mergesConfirmed: 0,
    actionsSent: 0,
    actionsConfirmed: 0,
    termsAccepted: 0,
    consecutiveBlocks: 0,
    lastRunAt: null,
    lastScene: null,
    lastBlocker: null,
    grid: null,
    skills: [],
    failures: [],
    events: [],
    milestones: [],
  };
}

export class SkyMemory {
  constructor(filePath = DEFAULT_PATH) {
    this.filePath = filePath;
    this.data = this._load();
  }

  _load() {
    try {
      const st = lstatSync(this.filePath, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.size > 512 * 1024) return { schema: 'sky-memory/v1', games: {} };
      const parsed = JSON.parse(readFileSync(this.filePath, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }));
      if (parsed?.schema === 'sky-memory/v1' && parsed.games && typeof parsed.games === 'object') {
        if (!Array.isArray(parsed.installed)) parsed.installed = [];
        if (typeof parsed.installedAt !== 'string') parsed.installedAt = null;
        // Auto-heal any previously stored narrowed or unverified parroted board grid
        for (const g of Object.values(parsed.games)) {
          if (g?.grid && ((g.grid.x1 - g.grid.x0) < 780 || (!g.grid.verified && (g.mergesConfirmed || 0) === 0))) {
            g.grid = null;
          }
        }
        return parsed;
      }
    } catch { /* fallback to clean memory */ }
    return { schema: 'sky-memory/v1', installed: [], installedAt: null, games: {} };
  }

  save() {
    const dir = dirname(this.filePath);
    if (dir && dir !== '.' && !lstatSync(dir, { throwIfNoEntry: false })) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, this.filePath);
  }

  game(gameId) {
    if (!this.data.games[gameId]) this.data.games[gameId] = emptyGame(gameId);
    return this.data.games[gameId];
  }

  /**
   * Look up a Tier-0 compiled skill matching the current screen's perceptual dHash.
   * Only returns high-reliability skills with zero recent failures.
   */
  lookupSkill(gameId, dhash, maxDist = 4) {
    const g = this.game(gameId);
    let best = null, bestDist = maxDist + 1;
    for (const s of g.skills) {
      if (s.fails > 0 || s.hits < 1) continue;
      // Never auto-replay terms acceptance or sensitive actions via Tier-0 cache
      if (s.scene === 'terms' || s.scene === 'sensitive') continue;
      const dist = hammingHex64(s.dhash, dhash);
      if (dist <= maxDist && dist < bestDist) {
        best = s;
        bestDist = dist;
      }
    }
    return best ? { ...best, dist: bestDist } : null;
  }

  /**
   * Compile/reinforce a verified action into Tier-0 skill cache, or invalidate on failure.
   */
  recordOutcome(gameId, { dhash, scene, action, from, to, point, durationMs, verified, stage, reason, now = new Date().toISOString() }) {
    const g = this.game(gameId);
    g.lastRunAt = now;
    g.lastScene = scene || g.lastScene;
    g.actionsSent++;
    if (verified) {
      g.actionsConfirmed++;
      g.consecutiveBlocks = 0;
      g.lastBlocker = null;
      if (action === 'drag') {
        g.mergesConfirmed++;
        if (g.grid) g.grid.verified = true;
        if (g.mergesConfirmed === 1) {
          this.addMilestone(gameId, 'first_merge', `First verified merge (${stage})`, now);
        }
        g.stage = g.mergesConfirmed >= 3 ? 'active_play' : 'tutorial';
      } else if (scene === 'terms') {
        g.termsAccepted++;
        this.addMilestone(gameId, 'terms_accepted', reason || 'Accepted terms', now);
      } else if (scene === 'title') {
        g.stage = 'tutorial';
        this.addMilestone(gameId, 'entered_game', reason || 'Passed title screen', now);
      } else if (g.stage === 'onboarding') {
        g.stage = 'tutorial';
      }

      // Only compile stable non-drag UI transitions (e.g. skip story / dismiss repeatable popup / play button)
      // Drags change board tiles, so board merges use Tier-1 Local Merge Scanner instead of fixed dHash drags!
      if (action === 'tap' && point && ['story', 'popup', 'title'].includes(scene)) {
        const existing = g.skills.find(s => s.action === action && hammingHex64(s.dhash, dhash) <= 3);
        if (existing) {
          existing.hits++;
          existing.lastHitAt = now;
          existing.point = point;
        } else {
          g.skills.push({
            dhash,
            scene,
            action,
            point,
            reason: reason || 'compiled_tap',
            hits: 1,
            fails: 0,
            lastHitAt: now,
          });
          if (g.skills.length > MAX_SKILLS_PER_GAME) g.skills.shift();
        }
      }
    } else {
      // Invalidate any matching compiled skill immediately
      for (const s of g.skills) {
        if (s.action === action && hammingHex64(s.dhash, dhash) <= 5) {
          s.fails++;
        }
      }
      g.skills = g.skills.filter(s => s.fails === 0);
      // Drop unverified speculative board grid if a drag failed on it so VLM re-measures freshly
      if (action === 'drag' && g.grid && !g.grid.verified) {
        g.grid = null;
      }
      g.failures.push({
        at: now,
        dhash,
        action,
        from: from || null,
        to: to || null,
        point: point || null,
        stage,
        reason: reason || '',
      });
      if (g.failures.length > MAX_FAILURES_PER_GAME) g.failures.shift();
    }
  }

  recordGrid(gameId, grid, now = new Date().toISOString()) {
    if (!grid) return;
    const newSpan = grid.x1 - grid.x0;
    // Reject narrowed/partial spotlight grid guesses; real portrait merge boards span >= 78% of screen width
    if (newSpan < 780) return;
    const g = this.game(gameId);
    const prevSpan = g.grid ? (g.grid.x1 - g.grid.x0) : 0;
    if (g.grid?.verified && prevSpan >= 800) return;
    g.grid = { ...grid, verified: Boolean(g.grid?.verified && newSpan >= 800), learnedAt: now };
  }

  recordEvent(gameId, evt, now = new Date().toISOString()) {
    if (!evt?.name) return;
    const g = this.game(gameId);
    const key = evt.name.toLowerCase();
    const existing = g.events.find(e => e.name.toLowerCase() === key);
    if (existing) {
      existing.lastSeenAt = now;
      existing.seenCount++;
      if (evt.countdown) existing.countdown = evt.countdown;
    } else {
      g.events.push({
        name: evt.name,
        kind: evt.kind || 'event',
        countdown: evt.countdown || null,
        firstSeenAt: now,
        lastSeenAt: now,
        seenCount: 1,
      });
      if (g.events.length > MAX_EVENTS_PER_GAME) g.events.shift();
      this.addMilestone(gameId, 'event_detected', `${evt.name}${evt.countdown ? ' (' + evt.countdown + ')' : ''}`, now);
    }
  }

  setInstalled(list, now = new Date().toISOString()) {
    if (!Array.isArray(list)) return;
    this.data.installed = list;
    this.data.installedAt = now;
  }

  getInstalled() {
    return { at: this.data.installedAt || null, apps: Array.isArray(this.data.installed) ? this.data.installed : [] };
  }

  lastGlobalRunAt() {
    let best = 0;
    for (const g of Object.values(this.data.games || {})) {
      const ts = Date.parse(g?.lastRunAt || 0) || 0;
      if (ts > best) best = ts;
    }
    return best;
  }

  touchRun(gameId, now = new Date().toISOString()) {
    const g = this.game(gameId);
    g.lastRunAt = now;
  }

  recordBlocker(gameId, code, reason = '', now = new Date().toISOString()) {
    const g = this.game(gameId);
    g.lastRunAt = now;
    g.consecutiveBlocks++;
    g.lastBlocker = { at: now, code, reason: String(reason || '').slice(0, 96) };
    if (g.consecutiveBlocks >= 3) g.stage = 'blocked';
  }

  addMilestone(gameId, kind, detail, now = new Date().toISOString()) {
    const g = this.game(gameId);
    g.milestones.push({ at: now, kind, detail: String(detail || '').slice(0, 96) });
    if (g.milestones.length > MAX_MILESTONES_PER_GAME) g.milestones.shift();
  }

  summary() {
    const out = {};
    for (const [id, g] of Object.entries(this.data.games)) {
      out[id] = {
        stage: g.stage,
        mergesConfirmed: g.mergesConfirmed,
        actionsSent: g.actionsSent,
        actionsConfirmed: g.actionsConfirmed,
        termsAccepted: g.termsAccepted,
        compiledSkills: g.skills.length,
        hasGrid: Boolean(g.grid),
        grid: g.grid,
        events: g.events.slice(-8),
        milestones: g.milestones.slice(-8),
        lastScene: g.lastScene,
        lastRunAt: g.lastRunAt,
        lastBlocker: g.lastBlocker,
      };
    }
    return out;
  }
}
