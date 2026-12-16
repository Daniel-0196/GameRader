// RadarPilot Online Self-Learning UI & Tile Sprite Atlas.
// Whenever VLM verifies a safe repeatable tap (generator/spawner, ready customer order,
// Monopoly GO roll button, Royal Match Play/Tasks/Hammer, Shutdown/Heist target, Close X),
// extracts a compact 12x12 RGB fingerprint (432 bytes) so Rust SIMD matches it in <0.15ms
// on all future frames with 0 VLM calls & ¥0.00 cost!
import { constants, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { rustMatchAtlasBatch, rustMatchSpriteRoi } from './rust-bridge.mjs';

const DEFAULT_ATLAS_PATH = 'observer/sky-atlas.json';
const MAX_SPRITES_PER_GAME = 28;
const PRIORITY_ORDER = ['order', 'minigame', 'dice_roll', 'meta_btn', 'dismiss', 'generator'];

export function classifyAtlasKind({ scene, reason = '', genre = 'merge2' }) {
  const r = String(reason || '');
  if (scene === 'terms' || scene === 'sensitive') return null;
  if (/\b(serve|deliver|checkmark|complete\s*order)\b|交付|完成订单|绿勾/i.test(r)) return 'order';
  if (scene === 'minigame' || /\b(shutdown|heist|vault|target|crosshair|door)\b|拆家|抢劫|金库/i.test(r)) return 'minigame';
  if (genre === 'board_dice' && /\b(go|roll|dice)\b|掷骰|骰子/i.test(r)) return 'dice_roll';
  if (/\b(generator|spawner|produce|spawn|lightning|stall|basket)\b|生成器|发射器|产出/i.test(r)) return 'generator';
  if (scene === 'meta' || /\b(day\s*\d+|tasks?|hammer|renovat|build|landmark|level\s*\d+|play|collect|claim|reward|chest|organize|map)\b|装修|建造|领奖|任务|开始/i.test(r)) return 'meta_btn';
  if (scene === 'popup' || scene === 'story' || /\b(close|continue|skip|next|ok|tap\s*to\s*close)\b|继续|跳过|关闭/i.test(r)) return 'dismiss';
  return null;
}

export function extractSpritePatch12(frame, normPt, halfWnorm = 48, halfHnorm = 32) {
  if (!frame?.rgb || !Array.isArray(normPt)) return null;
  const { width, height, rgb } = frame;
  const cx = (normPt[0] / 1000) * width;
  const cy = (normPt[1] / 1000) * height;
  const hw = Math.max(8, (halfWnorm / 1000) * width);
  const hh = Math.max(8, (halfHnorm / 1000) * height);
  const S = 12;
  const out = Buffer.allocUnsafe(S * S * 3);
  let lumSum = 0, lumSum2 = 0, idx = 0;
  for (let sy = 0; sy < S; sy++) {
    const py = Math.min(height - 1, Math.max(0, Math.round(cy - hh + ((sy + 0.5) / S) * 2 * hh)));
    const row = py * width * 3;
    for (let sx = 0; sx < S; sx++) {
      const px = Math.min(width - 1, Math.max(0, Math.round(cx - hw + ((sx + 0.5) / S) * 2 * hw)));
      const p = row + px * 3;
      const r = rgb[p], g = rgb[p + 1], b = rgb[p + 2];
      out[idx++] = r; out[idx++] = g; out[idx++] = b;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      lumSum += l; lumSum2 += l * l;
    }
  }
  const n = S * S;
  const mean = lumSum / n;
  const std = Math.sqrt(Math.max(0, lumSum2 / n - mean * mean));
  // Reject flat/blank patches so we never memorize empty sky or black frames!
  if (std < 18) return null;
  return { bytes: out, halfWnorm, halfHnorm };
}

export class SkyAtlas {
  constructor(filePath = DEFAULT_ATLAS_PATH) {
    this.filePath = filePath;
    this.data = this._load();
    this._cache = new Map(); // spriteId -> Uint8Array(432)
  }

  _load() {
    try {
      const st = lstatSync(this.filePath, { throwIfNoEntry: false });
      if (st?.isFile() && st.size <= 512 * 1024) {
        const parsed = JSON.parse(readFileSync(this.filePath, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }));
        if (parsed?.schema === 'radarpilot-atlas/v1' && parsed.games) return parsed;
      }
    } catch { /* clean atlas */ }
    return { schema: 'radarpilot-atlas/v1', games: {} };
  }

  save() {
    const dir = dirname(this.filePath);
    if (dir && dir !== '.' && !lstatSync(dir, { throwIfNoEntry: false })) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, this.filePath);
  }

  _list(gameId) {
    if (!Array.isArray(this.data.games[gameId])) this.data.games[gameId] = [];
    return this.data.games[gameId];
  }

  _bytesOf(entry) {
    let b = this._cache.get(entry.id);
    if (!b && entry.rgbB64) {
      b = new Uint8Array(Buffer.from(entry.rgbB64, 'base64'));
      this._cache.set(entry.id, b);
    }
    return b || null;
  }

  /**
   * Learn a verified UI/generator/order/meta button fingerprint online after VLM confirms it works.
   */
  learn(gameId, frame, { point, scene, reason, genre = 'merge2', now = new Date().toISOString() }) {
    const kind = classifyAtlasKind({ scene, reason, genre });
    if (!kind || !point) return null;
    const halfW = kind === 'generator' ? 42 : 54;
    const halfH = kind === 'generator' ? 28 : 34;
    const patch = extractSpritePatch12(frame, point, halfW, halfH);
    if (!patch) return null;

    const list = this._list(gameId);
    // Deduplicate nearby same-kind sprites
    const existing = list.find(e => e.kind === kind && Math.hypot(e.point[0] - point[0], e.point[1] - point[1]) <= 65);
    if (existing) {
      existing.hits = (existing.hits || 1) + 1;
      existing.fails = 0;
      existing.point = [Math.round((existing.point[0] + point[0]) / 2), Math.round((existing.point[1] + point[1]) / 2)];
      existing.rgbB64 = patch.bytes.toString('base64');
      existing.lastHitAt = now;
      this._cache.set(existing.id, new Uint8Array(patch.bytes));
      return existing;
    }

    const entry = {
      id: `${kind}_${randomUUID().slice(0, 8)}`,
      kind,
      scene: scene || 'board',
      point: [Math.round(point[0]), Math.round(point[1])],
      halfWnorm: patch.halfWnorm,
      halfHnorm: patch.halfHnorm,
      rgbB64: patch.bytes.toString('base64'),
      reason: String(reason || kind).slice(0, 56),
      hits: 1,
      fails: 0,
      lastHitAt: now,
    };
    this._cache.set(entry.id, new Uint8Array(patch.bytes));
    list.push(entry);
    if (list.length > MAX_SPRITES_PER_GAME) {
      list.sort((a, b) => (b.hits || 1) - (a.hits || 1));
      list.length = MAX_SPRITES_PER_GAME;
    }
    return entry;
  }

  /**
   * Scan current frame against learned sprites using Rust SIMD (<0.5ms total) and return highest-priority hit.
   */
  match(gameId, frame, { allowedKinds = PRIORITY_ORDER, excludeIds = new Set() } = {}) {
    const list = this._list(gameId);
    if (!list.length) return null;
    for (const kind of allowedKinds) {
      const candidates = list.filter(e => e.kind === kind && e.fails === 0 && !excludeIds.has(e.id));
      if (!candidates.length) continue;
      const batch = [];
      for (const e of candidates) {
        const rgbBytes = this._bytesOf(e);
        if (!rgbBytes || rgbBytes.length !== 432) continue;
        batch.push({
          sprite: e,
          rgbBytes,
          minNcc: kind === 'generator' ? 0.93 : 0.92,
          maxMad: kind === 'generator' ? 18 : 20,
          searchRadiusRatio: kind === 'minigame' ? 0.22 : 0.08,
        });
      }
      if (!batch.length) continue;
      // Single batched Rust SIMD call against already-resident frame (0 repeated frame memcpy!)
      const batchHit = rustMatchAtlasBatch(frame, batch);
      if (batchHit !== undefined) {
        if (batchHit) return batchHit;
        continue;
      }
      // Fallback per-sprite if batch unavailable
      let best = null;
      for (const item of batch) {
        const hit = rustMatchSpriteRoi(frame, { ...item.sprite, rgbBytes: item.rgbBytes }, {
          minNcc: item.minNcc,
          maxMad: item.maxMad,
          searchRadiusRatio: item.searchRadiusRatio,
        });
        if (hit && (!best || hit.ncc > best.ncc)) {
          best = { ...hit, sprite: item.sprite };
        }
      }
      if (best) return best;
    }
    return null;
  }

  reinforce(gameId, spriteId, now = new Date().toISOString()) {
    const e = this._list(gameId).find(s => s.id === spriteId);
    if (e) {
      e.hits = (e.hits || 1) + 1;
      e.lastHitAt = now;
    }
  }

  penalize(gameId, spriteId) {
    const list = this._list(gameId);
    const idx = list.findIndex(s => s.id === spriteId);
    if (idx >= 0) {
      list[idx].fails = (list[idx].fails || 0) + 1;
      if (list[idx].fails >= 2) {
        this._cache.delete(list[idx].id);
        list.splice(idx, 1);
      }
    }
  }

  count(gameId) {
    return this._list(gameId).length;
  }
}
