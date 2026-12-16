// Cross-game persistent Experience Store, Tier-0 Skill Compiler, and Event Tracker.
// Stored under observer/sky-memory.json (mode 0600, atomic rename).
import { constants, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { skyGameById } from './catalog.mjs';
import { hammingHex64 } from './pixels.mjs';

const DEFAULT_PATH = 'observer/sky-memory.json';
const MAX_SKILLS_PER_GAME = 32;
const MAX_FAILURES_PER_GAME = 24;
const MAX_EVENTS_PER_GAME = 32;
const MAX_MILESTONES_PER_GAME = 40;
const MAX_TIPS_PER_GAME = 8;
const MAX_GRAPH_EDGES_PER_GAME = 24;

function emptyGame(gameId) {
  const genre = skyGameById(gameId)?.genre || 'merge2';
  return {
    game: gameId,
    genre,
    stage: 'onboarding', // onboarding | tutorial | active_play | blocked
    mergesConfirmed: 0,
    coreConfirmed: 0,
    metaConfirmed: 0,
    actionsSent: 0,
    actionsConfirmed: 0,
    termsAccepted: 0,
    consecutiveBlocks: 0,
    lastRunAt: null,
    lastScene: null,
    lastBlocker: null,
    progress: null, // { level, metaGoal, resources, updatedAt }
    grid: null,
    skills: [],
    tips: [],
    uiGraph: [],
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
        if (!parsed.focus || typeof parsed.focus !== 'object') parsed.focus = null;
        // Auto-heal any previously stored narrowed or unverified parroted board grid
        // and hydrate v3 genre/meta/tips/uiGraph fields cleanly for backward compatibility
        for (const [id, g] of Object.entries(parsed.games)) {
          if (!g || typeof g !== 'object') continue;
          const genre = skyGameById(id)?.genre || g.genre || 'merge2';
          g.genre = genre;
          if (!Number.isFinite(g.coreConfirmed)) {
            g.coreConfirmed = genre === 'merge2' ? (g.mergesConfirmed || 0) : 0;
          }
          if (!Number.isFinite(g.metaConfirmed)) {
            g.metaConfirmed = Math.max(0, (g.actionsConfirmed || 0) - g.coreConfirmed);
          }
          if (!Array.isArray(g.tips)) g.tips = [];
          if (!Array.isArray(g.uiGraph)) g.uiGraph = [];
          if (!('progress' in g)) g.progress = null;
          if (g.grid && ((g.grid.x1 - g.grid.x0) < 780 || (!g.grid.verified && (g.coreConfirmed || 0) === 0))) {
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
   * Compile/reinforce a verified action into Tier-0 skill cache, genre-native progress counters,
   * Mobile-Agent-E self-evolving Tips, and AppAgent UI transition edges, or invalidate on failure.
   */
  /**
   * Return recent failed actions (last 20 min) for a game so consecutive focus bursts
   * never repeat the exact same failed drag/tap across process restarts!
   */
  recentFailures(gameId, maxAgeMs = 20 * 60_000, now = Date.now()) {
    const g = this.game(gameId);
    if (!Array.isArray(g.failures) || !g.failures.length) return [];
    return g.failures.filter(f => {
      const ts = Date.parse(f?.at || 0);
      return Number.isFinite(ts) && now - ts >= 0 && now - ts <= maxAgeMs;
    });
  }

  recordOutcome(gameId, { dhash, scene, action, from, to, point, durationMs, verified, stage, reason, prevScene = null, now = new Date().toISOString() }) {
    const g = this.game(gameId);
    const genre = g.genre || skyGameById(gameId)?.genre || 'merge2';
    const priorScene = prevScene || g.lastScene;
    g.lastRunAt = now;
    g.lastScene = scene || g.lastScene;
    g.actionsSent++;
    if (verified) {
      g.actionsConfirmed++;
      g.consecutiveBlocks = 0;
      g.lastBlocker = null;

      // Classify verified action cleanly into Core Gameplay vs Meta/Event/Onboarding by game genre
      const isCoreBoard =
        (genre === 'merge2' && action === 'drag') ||
        (genre === 'match3' && (scene === 'board' || scene === 'tutorial') && (action === 'drag' || /booster|bomb|rocket|propeller|ball/i.test(reason || ''))) ||
        (genre === 'board_dice' && (scene === 'board' || scene === 'tutorial') && action === 'tap' && /\b(go|roll|dice|multiplier)\b|掷骰|骰子/i.test(reason || ''));
      const isMetaPlay = ['meta', 'minigame', 'event'].includes(scene) ||
        /\b(build|landmark|renovat|castle|order|serve|heist|shutdown|album|sticker|wheel|claim|collect|reward|quest|task|upgrade|area|chest)\b|订单|装修|地标|拆家|抢劫|领奖|活动|任务|建造/i.test(reason || '');

      if (isCoreBoard) {
        g.coreConfirmed = (g.coreConfirmed || 0) + 1;
        if (genre === 'merge2' && action === 'drag') {
          g.mergesConfirmed++;
        }
        if (g.grid) g.grid.verified = true;
        if (g.coreConfirmed === 1) {
          const kind = genre === 'merge2' ? 'first_merge' : genre === 'match3' ? 'first_match3' : 'first_roll';
          this.addMilestone(gameId, kind, `First verified ${genre} core action (${stage})`, now);
        }
        g.stage = g.coreConfirmed >= 3 ? 'active_play' : 'tutorial';
      } else if (isMetaPlay) {
        g.metaConfirmed = (g.metaConfirmed || 0) + 1;
        if (g.stage === 'onboarding') g.stage = 'tutorial';
        else if ((g.coreConfirmed || 0) + g.metaConfirmed >= 4) g.stage = 'active_play';
      } else if (scene === 'terms') {
        g.termsAccepted++;
        this.addMilestone(gameId, 'terms_accepted', reason || 'Accepted terms', now);
      } else if (scene === 'title') {
        g.stage = 'tutorial';
        this.addMilestone(gameId, 'entered_game', reason || 'Passed title screen', now);
      } else if (g.stage === 'onboarding') {
        g.stage = 'tutorial';
      }

      // Record AppAgent-style UI state transition edge when scene advances
      if (priorScene && scene && priorScene !== scene) {
        this.recordUiEdge(gameId, { fromScene: priorScene, toScene: scene, action, point: point || from || null, now });
      }

      // Only compile stable non-drag UI transitions (e.g. skip story / dismiss repeatable popup / play button / GO roll)
      // Drags change board tiles, so Merge-2 / Match-3 use Tier-1 local CV scanners instead of fixed dHash drags!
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

  recordProgress(gameId, progress, now = new Date().toISOString()) {
    if (!progress || typeof progress !== 'object') return;
    const g = this.game(gameId);
    const prev = g.progress || {};
    const next = {
      level: progress.level || prev.level || null,
      metaGoal: progress.metaGoal || prev.metaGoal || null,
      resources: progress.resources || prev.resources || null,
      updatedAt: now,
    };
    if (next.level || next.metaGoal || next.resources) {
      if (progress.level && prev.level && progress.level !== prev.level) {
        this.addMilestone(gameId, 'level_up', `${prev.level} -> ${progress.level}`, now);
      }
      g.progress = next;
    }
  }

  /**
   * Mobile-Agent-E inspired self-evolving Tips store (max 8 reusable game heuristics per game).
   */
  recordTip(gameId, tipText, now = new Date().toISOString()) {
    const clean = typeof tipText === 'string' ? tipText.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    if (!clean || clean.length < 8) return;
    // Never store passive "wait..." tips — they self-poison future VLM decisions into infinite wait loops!
    if (/^(?:wait|do not tap|avoid tapping|title screens? usually|hold)\b/i.test(clean)) return;
    const g = this.game(gameId);
    if (!Array.isArray(g.tips)) g.tips = [];
    const norm = clean.toLowerCase();
    const existing = g.tips.find(t => t.text.toLowerCase() === norm || t.text.toLowerCase().includes(norm.slice(0, 28)));
    if (existing) {
      existing.hits = (existing.hits || 1) + 1;
      existing.lastUsedAt = now;
      return;
    }
    g.tips.push({ text: clean, hits: 1, learnedAt: now, lastUsedAt: now });
    if (g.tips.length > MAX_TIPS_PER_GAME) {
      g.tips.sort((a, b) => (b.hits || 1) - (a.hits || 1));
      g.tips.length = MAX_TIPS_PER_GAME;
    }
  }

  /**
   * AppAgent-style directed UI transition graph recording how scenes connect (e.g. meta -> board -> minigame).
   */
  recordUiEdge(gameId, { fromScene, toScene, action, point = null, now = new Date().toISOString() }) {
    if (!fromScene || !toScene || fromScene === toScene) return;
    const g = this.game(gameId);
    if (!Array.isArray(g.uiGraph)) g.uiGraph = [];
    const existing = g.uiGraph.find(e => e.from === fromScene && e.to === toScene && e.action === action);
    if (existing) {
      existing.count++;
      existing.lastAt = now;
      if (point) existing.lastPoint = point;
    } else {
      g.uiGraph.push({ from: fromScene, to: toScene, action, count: 1, lastPoint: point, lastAt: now });
      if (g.uiGraph.length > MAX_GRAPH_EDGES_PER_GAME) g.uiGraph.shift();
    }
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

  /**
   * 10-minute continuous focus slot lock: keeps consecutive bursts focused on ONE game
   * for the full slot window before cleanly rotating to the next game.
   */
  getFocus(now = Date.now()) {
    const f = this.data.focus;
    if (!f || !f.game || !f.untilAt) return null;
    const until = Date.parse(f.untilAt);
    if (!Number.isFinite(until) || now >= until) return null;
    return f;
  }

  setFocus(gameId, durationMs = 9 * 60_000, now = Date.now()) {
    const cur = this.getFocus(now);
    if (cur && cur.game === gameId) return cur;
    const f = {
      game: gameId,
      startedAt: new Date(now).toISOString(),
      untilAt: new Date(now + durationMs).toISOString(),
      bursts: 0,
      actionsSent: 0,
      actionsConfirmed: 0,
      vlmCalls: 0,
      costMicros: 0,
    };
    this.data.focus = f;
    return f;
  }

  recordFocusBurst(gameId, { actionsSent = 0, actionsConfirmed = 0, vlmCalls = 0, costMicros = 0 } = {}) {
    const f = this.data.focus;
    if (!f || f.game !== gameId) return;
    f.bursts = (f.bursts || 0) + 1;
    f.actionsSent = (f.actionsSent || 0) + actionsSent;
    f.actionsConfirmed = (f.actionsConfirmed || 0) + actionsConfirmed;
    f.vlmCalls = (f.vlmCalls || 0) + vlmCalls;
    f.costMicros = (f.costMicros || 0) + costMicros;
  }

  clearFocus() {
    this.data.focus = null;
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
        genre: g.genre || skyGameById(id)?.genre || 'merge2',
        stage: g.stage,
        mergesConfirmed: g.mergesConfirmed,
        coreConfirmed: g.coreConfirmed ?? g.mergesConfirmed ?? 0,
        metaConfirmed: g.metaConfirmed ?? 0,
        actionsSent: g.actionsSent,
        actionsConfirmed: g.actionsConfirmed,
        termsAccepted: g.termsAccepted,
        compiledSkills: g.skills.length,
        tipsCount: (g.tips || []).length,
        tips: (g.tips || []).slice(-4).map(t => t.text),
        uiTransitions: (g.uiGraph || []).length,
        progress: g.progress || null,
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
