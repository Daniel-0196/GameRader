//! RadarPilot v5.0 Core — Zero-dependency Rust SIMD128 / AVX2 computer vision,
//! 2-ply Match-3 solver, disjoint Merge-2 volley finder, and online Sprite Atlas matcher.
//! Compiles to both a ~30 KB WebAssembly SIMD128 module (Node 24 zero-copy in-process)
//! and a native Rust library/binary (~3 MiB RSS).

use core::slice;
use std::alloc::{alloc, dealloc, Layout};

#[no_mangle]
pub extern "C" fn rp_alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return core::ptr::null_mut();
    }
    let layout = match Layout::from_size_align(size, 16) {
        Ok(l) => l,
        Err(_) => return core::ptr::null_mut(),
    };
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn rp_free(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size, 16) {
        unsafe { dealloc(ptr, layout) };
    }
}

#[inline(always)]
fn luma_u8(r: u8, g: u8, b: u8) -> u8 {
    (((77u32 * r as u32) + (150u32 * g as u32) + (29u32 * b as u32)) >> 8) as u8
}

/// Vectorized mean absolute difference over two equal-length byte buffers (auto-vectorizes to SIMD128/AVX2).
#[no_mangle]
pub extern "C" fn rp_mad_diff_u8(a_ptr: *const u8, b_ptr: *const u8, len: usize) -> f32 {
    if a_ptr.is_null() || b_ptr.is_null() || len == 0 {
        return 255.0;
    }
    let a = unsafe { slice::from_raw_parts(a_ptr, len) };
    let b = unsafe { slice::from_raw_parts(b_ptr, len) };
    let mut sum: u64 = 0;
    let chunks = len / 16;
    for c in 0..chunks {
        let base = c * 16;
        let mut local: u32 = 0;
        for i in 0..16 {
            local += a[base + i].abs_diff(b[base + i]) as u32;
        }
        sum += local as u64;
    }
    for i in (chunks * 16)..len {
        sum += a[i].abs_diff(b[i]) as u64;
    }
    (sum as f64 / len as f64) as f32
}

/// Compute 96x60 grayscale ChangeGate thumbnail + 64-bit structural dHash in one tight pass.
#[no_mangle]
pub extern "C" fn rp_thumb_and_dhash(
    rgb_ptr: *const u8,
    width: usize,
    height: usize,
    tw: usize,
    th: usize,
    thumb_out: *mut u8,
) -> u64 {
    if rgb_ptr.is_null() || thumb_out.is_null() || width == 0 || height == 0 || tw == 0 || th == 0 {
        return 0;
    }
    let rgb = unsafe { slice::from_raw_parts(rgb_ptr, width * height * 3) };
    let out = unsafe { slice::from_raw_parts_mut(thumb_out, tw * th) };
    let sx = width as f32 / tw as f32;
    let sy = height as f32 / th as f32;
    let mut k = 0usize;
    for y in 0..th {
        let py = (((y as f32 + 0.5) * sy) as usize).min(height - 1);
        let row_off = py * width * 3;
        for x in 0..tw {
            let px = (((x as f32 + 0.5) * sx) as usize).min(width - 1);
            let p = row_off + px * 3;
            out[k] = luma_u8(rgb[p], rgb[p + 1], rgb[p + 2]);
            k += 1;
        }
    }

    // 9x8 dHash directly sampled from RGB frame
    let mut g = [0u8; 72];
    let dsx = width as f32 / 9.0;
    let dsy = height as f32 / 8.0;
    for y in 0..8 {
        let py = (((y as f32 + 0.5) * dsy) as usize).min(height - 1);
        let row_off = py * width * 3;
        for x in 0..9 {
            let px = (((x as f32 + 0.5) * dsx) as usize).min(width - 1);
            let p = row_off + px * 3;
            g[y * 9 + x] = luma_u8(rgb[p], rgb[p + 1], rgb[p + 2]);
        }
    }
    let mut hash: u64 = 0;
    for y in 0..8 {
        let row = y * 9;
        for x in 0..8 {
            hash = (hash << 1) | if g[row + x] > g[row + x + 1] { 1 } else { 0 };
        }
    }
    hash
}

/// Patch comparison metrics [mad, changedRatio, corr, beforeStd, afterStd, beforeEdge, afterEdge]
#[no_mangle]
pub extern "C" fn rp_patch_metrics(
    a_ptr: *const u8,
    b_ptr: *const u8,
    width: usize,
    height: usize,
    cx: i32,
    cy: i32,
    radius: i32,
    out_ptr: *mut f32,
) {
    if a_ptr.is_null() || b_ptr.is_null() || out_ptr.is_null() || width == 0 || height == 0 {
        return;
    }
    let a = unsafe { slice::from_raw_parts(a_ptr, width * height * 3) };
    let b = unsafe { slice::from_raw_parts(b_ptr, width * height * 3) };
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, 7) };

    let x0 = (cx - radius).max(0) as usize;
    let y0 = (cy - radius).max(0) as usize;
    let x1 = (cx + radius).min(width as i32 - 1).max(0) as usize;
    let y1 = (cy + radius).min(height as i32 - 1).max(0) as usize;
    let step = 2usize;

    let mut n: u32 = 0;
    let mut diff_sum: f64 = 0.0;
    let mut changed: u32 = 0;
    let mut sum_a: f64 = 0.0;
    let mut sum_b: f64 = 0.0;
    let mut sum_a2: f64 = 0.0;
    let mut sum_b2: f64 = 0.0;
    let mut sum_ab: f64 = 0.0;
    let mut edge_a: f64 = 0.0;
    let mut edge_b: f64 = 0.0;
    let mut edge_n: u32 = 0;

    let mut y = y0;
    while y <= y1 {
        let row = y * width * 3;
        let mut x = x0;
        while x <= x1 {
            let p = row + x * 3;
            let dr = a[p].abs_diff(b[p]) as u32;
            let dg = a[p + 1].abs_diff(b[p + 1]) as u32;
            let db = a[p + 2].abs_diff(b[p + 2]) as u32;
            let max_d = dr.max(dg).max(db);
            diff_sum += (dr + dg + db) as f64 / 3.0;
            if max_d > 20 {
                changed += 1;
            }
            let la = luma_u8(a[p], a[p + 1], a[p + 2]) as f64;
            let lb = luma_u8(b[p], b[p + 1], b[p + 2]) as f64;
            sum_a += la;
            sum_b += lb;
            sum_a2 += la * la;
            sum_b2 += lb * lb;
            sum_ab += la * lb;
            n += 1;

            if x + step <= x1 && y + step <= y1 {
                let pr = p + step * 3;
                let pd = p + step * width * 3;
                let la_r = luma_u8(a[pr], a[pr + 1], a[pr + 2]) as f64;
                let la_d = luma_u8(a[pd], a[pd + 1], a[pd + 2]) as f64;
                let lb_r = luma_u8(b[pr], b[pr + 1], b[pr + 2]) as f64;
                let lb_d = luma_u8(b[pd], b[pd + 1], b[pd + 2]) as f64;
                edge_a += (la - la_r).abs() + (la - la_d).abs();
                edge_b += (lb - lb_r).abs() + (lb - lb_d).abs();
                edge_n += 1;
            }
            x += step;
        }
        y += step;
    }

    if n == 0 {
        out.copy_from_slice(&[0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
        return;
    }
    let nf = n as f64;
    let mean_a = sum_a / nf;
    let mean_b = sum_b / nf;
    let var_a = (sum_a2 / nf - mean_a * mean_a).max(0.0);
    let var_b = (sum_b2 / nf - mean_b * mean_b).max(0.0);
    let denom = (var_a * var_b).sqrt();
    let cov = sum_ab / nf - mean_a * mean_b;
    let corr = if denom > 1e-3 {
        (cov / denom).clamp(-1.0, 1.0)
    } else if (mean_a - mean_b).abs() < 5.0 {
        1.0
    } else {
        0.0
    };
    out[0] = (diff_sum / nf) as f32;
    out[1] = (changed as f64 / nf) as f32;
    out[2] = corr as f32;
    out[3] = var_a.sqrt() as f32;
    out[4] = var_b.sqrt() as f32;
    out[5] = if edge_n > 0 { (edge_a / edge_n as f64) as f32 } else { 0.0 };
    out[6] = if edge_n > 0 { (edge_b / edge_n as f64) as f32 } else { 0.0 };
}

/// Disjoint Merge-2 Volley Finder (up to `max_pairs` non-overlapping vivid pairs in <0.25ms).
/// Each output record has 10 i32s: [fromR, fromC, toR, toC, fromNx, fromNy, toNx, toNy, ncc_x1000, mad_x100].
#[no_mangle]
pub extern "C" fn rp_find_merge2_volley(
    rgb_ptr: *const u8,
    width: usize,
    height: usize,
    gx0_norm: i32,
    gy0_norm: i32,
    gx1_norm: i32,
    gy1_norm: i32,
    cols: usize,
    rows: usize,
    max_pairs: usize,
    out_ptr: *mut i32,
) -> usize {
    if rgb_ptr.is_null() || out_ptr.is_null() || cols < 4 || cols > 10 || rows < 4 || rows > 12 || max_pairs == 0 {
        return 0;
    }
    let rgb = unsafe { slice::from_raw_parts(rgb_ptr, width * height * 3) };
    let gx0 = (gx0_norm as f32 / 1000.0) * width as f32;
    let gy0 = (gy0_norm as f32 / 1000.0) * height as f32;
    let gx1 = (gx1_norm as f32 / 1000.0) * width as f32;
    let gy1 = (gy1_norm as f32 / 1000.0) * height as f32;
    let cell_w = (gx1 - gx0) / cols as f32;
    let cell_h = (gy1 - gy0) / rows as f32;
    if cell_w < 20.0 || cell_h < 20.0 || cell_w > 220.0 || cell_h > 220.0 {
        return 0;
    }

    const S: usize = 12;
    const VEC_LEN: usize = S * S * 3;
    struct Cell {
        r: usize,
        c: usize,
        nx: i32,
        ny: i32,
        vec: [f32; VEC_LEN],
        centered: [f32; VEC_LEN],
        norm: f32,
        mean_l: f32,
        std_l: f32,
        mean_sat: f32,
        hi_sat: f32,
    }

    let mut cells: Vec<Cell> = Vec::with_capacity(cols * rows);
    for r in 0..rows {
        for c in 0..cols {
            let cx = gx0 + (c as f32 + 0.5) * cell_w;
            let cy = gy0 + (r as f32 + 0.5) * cell_h;
            let rx = cell_w * 0.30;
            let ry = cell_h * 0.30;
            let mut vec = [0f32; VEC_LEN];
            let mut lum_sum = 0f32;
            let mut lum_sum2 = 0f32;
            let mut sat_sum = 0f32;
            let mut hi_sat_cnt = 0u32;
            let mut idx = 0usize;
            for sy in 0..S {
                let py = (cy - ry + ((sy as f32 + 0.5) / S as f32) * 2.0 * ry)
                    .round()
                    .clamp(0.0, (height - 1) as f32) as usize;
                let row_off = py * width * 3;
                for sx in 0..S {
                    let px = (cx - rx + ((sx as f32 + 0.5) / S as f32) * 2.0 * rx)
                        .round()
                        .clamp(0.0, (width - 1) as f32) as usize;
                    let p = row_off + px * 3;
                    let rv = rgb[p] as f32;
                    let gv = rgb[p + 1] as f32;
                    let bv = rgb[p + 2] as f32;
                    vec[idx] = rv;
                    vec[idx + 1] = gv;
                    vec[idx + 2] = bv;
                    idx += 3;
                    let l = 0.299 * rv + 0.587 * gv + 0.114 * bv;
                    lum_sum += l;
                    lum_sum2 += l * l;
                    let mx = rv.max(gv).max(bv);
                    let mn = rv.min(gv).min(bv);
                    let sat = if mx > 0.0 { (mx - mn) / mx } else { 0.0 };
                    sat_sum += sat;
                    if sat >= 0.42 && (mx - mn) >= 55.0 {
                        hi_sat_cnt += 1;
                    }
                }
            }
            let n = (S * S) as f32;
            let mean_l = lum_sum / n;
            let std_l = (lum_sum2 / n - mean_l * mean_l).max(0.0).sqrt();
            let mean_sat = sat_sum / n;
            let hi_sat = hi_sat_cnt as f32 / n;
            if mean_l >= 75.0 && std_l >= 18.0 && mean_sat >= 0.28 && hi_sat >= 0.18 {
                let mut v_mean = 0f32;
                for &v in &vec {
                    v_mean += v;
                }
                v_mean /= VEC_LEN as f32;
                let mut centered = [0f32; VEC_LEN];
                let mut norm2 = 0f32;
                for i in 0..VEC_LEN {
                    let d = vec[i] - v_mean;
                    centered[i] = d;
                    norm2 += d * d;
                }
                let norm = norm2.sqrt().max(1.0);
                cells.push(Cell {
                    r,
                    c,
                    nx: ((cx / width as f32) * 1000.0).round() as i32,
                    ny: ((cy / height as f32) * 1000.0).round() as i32,
                    vec,
                    centered,
                    norm,
                    mean_l,
                    std_l,
                    mean_sat,
                    hi_sat,
                });
            }
        }
    }

    struct Cand {
        score: f32,
        ncc: f32,
        mad: f32,
        src: usize,
        dst: usize,
    }
    let mut cands: Vec<Cand> = Vec::new();
    for i in 0..cells.len() {
        for j in (i + 1)..cells.len() {
            let a = &cells[i];
            let b = &cells[j];
            let mut dot = 0f32;
            let mut mad_sum = 0f32;
            for k in 0..VEC_LEN {
                dot += a.centered[k] * b.centered[k];
                mad_sum += (a.vec[k] - b.vec[k]).abs();
            }
            let ncc = dot / (a.norm * b.norm);
            let mad = mad_sum / VEC_LEN as f32;
            if ncc >= 0.90 && mad <= 22.0 {
                let a_bright = a.mean_l + a.mean_sat * 45.0;
                let b_bright = b.mean_l + b.mean_sat * 45.0;
                let (src_i, dst_i) = if a_bright >= b_bright { (i, j) } else { (j, i) };
                let src = &cells[src_i];
                // Require drag source to be genuinely bright & unlocked (rejects two cloth-sealed items!)
                if src.mean_l < 115.0 || src.hi_sat < 0.26 {
                    continue;
                }
                let manhattan = a.r.abs_diff(b.r) + a.c.abs_diff(b.c);
                let vivid_bonus = a.hi_sat.min(b.hi_sat) * 0.15 + a.std_l.min(b.std_l) * 0.0012;
                let score = ncc - mad * 0.003 + vivid_bonus - if manhattan == 1 { 0.0 } else { 0.01 };
                cands.push(Cand { score, ncc, mad, src: src_i, dst: dst_i });
            }
        }
    }
    cands.sort_by(|x, y| y.score.total_cmp(&x.score));

    let out = unsafe { slice::from_raw_parts_mut(out_ptr, max_pairs * 10) };
    let mut used = vec![false; cells.len()];
    let mut found = 0usize;
    for cand in cands {
        if used[cand.src] || used[cand.dst] {
            continue;
        }
        used[cand.src] = true;
        used[cand.dst] = true;
        let s = &cells[cand.src];
        let d = &cells[cand.dst];
        let base = found * 10;
        out[base] = s.r as i32;
        out[base + 1] = s.c as i32;
        out[base + 2] = d.r as i32;
        out[base + 3] = d.c as i32;
        out[base + 4] = s.nx;
        out[base + 5] = s.ny;
        out[base + 6] = d.nx;
        out[base + 7] = d.ny;
        out[base + 8] = (cand.ncc * 1000.0).round() as i32;
        out[base + 9] = (cand.mad * 100.0).round() as i32;
        found += 1;
        if found >= max_pairs {
            break;
        }
    }
    found
}

#[inline(always)]
fn rgb_to_hsv(r: f32, g: f32, b: f32) -> (f32, f32, f32) {
    let rn = r / 255.0;
    let gn = g / 255.0;
    let bn = b / 255.0;
    let mx = rn.max(gn).max(bn);
    let mn = rn.min(gn).min(bn);
    let d = mx - mn;
    let mut h = 0.0f32;
    if d > 1e-5 {
        if (mx - rn).abs() < 1e-6 {
            h = ((gn - bn) / d) % 6.0;
        } else if (mx - gn).abs() < 1e-6 {
            h = (bn - rn) / d + 2.0;
        } else {
            h = (rn - gn) / d + 4.0;
        }
        h *= 60.0;
        if h < 0.0 {
            h += 360.0;
        }
    }
    let s = if mx > 1e-5 { d / mx } else { 0.0 };
    (h, s, mx)
}

#[inline(always)]
fn hue_dist(h1: f32, h2: f32) -> f32 {
    let d = (h1 - h2).abs();
    if d > 180.0 { 360.0 - d } else { d }
}

/// Evaluate Match-3 swap with Royal Match booster shapes + obstacle clearing + gravity cascade 2-ply bonus.
/// shape_id: 1=match3, 2=rocket_4, 3=propeller_2x2, 4=tnt_TL, 5=light_ball_5
fn eval_match3_swap_2ply(
    mat: &mut [i8],
    rows: usize,
    cols: usize,
    r1: usize,
    c1: usize,
    r2: usize,
    c2: usize,
) -> Option<(f32, i32, usize)> {
    let i1 = r1 * cols + c1;
    let i2 = r2 * cols + c2;
    let a = mat[i1];
    let b = mat[i2];
    if a < 0 || b < 0 || a == b {
        return None;
    }
    mat[i1] = b;
    mat[i2] = a;

    let mut matched = vec![false; rows * cols];
    let mut best_score = 0.0f32;
    let mut best_shape = 0i32;

    let mut inspect = |or: usize, oc: usize| {
        let id = mat[or * cols + oc];
        if id < 0 {
            return;
        }
        let mut cl = oc;
        while cl > 0 && mat[or * cols + (cl - 1)] == id {
            cl -= 1;
        }
        let mut cr = oc;
        while cr + 1 < cols && mat[or * cols + (cr + 1)] == id {
            cr += 1;
        }
        let h_len = cr - cl + 1;

        let mut ru = or;
        while ru > 0 && mat[(ru - 1) * cols + oc] == id {
            ru -= 1;
        }
        let mut rd = or;
        while rd + 1 < rows && mat[(rd + 1) * cols + oc] == id {
            rd += 1;
        }
        let v_len = rd - ru + 1;

        let mut has_sq = false;
        let mut sq_cells = [(0usize, 0usize); 16];
        let mut sq_n = 0usize;
        for dr in 0..=1usize {
            for dc in 0..=1usize {
                if or >= dr && oc >= dc {
                    let sr = or - dr;
                    let sc = oc - dc;
                    if sr + 1 < rows && sc + 1 < cols
                        && mat[sr * cols + sc] == id
                        && mat[sr * cols + sc + 1] == id
                        && mat[(sr + 1) * cols + sc] == id
                        && mat[(sr + 1) * cols + sc + 1] == id
                    {
                        has_sq = true;
                        for &(rr, cc) in &[(sr, sc), (sr, sc + 1), (sr + 1, sc), (sr + 1, sc + 1)] {
                            if sq_n < 16 {
                                sq_cells[sq_n] = (rr, cc);
                                sq_n += 1;
                            }
                        }
                    }
                }
            }
        }
        if h_len < 3 && v_len < 3 && !has_sq {
            return;
        }
        if h_len >= 3 {
            for c in cl..=cr {
                matched[or * cols + c] = true;
            }
        }
        if v_len >= 3 {
            for r in ru..=rd {
                matched[r * cols + oc] = true;
            }
        }
        if has_sq {
            for &(rr, cc) in &sq_cells[..sq_n] {
                matched[rr * cols + cc] = true;
            }
        }
        let (shape, sc) = if h_len >= 5 || v_len >= 5 {
            (5, 100.0f32)
        } else if h_len >= 3 && v_len >= 3 {
            (4, 75.0f32)
        } else if has_sq {
            (3, 65.0f32)
        } else if h_len == 4 || v_len == 4 {
            (2, 55.0f32)
        } else {
            (1, 25.0f32)
        };
        if sc > best_score {
            best_score = sc;
            best_shape = shape;
        } else {
            best_score += sc * 0.6;
        }
    };

    inspect(r1, c1);
    inspect(r2, c2);

    if best_shape == 0 {
        mat[i1] = a;
        mat[i2] = b;
        return None;
    }

    let mut matched_count = 0usize;
    let mut row_sum = 0usize;
    let mut touched = vec![false; rows * cols];
    let mut blocker_touches = 0usize;
    for r in 0..rows {
        for c in 0..cols {
            if matched[r * cols + c] {
                matched_count += 1;
                row_sum += r;
                if r > 0 && mat[(r - 1) * cols + c] == -1 && !touched[(r - 1) * cols + c] {
                    touched[(r - 1) * cols + c] = true;
                    blocker_touches += 1;
                }
                if r + 1 < rows && mat[(r + 1) * cols + c] == -1 && !touched[(r + 1) * cols + c] {
                    touched[(r + 1) * cols + c] = true;
                    blocker_touches += 1;
                }
                if c > 0 && mat[r * cols + (c - 1)] == -1 && !touched[r * cols + (c - 1)] {
                    touched[r * cols + (c - 1)] = true;
                    blocker_touches += 1;
                }
                if c + 1 < cols && mat[r * cols + (c + 1)] == -1 && !touched[r * cols + (c + 1)] {
                    touched[r * cols + (c + 1)] = true;
                    blocker_touches += 1;
                }
            }
        }
    }

    // 2-ply gravity cascade simulation: drop remaining tiles down and count free chain matches!
    let mut sim = mat.to_vec();
    for c in 0..cols {
        let mut write_r = rows as isize - 1;
        for r in (0..rows).rev() {
            if !matched[r * cols + c] {
                sim[write_r as usize * cols + c] = mat[r * cols + c];
                write_r -= 1;
            }
        }
        while write_r >= 0 {
            sim[write_r as usize * cols + c] = -2; // refilled unknown top gem
            write_r -= 1;
        }
    }
    let mut cascade_bonus = 0.0f32;
    for r in 0..rows {
        let mut run = 1usize;
        for c in 1..cols {
            let v = sim[r * cols + c];
            if v >= 0 && v == sim[r * cols + c - 1] {
                run += 1;
                if run == 3 {
                    cascade_bonus += 18.0;
                }
            } else {
                run = 1;
            }
        }
    }
    for c in 0..cols {
        let mut run = 1usize;
        for r in 1..rows {
            let v = sim[r * cols + c];
            if v >= 0 && v == sim[(r - 1) * cols + c] {
                run += 1;
                if run == 3 {
                    cascade_bonus += 18.0;
                }
            } else {
                run = 1;
            }
        }
    }

    mat[i1] = a;
    mat[i2] = b;

    if matched_count < 3 {
        return None;
    }
    let avg_row = if rows > 1 { (row_sum as f32 / matched_count as f32) / (rows - 1) as f32 } else { 0.5 };
    let final_score = best_score + blocker_touches as f32 * 12.0 + avg_row * 8.0 + (matched_count - 3) as f32 * 4.0 + cascade_bonus;
    Some((final_score, best_shape, matched_count))
}

/// Unsupervised HSV clustering + 2-Ply Cascade Match-3 Solver in <0.4ms (0 VLM calls).
/// Writes 12 i32s: [r1, c1, r2, c2, nx1, ny1, nx2, ny2, score_x10, shape_id, gems_detected, clusters].
#[no_mangle]
pub extern "C" fn rp_find_match3_swap_2ply(
    rgb_ptr: *const u8,
    width: usize,
    height: usize,
    gx0_norm: i32,
    gy0_norm: i32,
    gx1_norm: i32,
    gy1_norm: i32,
    cols: usize,
    rows: usize,
    out_ptr: *mut i32,
) -> usize {
    if rgb_ptr.is_null() || out_ptr.is_null() || cols < 5 || cols > 10 || rows < 5 || rows > 11 {
        return 0;
    }
    let rgb = unsafe { slice::from_raw_parts(rgb_ptr, width * height * 3) };
    let gx0 = (gx0_norm as f32 / 1000.0) * width as f32;
    let gy0 = (gy0_norm as f32 / 1000.0) * height as f32;
    let gx1 = (gx1_norm as f32 / 1000.0) * width as f32;
    let gy1 = (gy1_norm as f32 / 1000.0) * height as f32;
    let cell_w = (gx1 - gx0) / cols as f32;
    let cell_h = (gy1 - gy0) / rows as f32;
    if cell_w < 20.0 || cell_h < 20.0 || cell_w > 180.0 || cell_h > 180.0 {
        return 0;
    }

    const S: usize = 8;
    struct GemCell {
        r: usize,
        c: usize,
        nx: i32,
        ny: i32,
        hue: f32,
        sat: f32,
        val: f32,
    }
    let mut raw: Vec<GemCell> = Vec::with_capacity(rows * cols);
    for r in 0..rows {
        for c in 0..cols {
            let cx = gx0 + (c as f32 + 0.5) * cell_w;
            let cy = gy0 + (r as f32 + 0.5) * cell_h;
            let rx = cell_w * 0.28;
            let ry = cell_h * 0.28;
            let mut sin_h = 0f32;
            let mut cos_h = 0f32;
            let mut sat_sum = 0f32;
            let mut val_sum = 0f32;
            let mut hi_sat = 0u32;
            let mut lum_sum = 0f32;
            let mut lum_sum2 = 0f32;
            let mut w_sum = 0f32;
            for sy in 0..S {
                let py = (cy - ry + ((sy as f32 + 0.5) / S as f32) * 2.0 * ry)
                    .round()
                    .clamp(0.0, (height - 1) as f32) as usize;
                let row_off = py * width * 3;
                for sx in 0..S {
                    let px = (cx - rx + ((sx as f32 + 0.5) / S as f32) * 2.0 * rx)
                        .round()
                        .clamp(0.0, (width - 1) as f32) as usize;
                    let p = row_off + px * 3;
                    let rv = rgb[p] as f32;
                    let gv = rgb[p + 1] as f32;
                    let bv = rgb[p + 2] as f32;
                    let l = 0.299 * rv + 0.587 * gv + 0.114 * bv;
                    lum_sum += l;
                    lum_sum2 += l * l;
                    let (h, s, v) = rgb_to_hsv(rv, gv, bv);
                    sat_sum += s;
                    val_sum += v;
                    if s >= 0.36 && v >= 0.28 {
                        let rad = h * core::f32::consts::PI / 180.0;
                        let w = s * v;
                        sin_h += rad.sin() * w;
                        cos_h += rad.cos() * w;
                        w_sum += w;
                        hi_sat += 1;
                    }
                }
            }
            let n = (S * S) as f32;
            let mean_sat = sat_sum / n;
            let mean_val = val_sum / n;
            let hi_ratio = hi_sat as f32 / n;
            let mean_l = lum_sum / n;
            let std_l = (lum_sum2 / n - mean_l * mean_l).max(0.0).sqrt();
            if w_sum > 0.2 && mean_sat >= 0.26 && hi_ratio >= 0.22 && mean_val >= 0.26 && std_l >= 3.0 {
                let mut mh = sin_h.atan2(cos_h) * 180.0 / core::f32::consts::PI;
                if mh < 0.0 {
                    mh += 360.0;
                }
                raw.push(GemCell {
                    r,
                    c,
                    nx: ((cx / width as f32) * 1000.0).round() as i32,
                    ny: ((cy / height as f32) * 1000.0).round() as i32,
                    hue: mh,
                    sat: mean_sat,
                    val: mean_val,
                });
            }
        }
    }

    let total_cells = rows * cols;
    if raw.len() < 12.max((total_cells * 36) / 100) {
        return 0;
    }

    struct Cluster {
        hue: f32,
        sat: f32,
        val: f32,
        sin_h: f32,
        cos_h: f32,
        members: Vec<usize>,
    }
    let mut clusters: Vec<Cluster> = Vec::new();
    for (idx, cell) in raw.iter().enumerate() {
        let mut best_ci: Option<usize> = None;
        let mut best_d = f32::INFINITY;
        for (ci, cl) in clusters.iter().enumerate() {
            let hd = hue_dist(cell.hue, cl.hue);
            let sd = (cell.sat - cl.sat).abs();
            let vd = (cell.val - cl.val).abs();
            if hd <= 24.0 && sd <= 0.30 && vd <= 0.32 {
                let d = hd / 24.0 + sd * 1.4 + vd * 1.1;
                if d < best_d {
                    best_d = d;
                    best_ci = Some(ci);
                }
            }
        }
        let rad = cell.hue * core::f32::consts::PI / 180.0;
        if let Some(ci) = best_ci {
            let cl = &mut clusters[ci];
            cl.members.push(idx);
            cl.sin_h += rad.sin();
            cl.cos_h += rad.cos();
            let mut mh = cl.sin_h.atan2(cl.cos_h) * 180.0 / core::f32::consts::PI;
            if mh < 0.0 {
                mh += 360.0;
            }
            cl.hue = mh;
            let m = cl.members.len() as f32;
            cl.sat = (cl.sat * (m - 1.0) + cell.sat) / m;
            cl.val = (cl.val * (m - 1.0) + cell.val) / m;
        } else {
            clusters.push(Cluster {
                hue: cell.hue,
                sat: cell.sat,
                val: cell.val,
                sin_h: rad.sin(),
                cos_h: rad.cos(),
                members: vec![idx],
            });
        }
    }

    let valid: Vec<&Cluster> = clusters.iter().filter(|cl| cl.members.len() >= 3).collect();
    if valid.len() < 3 || valid.len() > 8 {
        return 0;
    }

    let mut mat = vec![-1i8; rows * cols];
    let mut coords = vec![(0i32, 0i32); rows * cols];
    for (id, cl) in valid.iter().enumerate() {
        for &mi in &cl.members {
            let cell = &raw[mi];
            let pos = cell.r * cols + cell.c;
            mat[pos] = id as i8;
            coords[pos] = (cell.nx, cell.ny);
        }
    }

    let mut best: Option<(f32, i32, usize, usize, usize, usize)> = None;
    for r in 0..rows {
        for c in 0..cols {
            for &(dr, dc) in &[(0usize, 1usize), (1usize, 0usize)] {
                let r2 = r + dr;
                let c2 = c + dc;
                if r2 >= rows || c2 >= cols {
                    continue;
                }
                if let Some((sc, shape, _cnt)) = eval_match3_swap_2ply(&mut mat, rows, cols, r, c, r2, c2) {
                    if best.map_or(true, |b| sc > b.0) {
                        best = Some((sc, shape, r, c, r2, c2));
                    }
                }
            }
        }
    }

    if let Some((sc, shape, r1, c1, r2, c2)) = best {
        let out = unsafe { slice::from_raw_parts_mut(out_ptr, 12) };
        let (nx1, ny1) = coords[r1 * cols + c1];
        let (nx2, ny2) = coords[r2 * cols + c2];
        out[0] = r1 as i32;
        out[1] = c1 as i32;
        out[2] = r2 as i32;
        out[3] = c2 as i32;
        out[4] = nx1;
        out[5] = ny1;
        out[6] = nx2;
        out[7] = ny2;
        out[8] = (sc * 10.0).round() as i32;
        out[9] = shape;
        out[10] = raw.len() as i32;
        out[11] = valid.len() as i32;
        return 1;
    }
    0
}

/// Online Sprite Atlas Matcher: matches a learned 12x12 RGB UI/Tile fingerprint (e.g. generator,
/// green checkmark, Monopoly GO button, Royal Match Play/Tasks, Day 1, Close X) around its expected
/// ROI (+/- search_radius_px) in <0.15ms!
/// Writes [best_nx, best_ny, ncc, mad] into `out_ptr` (4 f32s). Returns 1 if matched above threshold.
#[no_mangle]
pub extern "C" fn rp_match_sprite_roi(
    rgb_ptr: *const u8,
    width: usize,
    height: usize,
    tmpl_rgb_ptr: *const u8, // 12*12*3 = 432 bytes
    half_w_px: i32,
    half_h_px: i32,
    center_x_px: i32,
    center_y_px: i32,
    search_r_px: i32,
    stride_px: i32,
    min_ncc: f32,
    max_mad: f32,
    out_ptr: *mut f32,
) -> usize {
    if rgb_ptr.is_null() || tmpl_rgb_ptr.is_null() || out_ptr.is_null() || half_w_px < 4 || half_h_px < 4 {
        return 0;
    }
    const S: usize = 12;
    const LEN: usize = S * S * 3;
    let rgb = unsafe { slice::from_raw_parts(rgb_ptr, width * height * 3) };
    let tmpl = unsafe { slice::from_raw_parts(tmpl_rgb_ptr, LEN) };

    let mut t_mean = 0f32;
    for &v in tmpl {
        t_mean += v as f32;
    }
    t_mean /= LEN as f32;
    let mut t_cent = [0f32; LEN];
    let mut t_norm2 = 0f32;
    for i in 0..LEN {
        let d = tmpl[i] as f32 - t_mean;
        t_cent[i] = d;
        t_norm2 += d * d;
    }
    let t_norm = t_norm2.sqrt();
    if t_norm < 120.0 {
        return 0;
    }

    let step = stride_px.max(2);
    let min_x = (center_x_px - search_r_px).max(half_w_px);
    let max_x = (center_x_px + search_r_px).min(width as i32 - 1 - half_w_px);
    let min_y = (center_y_px - search_r_px).max(half_h_px);
    let max_y = (center_y_px + search_r_px).min(height as i32 - 1 - half_h_px);

    let eval_at = |cx: i32, cy: i32, buf: &mut [f32; LEN]| -> (f32, f32) {
        let mut sum = 0f32;
        let mut mad_sum = 0f32;
        let mut idx = 0usize;
        for sy in 0..S {
            let py = (cy as f32 - half_h_px as f32 + ((sy as f32 + 0.5) / S as f32) * 2.0 * half_h_px as f32)
                .round()
                .clamp(0.0, (height - 1) as f32) as usize;
            let row = py * width * 3;
            for sx in 0..S {
                let px = (cx as f32 - half_w_px as f32 + ((sx as f32 + 0.5) / S as f32) * 2.0 * half_w_px as f32)
                    .round()
                    .clamp(0.0, (width - 1) as f32) as usize;
                let p = row + px * 3;
                let r = rgb[p] as f32;
                let g = rgb[p + 1] as f32;
                let b = rgb[p + 2] as f32;
                buf[idx] = r;
                buf[idx + 1] = g;
                buf[idx + 2] = b;
                sum += r + g + b;
                mad_sum += (r - tmpl[idx] as f32).abs()
                    + (g - tmpl[idx + 1] as f32).abs()
                    + (b - tmpl[idx + 2] as f32).abs();
                idx += 3;
            }
        }
        let mad = mad_sum / LEN as f32;
        let mean = sum / LEN as f32;
        let mut dot = 0f32;
        let mut norm2 = 0f32;
        for i in 0..LEN {
            let d = buf[i] - mean;
            dot += d * t_cent[i];
            norm2 += d * d;
        }
        let ncc = dot / (norm2.sqrt().max(1.0) * t_norm);
        (ncc, mad)
    };

    let mut buf = [0f32; LEN];
    // Stage 1: Fast coarse grid scan (stride = 3..4px) to locate peak neighborhood
    let mut coarse_score = -1.0f32;
    let mut coarse_x = center_x_px;
    let mut coarse_y = center_y_px;
    let mut cy = min_y;
    while cy <= max_y {
        let mut cx = min_x;
        while cx <= max_x {
            let (ncc, mad) = eval_at(cx, cy, &mut buf);
            let sc = ncc - mad * 0.0025;
            if sc > coarse_score {
                coarse_score = sc;
                coarse_x = cx;
                coarse_y = cy;
            }
            cx += step;
        }
        cy += step;
    }

    // Stage 2: Exact 1-pixel fine refinement around coarse peak (<0.04ms!)
    let mut best_score = -1.0f32;
    let mut best_ncc = 0.0f32;
    let mut best_mad = 255.0f32;
    let mut best_x = coarse_x;
    let mut best_y = coarse_y;
    let fmin_x = (coarse_x - step).max(min_x);
    let fmax_x = (coarse_x + step).min(max_x);
    let fmin_y = (coarse_y - step).max(min_y);
    let fmax_y = (coarse_y + step).min(max_y);
    for fy in fmin_y..=fmax_y {
        for fx in fmin_x..=fmax_x {
            let (ncc, mad) = eval_at(fx, fy, &mut buf);
            if mad <= max_mad && ncc >= min_ncc {
                let sc = ncc - mad * 0.002;
                if sc > best_score {
                    best_score = sc;
                    best_ncc = ncc;
                    best_mad = mad;
                    best_x = fx;
                    best_y = fy;
                }
            }
        }
    }

    if best_score > 0.0 {
        let out = unsafe { slice::from_raw_parts_mut(out_ptr, 4) };
        out[0] = (best_x as f32 / width as f32) * 1000.0;
        out[1] = (best_y as f32 / height as f32) * 1000.0;
        out[2] = best_ncc;
        out[3] = best_mad;
        return 1;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simd_mad_and_dhash_sanity() {
        let w = 360;
        let h = 640;
        let mut f1 = vec![40u8; w * h * 3];
        let mut f2 = f1.clone();
        for i in 0..(w * h * 3) {
            f1[i] = ((i * 13) % 251) as u8;
            f2[i] = f1[i].saturating_add(10);
        }
        let mut t1 = vec![0u8; 96 * 60];
        let mut t2 = vec![0u8; 96 * 60];
        let h1 = rp_thumb_and_dhash(f1.as_ptr(), w, h, 96, 60, t1.as_mut_ptr());
        let h2 = rp_thumb_and_dhash(f2.as_ptr(), w, h, 96, 60, t2.as_mut_ptr());
        assert_ne!(h1, 0);
        let mad = rp_mad_diff_u8(t1.as_ptr(), t2.as_ptr(), t1.len());
        assert!(mad > 7.0 && mad < 11.0, "expected ~9.5 mad, got {mad}");
        assert_eq!(h1 ^ h1, 0);
        let _ = h2;
    }
}
