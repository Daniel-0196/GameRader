// Pure-Node zero-VLM Tier-1 Match-3 Swap Solver (Royal Match & generic Match-3 games).
// Inspired by open-source unsupervised color-clustering + 1-ply shape-heuristic solvers
// (hampter-o7/match_three_solver, AlexKutepov/Match3-algorithm-TS, artificial/match3_solver).
// Runs in ~3-6ms CPU with 0 GPU, 0 OpenCV, and 0.00 RMB VLM cost once board grid is known.

function rgbToHsv(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const mx = Math.max(rn, gn, bn);
  const mn = Math.min(rn, gn, bn);
  const d = mx - mn;
  let h = 0;
  if (d > 1e-5) {
    if (mx === rn) h = ((gn - bn) / d) % 6;
    else if (mx === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = mx > 1e-5 ? d / mx : 0;
  return { h, s, v: mx };
}

function hueDist(h1, h2) {
  const d = Math.abs(h1 - h2);
  return d > 180 ? 360 - d : d;
}

/**
 * Evaluate all match formations created by swapping two cells on a discrete 2D gem matrix.
 * Recognizes Royal Match booster formations:
 *   - 5+ in a line -> Light Ball (100)
 *   - T-shape / L-shape intersection -> TNT Bomb (75)
 *   - 2x2 square -> Propeller (65)
 *   - 4 in a line -> Rocket (55)
 *   - 3 in a line -> Standard Match-3 (25)
 * Plus obstacle-adjacent bonus (clearing crates/grass/ice marked as -1) and gravity cascade bonus.
 */
export function evaluateMatch3Matrix(matrix, r1, c1, r2, c2) {
  const rows = matrix.length;
  const cols = matrix[0]?.length || 0;
  const a = matrix[r1]?.[c1] ?? -1;
  const b = matrix[r2]?.[c2] ?? -1;
  if (a < 0 || b < 0 || a === b) return null;

  // Apply temporary swap
  matrix[r1][c1] = b;
  matrix[r2][c2] = a;

  let bestScore = 0;
  let bestShape = null;
  let totalMatched = 0;
  const matchedSet = new Set();

  const inspectOrigin = (or, oc) => {
    const id = matrix[or][oc];
    if (id < 0) return;

    // Horizontal run through (or, oc)
    let cL = oc, cR = oc;
    while (cL > 0 && matrix[or][cL - 1] === id) cL--;
    while (cR < cols - 1 && matrix[or][cR + 1] === id) cR++;
    const hLen = cR - cL + 1;

    // Vertical run through (or, oc)
    let rU = or, rD = or;
    while (rU > 0 && matrix[rU - 1][oc] === id) rU--;
    while (rD < rows - 1 && matrix[rD + 1][oc] === id) rD++;
    const vLen = rD - rU + 1;

    // 2x2 Royal Match Propeller check containing (or, oc)
    let hasSquare = false;
    const sqCells = [];
    for (let dr = -1; dr <= 0; dr++) {
      for (let dc = -1; dc <= 0; dc++) {
        const sr = or + dr, sc = oc + dc;
        if (sr >= 0 && sc >= 0 && sr + 1 < rows && sc + 1 < cols) {
          if (
            matrix[sr][sc] === id &&
            matrix[sr][sc + 1] === id &&
            matrix[sr + 1][sc] === id &&
            matrix[sr + 1][sc + 1] === id
          ) {
            hasSquare = true;
            sqCells.push([sr, sc], [sr, sc + 1], [sr + 1, sc], [sr + 1, sc + 1]);
          }
        }
      }
    }

    if (hLen < 3 && vLen < 3 && !hasSquare) return;

    const cells = [];
    if (hLen >= 3) for (let c = cL; c <= cR; c++) cells.push([or, c]);
    if (vLen >= 3) for (let r = rU; r <= rD; r++) cells.push([r, oc]);
    if (hasSquare) for (const pt of sqCells) cells.push(pt);

    let shape = 'match3';
    let score = 25;
    if (hLen >= 5 || vLen >= 5) {
      shape = 'light_ball_5';
      score = 100;
    } else if (hLen >= 3 && vLen >= 3) {
      shape = 'tnt_TL';
      score = 75;
    } else if (hasSquare) {
      shape = 'propeller_2x2';
      score = 65;
    } else if (hLen === 4 || vLen === 4) {
      shape = 'rocket_4';
      score = 55;
    }

    for (const [mr, mc] of cells) matchedSet.add(`${mr},${mc}`);
    if (score > bestScore) {
      bestScore = score;
      bestShape = shape;
    } else if (score > 0) {
      // Double-sided swap creates TWO matches simultaneously!
      bestScore += Math.round(score * 0.6);
    }
  };

  inspectOrigin(r1, c1);
  inspectOrigin(r2, c2);

  // Revert swap before returning
  matrix[r1][c1] = a;
  matrix[r2][c2] = b;

  if (!bestShape || matchedSet.size < 3) return null;
  totalMatched = matchedSet.size;

  // Obstacle-clearing bonus (adjacent -1 cells like crates/ice/cupboards) + lower-row gravity cascade bonus
  let blockerTouches = 0;
  const touchedBlockers = new Set();
  let rowSum = 0;
  for (const key of matchedSet) {
    const [mr, mc] = key.split(',').map(Number);
    rowSum += mr;
    for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const nr = mr + dr, nc = mc + dc;
      if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && matrix[nr][nc] === -1) {
        touchedBlockers.add(`${nr},${nc}`);
      }
    }
  }
  blockerTouches = touchedBlockers.size;
  const avgRowRatio = rows > 1 ? (rowSum / totalMatched) / (rows - 1) : 0.5;
  const finalScore = Number((bestScore + blockerTouches * 12 + avgRowRatio * 8 + (totalMatched - 3) * 4).toFixed(1));
  return { shape: bestShape, score: finalScore, matchedCount: totalMatched, blockerTouches };
}

/**
 * Unsupervised HSV + appearance clustering of a Match-3 board grid into discrete gem classes,
 * followed by 1-ply swap simulation to pick the highest-value safe swap (0 VLM calls).
 */
export function findLocalMatch3Swap(frame, grid, excludedSwaps = new Set()) {
  if (!grid || !Number.isInteger(grid.cols) || !Number.isInteger(grid.rows)) return null;
  if (grid.cols < 5 || grid.cols > 10 || grid.rows < 5 || grid.rows > 11) return null;
  const { width, height, rgb } = frame;
  const gx0 = (grid.x0 / 1000) * width;
  const gy0 = (grid.y0 / 1000) * height;
  const gx1 = (grid.x1 / 1000) * width;
  const gy1 = (grid.y1 / 1000) * height;
  const cellW = (gx1 - gx0) / grid.cols;
  const cellH = (gy1 - gy0) / grid.rows;
  if (cellW < 20 || cellH < 20 || cellW > 180 || cellH > 180) return null;

  const S = 8;
  const rawCells = [];
  const matrix = Array.from({ length: grid.rows }, () => new Array(grid.cols).fill(-1));
  let vividCount = 0;

  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      const cx = gx0 + (c + 0.5) * cellW;
      const cy = gy0 + (r + 0.5) * cellH;
      const rx = cellW * 0.28;
      const ry = cellH * 0.28;

      let sinH = 0, cosH = 0, satSum = 0, valSum = 0, hiSat = 0;
      let lumSum = 0, lumSum2 = 0, wSum = 0;
      const vec = new Float32Array(S * S * 3);
      let idx = 0;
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
          const { h, s, v } = rgbToHsv(R, G, B);
          satSum += s; valSum += v;
          if (s >= 0.36 && v >= 0.28) {
            const rad = (h * Math.PI) / 180;
            const w = s * v;
            sinH += Math.sin(rad) * w;
            cosH += Math.cos(rad) * w;
            wSum += w;
            hiSat++;
          }
        }
      }
      const n = S * S;
      const meanSat = satSum / n;
      const meanVal = valSum / n;
      const hiSatRatio = hiSat / n;
      const meanL = lumSum / n;
      const stdL = Math.sqrt(Math.max(0, lumSum2 / n - meanL * meanL));
      if (wSum > 0.2 && meanSat >= 0.26 && hiSatRatio >= 0.22 && meanVal >= 0.26 && stdL >= 3) {
        let meanHue = (Math.atan2(sinH, cosH) * 180) / Math.PI;
        if (meanHue < 0) meanHue += 360;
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
        vividCount++;
        rawCells.push({
          r, c,
          nx: Math.round((cx / width) * 1000),
          ny: Math.round((cy / height) * 1000),
          hue: meanHue,
          sat: meanSat,
          val: meanVal,
          centered,
          norm: Math.sqrt(norm2) || 1,
        });
      }
    }
  }

  const totalCells = grid.rows * grid.cols;
  if (vividCount < Math.max(12, Math.floor(totalCells * 0.36))) return null;

  // Unsupervised greedy agglomerative clustering in circular HSV + appearance space
  const clusters = [];
  for (const cell of rawCells) {
    let bestCluster = -1;
    let bestDist = Infinity;
    for (let ci = 0; ci < clusters.length; ci++) {
      const cl = clusters[ci];
      const hd = hueDist(cell.hue, cl.hue);
      const sd = Math.abs(cell.sat - cl.sat);
      const vd = Math.abs(cell.val - cl.val);
      if (hd <= 24 && sd <= 0.30 && vd <= 0.32) {
        let dot = 0;
        for (let k = 0; k < cell.centered.length; k++) dot += cell.centered[k] * cl.rep.centered[k];
        const ncc = dot / (cell.norm * cl.rep.norm);
        const dist = hd / 24 + sd * 1.4 + vd * 1.1 + Math.max(0, 0.75 - ncc) * 0.8;
        if (dist < bestDist) {
          bestDist = dist;
          bestCluster = ci;
        }
      }
    }
    if (bestCluster >= 0) {
      const cl = clusters[bestCluster];
      cl.members.push(cell);
      const rad = (cell.hue * Math.PI) / 180;
      cl.sinH += Math.sin(rad);
      cl.cosH += Math.cos(rad);
      let mh = (Math.atan2(cl.sinH, cl.cosH) * 180) / Math.PI;
      if (mh < 0) mh += 360;
      cl.hue = mh;
      const m = cl.members.length;
      cl.sat = ((cl.sat * (m - 1)) + cell.sat) / m;
      cl.val = ((cl.val * (m - 1)) + cell.val) / m;
    } else {
      const rad = (cell.hue * Math.PI) / 180;
      clusters.push({
        hue: cell.hue,
        sat: cell.sat,
        val: cell.val,
        sinH: Math.sin(rad),
        cosH: Math.cos(rad),
        rep: cell,
        members: [cell],
      });
    }
  }

  // Only keep real gem types (>= 3 tiles on board) and guard against cluttered non-board scenes
  const validClusters = clusters.filter(cl => cl.members.length >= 3);
  if (validClusters.length < 3 || validClusters.length > 8) return null;

  const coordMap = new Map();
  validClusters.forEach((cl, id) => {
    for (const cell of cl.members) {
      matrix[cell.r][cell.c] = id;
      coordMap.set(`${cell.r},${cell.c}`, [cell.nx, cell.ny]);
    }
  });

  // Evaluate every adjacent horizontal & vertical swap
  let best = null;
  for (let r = 0; r < grid.rows; r++) {
    for (let c = 0; c < grid.cols; c++) {
      for (const [dr, dc] of [[0, 1], [1, 0]]) {
        const r2 = r + dr, c2 = c + dc;
        if (r2 >= grid.rows || c2 >= grid.cols) continue;
        const key1 = `${r},${c}<->${r2},${c2}`;
        const key2 = `${r2},${c2}<->${r},${c}`;
        if (excludedSwaps.has(key1) || excludedSwaps.has(key2)) continue;
        const ev = evaluateMatch3Matrix(matrix, r, c, r2, c2);
        if (!ev) continue;
        if (!best || ev.score > best.score) {
          best = {
            ...ev,
            fromCell: [r, c],
            toCell: [r2, c2],
            from: coordMap.get(`${r},${c}`),
            to: coordMap.get(`${r2},${c2}`),
            swapKey: key1,
            gemsDetected: vividCount,
            clusters: validClusters.length,
          };
        }
      }
    }
  }
  return best;
}
