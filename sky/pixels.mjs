// Pure-Node zero-dependency image & lightweight CV engine for SkyEngine.
// Supports arbitrary resolutions (portrait/landscape), raw Android screencap & PNG.
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import {
  rustEncodeJpegRgb,
  rustFindMerge2Volley,
  rustFrameStats,
  rustMadDiff,
  rustMotionBlocks,
  rustPatchMetrics,
  rustThumbAndDhash,
  rustUnfilterPngAndPack,
} from './rust-bridge.mjs';

const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Parse raw `adb exec-out screencap` output into { width, height, rgb }.
 * Handles both Android <=8 (12-byte header) and Android >=9 (16-byte header).
 * Always converts to packed RGB (3 bytes/px) to cut RAM by 25% vs RGBA.
 */
export function parseRawScreencap(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) throw new Error('RAW_TOO_SMALL');
  const width = buf.readUInt32LE(0);
  const height = buf.readUInt32LE(4);
  const format = buf.readUInt32LE(8);
  // PIXEL_FORMAT_RGBA_8888 = 1, PIXEL_FORMAT_RGBX_8888 = 2, PIXEL_FORMAT_RGB_888 = 3
  if (width < 64 || height < 64 || width > 4096 || height > 4096 || width * height > 8_000_000) {
    throw new Error('RAW_BAD_DIMS');
  }
  const bpp = format === 3 ? 3 : format === 1 || format === 2 ? 4 : 0;
  if (!bpp) throw new Error('RAW_UNSUPPORTED_FORMAT_' + format);
  const payload = width * height * bpp;
  const headerLen = buf.length - payload;
  if (headerLen !== 12 && headerLen !== 16) throw new Error('RAW_BAD_LENGTH');
  const rgb = Buffer.allocUnsafe(width * height * 3);
  if (bpp === 3) {
    buf.copy(rgb, 0, headerLen, headerLen + payload);
  } else {
    for (let src = headerLen, dst = 0, end = headerLen + payload; src < end; src += 4, dst += 3) {
      rgb[dst] = buf[src];
      rgb[dst + 1] = buf[src + 1];
      rgb[dst + 2] = buf[src + 2];
    }
  }
  return { width, height, rgb };
}

/**
 * Decode any standard 8-bit RGB/RGBA PNG into { width, height, origWidth, origHeight, rgb }.
 * When `halfRes: true` and dimensions are even and >= 640, downscales 2x immediately
 * and wipes the full-resolution buffer to cut peak RAM by 4x on 1 GiB Linux servers.
 */
export function decodePng(png, { halfRes = false } = {}) {
  if (!Buffer.isBuffer(png) || png.length < 33 || !png.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('PNG_BAD_SIG');
  }
  let width = 0, height = 0, colorType = 0;
  const idat = [];
  let sawEnd = false;
  for (let at = 8, n = 0; at + 12 <= png.length && n++ < 4096;) {
    const len = png.readUInt32BE(at);
    const end = at + 8 + len;
    if (end + 4 > png.length) throw new Error('PNG_TRUNCATED');
    if (crc32(png.subarray(at + 4, end)) !== png.readUInt32BE(end)) throw new Error('PNG_BAD_CRC');
    const type = png.toString('latin1', at + 4, at + 8);
    if (at === 8) {
      if (type !== 'IHDR' || len !== 13) throw new Error('PNG_BAD_IHDR');
      width = png.readUInt32BE(16);
      height = png.readUInt32BE(20);
      const bitDepth = png[24];
      colorType = png[25];
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || png[26] !== 0 || png[27] !== 0 || png[28] !== 0) {
        throw new Error('PNG_UNSUPPORTED_FMT');
      }
      if (width < 1 || height < 1 || width > 4096 || height > 4096 || width * height > 8_000_000) {
        throw new Error('PNG_BAD_DIMS');
      }
    } else if (type === 'IDAT') {
      if (len > 0) idat.push(png.subarray(at + 8, end));
    } else if (type === 'IEND') {
      if (len !== 0 || end + 4 !== png.length) throw new Error('PNG_BAD_IEND');
      sawEnd = true;
      break;
    }
    at = end + 4;
  }
  if (!sawEnd || !idat.length) throw new Error('PNG_INCOMPLETE');
  const ch = colorType === 6 ? 4 : 3;
  const stride = 1 + width * ch;
  const compressed = idat.length === 1 ? idat[0] : Buffer.concat(idat);
  const raw = inflateSync(compressed, { maxOutputLength: stride * height });
  if (raw.length !== stride * height) throw new Error('PNG_RAW_SIZE');
  // Fast fused Rust SIMD128 path: unfilter + optional halfRes + RGB pack + thumb + dHash + frameStats!
  const rustDec = (() => {
    try {
      return rustUnfilterPngAndPack(raw, width, height, ch, halfRes);
    } catch (err) {
      raw.fill(0);
      throw err;
    }
  })();
  if (rustDec) {
    raw.fill(0);
    return rustDec;
  }
  for (let i = 0; i < raw.length; i += stride) {
    const f = raw[i];
    if (f > 4) throw new Error('PNG_BAD_FILTER');
    for (let j = i + 1; j < i + stride; j++) {
      const a = j > i + ch ? raw[j - ch] : 0;
      const b = i ? raw[j - stride] : 0;
      const c = i && j > i + ch ? raw[j - ch - stride] : 0;
      const delta = f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? paeth(a, b, c) : 0;
      raw[j] = (raw[j] + delta) & 255;
    }
  }
  if (halfRes && (width & 1) === 0 && (height & 1) === 0 && width >= 640) {
    const hw = width >> 1;
    const hh = height >> 1;
    const out = Buffer.allocUnsafe(hw * hh * 3);
    try {
      let dst = 0;
      for (let y = 0; y < height; y += 2) {
        const r0 = y * stride + 1;
        const r1 = r0 + stride;
        for (let x = 0; x < width; x += 2) {
          const i00 = r0 + x * ch;
          const i01 = i00 + ch;
          const i10 = r1 + x * ch;
          const i11 = i10 + ch;
          out[dst++] = (raw[i00] + raw[i01] + raw[i10] + raw[i11] + 2) >> 2;
          out[dst++] = (raw[i00 + 1] + raw[i01 + 1] + raw[i10 + 1] + raw[i11 + 1] + 2) >> 2;
          out[dst++] = (raw[i00 + 2] + raw[i01 + 2] + raw[i10 + 2] + raw[i11 + 2] + 2) >> 2;
        }
      }
      return { width: hw, height: hh, origWidth: width, origHeight: height, rgb: out };
    } finally {
      raw.fill(0);
    }
  }
  // Compact RGB directly in-place inside `raw` to avoid allocating a second 2.76 MiB buffer!
  let dst = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride + 1;
    if (ch === 3) {
      raw.copyWithin(dst, rowStart, rowStart + width * 3);
      dst += width * 3;
    } else {
      for (let x = 0, src = rowStart; x < width; x++, src += 4, dst += 3) {
        raw[dst] = raw[src];
        raw[dst + 1] = raw[src + 1];
        raw[dst + 2] = raw[src + 2];
      }
    }
  }
  // Zero trailing unused bytes in-place and return a zero-copy view
  raw.fill(0, dst);
  return { width, height, origWidth: width, origHeight: height, rgb: raw.subarray(0, dst) };
}

/**
 * Downscale RGB frame by integer factor (fast box filter) or arbitrary target size (bilinear-ish box).
 */
export function downscaleRgb(frame, targetW, targetH) {
  const { width, height, rgb } = frame;
  if (targetW === width && targetH === height) {
    return { width, height, rgb: Buffer.from(rgb) };
  }
  const out = Buffer.allocUnsafe(targetW * targetH * 3);
  // Fast exact 2x box filter path (720x1280 -> 360x640)
  if (targetW * 2 === width && targetH * 2 === height) {
    const rowBytes = width * 3;
    let dst = 0;
    for (let y = 0; y < height; y += 2) {
      const r0 = y * rowBytes;
      const r1 = r0 + rowBytes;
      for (let x = 0; x < rowBytes; x += 6) {
        const i00 = r0 + x, i01 = i00 + 3, i10 = r1 + x, i11 = i10 + 3;
        out[dst++] = (rgb[i00] + rgb[i01] + rgb[i10] + rgb[i11] + 2) >> 2;
        out[dst++] = (rgb[i00 + 1] + rgb[i01 + 1] + rgb[i10 + 1] + rgb[i11 + 1] + 2) >> 2;
        out[dst++] = (rgb[i00 + 2] + rgb[i01 + 2] + rgb[i10 + 2] + rgb[i11 + 2] + 2) >> 2;
      }
    }
    return { width: targetW, height: targetH, rgb: out };
  }
  const sx = width / targetW;
  const sy = height / targetH;
  let dst = 0;
  for (let ty = 0; ty < targetH; ty++) {
    const y0 = Math.floor(ty * sy);
    const y1 = Math.min(height, Math.max(y0 + 1, Math.floor((ty + 1) * sy)));
    for (let tx = 0; tx < targetW; tx++) {
      const x0 = Math.floor(tx * sx);
      const x1 = Math.min(width, Math.max(x0 + 1, Math.floor((tx + 1) * sx)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * width + x0) * 3;
        for (let x = x0; x < x1; x++, p += 3) {
          r += rgb[p]; g += rgb[p + 1]; b += rgb[p + 2]; n++;
        }
      }
      out[dst++] = Math.round(r / n);
      out[dst++] = Math.round(g / n);
      out[dst++] = Math.round(b / n);
    }
  }
  return { width: targetW, height: targetH, rgb: out };
}

function pngChunk(type, data) {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'latin1');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/**
 * Pure-Node canonical RGB PNG encoder using Sub filter + fast zlib deflate.
 */
export function encodePngRgb({ width, height, rgb }, level = 3) {
  const stride = 1 + width * 3;
  const scan = Buffer.allocUnsafe(height * stride);
  try {
    for (let y = 0; y < height; y++) {
      const dstRow = y * stride;
      const srcRow = y * width * 3;
      scan[dstRow] = 1; // Sub filter
      scan[dstRow + 1] = rgb[srcRow];
      scan[dstRow + 2] = rgb[srcRow + 1];
      scan[dstRow + 3] = rgb[srcRow + 2];
      for (let i = 3, end = width * 3; i < end; i++) {
        scan[dstRow + 1 + i] = (rgb[srcRow + i] - rgb[srcRow + i - 3]) & 255;
      }
    }
    const idat = deflateSync(scan, { level });
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    return Buffer.concat([
      PNG_SIG,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', idat),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  } finally {
    scan.fill(0);
  }
}

/**
 * Rust-accelerated Baseline 4:4:4 JPEG encoder (~12x smaller than PNG, ~1ms encode).
 * Returns null if Rust core is unavailable (caller can fall back to encodePngRgb).
 */
export function encodeJpegRgb(frame, quality = 82) {
  return rustEncodeJpegRgb(frame, quality);
}

/**
 * Compute 96x60 grayscale ChangeGate thumbnail directly from RGB frame (~0.3ms, 0ms if precomputed).
 */
export function thumbnailGray(frame, tw = 96, th = 60) {
  if (tw === 96 && th === 60 && frame?._preThumb) return frame._preThumb;
  const { width, height, rgb } = frame;
  const out = new Uint8Array(tw * th);
  const sx = width / tw;
  const sy = height / th;
  let k = 0;
  for (let y = 0; y < th; y++) {
    const py = Math.min(height - 1, Math.floor((y + 0.5) * sy));
    const rowOff = py * width * 3;
    for (let x = 0; x < tw; x++) {
      const px = Math.min(width - 1, Math.floor((x + 0.5) * sx));
      const p = rowOff + px * 3;
      // Fast Rec.601 luma integer approximation
      out[k++] = (77 * rgb[p] + 150 * rgb[p + 1] + 29 * rgb[p + 2]) >> 8;
    }
  }
  return out;
}

/**
 * Mean absolute difference (0..255) between two thumbnails.
 */
export function madDiff(a, b) {
  if (!a || !b || a.length !== b.length) return 255;
  if (a.length >= 256) {
    const r = rustMadDiff(a, b);
    if (r !== null) return r;
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d < 0 ? -d : d;
  }
  return sum / a.length;
}

/**
 * 64-bit structural difference hash (9x8 grayscale grid -> 16-char hex).
 */
export function dHash64(frame) {
  if (frame?._preDhash) return frame._preDhash;
  const r = rustThumbAndDhash(frame, 9, 8);
  if (r?.dhash) return r.dhash;
  const g = thumbnailGray(frame, 9, 8);
  let hi = 0, lo = 0;
  for (let y = 0; y < 8; y++) {
    const row = y * 9;
    for (let x = 0; x < 8; x++) {
      const bit = g[row + x] > g[row + x + 1] ? 1 : 0;
      const idx = y * 8 + x;
      if (idx < 32) hi = (hi << 1) | bit;
      else lo = (lo << 1) | bit;
    }
  }
  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
}

export function hammingHex64(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== 16 || b.length !== 16) return 64;
  let dist = 0;
  for (let part = 0; part < 2; part++) {
    let v = (parseInt(a.slice(part * 8, part * 8 + 8), 16) ^ parseInt(b.slice(part * 8, part * 8 + 8), 16)) >>> 0;
    while (v) { v &= v - 1; dist++; }
  }
  return dist;
}

/**
 * Coarse block-level motion detection between two frames (default 12x20 grid).
 * Returns active blocks, overall motion score, and normalized [0..999] motion bbox.
 */
export function motionBlocks(frameA, frameB, cols = 12, rows = 20, blockThreshold = 10) {
  const { width, height, rgb: a } = frameA;
  const { rgb: b } = frameB;
  if (width !== frameB.width || height !== frameB.height) {
    return { activeCount: cols * rows, totalBlocks: cols * rows, meanMad: 255, bboxNorm: [0, 0, 999, 999], localized: false };
  }
  const fast = rustMotionBlocks(frameA, frameB, cols, rows, blockThreshold);
  if (fast) return fast;
  const bw = width / cols;
  const bh = height / rows;
  let activeCount = 0;
  let totalMad = 0;
  let minC = cols, maxC = -1, minR = rows, maxR = -1;
  const stepX = Math.max(2, Math.floor(bw / 8));
  const stepY = Math.max(2, Math.floor(bh / 8));

  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor(r * bh);
    const y1 = Math.min(height, Math.floor((r + 1) * bh));
    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor(c * bw);
      const x1 = Math.min(width, Math.floor((c + 1) * bw));
      let sum = 0, n = 0;
      for (let y = y0; y < y1; y += stepY) {
        const rowOff = y * width * 3;
        for (let x = x0; x < x1; x += stepX) {
          const p = rowOff + x * 3;
          sum += Math.abs(a[p] - b[p]) + Math.abs(a[p + 1] - b[p + 1]) + Math.abs(a[p + 2] - b[p + 2]);
          n += 3;
        }
      }
      const mad = n ? sum / n : 0;
      totalMad += mad;
      if (mad >= blockThreshold) {
        activeCount++;
        if (c < minC) minC = c;
        if (c > maxC) maxC = c;
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
      }
    }
  }
  const totalBlocks = cols * rows;
  const meanMad = totalMad / totalBlocks;
  const bboxNorm = activeCount > 0 ? [
    Math.round((minC / cols) * 999),
    Math.round((minR / rows) * 999),
    Math.round(((maxC + 1) / cols) * 999),
    Math.round(((maxR + 1) / rows) * 999),
  ] : null;
  // Localized animation (e.g. tutorial finger or glowing cell): 1..35% of screen moving
  const localized = activeCount >= 1 && activeCount <= Math.floor(totalBlocks * 0.35);
  return {
    activeCount,
    totalBlocks,
    meanMad: Number(meanMad.toFixed(2)),
    bboxNorm,
    localized,
  };
}

/**
 * Inspect frame brightness & detail (focusing on interior 10%..90% to ignore status/nav bars)
 * to detect blank/white/black/frozen Unity/Cocos splash screens.
 */
export function frameStats(frame) {
  if (frame?._preStats) return frame._preStats;
  const fast = rustFrameStats(frame);
  if (fast) return fast;
  const thumb = thumbnailGray(frame, 48, 30);
  let sum = 0, sum2 = 0, dark = 0, bright = 0, n = 0;
  for (let y = 3; y < 27; y++) {
    for (let x = 4; x < 44; x++) {
      const v = thumb[y * 48 + x];
      sum += v;
      sum2 += v * v;
      if (v <= 16) dark++;
      if (v >= 238) bright++;
      n++;
    }
  }
  const mean = sum / n;
  const std = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
  const darkRatio = dark / n;
  const brightRatio = bright / n;
  const isBlank = std < 12 && (darkRatio > 0.85 || brightRatio > 0.85);
  return {
    mean: Number(mean.toFixed(1)),
    std: Number(std.toFixed(1)),
    darkRatio: Number(darkRatio.toFixed(3)),
    brightRatio: Number(brightRatio.toFixed(3)),
    isBlank,
  };
}

/**
 * Compare a square patch centered at (cx, cy) between before and after frames.
 * Used to verify whether a drag/tap genuinely cleared or upgraded a tile/control.
 */
export function patchMetrics(frameBefore, frameAfter, cx, cy, radius = 36) {
  const r = rustPatchMetrics(frameBefore, frameAfter, cx, cy, radius);
  if (r) return r;
  const { width, height, rgb: a } = frameBefore;
  const { rgb: b } = frameAfter;
  const x0 = Math.max(0, Math.round(cx - radius));
  const y0 = Math.max(0, Math.round(cy - radius));
  const x1 = Math.min(width - 1, Math.round(cx + radius));
  const y1 = Math.min(height - 1, Math.round(cy + radius));
  const step = 2;

  let n = 0, diffSum = 0, changed = 0;
  let sumA = 0, sumB = 0, sumA2 = 0, sumB2 = 0, sumAB = 0;
  let edgeA = 0, edgeB = 0, edgeN = 0;

  for (let y = y0; y <= y1; y += step) {
    const row = y * width * 3;
    for (let x = x0; x <= x1; x += step) {
      const p = row + x * 3;
      const dr = Math.abs(a[p] - b[p]);
      const dg = Math.abs(a[p + 1] - b[p + 1]);
      const db = Math.abs(a[p + 2] - b[p + 2]);
      const maxD = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
      diffSum += (dr + dg + db) / 3;
      if (maxD > 20) changed++;
      const la = (77 * a[p] + 150 * a[p + 1] + 29 * a[p + 2]) >> 8;
      const lb = (77 * b[p] + 150 * b[p + 1] + 29 * b[p + 2]) >> 8;
      sumA += la; sumB += lb;
      sumA2 += la * la; sumB2 += lb * lb;
      sumAB += la * lb;
      n++;
      if (x + step <= x1 && y + step <= y1) {
        const pr = p + step * 3;
        const pd = p + step * width * 3;
        const laR = (77 * a[pr] + 150 * a[pr + 1] + 29 * a[pr + 2]) >> 8;
        const laD = (77 * a[pd] + 150 * a[pd + 1] + 29 * a[pd + 2]) >> 8;
        const lbR = (77 * b[pr] + 150 * b[pr + 1] + 29 * b[pr + 2]) >> 8;
        const lbD = (77 * b[pd] + 150 * b[pd + 1] + 29 * b[pd + 2]) >> 8;
        edgeA += Math.abs(la - laR) + Math.abs(la - laD);
        edgeB += Math.abs(lb - lbR) + Math.abs(lb - lbD);
        edgeN++;
      }
    }
  }
  if (!n) return { mad: 0, changedRatio: 0, corr: 1, beforeStd: 0, afterStd: 0, beforeEdge: 0, afterEdge: 0 };
  const meanA = sumA / n, meanB = sumB / n;
  const varA = Math.max(0, sumA2 / n - meanA * meanA);
  const varB = Math.max(0, sumB2 / n - meanB * meanB);
  const denom = Math.sqrt(varA * varB);
  const cov = sumAB / n - meanA * meanB;
  const corr = denom > 1e-3 ? Math.max(-1, Math.min(1, cov / denom)) : (Math.abs(meanA - meanB) < 5 ? 1 : 0);
  return {
    mad: Number((diffSum / n).toFixed(2)),
    changedRatio: Number((changed / n).toFixed(3)),
    corr: Number(corr.toFixed(3)),
    beforeStd: Number(Math.sqrt(varA).toFixed(1)),
    afterStd: Number(Math.sqrt(varB).toFixed(1)),
    beforeEdge: Number((edgeN ? edgeA / edgeN : 0).toFixed(1)),
    afterEdge: Number((edgeN ? edgeB / edgeN : 0).toFixed(1)),
  };
}

/**
 * Generic cross-game Tier-1 Disjoint Merge-Pair Volley Finder.
 * Scans all vivid occupied cells in ~2ms (0 VLM calls) and returns up to `maxPairs`
 * vertex-disjoint high-confidence matching pairs so SkyEngine can fire an entire merge volley in ~1.5s!
 */
export function findAllLocalMergePairs(frame, grid, excludedPairs = new Set(), maxPairs = 4) {
  if (!grid || !Number.isInteger(grid.cols) || !Number.isInteger(grid.rows)) return [];
  if (grid.cols < 4 || grid.cols > 10 || grid.rows < 4 || grid.rows > 12) return [];
  const rustPairs = rustFindMerge2Volley(frame, grid, excludedPairs, maxPairs);
  if (rustPairs !== null) return rustPairs;
  const { width, height, rgb } = frame;
  const gx0 = (grid.x0 / 1000) * width;
  const gy0 = (grid.y0 / 1000) * height;
  const gx1 = (grid.x1 / 1000) * width;
  const gy1 = (grid.y1 / 1000) * height;
  const cellW = (gx1 - gx0) / grid.cols;
  const cellH = (gy1 - gy0) / grid.rows;
  if (cellW < 22 || cellH < 22 || cellW > 200 || cellH > 200) return [];

  const S = 12; // 12x12 inner patch per cell
  const cells = [];
  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const cx = gx0 + (c + 0.5) * cellW;
      const cy = gy0 + (r + 0.5) * cellH;
      const rx = cellW * 0.30;
      const ry = cellH * 0.30;
      const vec = new Float32Array(S * S * 3);
      let lumSum = 0, lumSum2 = 0, satSum = 0, hiSat = 0, idx = 0;
      for (let sy = 0; sy < S; sy++) {
        const py = Math.min(height - 1, Math.max(0, Math.round(cy - ry + ((sy + 0.5) / S) * 2 * ry)));
        const rowOff = py * width * 3;
        for (let sx = 0; sx < S; sx++) {
          const px = Math.min(width - 1, Math.max(0, Math.round(cx - rx + ((sx + 0.5) / S) * 2 * rx)));
          const p = rowOff + px * 3;
          const R = rgb[p], G = rgb[p + 1], B = rgb[p + 2];
          vec[idx++] = R; vec[idx++] = G; vec[idx++] = B;
          const l = 0.299 * R + 0.587 * G + 0.114 * B;
          lumSum += l; lumSum2 += l * l;
          const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
          const sat = mx > 0 ? (mx - mn) / mx : 0;
          satSum += sat;
          if (sat >= 0.42 && (mx - mn) >= 55) hiSat++;
        }
      }
      const n = S * S;
      const meanL = lumSum / n;
      const stdL = Math.sqrt(Math.max(0, lumSum2 / n - meanL * meanL));
      const meanSat = satSum / n;
      const hiSatRatio = hiSat / n;
      // Vivid occupied mergeable item: rejects muted pastel fog plates, cardboard crates, and empty tiles!
      const occupied = meanL >= 75 && stdL >= 18 && meanSat >= 0.28 && hiSatRatio >= 0.18;
      if (occupied) {
        let vMean = 0;
        for (let i = 0; i < vec.length; i++) vMean += vec[i];
        vMean /= vec.length;
        let norm2 = 0;
        const centered = new Float32Array(vec.length);
        for (let i = 0; i < vec.length; i++) {
          const d = vec[i] - vMean;
          centered[i] = d;
          norm2 += d * d;
        }
        const norm = Math.sqrt(norm2) || 1;
        cells.push({
          r, c,
          nx: Math.round((cx / width) * 1000),
          ny: Math.round((cy / height) * 1000),
          vec, centered, norm, meanL, stdL, meanSat, hiSatRatio,
        });
      }
    }
  }

  const candidates = [];
  for (let i = 0; i < cells.length; i++) {
    for (let j = i + 1; j < cells.length; j++) {
      const a = cells[i], b = cells[j];
      const key1 = `${a.r},${a.c}->${b.r},${b.c}`;
      const key2 = `${b.r},${b.c}->${a.r},${a.c}`;
      if (excludedPairs.has(key1) || excludedPairs.has(key2)) continue;
      let dot = 0, madSum = 0;
      for (let k = 0; k < a.vec.length; k++) {
        dot += a.centered[k] * b.centered[k];
        madSum += Math.abs(a.vec[k] - b.vec[k]);
      }
      const ncc = dot / (a.norm * b.norm);
      const mad = madSum / a.vec.length;
      if (ncc >= 0.90 && mad <= 22) {
        const manhattan = Math.abs(a.r - b.r) + Math.abs(a.c - b.c);
        const vividBonus = Math.min(a.hiSatRatio, b.hiSatRatio) * 0.15 + Math.min(a.stdL, b.stdL) * 0.0012;
        const score = ncc - mad * 0.003 + vividBonus - (manhattan === 1 ? 0 : 0.01);
        const aBright = a.meanL + a.meanSat * 45;
        const bBright = b.meanL + b.meanSat * 45;
        const src = aBright >= bBright ? a : b;
        const dst = aBright >= bBright ? b : a;
        // Require the drag SOURCE to be genuinely bright & unlocked (rejects two cloth/cobweb-sealed tiles!)
        if (src.meanL < 115 || src.hiSatRatio < 0.26) continue;
        candidates.push({
          score: Number(score.toFixed(4)),
          ncc: Number(ncc.toFixed(3)),
          mad: Number(mad.toFixed(2)),
          fromCell: [src.r, src.c],
          toCell: [dst.r, dst.c],
          from: [src.nx, src.ny],
          to: [dst.nx, dst.ny],
          pairKey: key1,
          _a: `${src.r},${src.c}`,
          _b: `${dst.r},${dst.c}`,
        });
      }
    }
  }
  candidates.sort((x, y) => y.score - x.score);
  const picked = [];
  const used = new Set();
  for (const cand of candidates) {
    if (used.has(cand._a) || used.has(cand._b)) continue;
    used.add(cand._a);
    used.add(cand._b);
    const { _a, _b, ...clean } = cand;
    picked.push(clean);
    if (picked.length >= maxPairs) break;
  }
  return picked;
}

/**
 * Generic cross-game Tier-1 Local Merge-Pair Finder (single best pair).
 */
export function findLocalMergePair(frame, grid, excludedPairs = new Set()) {
  return findAllLocalMergePairs(frame, grid, excludedPairs, 1)[0] || null;
}

// Crisp 3x5 bitmap font for digits 0..9 used in universal non-occluding VLM coordinate rulers & SoM tags.
const DIGIT_3X5 = {
  0: ['111', '101', '101', '101', '111'],
  1: ['010', '110', '010', '010', '111'],
  2: ['111', '001', '111', '100', '111'],
  3: ['111', '001', '111', '001', '111'],
  4: ['101', '101', '111', '001', '001'],
  5: ['111', '100', '111', '001', '111'],
  6: ['111', '100', '111', '101', '111'],
  7: ['111', '001', '010', '010', '010'],
  8: ['111', '101', '111', '101', '111'],
  9: ['111', '101', '111', '001', '111'],
};

const LETTER_3X5 = {
  A: ['010', '101', '111', '101', '101'],
  B: ['110', '101', '110', '101', '110'],
  C: ['011', '100', '100', '100', '011'],
  D: ['110', '101', '101', '101', '110'],
  E: ['111', '100', '110', '100', '111'],
  F: ['111', '100', '110', '100', '100'],
  G: ['011', '100', '101', '101', '011'],
  H: ['101', '101', '111', '101', '101'],
  J: ['001', '001', '001', '101', '010'],
  K: ['101', '101', '110', '101', '101'],
  L: ['100', '100', '100', '100', '111'],
  M: ['101', '111', '111', '101', '101'],
  N: ['110', '101', '101', '101', '101'],
  P: ['110', '101', '110', '100', '100'],
};
const TAG_LETTERS = Object.keys(LETTER_3X5);

function drawBoldLabel(frame, x0, y0, text, bgRgb, fgRgb, scale = 2) {
  const { width, height, rgb } = frame;
  const chars = String(text).split('');
  const charW = 3 * scale;
  const charH = 5 * scale;
  const gap = scale;
  const padX = 3;
  const padY = 3;
  const pillW = chars.length * charW + Math.max(0, chars.length - 1) * gap + padX * 2;
  const pillH = charH + padY * 2;
  const px0 = Math.max(0, Math.min(width - pillW, Math.round(x0)));
  const py0 = Math.max(0, Math.min(height - pillH, Math.round(y0)));
  for (let dy = 0; dy < pillH; dy++) {
    for (let dx = 0; dx < pillW; dx++) {
      const p = ((py0 + dy) * width + (px0 + dx)) * 3;
      const border = dy === 0 || dy === pillH - 1 || dx === 0 || dx === pillW - 1;
      if (border) {
        rgb[p] = fgRgb[0]; rgb[p + 1] = fgRgb[1]; rgb[p + 2] = fgRgb[2];
      } else {
        rgb[p] = Math.round(rgb[p] * 0.1 + bgRgb[0] * 0.9);
        rgb[p + 1] = Math.round(rgb[p + 1] * 0.1 + bgRgb[1] * 0.9);
        rgb[p + 2] = Math.round(rgb[p + 2] * 0.1 + bgRgb[2] * 0.9);
      }
    }
  }
  chars.forEach((ch, ci) => {
    const glyph = LETTER_3X5[ch] || DIGIT_3X5[Number(ch)];
    if (!glyph) return;
    const ox = px0 + padX + ci * (charW + gap);
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 3; gx++) {
        if (glyph[gy][gx] === '1') {
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              const p = ((py0 + padY + gy * scale + sy) * width + (ox + gx * scale + sx)) * 3;
              rgb[p] = fgRgb[0]; rgb[p + 1] = fgRgb[1]; rgb[p + 2] = fgRgb[2];
            }
          }
        }
      }
    }
  });
}

function drawTinyNumber(frame, x0, y0, num, bgRgb, fgRgb) {
  const { width, height, rgb } = frame;
  const digits = String(num).split('').map(Number);
  const pillW = digits.length * 6 + 3;
  const pillH = 9;
  const px0 = Math.max(0, Math.min(width - pillW, Math.round(x0)));
  const py0 = Math.max(0, Math.min(height - pillH, Math.round(y0)));
  for (let dy = 0; dy < pillH; dy++) {
    for (let dx = 0; dx < pillW; dx++) {
      const p = ((py0 + dy) * width + (px0 + dx)) * 3;
      rgb[p] = Math.round(rgb[p] * 0.15 + bgRgb[0] * 0.85);
      rgb[p + 1] = Math.round(rgb[p + 1] * 0.15 + bgRgb[1] * 0.85);
      rgb[p + 2] = Math.round(rgb[p + 2] * 0.15 + bgRgb[2] * 0.85);
    }
  }
  digits.forEach((d, di) => {
    const glyph = DIGIT_3X5[d];
    if (!glyph) return;
    const ox = px0 + 2 + di * 6;
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 3; gx++) {
        if (glyph[gy][gx] === '1') {
          const p = ((py0 + 2 + gy) * width + (ox + gx)) * 3;
          rgb[p] = fgRgb[0]; rgb[p + 1] = fgRgb[1]; rgb[p + 2] = fgRgb[2];
        }
      }
    }
  });
}

/**
 * Cross-game Set-of-Mark (SoM) bright-cell detector for any learned merge grid.
 * Finds bright occupied cells (skipping dimmed/empty tiles) and returns exact [0..999] centers.
 */
export function detectBrightGridCells(frame, grid, maxMarks = 28) {
  if (!grid || !Number.isInteger(grid.cols) || !Number.isInteger(grid.rows)) return [];
  const { width, height, rgb } = frame;
  const gx0 = (grid.x0 / 1000) * width;
  const gy0 = (grid.y0 / 1000) * height;
  const gx1 = (grid.x1 / 1000) * width;
  const gy1 = (grid.y1 / 1000) * height;
  const cellW = (gx1 - gx0) / grid.cols;
  const cellH = (gy1 - gy0) / grid.rows;
  if (cellW < 20 || cellH < 20) return [];

  const found = [];
  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const cx = gx0 + (c + 0.5) * cellW;
      const cy = gy0 + (r + 0.5) * cellH;
      const rx = cellW * 0.34, ry = cellH * 0.34;
      let lumSum = 0, lumSum2 = 0, satSum = 0, whiteCount = 0, n = 0;
      const step = 3;
      for (let y = Math.max(0, Math.round(cy - ry)); y <= Math.min(height - 1, Math.round(cy + ry)); y += step) {
        const row = y * width * 3;
        for (let x = Math.max(0, Math.round(cx - rx)); x <= Math.min(width - 1, Math.round(cx + rx)); x += step) {
          const p = row + x * 3;
          const R = rgb[p], G = rgb[p + 1], B = rgb[p + 2];
          const l = 0.299 * R + 0.587 * G + 0.114 * B;
          lumSum += l; lumSum2 += l * l;
          const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
          satSum += mx > 0 ? (mx - mn) / mx : 0;
          if (R > 235 && G > 235 && B > 235) whiteCount++;
          n++;
        }
      }
      if (!n) continue;
      const meanL = lumSum / n;
      const stdL = Math.sqrt(Math.max(0, lumSum2 / n - meanL * meanL));
      const meanSat = satSum / n;
      const whiteRatio = whiteCount / n;
      // Bright or desaturated occupied cell (includes greyed-out locked merge targets inside spotlights;
      // excludes dark dimmed background, flat empty tiles, and white speech-bubble overlays)
      // Speech-bubble text cells have extreme luminance contrast (stdL >= 75) on white background — exclude them!
      if (meanL >= 72 && stdL >= 15 && stdL < 74 && meanSat >= 0.07 && whiteRatio < 0.35) {
        found.push({
          r, c,
          cx: Math.round(cx),
          cy: Math.round(cy),
          cellW,
          cellH,
          nx: Math.round((cx / width) * 1000),
          ny: Math.round((cy / height) * 1000),
          score: meanL + stdL * 1.5,
        });
      }
    }
  }
  if (!found.length || found.length > maxMarks) return [];
  return found.map((cell, idx) => ({ id: idx + 1, ...cell }));
}

export function drawCellMarks(frame, marks) {
  for (const m of marks) {
    drawTinyNumber(frame, m.cx - m.cellW * 0.44, m.cy - m.cellH * 0.44, m.id, [0, 75, 110], [110, 255, 255]);
  }
  return frame;
}

/**
 * Draw a universal, non-occluding 1..9 (100..900) coordinate ruler on all 4 edges
 * plus subtle semi-transparent intersection crosshairs inside the frame.
 * Mutates a cloned VLM buffer only — never touches raw game frames or saved screenshots.
 */
export function drawRulerOverlay(frame) {
  const { width, height, rgb } = frame;
  const stats = frameStats(frame);
  const setPx = (x, y, r, g, b, alpha = 1) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const p = (y * width + x) * 3;
    if (alpha >= 1) {
      rgb[p] = r; rgb[p + 1] = g; rgb[p + 2] = b;
    } else {
      const inv = 1 - alpha;
      rgb[p] = Math.round(rgb[p] * inv + r * alpha);
      rgb[p + 1] = Math.round(rgb[p + 1] * inv + g * alpha);
      rgb[p + 2] = Math.round(rgb[p + 2] * inv + b * alpha);
    }
  };
  const drawDigitBadge = (cx, cy, digit) => {
    const glyph = DIGIT_3X5[digit];
    if (!glyph) return;
    const x0 = Math.max(0, Math.min(width - 9, Math.round(cx - 4)));
    const y0 = Math.max(0, Math.min(height - 11, Math.round(cy - 5)));
    // Dark high-contrast pill behind digit
    for (let dy = 0; dy < 11; dy++) {
      for (let dx = 0; dx < 9; dx++) {
        setPx(x0 + dx, y0 + dy, 10, 14, 22, 0.78);
      }
    }
    // Bright yellow-white 2x-ish sharp digit (or 1px crisp scaled 2x? 3x5 -> 5x7 or 1x with bold)
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 3; gx++) {
        if (glyph[gy][gx] === '1') {
          setPx(x0 + 2 + gx * 2, y0 + 2 + gy * 1, 255, 240, 90, 1);
          setPx(x0 + 1 + gx * 2, y0 + 2 + gy * 1, 255, 240, 90, 1);
        }
      }
    }
  };

  // Faint dotted grid lines only on non-blank content frames (never fool VLM on blank white/black screens!)
  if (!stats.isBlank && stats.std >= 14) {
    for (let i = 1; i <= 9; i++) {
      const gx = Math.round((i * 100 / 1000) * width);
      const gy = Math.round((i * 100 / 1000) * height);
      for (let y = 12; y < height - 12; y += 6) setPx(gx, y, 255, 245, 130, 0.28);
      for (let x = 12; x < width - 12; x += 6) setPx(x, gy, 255, 245, 130, 0.28);
    }
    for (let ix = 1; ix <= 9; ix++) {
      const gx = Math.round((ix * 100 / 1000) * width);
      for (let iy = 1; iy <= 9; iy++) {
        const gy = Math.round((iy * 100 / 1000) * height);
        for (let d = -2; d <= 2; d++) {
          setPx(gx + d, gy, 255, 240, 90, 0.55);
          setPx(gx, gy + d, 255, 240, 90, 0.55);
        }
      }
    }
  }

  // Edge coordinate badges: 1=100, 2=200, ..., 9=900
  for (let i = 1; i <= 9; i++) {
    const gx = Math.round((i * 100 / 1000) * width);
    const gy = Math.round((i * 100 / 1000) * height);
    drawDigitBadge(gx, 6, i);
    drawDigitBadge(gx, height - 6, i);
    drawDigitBadge(5, gy, i);
    drawDigitBadge(width - 5, gy, i);
  }
  return frame;
}

/**
 * Find the active bright spotlight or localized motion bounding box in [0..999] normalized coords,
 * and render a clean 2x-magnified high-detail crop (with exact full-screen coordinate ticks on edges)
 * so VLM sees tiny icons at 4x pixel area with ZERO clutter on the sprites!
 */
export function findActiveRegionNorm(frame, motion = null) {
  // 1. Adaptive bimodal spotlight detector on 48x80 thumbnail (0.2ms, lighting-agnostic).
  const W = 48, H = 80;
  const thumb = thumbnailGray(frame, W, H);
  const vals = [];
  for (let y = 8; y < 72; y++) {
    for (let x = 2; x < 46; x++) vals.push(thumb[y * W + x]);
  }
  vals.sort((a, b) => a - b);
  const p50 = vals[Math.floor(vals.length * 0.50)];
  const p85 = vals[Math.floor(vals.length * 0.85)];
  const p90 = vals[Math.floor(vals.length * 0.90)];
  const p95 = vals[Math.floor(vals.length * 0.95)];

  // Dual-mode spotlight detector:
  // (a) Dark-masked tutorial spotlight: median is dark (<85) while top 10% is bright (+55)
  // (b) Bright-halo / semi-dimmed spotlight (e.g. Foodstars): top 5% glows sharply (+70 over median) while p85 stays flat (<=45)
  const isDarkSpot = p50 < 85 && p90 - p50 >= 55;
  const isBrightHalo = !isDarkSpot && p95 - p50 >= 70 && p85 - p50 <= 45;
  if (isDarkSpot || isBrightHalo) {
    // Identify bright white dialog banner rows (>=40% near-white pixels) so speech bubbles don't merge into the spotlight
    const bannerRow = new Uint8Array(H);
    for (let y = 0; y < H; y++) {
      let wc = 0;
      for (let x = 0; x < W; x++) if (thumb[y * W + x] >= 220) wc++;
      if (wc >= W * 0.36) {
        for (let dy = -2; dy <= 2; dy++) if (y + dy >= 0 && y + dy < H) bannerRow[y + dy] = 1;
      }
    }
    const thresh = isDarkSpot ? Math.max(100, p50 + 50) : Math.min(225, p50 + 55);
    const mask = new Uint8Array(W * H);
    const yMin = isBrightHalo ? 14 : 4;
    const yMax = isBrightHalo ? 68 : 76;
    for (let y = yMin; y < yMax; y++) {
      if (bannerRow[y]) continue;
      for (let x = 2; x < 46; x++) {
        if (thumb[y * W + x] >= thresh) mask[y * W + x] = 1;
      }
    }
    // Find largest connected bright component (cleanly separates spotlight circle from character avatar!)
    const visited = new Uint8Array(W * H);
    let best = null;
    const qx = new Int16Array(W * H), qy = new Int16Array(W * H);
    for (let y = yMin; y < yMax; y++) {
      for (let x = 2; x < 46; x++) {
        const idx = y * W + x;
        if (!mask[idx] || visited[idx]) continue;
        let head = 0, tail = 0;
        qx[tail] = x; qy[tail] = y; tail++;
        visited[idx] = 1;
        let minX = x, maxX = x, minY = y, maxY = y;
        while (head < tail) {
          const cx = qx[head], cy = qy[head]; head++;
          if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const nx = cx + dx, ny = cy + dy;
            if (nx < 2 || nx >= 46 || ny < yMin || ny >= yMax) continue;
            const ni = ny * W + nx;
            if (mask[ni] && !visited[ni]) {
              visited[ni] = 1;
              qx[tail] = nx; qy[tail] = ny; tail++;
            }
          }
        }
        if (!best || tail > best.area) {
          best = { area: tail, minX, maxX, minY, maxY };
        }
      }
    }
    if (best && best.area >= 20 && best.area <= W * H * 0.42) {
      const pad = isBrightHalo ? 4 : 2;
      const x0 = Math.max(0, Math.round(((best.minX - pad) / W) * 1000));
      const y0 = Math.max(0, Math.round(((best.minY - pad) / H) * 1000));
      const x1 = Math.min(999, Math.round(((best.maxX + pad + 1) / W) * 1000));
      const y1 = Math.min(999, Math.round(((best.maxY + pad + 1) / H) * 1000));
      if (x1 - x0 >= 140 && y1 - y0 >= 100 && x1 - x0 <= 820 && y1 - y0 <= 620) {
        return { kind: 'spotlight', bbox: [x0, y0, x1, y1], bgMedian: p50 };
      }
    }
  }
  // 2. Fallback to localized motion region expanded generously for context
  //    Ignore ambient sky/HUD animations in the top 26% (e.g. falling snow, banner sparkles)
  //    so they never hijack Image 2 zoom crops away from the playable board!
  if (motion?.localized && Array.isArray(motion.bboxNorm)) {
    const [mx0, my0, mx1, my1] = motion.bboxNorm;
    if ((my0 + my1) / 2 >= 260) {
      const x0 = Math.max(0, mx0 - 180);
      const y0 = Math.max(0, my0 - 140);
      const x1 = Math.min(999, mx1 + 180);
      const y1 = Math.min(999, my1 + 140);
      if (x1 - x0 <= 850 && y1 - y0 <= 680) {
        return { kind: 'motion', bbox: [x0, y0, x1, y1] };
      }
    }
  }
  return null;
}

/**
 * On bright open merge boards (no tutorial spotlight), locate the compact bounding box
 * of active vivid/mergeable item tiles inside a VERIFIED grid (excluding muted fog plates)
 * so VLM receives a crisp 2x zoomed view with bold A..P corner badges on the playable cluster!
 */
export function findBoardClusterNorm(frame, verifiedGrid) {
  if (!verifiedGrid?.verified || !Number.isInteger(verifiedGrid.cols) || !Number.isInteger(verifiedGrid.rows)) return null;
  const { width, height, rgb } = frame;
  const gx0 = (verifiedGrid.x0 / 1000) * width;
  const gy0 = (verifiedGrid.y0 / 1000) * height;
  const gx1 = (verifiedGrid.x1 / 1000) * width;
  const gy1 = (verifiedGrid.y1 / 1000) * height;
  const cellW = (gx1 - gx0) / verifiedGrid.cols;
  const cellH = (gy1 - gy0) / verifiedGrid.rows;
  if (cellW < 20 || cellH < 20) return null;

  const active = [];
  for (let r = 0; r < verifiedGrid.rows; r++) {
    for (let c = 0; c < verifiedGrid.cols; c++) {
      const cx = gx0 + (c + 0.5) * cellW;
      const cy = gy0 + (r + 0.5) * cellH;
      const rx = cellW * 0.28, ry = cellH * 0.28;
      let lumSum = 0, lumSum2 = 0, satSum = 0, hiSat = 0, n = 0;
      for (let y = Math.max(0, Math.round(cy - ry)); y <= Math.min(height - 1, Math.round(cy + ry)); y += 3) {
        const row = y * width * 3;
        for (let x = Math.max(0, Math.round(cx - rx)); x <= Math.min(width - 1, Math.round(cx + rx)); x += 3) {
          const p = row + x * 3;
          const R = rgb[p], G = rgb[p + 1], B = rgb[p + 2];
          const l = 0.299 * R + 0.587 * G + 0.114 * B;
          lumSum += l; lumSum2 += l * l;
          const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
          const sat = mx > 0 ? (mx - mn) / mx : 0;
          satSum += sat;
          if (sat >= 0.42 && (mx - mn) >= 55) hiSat++;
          n++;
        }
      }
      if (!n) continue;
      const meanL = lumSum / n;
      const stdL = Math.sqrt(Math.max(0, lumSum2 / n - meanL * meanL));
      const meanSat = satSum / n;
      const hiSatRatio = hiSat / n;
      // Vivid playable items (including semi-covered grey items!) vs muted fog plates (hiSat<=0.09)
      if (meanL >= 75 && stdL >= 18 && meanSat >= 0.28 && hiSatRatio >= 0.18) {
        active.push({ r, c, nx: (cx / width) * 1000, ny: (cy / height) * 1000 });
      }
    }
  }
  if (active.length < 2 || active.length > 22) return null;
  const cwNorm = (verifiedGrid.x1 - verifiedGrid.x0) / verifiedGrid.cols;
  const chNorm = (verifiedGrid.y1 - verifiedGrid.y0) / verifiedGrid.rows;
  const minX = Math.min(...active.map(a => a.nx)) - cwNorm * 0.75;
  const maxX = Math.max(...active.map(a => a.nx)) + cwNorm * 0.75;
  const minY = Math.min(...active.map(a => a.ny)) - chNorm * 0.75;
  const maxY = Math.max(...active.map(a => a.ny)) + chNorm * 0.75;
  const x0 = Math.max(0, Math.round(minX));
  const y0 = Math.max(0, Math.round(minY));
  const x1 = Math.min(999, Math.round(maxX));
  const y1 = Math.min(999, Math.round(maxY));
  if (x1 - x0 < 200 || y1 - y0 < 160 || x1 - x0 > 880 || y1 - y0 > 680) return null;
  return { kind: 'board_cluster', bbox: [x0, y0, x1, y1] };
}

/**
 * Crop frame to normalized bbox [x0, y0, x1, y1] and upscale 2x (bilinear) into a crisp VLM zoom view,
 * drawing exact full-screen [0..999] coordinate labels along the crop's outer borders.
 */
export function buildZoomCrop(frame, bbox, maxOutEdge = 440, { nativeRuler = false } = {}) {
  const [nx0, ny0, nx1, ny1] = bbox;
  const { width, height, rgb } = frame;
  const sx0 = Math.max(0, Math.floor((nx0 / 1000) * width));
  const sy0 = Math.max(0, Math.floor((ny0 / 1000) * height));
  const sx1 = Math.min(width, Math.ceil((nx1 / 1000) * width));
  const sy1 = Math.min(height, Math.ceil((ny1 / 1000) * height));
  const cw = Math.max(16, sx1 - sx0);
  const ch = Math.max(16, sy1 - sy0);
  const scale = Math.min(3.2, maxOutEdge / Math.max(cw, ch));
  const outW = Math.max(64, Math.round(cw * scale));
  const outH = Math.max(64, Math.round(ch * scale));
  const outRgb = Buffer.allocUnsafe(outW * outH * 3);

  // Bilinear upscale for crisp icons
  for (let oy = 0; oy < outH; oy++) {
    const fy = sy0 + ((oy + 0.5) / outH) * ch - 0.5;
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(fy)));
    const y1 = Math.min(height - 1, y0 + 1);
    const wy = Math.max(0, fy - y0);
    for (let ox = 0; ox < outW; ox++) {
      const fx = sx0 + ((ox + 0.5) / outW) * cw - 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(fx)));
      const x1 = Math.min(width - 1, x0 + 1);
      const wx = Math.max(0, fx - x0);
      const p00 = (y0 * width + x0) * 3;
      const p01 = (y0 * width + x1) * 3;
      const p10 = (y1 * width + x0) * 3;
      const p11 = (y1 * width + x1) * 3;
      const dst = (oy * outW + ox) * 3;
      for (let c = 0; c < 3; c++) {
        const top = rgb[p00 + c] * (1 - wx) + rgb[p01 + c] * wx;
        const bot = rgb[p10 + c] * (1 - wx) + rgb[p11 + c] * wx;
        outRgb[dst + c] = Math.round(top * (1 - wy) + bot * wy);
      }
    }
  }
  const zoomed = { width: outW, height: outH, rgb: outRgb };
  const realNx0 = (sx0 / width) * 1000;
  const realNy0 = (sy0 / height) * 1000;
  const realNx1 = (sx1 / width) * 1000;
  const realNy1 = (sy1 / height) * 1000;

  if (nativeRuler) {
    // Crop-native 1..9 (100..900) rulers matching Qwen3-VL's pretrained native [0..999] grounding space!
    // Exact full-screen projection happens in Node: fullX = zx0 + (cropX/1000)*(zx1 - zx0).
    for (let i = 1; i <= 9; i++) {
      const px = Math.round((i / 10) * outW);
      const py = Math.round((i / 10) * outH);
      for (let y = 18; y < outH - 18; y += 8) {
        const p = (y * outW + px) * 3;
        outRgb[p] = Math.round(outRgb[p] * 0.72 + 255 * 0.28);
        outRgb[p + 1] = Math.round(outRgb[p + 1] * 0.72 + 245 * 0.28);
        outRgb[p + 2] = Math.round(outRgb[p + 2] * 0.72 + 110 * 0.28);
      }
      for (let x = 22; x < outW - 22; x += 8) {
        const p = (py * outW + x) * 3;
        outRgb[p] = Math.round(outRgb[p] * 0.72 + 255 * 0.28);
        outRgb[p + 1] = Math.round(outRgb[p + 1] * 0.72 + 245 * 0.28);
        outRgb[p + 2] = Math.round(outRgb[p + 2] * 0.72 + 110 * 0.28);
      }
      if (px >= 18 && px <= outW - 18) {
        drawBoldLabel(zoomed, px - 6, 1, String(i), [10, 14, 22], [255, 240, 90], 2);
        drawBoldLabel(zoomed, px - 6, outH - 17, String(i), [10, 14, 22], [255, 240, 90], 2);
      }
      if (py >= 20 && py <= outH - 20) {
        drawBoldLabel(zoomed, 1, py - 8, String(i), [10, 14, 22], [255, 240, 90], 2);
        drawBoldLabel(zoomed, outW - 13, py - 8, String(i), [10, 14, 22], [255, 240, 90], 2);
      }
    }
  } else {
    // Exact full-screen coordinate ticks on outer borders (used alongside verified grid badges)
    const xSpan = realNx1 - realNx0;
    const ySpan = realNy1 - realNy0;
    const xStep = (outW / (xSpan / 50)) >= 48 ? 50 : 100;
    const yStep = (outH / (ySpan / 50)) >= 30 ? 50 : 100;
    for (let v = xStep; v <= 950; v += xStep) {
      if (v >= realNx0 && v <= realNx1) {
        const px = Math.round(((v - realNx0) / xSpan) * outW);
        if (px >= 34 && px <= outW - 34) {
          const major = v % 100 === 0;
          const alpha = major ? 0.30 : 0.14;
          for (let y = 18; y < outH - 18; y += (major ? 8 : 14)) {
            const p = (y * outW + px) * 3;
            outRgb[p] = Math.round(outRgb[p] * (1 - alpha) + 255 * alpha);
            outRgb[p + 1] = Math.round(outRgb[p + 1] * (1 - alpha) + 245 * alpha);
            outRgb[p + 2] = Math.round(outRgb[p + 2] * (1 - alpha) + 110 * alpha);
          }
          if (major) {
            drawBoldLabel(zoomed, px - 14, 1, String(v), [10, 14, 22], [255, 240, 90], 2);
            drawBoldLabel(zoomed, px - 14, outH - 17, String(v), [10, 14, 22], [255, 240, 90], 2);
          } else {
            drawTinyNumber(zoomed, px - 10, 4, v, [10, 14, 22], [200, 215, 160]);
            drawTinyNumber(zoomed, px - 10, outH - 13, v, [10, 14, 22], [200, 215, 160]);
          }
        }
      }
    }
    for (let v = yStep; v <= 950; v += yStep) {
      if (v >= realNy0 && v <= realNy1) {
        const py = Math.round(((v - realNy0) / ySpan) * outH);
        if (py >= 24 && py <= outH - 24) {
          const major = v % 100 === 0;
          const alpha = major ? 0.30 : 0.14;
          for (let x = 32; x < outW - 32; x += (major ? 8 : 14)) {
            const p = (py * outW + x) * 3;
            outRgb[p] = Math.round(outRgb[p] * (1 - alpha) + 255 * alpha);
            outRgb[p + 1] = Math.round(outRgb[p + 1] * (1 - alpha) + 245 * alpha);
            outRgb[p + 2] = Math.round(outRgb[p + 2] * (1 - alpha) + 110 * alpha);
          }
          if (major) {
            drawBoldLabel(zoomed, 1, py - 8, String(v), [10, 14, 22], [255, 240, 90], 2);
            drawBoldLabel(zoomed, outW - 29, py - 8, String(v), [10, 14, 22], [255, 240, 90], 2);
          } else {
            drawTinyNumber(zoomed, 3, py - 4, v, [10, 14, 22], [200, 215, 160]);
            drawTinyNumber(zoomed, outW - 23, py - 4, v, [10, 14, 22], [200, 215, 160]);
          }
        }
      }
    }
  }
  return {
    frame: zoomed,
    nativeRuler,
    bboxNorm: [Math.round(realNx0), Math.round(realNy0), Math.round(realNx1), Math.round(realNy1)],
  };
}

/**
 * Filter bright lit OCCUPIED item cells from a VERIFIED board grid strictly inside a 2x zoom crop
 * (rejecting empty checkerboard squares & dark dimmed rim tiles!) and paint ViT-legible
 * 2x-bold single-letter corner badges [A..P] (12x16px, <2% of a 100px tile!).
 */
export function annotateZoomGridCells(fullFrame, zoomObj, verifiedGrid, maxMarks = 14) {
  if (!verifiedGrid?.verified || !zoomObj?.frame || !zoomObj?.bboxNorm) return [];
  const [zx0, zy0, zx1, zy1] = zoomObj.bboxNorm;
  const cwNorm = (verifiedGrid.x1 - verifiedGrid.x0) / verifiedGrid.cols;
  const chNorm = (verifiedGrid.y1 - verifiedGrid.y0) / verifiedGrid.rows;
  // Measure inner 50% core texture, luminance & vividness directly per cell inside the zoom crop
  // (never capped by full-board plate counts, and cleanly excludes empty tiles & muted fog plates!)
  const { width: fw, height: fh, rgb: frgb } = fullFrame;
  const coreStats = (nx, ny) => {
    const cx = (nx / 1000) * fw;
    const cy = (ny / 1000) * fh;
    const rx = (cwNorm / 1000) * fw * 0.27;
    const ry = (chNorm / 1000) * fh * 0.27;
    let sumL = 0, sumL2 = 0, sumSat = 0, hiSat = 0, edgeSum = 0, n = 0;
    const step = 2;
    for (let y = Math.max(1, Math.round(cy - ry)); y <= Math.min(fh - 2, Math.round(cy + ry)); y += step) {
      for (let x = Math.max(1, Math.round(cx - rx)); x <= Math.min(fw - 2, Math.round(cx + rx)); x += step) {
        const p = (y * fw + x) * 3;
        const R = frgb[p], G = frgb[p + 1], B = frgb[p + 2];
        const l = 0.299 * R + 0.587 * G + 0.114 * B;
        sumL += l; sumL2 += l * l;
        const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
        const sat = mx > 0 ? (mx - mn) / mx : 0;
        sumSat += sat;
        if (sat >= 0.42 && (mx - mn) >= 55) hiSat++;
        const pr = p + 6;
        const pd = p + fw * 6;
        const lr = 0.299 * frgb[pr] + 0.587 * frgb[pr + 1] + 0.114 * frgb[pr + 2];
        const ld = 0.299 * frgb[pd] + 0.587 * frgb[pd + 1] + 0.114 * frgb[pd + 2];
        edgeSum += Math.abs(l - lr) + Math.abs(l - ld);
        n++;
      }
    }
    if (!n) return { meanL: 0, stdL: 0, meanSat: 0, hiSatRatio: 0, edge: 0 };
    const meanL = sumL / n;
    return {
      meanL,
      stdL: Math.sqrt(Math.max(0, sumL2 / n - meanL * meanL)),
      meanSat: sumSat / n,
      hiSatRatio: hiSat / n,
      edge: edgeSum / n,
    };
  };
  const inside = [];
  for (let r = 0; r < verifiedGrid.rows; r++) {
    for (let c = 0; c < verifiedGrid.cols; c++) {
      const nx = Math.round(verifiedGrid.x0 + (c + 0.5) * cwNorm);
      const ny = Math.round(verifiedGrid.y0 + (r + 0.5) * chNorm);
      if (nx < zx0 + cwNorm * 0.42 || nx > zx1 - cwNorm * 0.42) continue;
      if (ny < zy0 + chNorm * 0.42 || ny > zy1 - chNorm * 0.42) continue;
      const st = coreStats(nx, ny);
      // Real vivid or semi-greyed item sprite (excludes dark masked rim, empty checkerboard, and muted fog plates!)
      if (st.meanL >= 100 && st.stdL >= 18 && st.edge >= 13 && st.meanSat >= 0.27 && st.hiSatRatio >= 0.16) {
        inside.push({ r, c, nx, ny });
      }
    }
  }
  if (!inside.length || inside.length > Math.min(maxMarks, TAG_LETTERS.length)) return [];
  const { width: zw, height: zh } = zoomObj.frame;
  const marks = inside.map((m, idx) => {
    const label = TAG_LETTERS[idx];
    // Draw subtle 1px cell outline + place badge cleanly INSIDE top-left of cell so VLM never confuses row ownership
    const bx0 = Math.max(2, Math.round(((m.nx - cwNorm * 0.46 - zx0) / (zx1 - zx0)) * zw));
    const by0 = Math.max(2, Math.round(((m.ny - chNorm * 0.46 - zy0) / (zy1 - zy0)) * zh));
    const bx1 = Math.min(zw - 3, Math.round(((m.nx + cwNorm * 0.46 - zx0) / (zx1 - zx0)) * zw));
    const by1 = Math.min(zh - 3, Math.round(((m.ny + chNorm * 0.46 - zy0) / (zy1 - zy0)) * zh));
    const rgb = zoomObj.frame.rgb;
    for (let x = bx0; x <= bx1; x += 2) {
      for (const y of [by0, by1]) {
        const p = (y * zw + x) * 3;
        rgb[p] = Math.round(rgb[p] * 0.45 + 45); rgb[p + 1] = Math.round(rgb[p + 1] * 0.45 + 140); rgb[p + 2] = Math.round(rgb[p + 2] * 0.45 + 140);
      }
    }
    const lx = Math.max(30, Math.min(zw - 42, ((m.nx - cwNorm * 0.36 - zx0) / (zx1 - zx0)) * zw));
    const ly = Math.max(20, Math.min(zh - 36, ((m.ny - chNorm * 0.36 - zy0) / (zy1 - zy0)) * zh));
    drawBoldLabel(zoomObj.frame, lx, ly, label, [10, 20, 40], [80, 255, 255], 2);
    return { label, id: idx + 1, r: m.r, c: m.c, nx: m.nx, ny: m.ny };
  });
  return marks;
}

/**
 * Pure-Node animated tutorial pointer trajectory detector across 2..4 sequential frames.
 * Uses 3-frame background-agreement foreground masking (detects ANY moving white hand,
 * green/yellow arrow, or pulsing glow regardless of color!) with a 2-frame brightness fallback.
 */
export function trackPointerMotion(frames, { minYRatio = 0.08, maxYRatio = 0.92 } = {}) {
  if (!Array.isArray(frames) || frames.length < 2) return null;
  const { width, height } = frames[0];
  if (!frames.every(f => f && f.width === width && f.height === height && f.rgb?.length === width * height * 3)) {
    return null;
  }
  const centroids = [];
  const step = Math.max(2, Math.round(width / 90));
  const useThree = frames.length >= 3;
  const rgbMaxDiff = (a, b, p) => Math.max(
    Math.abs(a[p] - b[p]),
    Math.abs(a[p + 1] - b[p + 1]),
    Math.abs(a[p + 2] - b[p + 2]),
  );

  for (let i = 0; i < frames.length; i++) {
    const cur = frames[i].rgb;
    const r1 = frames[(i + 1) % frames.length].rgb;
    const r2 = useThree ? frames[(i + 2) % frames.length].rgb : r1;
    let sumX = 0, sumY = 0, weightSum = 0, count = 0;
    for (let y = Math.round(height * minYRatio); y < Math.round(height * maxYRatio); y += step) {
      const row = y * width * 3;
      for (let x = Math.round(width * 0.04); x < Math.round(width * 0.96); x += step) {
        const p = row + x * 3;
        let weight = 0;
        if (useThree) {
          // Background agrees in the other two frames, while current frame deviates strongly
          const bgDiff = rgbMaxDiff(r1, r2, p);
          if (bgDiff <= 24) {
            const d1 = rgbMaxDiff(cur, r1, p);
            const d2 = rgbMaxDiff(cur, r2, p);
            const fg = Math.min(d1, d2);
            if (fg >= 38) weight = fg;
          }
        } else {
          const lumCur = (77 * cur[p] + 150 * cur[p + 1] + 29 * cur[p + 2]) >> 8;
          const lumRef = (77 * r1[p] + 150 * r1[p + 1] + 29 * r1[p + 2]) >> 8;
          const lift = lumCur - lumRef;
          const d = rgbMaxDiff(cur, r1, p);
          if ((lift >= 42 && lumCur >= 165) || (d >= 58 && lift >= 18)) {
            weight = Math.max(lift, d);
          }
        }
        if (weight > 0) {
          sumX += x * weight;
          sumY += y * weight;
          weightSum += weight;
          count++;
        }
      }
    }
    // Reject full-screen shifts (>25% of sampled pixels) and tiny noise (<6 pixels)
    const maxCount = Math.round(((width * 0.92) / step) * ((height * 0.84) / step) * 0.22);
    if (count >= 6 && count <= maxCount && weightSum > 0) {
      centroids.push({
        i,
        nx: Math.round((sumX / weightSum / width) * 1000),
        ny: Math.round((sumY / weightSum / height) * 1000),
        count,
      });
    }
  }
  if (centroids.length < 2) return null;
  let bestPair = null, maxDist = 0;
  for (let a = 0; a < centroids.length; a++) {
    for (let b = a + 1; b < centroids.length; b++) {
      const d = Math.hypot(centroids[b].nx - centroids[a].nx, centroids[b].ny - centroids[a].ny);
      if (d > maxDist) {
        maxDist = d;
        bestPair = [centroids[a], centroids[b]];
      }
    }
  }
  if (!bestPair) return null;
  const [pA, pB] = bestPair;
  if (maxDist >= 45) {
    // Compare displacement in isotropic pixel aspect ratio (portrait 9:16 normalized X is 1.78x stretched!)
    const adxPx = Math.abs(pB.nx - pA.nx) * width;
    const adyPx = Math.abs(pB.ny - pA.ny) * height;
    const axis = adyPx >= adxPx * 1.55 ? 'vertical' : adxPx >= adyPx * 1.55 ? 'horizontal' : 'diagonal';
    return {
      kind: 'slide',
      axis,
      start: [pA.nx, pA.ny],
      end: [pB.nx, pB.ny],
      dist: Math.round(maxDist),
      samples: centroids.length,
    };
  }
  return {
    kind: 'pulse',
    center: [Math.round((pA.nx + pB.nx) / 2), Math.round((pA.ny + pB.ny) / 2)],
    dist: Math.round(maxDist),
    samples: centroids.length,
  };
}

/**
 * Fast pre-execution visual sanity check for a VLM-proposed Merge-2 drag(from, to).
 * Prevents embarrassing blind drags of empty cells or completely unrelated icons before touching the device!
 */
export function assessMergePairCandidate(frame, fromNorm, toNorm) {
  if (!frame?.rgb || !Array.isArray(fromNorm) || !Array.isArray(toNorm)) {
    return { valid: true, reason: 'no_frame' };
  }
  const { width, height, rgb } = frame;
  const samplePatch = pt => {
    const cx = (pt[0] / 1000) * width;
    const cy = (pt[1] / 1000) * height;
    const rx = Math.max(10, Math.round(width * 0.045));
    const ry = Math.max(10, Math.round(height * 0.026));
    const S = 8;
    const vec = new Float32Array(S * S * 3);
    let lSum = 0, lSum2 = 0, rSum = 0, gSum = 0, bSum = 0, idx = 0;
    for (let sy = 0; sy < S; sy++) {
      const py = Math.min(height - 1, Math.max(0, Math.round(cy - ry + ((sy + 0.5) / S) * 2 * ry)));
      const row = py * width * 3;
      for (let sx = 0; sx < S; sx++) {
        const px = Math.min(width - 1, Math.max(0, Math.round(cx - rx + ((sx + 0.5) / S) * 2 * rx)));
        const p = row + px * 3;
        const r = rgb[p], g = rgb[p + 1], b = rgb[p + 2];
        vec[idx++] = r; vec[idx++] = g; vec[idx++] = b;
        rSum += r; gSum += g; bSum += b;
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        lSum += l; lSum2 += l * l;
      }
    }
    const n = S * S;
    const meanL = lSum / n;
    const stdL = Math.sqrt(Math.max(0, lSum2 / n - meanL * meanL));
    return { vec, meanL, stdL, meanRgb: [rSum / n, gSum / n, bSum / n] };
  };

  const a = samplePatch(fromNorm);
  const b = samplePatch(toNorm);
  // 1. Flat empty square cannot be picked up as drag source!
  if (a.stdL < 12.5) {
    return { valid: false, code: 'empty_source', fromStd: Number(a.stdL.toFixed(1)), toStd: Number(b.stdL.toFixed(1)), ncc: 0 };
  }
  // 2. Compute normalized cross-correlation & mean RGB distance between source and target tiles
  let meanA = 0, meanB = 0;
  for (let i = 0; i < a.vec.length; i++) { meanA += a.vec[i]; meanB += b.vec[i]; }
  meanA /= a.vec.length; meanB /= b.vec.length;
  let dot = 0, na2 = 0, nb2 = 0;
  for (let i = 0; i < a.vec.length; i++) {
    const da = a.vec[i] - meanA;
    const db = b.vec[i] - meanB;
    dot += da * db; na2 += da * da; nb2 += db * db;
  }
  const ncc = dot / (Math.sqrt(na2 * nb2) || 1);
  const rgbDist = Math.hypot(
    a.meanRgb[0] - b.meanRgb[0],
    a.meanRgb[1] - b.meanRgb[1],
    a.meanRgb[2] - b.meanRgb[2],
  );
  // Allow greyed/cloth-sealed matching twins (moderate NCC or close hue/luma), reject wildly mismatched icons or empty target
  const clearlyMismatched = b.stdL < 11.5 || (ncc < 0.22 && rgbDist > 62);
  return {
    valid: !clearlyMismatched,
    code: b.stdL < 11.5 ? 'empty_target' : clearlyMismatched ? 'mismatched_items' : 'ok',
    fromStd: Number(a.stdL.toFixed(1)),
    toStd: Number(b.stdL.toFixed(1)),
    ncc: Number(ncc.toFixed(3)),
    rgbDist: Number(rgbDist.toFixed(1)),
  };
}

/**
 * Locate the exact pulsing tutorial hand / sparkling generator INSIDE the playable board
 * (strictly excluding top 0..29% animated NPC characters / snowfall / HUD banners!).
 * Returns { point: [nx, ny], bboxNorm: [x0, y0, x1, y1], activePixels } or null.
 */
export function findBoardAnimationTarget(frameA, frameB, { minYNorm = 300, maxYNorm = 860, minXNorm = 60, maxXNorm = 940 } = {}) {
  if (!frameA?.rgb || !frameB?.rgb || frameA.width !== frameB.width || frameA.height !== frameB.height) return null;
  const { width, height, rgb: a } = frameA;
  const b = frameB.rgb;
  const x0Px = Math.max(0, Math.floor((minXNorm / 1000) * width));
  const x1Px = Math.min(width - 1, Math.ceil((maxXNorm / 1000) * width));
  const y0Px = Math.max(0, Math.floor((minYNorm / 1000) * height));
  const y1Px = Math.min(height - 1, Math.ceil((maxYNorm / 1000) * height));

  // Divide board region into a fine 16x18 grid and find the single densest localized motion cluster
  const cols = 16, rows = 18;
  const bw = (x1Px - x0Px) / cols;
  const bh = (y1Px - y0Px) / rows;
  const active = new Uint8Array(cols * rows);
  let totalActive = 0;
  for (let r = 0; r < rows; r++) {
    const sy0 = Math.floor(y0Px + r * bh);
    const sy1 = Math.min(y1Px, Math.floor(y0Px + (r + 1) * bh));
    for (let c = 0; c < cols; c++) {
      const sx0 = Math.floor(x0Px + c * bw);
      const sx1 = Math.min(x1Px, Math.floor(x0Px + (c + 1) * bw));
      let sum = 0, n = 0;
      for (let y = sy0; y < sy1; y += 2) {
        const rowOff = y * width * 3;
        for (let x = sx0; x < sx1; x += 2) {
          const p = rowOff + x * 3;
          sum += Math.abs(a[p] - b[p]) + Math.abs(a[p + 1] - b[p + 1]) + Math.abs(a[p + 2] - b[p + 2]);
          n += 3;
        }
      }
      if (n > 0 && sum / n >= 11) {
        active[r * cols + c] = 1;
        totalActive++;
      }
    }
  }
  if (totalActive < 1 || totalActive > Math.floor(cols * rows * 0.25)) return null;

  // Connected-component BFS to pick the largest localized moving object (tutorial hand + sparkle)
  const vis = new Uint8Array(cols * rows);
  let best = null;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (!active[idx] || vis[idx]) continue;
      const q = [[r, c]];
      vis[idx] = 1;
      let minC = c, maxC = c, minR = r, maxR = r, cnt = 0;
      for (let h = 0; h < q.length; h++) {
        const [cr, cc] = q[h];
        cnt++;
        if (cc < minC) minC = cc;
        if (cc > maxC) maxC = cc;
        if (cr < minR) minR = cr;
        if (cr > maxR) maxR = cr;
        for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]]) {
          const nr = cr + dr, nc = cc + dc;
          if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) {
            const ni = nr * cols + nc;
            if (active[ni] && !vis[ni]) { vis[ni] = 1; q.push([nr, nc]); }
          }
        }
      }
      if (!best || cnt > best.cnt) best = { minC, maxC, minR, maxR, cnt };
    }
  }
  if (!best) return null;

  const bx0 = Math.round(((x0Px + best.minC * bw) / width) * 1000);
  const by0 = Math.round(((y0Px + best.minR * bh) / height) * 1000);
  const bx1 = Math.round(((x0Px + (best.maxC + 1) * bw) / width) * 1000);
  const by1 = Math.round(((y0Px + (best.maxR + 1) * bh) / height) * 1000);
  // Hand icons point from bottom-right palm toward top-left fingertip; if bbox is wide/tall enough to include palm,
  // bias slightly toward upper-left (34%) to hit the underlying generator tile squarely!
  const wNorm = bx1 - bx0;
  const hNorm = by1 - by0;
  const biasX = wNorm >= 110 ? 0.32 : 0.45;
  const biasY = hNorm >= 65 ? 0.34 : 0.45;
  const tx = Math.max(80, Math.min(920, Math.round(bx0 + wNorm * biasX)));
  const ty = Math.max(minYNorm, Math.min(maxYNorm, Math.round(by0 + hNorm * biasY)));
  return { point: [tx, ty], bboxNorm: [bx0, by0, bx1, by1], activeCells: best.cnt };
}


