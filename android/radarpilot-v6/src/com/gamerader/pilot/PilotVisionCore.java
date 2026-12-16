package com.gamerader.pilot;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.util.Base64;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;

/**
 * On-device ultra-fast (<2ms) CV core for RadarPilot v6:
 * ChangeGate thumbnail + dHash, blank-screen guard, disjoint Merge-2 pair volley finder,
 * pre-drag visual sanity gate, bottom-tooltip-immune verification, and hardware JPEG encoding.
 */
public final class PilotVisionCore {
    public static final class Frame {
        public final int w, h;
        public final int[] px; // ARGB
        public final byte[] thumb; // 96x60 luma
        public final long dhash;
        public final boolean isBlank;
        public final long capturedAtMs;

        public Frame(int w, int h, int[] px, byte[] thumb, long dhash, boolean isBlank, long capturedAtMs) {
            this.w = w;
            this.h = h;
            this.px = px;
            this.thumb = thumb;
            this.dhash = dhash;
            this.isBlank = isBlank;
            this.capturedAtMs = capturedAtMs;
        }
    }

    public static final class Grid {
        public final int x0, y0, x1, y1, cols, rows;
        public int confirmHits = 1;

        public Grid(int x0, int y0, int x1, int y1, int cols, int rows) {
            this.x0 = x0;
            this.y0 = y0;
            this.x1 = x1;
            this.y1 = y1;
            this.cols = cols;
            this.rows = rows;
        }
    }

    public static final class MergePair {
        public final int fromR, fromC, toR, toC;
        public final int fx, fy, tx, ty; // normalized 0..999
        public final float ncc, mad, score;
        public final String key;

        MergePair(int fr, int fc, int tr, int tc, int fx, int fy, int tx, int ty, float ncc, float mad, float score) {
            this.fromR = fr; this.fromC = fc; this.toR = tr; this.toC = tc;
            this.fx = fx; this.fy = fy; this.tx = tx; this.ty = ty;
            this.ncc = ncc; this.mad = mad; this.score = score;
            this.key = fr + "," + fc + "->" + tr + "," + tc;
        }
    }

    public static Frame fromBitmap(Bitmap bmp) {
        int w = bmp.getWidth();
        int h = bmp.getHeight();
        int[] px = new int[w * h];
        bmp.getPixels(px, 0, w, 0, 0, w, h);

        // 96x60 ChangeGate luma thumbnail
        final int tw = 96, th = 60;
        byte[] thumb = new byte[tw * th];
        float sx = (float) w / tw, sy = (float) h / th;
        int k = 0;
        for (int y = 0; y < th; y++) {
            int py = Math.min(h - 1, (int) ((y + 0.5f) * sy));
            int row = py * w;
            for (int x = 0; x < tw; x++) {
                int c = px[row + Math.min(w - 1, (int) ((x + 0.5f) * sx))];
                int l = (77 * ((c >> 16) & 255) + 150 * ((c >> 8) & 255) + 29 * (c & 255)) >> 8;
                thumb[k++] = (byte) l;
            }
        }

        // 64-bit structural dHash (9x8)
        int[] g = new int[72];
        float dsx = w / 9f, dsy = h / 8f;
        for (int y = 0; y < 8; y++) {
            int py = Math.min(h - 1, (int) ((y + 0.5f) * dsy));
            int row = py * w;
            for (int x = 0; x < 9; x++) {
                int c = px[row + Math.min(w - 1, (int) ((x + 0.5f) * dsx))];
                g[y * 9 + x] = (77 * ((c >> 16) & 255) + 150 * ((c >> 8) & 255) + 29 * (c & 255)) >> 8;
            }
        }
        long dh = 0L;
        for (int y = 0; y < 8; y++) {
            int r = y * 9;
            for (int x = 0; x < 8; x++) {
                dh = (dh << 1) | (g[r + x] > g[r + x + 1] ? 1L : 0L);
            }
        }

        // Interior blank-screen check (ignore status/nav bars)
        double sum = 0, sum2 = 0;
        int dark = 0, bright = 0, n = 0;
        for (int y = 6; y < 54; y++) {
            for (int x = 8; x < 88; x++) {
                int v = thumb[y * tw + x] & 255;
                sum += v;
                sum2 += v * v;
                if (v <= 16) dark++;
                if (v >= 238) bright++;
                n++;
            }
        }
        double mean = sum / n;
        double std = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
        boolean isBlank = std < 12.0 && ((double) dark / n > 0.85 || (double) bright / n > 0.85);
        return new Frame(w, h, px, thumb, dh, isBlank, System.currentTimeMillis());
    }

    public static float madDiff(byte[] a, byte[] b) {
        if (a == null || b == null || a.length != b.length) return 255f;
        long s = 0;
        for (int i = 0; i < a.length; i++) {
            int d = (a[i] & 255) - (b[i] & 255);
            s += d < 0 ? -d : d;
        }
        return (float) s / a.length;
    }

    public static int hamming(long a, long b) {
        return Long.bitCount(a ^ b);
    }

    /**
     * Hardware-accelerated JPEG encoding (<4ms on device). Optionally marks the previous failed
     * action in blue on a copy so Gemini visually sees exactly where its last tap/drag landed!
     */
    public static String encodeJpegBase64(Bitmap src, int quality, int[] markPrevAction) {
        Bitmap toSend = src;
        Bitmap annotated = null;
        if (markPrevAction != null && markPrevAction.length >= 4 && markPrevAction[0] >= 0) {
            annotated = src.copy(Bitmap.Config.ARGB_8888, true);
            Canvas c = new Canvas(annotated);
            Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
            p.setStyle(Paint.Style.STROKE);
            p.setStrokeWidth(4f);
            p.setColor(Color.parseColor("#38BDF8"));
            float x1 = (markPrevAction[0] / 1000f) * annotated.getWidth();
            float y1 = (markPrevAction[1] / 1000f) * annotated.getHeight();
            c.drawCircle(x1, y1, 18f, p);
            if (markPrevAction[2] >= 0 && markPrevAction[3] >= 0
                    && Math.hypot(markPrevAction[2] - markPrevAction[0], markPrevAction[3] - markPrevAction[1]) > 20) {
                float x2 = (markPrevAction[2] / 1000f) * annotated.getWidth();
                float y2 = (markPrevAction[3] / 1000f) * annotated.getHeight();
                c.drawLine(x1, y1, x2, y2, p);
                c.drawCircle(x2, y2, 12f, p);
            }
            toSend = annotated;
        }
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream(40 * 1024);
            toSend.compress(Bitmap.CompressFormat.JPEG, quality, baos);
            return Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
        } finally {
            if (annotated != null) annotated.recycle();
        }
    }

    /**
     * Pre-drag visual sanity check: rejects empty-source drags before touching the screen!
     */
    public static boolean isDragSourceValid(Frame f, int fxNorm, int fyNorm) {
        float cx = (fxNorm / 1000f) * f.w;
        float cy = (fyNorm / 1000f) * f.h;
        float rx = Math.max(10f, f.w * 0.042f);
        float ry = Math.max(10f, f.h * 0.025f);
        double sum = 0, sum2 = 0;
        int n = 0;
        for (int sy = 0; sy < 8; sy++) {
            int py = Math.max(0, Math.min(f.h - 1, Math.round(cy - ry + ((sy + 0.5f) / 8f) * 2f * ry)));
            int row = py * f.w;
            for (int sx = 0; sx < 8; sx++) {
                int px = Math.max(0, Math.min(f.w - 1, Math.round(cx - rx + ((sx + 0.5f) / 8f) * 2f * rx)));
                int c = f.px[row + px];
                double l = 0.299 * ((c >> 16) & 255) + 0.587 * ((c >> 8) & 255) + 0.114 * (c & 255);
                sum += l;
                sum2 += l * l;
                n++;
            }
        }
        double mean = sum / n;
        double std = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
        return std >= 12.0;
    }

    /**
     * Disjoint Merge-2 exact pair volley finder (<1.5ms on-device, ¥0.00 VLM!).
     */
    public static List<MergePair> findMerge2Volley(Frame f, Grid g, Set<String> excluded, int maxPairs) {
        if (f == null || g == null || g.cols < 4 || g.rows < 4) return Collections.emptyList();
        float gx0 = (g.x0 / 1000f) * f.w, gy0 = (g.y0 / 1000f) * f.h;
        float gx1 = (g.x1 / 1000f) * f.w, gy1 = (g.y1 / 1000f) * f.h;
        float cw = (gx1 - gx0) / g.cols, ch = (gy1 - gy0) / g.rows;
        if (cw < 18f || ch < 18f) return Collections.emptyList();

        final int S = 10, VLEN = S * S * 3;
        class Cell {
            int r, c, nx, ny;
            float[] vec = new float[VLEN], cent = new float[VLEN];
            float norm, meanL, stdL, meanSat, hiSat;
        }
        List<Cell> cells = new ArrayList<>();
        for (int r = 0; r < g.rows; r++) {
            for (int c = 0; c < g.cols; c++) {
                float cx = gx0 + (c + 0.5f) * cw;
                float cy = gy0 + (r + 0.5f) * ch;
                float rx = cw * 0.29f, ry = ch * 0.29f;
                Cell cell = new Cell();
                cell.r = r; cell.c = c;
                cell.nx = Math.round((cx / f.w) * 1000f);
                cell.ny = Math.round((cy / f.h) * 1000f);
                float lumSum = 0, lumSum2 = 0, satSum = 0;
                int hiCnt = 0, idx = 0;
                for (int sy = 0; sy < S; sy++) {
                    int py = Math.max(0, Math.min(f.h - 1, Math.round(cy - ry + ((sy + 0.5f) / S) * 2f * ry)));
                    int row = py * f.w;
                    for (int sx = 0; sx < S; sx++) {
                        int px = Math.max(0, Math.min(f.w - 1, Math.round(cx - rx + ((sx + 0.5f) / S) * 2f * rx)));
                        int col = f.px[row + px];
                        float rv = (col >> 16) & 255, gv = (col >> 8) & 255, bv = col & 255;
                        cell.vec[idx++] = rv; cell.vec[idx++] = gv; cell.vec[idx++] = bv;
                        float l = 0.299f * rv + 0.587f * gv + 0.114f * bv;
                        lumSum += l; lumSum2 += l * l;
                        float mx = Math.max(rv, Math.max(gv, bv));
                        float mn = Math.min(rv, Math.min(gv, bv));
                        float sat = mx > 0 ? (mx - mn) / mx : 0;
                        satSum += sat;
                        if (sat >= 0.42f && (mx - mn) >= 55f) hiCnt++;
                    }
                }
                float n = S * S;
                cell.meanL = lumSum / n;
                cell.stdL = (float) Math.sqrt(Math.max(0, lumSum2 / n - cell.meanL * cell.meanL));
                cell.meanSat = satSum / n;
                cell.hiSat = hiCnt / n;
                if (cell.meanL >= 78f && cell.stdL >= 18f && cell.meanSat >= 0.28f && cell.hiSat >= 0.18f) {
                    float vm = 0;
                    for (float v : cell.vec) vm += v;
                    vm /= VLEN;
                    float n2 = 0;
                    for (int i = 0; i < VLEN; i++) {
                        float d = cell.vec[i] - vm;
                        cell.cent[i] = d;
                        n2 += d * d;
                    }
                    cell.norm = (float) Math.max(1.0, Math.sqrt(n2));
                    cells.add(cell);
                }
            }
        }

        List<MergePair> cands = new ArrayList<>();
        for (int i = 0; i < cells.size(); i++) {
            Cell a = cells.get(i);
            for (int j = i + 1; j < cells.size(); j++) {
                Cell b = cells.get(j);
                float dot = 0, mSum = 0;
                for (int k = 0; k < VLEN; k++) {
                    dot += a.cent[k] * b.cent[k];
                    mSum += Math.abs(a.vec[k] - b.vec[k]);
                }
                float ncc = dot / (a.norm * b.norm);
                float mad = mSum / VLEN;
                if (ncc >= 0.91f && mad <= 20f) {
                    boolean aBrighter = (a.meanL + a.meanSat * 45f) >= (b.meanL + b.meanSat * 45f);
                    Cell src = aBrighter ? a : b;
                    Cell dst = aBrighter ? b : a;
                    // Reject two cloth-sealed/dim tiles
                    if (src.meanL < 115f || src.hiSat < 0.26f) continue;
                    String k1 = src.r + "," + src.c + "->" + dst.r + "," + dst.c;
                    String k2 = dst.r + "," + dst.c + "->" + src.r + "," + src.c;
                    if (excluded != null && (excluded.contains(k1) || excluded.contains(k2))) continue;
                    float sc = ncc - mad * 0.003f + Math.min(a.hiSat, b.hiSat) * 0.15f;
                    cands.add(new MergePair(src.r, src.c, dst.r, dst.c, src.nx, src.ny, dst.nx, dst.ny, ncc, mad, sc));
                }
            }
        }
        Collections.sort(cands, (x, y) -> Float.compare(y.score, x.score));
        List<MergePair> out = new ArrayList<>();
        boolean[] used = new boolean[g.rows * g.cols];
        for (MergePair mp : cands) {
            int p1 = mp.fromR * g.cols + mp.fromC;
            int p2 = mp.toR * g.cols + mp.toC;
            if (used[p1] || used[p2]) continue;
            used[p1] = true;
            used[p2] = true;
            out.add(mp);
            if (out.size() >= maxPairs) break;
        }
        return out;
    }

    private static float patchMad(Frame a, Frame b, int nx, int ny, int rPx) {
        int cx = Math.round((nx / 1000f) * a.w);
        int cy = Math.round((ny / 1000f) * a.h);
        int x0 = Math.max(0, cx - rPx), x1 = Math.min(a.w - 1, cx + rPx);
        int y0 = Math.max(0, cy - rPx), y1 = Math.min(a.h - 1, cy + rPx);
        long sum = 0;
        int n = 0;
        for (int y = y0; y <= y1; y += 2) {
            int row = y * a.w;
            for (int x = x0; x <= x1; x += 2) {
                int ca = a.px[row + x], cb = b.px[row + x];
                sum += Math.abs(((ca >> 16) & 255) - ((cb >> 16) & 255))
                        + Math.abs(((ca >> 8) & 255) - ((cb >> 8) & 255))
                        + Math.abs((ca & 255) - (cb & 255));
                n += 3;
            }
        }
        return n > 0 ? (float) sum / n : 0f;
    }

    /**
     * Playfield MAD strictly excluding top 16% (status bar, animated headers, SkyDive danmaku)
     * and bottom 16% (Merge-2 tile info tooltip bar).
     */
    public static float playfieldMad(byte[] a, byte[] b) {
        if (a == null || b == null || a.length != b.length || a.length < 96 * 60) return 255f;
        long sum = 0;
        int start = 96 * 10; // y >= 16.7%
        int end = 96 * 50;   // y < 83.3%
        for (int i = start; i < end; i++) {
            int d = (a[i] & 255) - (b[i] & 255);
            sum += d < 0 ? -d : d;
        }
        return (float) sum / (end - start);
    }

    /**
     * Verify drag produced genuine persistent source+target change or scene transition.
     */
    public static boolean verifyDrag(Frame before, Frame after, int fx, int fy, int tx, int ty) {
        int r = Math.max(18, Math.round(Math.min(before.w, before.h) * 0.052f));
        float fm = patchMad(before, after, fx, fy, r);
        float tm = patchMad(before, after, tx, ty, r);
        float gm = playfieldMad(before.thumb, after.thumb);
        return (fm >= 18f && tm >= 15f) || (gm >= 9.0f && fm >= 14f);
    }

    /**
     * Verify tap produced genuine UI or board change, STRICTLY ignoring top 16% (danmaku/header)
     * and bottom 16% tooltip bar (y >= 84%) so selecting a locked tile or showing danmaku never
     * falsely reports success!
     */
    public static boolean verifyTap(Frame before, Frame after, int px, int py) {
        float playAreaMad = playfieldMad(before.thumb, after.thumb);
        if (playAreaMad >= 2.8f) return true;

        // Check localized tile spawn or button change inside play area (16% <= y < 84%)
        int r = Math.max(20, Math.round(Math.min(before.w, before.h) * 0.058f));
        float roiMad = (py >= 160 && py < 840) ? patchMad(before, after, px, py, r) : 0f;
        if (roiMad >= 18f && playAreaMad >= 0.70f) return true;

        // Count localized changed cells in 12x14 play grid (16% .. 84% only)
        int activeBlocks = 0;
        int minY = (int) (before.h * 0.16f);
        int maxY = (int) (before.h * 0.84f);
        float bw = before.w / 12f, bh = (maxY - minY) / 14f;
        for (int br = 0; br < 14; br++) {
            int y0 = minY + (int) (br * bh), y1 = Math.min(maxY, minY + (int) ((br + 1) * bh));
            for (int bc = 0; bc < 12; bc++) {
                int x0 = (int) (bc * bw), x1 = Math.min(before.w, (int) ((bc + 1) * bw));
                long s = 0; int cnt = 0;
                for (int y = y0; y < y1; y += 3) {
                    int row = y * before.w;
                    for (int x = x0; x < x1; x += 3) {
                        int ca = before.px[row + x], cb = after.px[row + x];
                        s += Math.abs(((ca >> 16) & 255) - ((cb >> 16) & 255))
                                + Math.abs(((ca >> 8) & 255) - ((cb >> 8) & 255))
                                + Math.abs((ca & 255) - (cb & 255));
                        cnt += 3;
                    }
                }
                if (cnt > 0 && (float) s / cnt >= 18f) activeBlocks++;
            }
        }
        return activeBlocks >= 2 && playAreaMad >= 0.80f;
    }
}
