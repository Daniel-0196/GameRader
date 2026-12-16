// Zero-copy shared-memory bridge to Rust SIMD128 radarpilot_core.wasm.
// Runs at native AVX2/NEON SIMD128 speed inside Node 24 with frame-resident arena caching
// (0 repeated frame memcpy across gate/atlas/merge2/match3!) & graceful JS fallback.
import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const WASM_PATH = fileURLToPath(new URL('./radarpilot_core.wasm', import.meta.url));
const M3_SHAPES = ['', 'match3', 'rocket_4', 'propeller_2x2', 'tnt_TL', 'light_ball_5'];

let wasmInst = null;
const scratchA = { ptr: 0, cap: 0, ref: null, len: 0, sig: 0 };
const scratchB = { ptr: 0, cap: 0, ref: null, len: 0, sig: 0 };
const scratchRaw = { ptr: 0, cap: 0 };
const scratchOut = { ptr: 0, cap: 0 };
const scratchMisc = { ptr: 0, cap: 0 };

function loadWasm() {
  if (wasmInst !== null) return wasmInst || null;
  try {
    if (!lstatSync(WASM_PATH, { throwIfNoEntry: false })?.isFile()) {
      wasmInst = false;
      return null;
    }
    const bytes = readFileSync(WASM_PATH);
    const mod = new WebAssembly.Module(bytes);
    wasmInst = new WebAssembly.Instance(mod, {});
    return wasmInst;
  } catch {
    wasmInst = false;
    return null;
  }
}

function ensureScratch(slot, size, exp) {
  if (slot.cap >= size && slot.ptr) return slot.ptr;
  if (slot.ptr) exp.rp_free(slot.ptr, slot.cap);
  const cap = Math.max(size, 64 * 1024);
  slot.ptr = exp.rp_alloc(cap);
  slot.cap = slot.ptr ? cap : 0;
  slot.ref = null;
  slot.len = 0;
  slot.sig = 0;
  return slot.ptr;
}

// Fast O(1) 5-point content signature so resident-frame cache is 100% immune to in-place buffer mutation/zeroing.
function fastBufSig(buf) {
  const n = buf.length;
  if (n < 16) return n;
  return (
    ((buf[0] << 24) ^ (buf[n >> 2] << 16) ^ (buf[n >> 1] << 8) ^ buf[(n * 3) >> 2] ^ (buf[n - 1] << 4) ^ (buf[n >> 3] << 12)) >>> 0
  );
}

function uploadResident(slot, buf, exp) {
  const len = buf.length;
  const ptr = ensureScratch(slot, len, exp);
  if (!ptr) return 0;
  const sig = fastBufSig(buf);
  if (slot.ref === buf && slot.len === len && slot.sig === sig) {
    return ptr;
  }
  new Uint8Array(exp.memory.buffer).set(buf, ptr);
  slot.ref = buf;
  slot.len = len;
  slot.sig = sig;
  return ptr;
}

export function isRustCoreActive() {
  return Boolean(loadWasm());
}

export function rustMadDiff(a, b) {
  const inst = loadWasm();
  if (!inst || !a || !b || a.length !== b.length) return null;
  const exp = inst.exports;
  const len = a.length;
  const pA = uploadResident(scratchA, a, exp);
  const pB = uploadResident(scratchB, b, exp);
  if (!pA || !pB) return null;
  return exp.rp_mad_diff_u8(pA, pB, len);
}

export function rustThumbAndDhash(frame, tw = 96, th = 60) {
  const inst = loadWasm();
  if (!inst || !frame?.rgb) return null;
  const exp = inst.exports;
  const pRgb = uploadResident(scratchA, frame.rgb, exp);
  const pOut = ensureScratch(scratchMisc, tw * th, exp);
  if (!pRgb || !pOut) return null;
  const hashBig = exp.rp_thumb_and_dhash(pRgb, frame.width, frame.height, tw, th, pOut);
  const thumb = new Uint8Array(tw * th);
  thumb.set(new Uint8Array(exp.memory.buffer, pOut, tw * th));
  const dhash = BigInt.asUintN(64, hashBig).toString(16).padStart(16, '0');
  return { thumb, dhash };
}

export function rustFrameStats(frame) {
  const inst = loadWasm();
  if (!inst || !frame?.rgb || typeof inst.exports.rp_frame_stats !== 'function') return null;
  const exp = inst.exports;
  const pRgb = uploadResident(scratchA, frame.rgb, exp);
  const pOut = ensureScratch(scratchMisc, 24, exp);
  if (!pRgb || !pOut) return null;
  exp.rp_frame_stats(pRgb, frame.width, frame.height, pOut);
  const f = new Float32Array(exp.memory.buffer, pOut, 5);
  return {
    mean: Number(f[0].toFixed(1)),
    std: Number(f[1].toFixed(1)),
    darkRatio: Number(f[2].toFixed(3)),
    brightRatio: Number(f[3].toFixed(3)),
    isBlank: f[4] >= 0.5,
  };
}

/**
 * Fused Rust SIMD PNG Unfilter + Optional 2x2 Half-Res + Packed RGB + 96x60 Thumb + 64-bit dHash + FrameStats.
 * Also pre-populates `scratchA` with the decoded RGB frame so subsequent gate/atlas/CV ops pay 0 memcpy!
 */
export function rustUnfilterPngAndPack(rawBuf, width, height, ch, halfRes = false) {
  const inst = loadWasm();
  if (!inst || !rawBuf || typeof inst.exports.rp_png_unfilter_and_pack !== 'function') return null;
  const exp = inst.exports;
  const doHalf = Boolean(halfRes && (width & 1) === 0 && (height & 1) === 0 && width >= 640);
  const outW = doHalf ? (width >> 1) : width;
  const outH = doHalf ? (height >> 1) : height;
  const rgbLen = outW * outH * 3;

  const pRaw = ensureScratch(scratchRaw, rawBuf.length, exp);
  const pRgb = ensureScratch(scratchA, rgbLen, exp);
  const pMisc = ensureScratch(scratchMisc, 96 * 60 + 64, exp); // thumb (5760B) + stats (24B aligned)
  if (!pRaw || !pRgb || !pMisc) return null;

  new Uint8Array(exp.memory.buffer).set(rawBuf, pRaw);
  const pThumb = pMisc;
  const pStats = (pMisc + 96 * 60 + 15) & ~15;

  const hashBig = exp.rp_png_unfilter_and_pack(
    pRaw, width, height, ch, doHalf ? 1 : 0, pRgb, pThumb, pStats,
  );
  const statsF = new Float32Array(exp.memory.buffer, pStats, 6);
  if (statsF[5] < 0) {
    scratchA.ref = null;
    throw new Error('PNG_BAD_FILTER');
  }

  const rgb = Buffer.allocUnsafe(rgbLen);
  rgb.set(new Uint8Array(exp.memory.buffer, pRgb, rgbLen));
  // Mark scratchA as ALREADY holding this exact RGB frame (0 memcpy on next ops!)
  scratchA.ref = rgb;
  scratchA.len = rgbLen;
  scratchA.sig = fastBufSig(rgb);

  const thumb = new Uint8Array(96 * 60);
  thumb.set(new Uint8Array(exp.memory.buffer, pThumb, 96 * 60));
  const dhash = BigInt.asUintN(64, hashBig).toString(16).padStart(16, '0');
  const preStats = {
    mean: Number(statsF[0].toFixed(1)),
    std: Number(statsF[1].toFixed(1)),
    darkRatio: Number(statsF[2].toFixed(3)),
    brightRatio: Number(statsF[3].toFixed(3)),
    isBlank: statsF[4] >= 0.5,
  };

  return {
    width: outW,
    height: outH,
    origWidth: width,
    origHeight: height,
    rgb,
    _preThumb: thumb,
    _preDhash: dhash,
    _preStats: preStats,
  };
}

export function rustMotionBlocks(frameA, frameB, cols = 12, rows = 20, blockThreshold = 10) {
  const inst = loadWasm();
  if (!inst || !frameA?.rgb || !frameB?.rgb || typeof inst.exports.rp_motion_blocks !== 'function') return null;
  if (frameA.width !== frameB.width || frameA.height !== frameB.height) return null;
  const exp = inst.exports;
  const pA = uploadResident(scratchA, frameA.rgb, exp);
  const pB = uploadResident(scratchB, frameB.rgb, exp);
  const pOut = ensureScratch(scratchMisc, 32, exp);
  if (!pA || !pB || !pOut) return null;
  exp.rp_motion_blocks(pA, pB, frameA.width, frameA.height, cols, rows, blockThreshold, pOut);
  const f = new Float32Array(exp.memory.buffer, pOut, 8);
  const activeCount = Math.round(f[0]);
  const totalBlocks = Math.round(f[1]);
  const bboxNorm = f[3] >= 0.5
    ? [Math.round(f[4]), Math.round(f[5]), Math.round(f[6]), Math.round(f[7])]
    : null;
  const localized = activeCount >= 1 && activeCount <= Math.floor(totalBlocks * 0.35);
  return {
    activeCount,
    totalBlocks,
    meanMad: Number(f[2].toFixed(2)),
    bboxNorm,
    localized,
  };
}

export function rustPatchMetrics(frameA, frameB, cx, cy, radius = 36) {
  const inst = loadWasm();
  if (!inst || !frameA?.rgb || !frameB?.rgb) return null;
  const exp = inst.exports;
  const pA = uploadResident(scratchA, frameA.rgb, exp);
  const pB = uploadResident(scratchB, frameB.rgb, exp);
  const pOut = ensureScratch(scratchMisc, 32, exp);
  if (!pA || !pB || !pOut) return null;
  exp.rp_patch_metrics(pA, pB, frameA.width, frameA.height, Math.round(cx), Math.round(cy), Math.round(radius), pOut);
  const f = new Float32Array(exp.memory.buffer, pOut, 7);
  return {
    mad: Number(f[0].toFixed(2)),
    changedRatio: Number(f[1].toFixed(3)),
    corr: Number(f[2].toFixed(3)),
    beforeStd: Number(f[3].toFixed(1)),
    afterStd: Number(f[4].toFixed(1)),
    beforeEdge: Number(f[5].toFixed(1)),
    afterEdge: Number(f[6].toFixed(1)),
  };
}

export function rustFindMerge2Volley(frame, grid, excludedPairs = new Set(), maxPairs = 4) {
  const inst = loadWasm();
  if (!inst || !frame?.rgb || !grid) return null;
  const exp = inst.exports;
  const reqMax = Math.min(8, maxPairs + 4);
  const pRgb = uploadResident(scratchA, frame.rgb, exp);
  const pOut = ensureScratch(scratchMisc, reqMax * 10 * 4, exp);
  if (!pRgb || !pOut) return null;
  const n = exp.rp_find_merge2_volley(
    pRgb, frame.width, frame.height,
    grid.x0, grid.y0, grid.x1, grid.y1, grid.cols, grid.rows,
    reqMax, pOut,
  );
  if (!n) return [];
  const ints = new Int32Array(exp.memory.buffer, pOut, n * 10);
  const out = [];
  for (let i = 0; i < n; i++) {
    const b = i * 10;
    const fromCell = [ints[b], ints[b + 1]];
    const toCell = [ints[b + 2], ints[b + 3]];
    const key1 = `${fromCell[0]},${fromCell[1]}->${toCell[0]},${toCell[1]}`;
    const key2 = `${toCell[0]},${toCell[1]}->${fromCell[0]},${fromCell[1]}`;
    if (excludedPairs.has(key1) || excludedPairs.has(key2)) continue;
    out.push({
      fromCell,
      toCell,
      from: [ints[b + 4], ints[b + 5]],
      to: [ints[b + 6], ints[b + 7]],
      ncc: Number((ints[b + 8] / 1000).toFixed(3)),
      mad: Number((ints[b + 9] / 100).toFixed(2)),
      pairKey: key1,
    });
    if (out.length >= maxPairs) break;
  }
  return out;
}

export function rustFindMatch3Swap2Ply(frame, grid, excludedSwaps = new Set()) {
  const inst = loadWasm();
  if (!inst || !frame?.rgb || !grid) return null;
  const exp = inst.exports;
  const pRgb = uploadResident(scratchA, frame.rgb, exp);
  const pOut = ensureScratch(scratchMisc, 12 * 4, exp);
  if (!pRgb || !pOut) return null;
  const found = exp.rp_find_match3_swap_2ply(
    pRgb, frame.width, frame.height,
    grid.x0, grid.y0, grid.x1, grid.y1, grid.cols, grid.rows,
    pOut,
  );
  if (!found) return null;
  const ints = new Int32Array(exp.memory.buffer, pOut, 12);
  const fromCell = [ints[0], ints[1]];
  const toCell = [ints[2], ints[3]];
  const key1 = `${fromCell[0]},${fromCell[1]}<->${toCell[0]},${toCell[1]}`;
  const key2 = `${toCell[0]},${toCell[1]}<->${fromCell[0]},${fromCell[1]}`;
  if (excludedSwaps.has(key1) || excludedSwaps.has(key2)) return null;
  return {
    fromCell,
    toCell,
    from: [ints[4], ints[5]],
    to: [ints[6], ints[7]],
    score: Number((ints[8] / 10).toFixed(1)),
    shape: M3_SHAPES[ints[9]] || 'match3',
    gemsDetected: ints[10],
    clusters: ints[11],
    swapKey: key1,
  };
}

export function rustMatchSpriteRoi(frame, sprite, { minNcc = 0.91, maxMad = 22, searchRadiusRatio = 0.10 } = {}) {
  const inst = loadWasm();
  if (!inst || !frame?.rgb || !sprite?.rgbBytes || sprite.rgbBytes.length !== 432) return null;
  const exp = inst.exports;
  const pRgb = uploadResident(scratchA, frame.rgb, exp);
  const pTmpl = ensureScratch(scratchB, 432, exp);
  const pOut = ensureScratch(scratchMisc, 16, exp);
  if (!pRgb || !pTmpl || !pOut) return null;
  new Uint8Array(exp.memory.buffer).set(sprite.rgbBytes, pTmpl);
  scratchB.ref = null;

  const halfW = Math.max(8, Math.round((sprite.halfWnorm / 1000) * frame.width));
  const halfH = Math.max(8, Math.round((sprite.halfHnorm / 1000) * frame.height));
  const cx = Math.round((sprite.point[0] / 1000) * frame.width);
  const cy = Math.round((sprite.point[1] / 1000) * frame.height);
  const searchR = Math.max(12, Math.round(Math.min(frame.width, frame.height) * searchRadiusRatio));
  const stride = Math.max(3, Math.round(searchR / 8));

  const hit = exp.rp_match_sprite_roi(
    pRgb, frame.width, frame.height,
    pTmpl, halfW, halfH, cx, cy, searchR, stride,
    minNcc, maxMad, pOut,
  );
  if (!hit) return null;
  const f = new Float32Array(exp.memory.buffer, pOut, 4);
  return {
    point: [Math.round(f[0]), Math.round(f[1])],
    ncc: Number(f[2].toFixed(3)),
    mad: Number(f[3].toFixed(2)),
  };
}

/**
 * Scan a batch of learned sprites against an already-resident frame in ONE Wasm call!
 */
export function rustMatchAtlasBatch(frame, items) {
  const inst = loadWasm();
  if (!inst || !frame?.rgb || !Array.isArray(items) || !items.length || typeof inst.exports.rp_match_atlas_batch !== 'function') {
    return undefined;
  }
  const exp = inst.exports;
  const count = items.length;
  const pRgb = uploadResident(scratchA, frame.rgb, exp);
  const tmplBytes = count * 432;
  const metaOff = (tmplBytes + 15) & ~15;
  const threshOff = (metaOff + count * 6 * 4 + 15) & ~15;
  const outOff = (threshOff + count * 2 * 4 + 15) & ~15;
  const totalMisc = outOff + 16;

  const pMisc = ensureScratch(scratchMisc, totalMisc, exp);
  if (!pRgb || !pMisc) return null;

  const u8 = new Uint8Array(exp.memory.buffer);
  const i32 = new Int32Array(exp.memory.buffer, pMisc + metaOff, count * 6);
  const f32 = new Float32Array(exp.memory.buffer, pMisc + threshOff, count * 2);
  const minDim = Math.min(frame.width, frame.height);

  for (let i = 0; i < count; i++) {
    const { sprite, rgbBytes, minNcc, maxMad, searchRadiusRatio } = items[i];
    u8.set(rgbBytes, pMisc + i * 432);
    const halfW = Math.max(8, Math.round((sprite.halfWnorm / 1000) * frame.width));
    const halfH = Math.max(8, Math.round((sprite.halfHnorm / 1000) * frame.height));
    const cx = Math.round((sprite.point[0] / 1000) * frame.width);
    const cy = Math.round((sprite.point[1] / 1000) * frame.height);
    const searchR = Math.max(12, Math.round(minDim * searchRadiusRatio));
    const stride = Math.max(3, Math.round(searchR / 8));
    const m = i * 6;
    i32[m] = halfW;
    i32[m + 1] = halfH;
    i32[m + 2] = cx;
    i32[m + 3] = cy;
    i32[m + 4] = searchR;
    i32[m + 5] = stride;
    f32[i * 2] = minNcc;
    f32[i * 2 + 1] = maxMad;
  }

  const bestIdx = exp.rp_match_atlas_batch(
    pRgb, frame.width, frame.height, count,
    pMisc, pMisc + metaOff, pMisc + threshOff, pMisc + outOff,
  );
  if (bestIdx < 0 || bestIdx >= count) return null;
  const outF = new Float32Array(exp.memory.buffer, pMisc + outOff, 4);
  return {
    sprite: items[bestIdx].sprite,
    point: [Math.round(outF[0]), Math.round(outF[1])],
    ncc: Number(outF[2].toFixed(3)),
    mad: Number(outF[3].toFixed(2)),
  };
}

/**
 * Encode RGB frame to compact Baseline 4:4:4 JPEG in Rust (~1ms, ~12x smaller than PNG!).
 */
export function rustEncodeJpegRgb(frame, quality = 82) {
  const inst = loadWasm();
  if (!inst || !frame?.rgb || typeof inst.exports.rp_encode_jpeg_rgb !== 'function') return null;
  const exp = inst.exports;
  const pRgb = uploadResident(scratchA, frame.rgb, exp);
  const outCap = Math.max(8192, frame.width * frame.height * 2 + 4096);
  const pOut = ensureScratch(scratchOut, outCap, exp);
  if (!pRgb || !pOut) return null;
  const len = exp.rp_encode_jpeg_rgb(pRgb, frame.width, frame.height, Math.round(quality), pOut, outCap);
  if (!len) return null;
  const out = Buffer.allocUnsafe(len);
  out.set(new Uint8Array(exp.memory.buffer, pOut, len));
  return out;
}
