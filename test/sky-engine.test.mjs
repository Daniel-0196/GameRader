import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { budgetStatus, initBudget } from '../budget.mjs';
import { ChangeGate, FrameRing, StallGuard } from '../sky/gate.mjs';
import { SkyMemory } from '../sky/memory.mjs';
import { createSkyPhone, parsePhoneState } from '../sky/phone.mjs';
import {
  assessMergePairCandidate,
  buildZoomCrop,
  decodePng,
  dHash64,
  downscaleRgb,
  encodeJpegRgb,
  encodePngRgb,
  findActiveRegionNorm,
  findAllLocalMergePairs,
  findLocalMergePair,
  frameStats,
  hammingHex64,
  madDiff,
  motionBlocks,
  parseRawScreencap,
  patchMetrics,
  thumbnailGray,
  trackPointerMotion,
} from '../sky/pixels.mjs';
import { sampleSystemMetrics, SkyTelemetry } from '../sky/telemetry.mjs';
import { normToPx, verifyDrag, verifyTap } from '../sky/verify.mjs';
import { evaluateSafety, parseVlmDecision, planWithVlm } from '../sky/vlm.mjs';
import { isStaminaDepleted, RADARPILOT_VERSION, runSkyTurn, selectNextGame } from '../sky/engine.mjs';
import { evaluateSchemeA } from '../sky/focus-runner.mjs';
import { SkyAtlas } from '../sky/atlas.mjs';
import { evaluateMatch3Matrix, findLocalMatch3Swap } from '../sky/match3.mjs';
import { formatGameMiniReport, formatSkyCard, sendSkyCard } from '../sky/notify.mjs';
import { createAdbShell } from '../sky/adb-fast.mjs';
import { isRustCoreActive, rustFindMatch3Swap2Ply, rustFindMerge2Volley, rustMadDiff, rustPatchMetrics } from '../sky/rust-bridge.mjs';
import { skyReview } from '../play.mjs';

function makeSolidFrame(w, h, r, g, b) {
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < rgb.length; i += 3) {
    rgb[i] = r; rgb[i + 1] = g; rgb[i + 2] = b;
  }
  return { width: w, height: h, rgb };
}

function paintRect(frame, x0, y0, rw, rh, fn) {
  const { width, height, rgb } = frame;
  for (let y = Math.max(0, y0); y < Math.min(height, y0 + rh); y++) {
    for (let x = Math.max(0, x0); x < Math.min(width, x0 + rw); x++) {
      const [r, g, b] = fn(x - x0, y - y0);
      const p = (y * width + x) * 3;
      rgb[p] = r; rgb[p + 1] = g; rgb[p + 2] = b;
    }
  }
}

function makeBoardFrame(w = 720, h = 1280, { pairPresent = true, upgraded = false, handOffsetX = 0 } = {}) {
  const f = makeSolidFrame(w, h, 38, 42, 54);
  // Paint subtle grid background
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 7; c++) {
      const shade = (r + c) % 2 === 0 ? 52 : 60;
      paintRect(f, 46 + c * 90, 338 + r * 90, 86, 86, () => [shade, shade + 6, shade + 12]);
    }
  }
  // Identical colorful item texture (strawberry/cake-like pattern) at cell (4,2) & (4,3)
  const itemA = (x, y) => {
    const cx = x - 36, cy = y - 36;
    const d = Math.hypot(cx, cy);
    if (d < 28) return [230, Math.min(255, 60 + Math.round(d * 4)), 75];
    return [70, 90, 85];
  };
  const itemUpgraded = (x, y) => {
    const cx = x - 36, cy = y - 36;
    const d = Math.hypot(cx, cy);
    if (d < 30) return [55, 210, Math.min(255, 180 + Math.round(Math.abs(cx) * 2))];
    return [240, 220, 60];
  };
  // Cell (r=4, c=2): x=46+2*90=226, y=338+4*90=698, center (271, 743)
  // Cell (r=4, c=3): x=46+3*90=316, y=338+4*90=698, center (361, 743)
  if (pairPresent) {
    paintRect(f, 235, 707, 72, 72, itemA);
    paintRect(f, 325, 707, 72, 72, itemA);
  } else if (upgraded) {
    // Source cleared, target upgraded!
    paintRect(f, 325, 707, 72, 72, itemUpgraded);
  }
  if (handOffsetX > 0) {
    // Small white tutorial pointer sliding between the two cells
    paintRect(f, 255 + handOffsetX, 755, 42, 54, () => [250, 250, 250]);
  }
  return f;
}

function makeRawBuffer(frame, headerLen = 16) {
  const out = Buffer.alloc(headerLen + frame.width * frame.height * 4);
  out.writeUInt32LE(frame.width, 0);
  out.writeUInt32LE(frame.height, 4);
  out.writeUInt32LE(1, 8); // RGBA_8888
  for (let i = 0, j = headerLen; i < frame.rgb.length; i += 3, j += 4) {
    out[j] = frame.rgb[i];
    out[j + 1] = frame.rgb[i + 1];
    out[j + 2] = frame.rgb[i + 2];
    out[j + 3] = 255;
  }
  return out;
}

test('pixels: raw screencap (12B & 16B), PNG roundtrip, ChangeGate, dHash, motion, local merge finder', () => {
  const f1 = makeBoardFrame(720, 1280, { pairPresent: true, handOffsetX: 0 });
  const f2 = makeBoardFrame(720, 1280, { pairPresent: true, handOffsetX: 55 });

  // 16-byte & 12-byte Android screencap headers
  for (const hlen of [12, 16]) {
    const parsed = parseRawScreencap(makeRawBuffer(f1, hlen));
    assert.equal(parsed.width, 720);
    assert.equal(parsed.height, 1280);
    assert.equal(madDiff(thumbnailGray(f1), thumbnailGray(parsed)), 0);
  }

  // Downscale + PNG roundtrip + halfRes decode
  const small = downscaleRgb(f1, 360, 640);
  const png = encodePngRgb(small, 3);
  const dec = decodePng(png);
  assert.equal(dec.width, 360);
  assert.equal(dec.height, 640);
  assert.equal(madDiff(thumbnailGray(small), thumbnailGray(dec)), 0);

  const fullPng = encodePngRgb(f1, 1);
  const half = decodePng(fullPng, { halfRes: true });
  assert.equal(half.width, 360);
  assert.equal(half.height, 640);
  assert.equal(half.origWidth, 720);
  assert.equal(half.origHeight, 1280);
  assert.ok(madDiff(thumbnailGray(small), thumbnailGray(half)) <= 1);

  // Motion blocks detect localized tutorial hand
  const motion = motionBlocks(f1, f2);
  assert.equal(motion.localized, true);
  assert.ok(motion.activeCount >= 1 && motion.activeCount <= 12);
  assert.ok(Array.isArray(motion.bboxNorm) && motion.bboxNorm.length === 4);

  // dHash identical on identical frames
  assert.equal(hammingHex64(dHash64(f1), dHash64(f1)), 0);

  // Blank screen check
  assert.equal(frameStats(makeSolidFrame(720, 1280, 0, 0, 0)).isBlank, true);
  assert.equal(frameStats(f1).isBlank, false);

  // Cross-game local merge pair finder finds (4,2) & (4,3)
  const grid = { x0: 64, y0: 264, x1: 939, y1: 686, cols: 7, rows: 6 };
  const best = findLocalMergePair(f1, grid);
  assert.ok(best, 'expected local merge pair');
  assert.deepEqual(best.fromCell, [4, 2]);
  assert.deepEqual(best.toCell, [4, 3]);
  assert.ok(best.ncc >= 0.95);
});

test('verifyDrag distinguishes real merge from unchanged looping hand', () => {
  const before = makeBoardFrame(720, 1280, { pairPresent: true, handOffsetX: 0 });
  const handMid = makeBoardFrame(720, 1280, { pairPresent: true, handOffsetX: 55 });
  const afterMerged = makeBoardFrame(720, 1280, { pairPresent: false, upgraded: true });

  const fromPx = [271, 743];
  const toPx = [361, 743];

  // Unchanged board (only hand moved in one frame then returned) -> NOT verified
  const noChange = verifyDrag(before, handMid, before, fromPx, toPx);
  assert.equal(noChange.verified, false);
  assert.equal(noChange.stage, 'unchanged');

  // Real merge (source cleared + target upgraded across BOTH settled frames) -> VERIFIED
  const merged = verifyDrag(before, afterMerged, afterMerged, fromPx, toPx);
  assert.equal(merged.verified, true);
  assert.equal(merged.stage, 'source-clear-target-changed');
  assert.ok(merged.from.mad >= 20);
  assert.ok(merged.to.mad >= 20);

  // Multi-frame white-hand fade rejection: hand appeared in preFrames[1] & after2 -> min-diff across preFrames stays low!
  const handOnTarget = makeBoardFrame(720, 1280, { pairPresent: true, handOffsetX: 90 });
  const multiReject = verifyDrag([before, handOnTarget], before, handOnTarget, fromPx, toPx);
  assert.equal(multiReject.verified, false);
});

test('v2.2 active spotlight zoom crop and 3-frame colored/white pointer trajectory tracker', () => {
  // 1. Dark-masked tutorial spotlight + white speech bubble at bottom (must separate spotlight from speech bubble!)
  const spot = makeSolidFrame(360, 640, 28, 30, 38);
  paintRect(spot, 110, 320, 180, 160, (x, y) => [175 + (x % 30), 160 + (y % 25), 140]);
  paintRect(spot, 10, 520, 340, 95, () => [248, 248, 250]); // white dialog banner
  const region = findActiveRegionNorm(spot, null);
  assert.ok(region, 'expected bimodal spotlight region');
  assert.equal(region.kind, 'spotlight');
  assert.ok(region.bbox[0] >= 220 && region.bbox[2] <= 880);
  assert.ok(region.bbox[1] >= 440 && region.bbox[3] <= 820);

  const zoomed = buildZoomCrop(spot, region.bbox, 440);
  assert.ok(zoomed.frame.width >= 300 && zoomed.frame.width <= 440);
  assert.ok(zoomed.frame.height >= 200 && zoomed.frame.height <= 440);
  assert.equal(zoomed.bboxNorm.length, 4);

  // 2. 3-frame sliding GREEN arrow (non-white pointer!) -> kind='slide'
  const base1 = makeBoardFrame(360, 640, { pairPresent: true });
  const base2 = makeBoardFrame(360, 640, { pairPresent: true });
  const base3 = makeBoardFrame(360, 640, { pairPresent: true });
  paintRect(base1, 120, 360, 28, 36, () => [40, 215, 70]);
  paintRect(base2, 165, 405, 28, 36, () => [40, 215, 70]);
  paintRect(base3, 210, 450, 28, 36, () => [40, 215, 70]);
  const slide = trackPointerMotion([base1, base2, base3]);
  assert.ok(slide, 'expected 3-frame pointer motion');
  assert.equal(slide.kind, 'slide');
  assert.equal(slide.axis, 'diagonal');
  assert.ok(slide.dist >= 150, `expected long slide distance, got ${slide.dist}`);
  assert.ok(Math.abs(slide.start[0] - 372) < 40 && Math.abs(slide.end[0] - 622) < 40);

  // 2b. 3-frame vertical sliding pointer -> axis='vertical'
  const v1 = makeBoardFrame(360, 640, { pairPresent: true });
  const v2 = makeBoardFrame(360, 640, { pairPresent: true });
  const v3 = makeBoardFrame(360, 640, { pairPresent: true });
  paintRect(v1, 170, 290, 28, 30, () => [245, 210, 175]);
  paintRect(v2, 172, 345, 28, 30, () => [245, 210, 175]);
  paintRect(v3, 174, 400, 28, 30, () => [245, 210, 175]);
  const vSlide = trackPointerMotion([v1, v2, v3]);
  assert.ok(vSlide && vSlide.kind === 'slide' && vSlide.axis === 'vertical');

  // 3. 3-frame pulsing arrow in place -> kind='pulse'
  const p1 = makeBoardFrame(360, 640, { pairPresent: true });
  const p2 = makeBoardFrame(360, 640, { pairPresent: true });
  const p3 = makeBoardFrame(360, 640, { pairPresent: true });
  paintRect(p1, 290, 500, 26, 26, () => [40, 230, 80]);
  paintRect(p2, 294, 506, 26, 26, () => [40, 230, 80]);
  paintRect(p3, 298, 512, 26, 26, () => [40, 230, 80]);
  const pulse = trackPointerMotion([p1, p2, p3]);
  assert.ok(pulse);
  assert.equal(pulse.kind, 'pulse');
  assert.ok(Math.abs(pulse.center[0] - 840) < 45 && Math.abs(pulse.center[1] - 810) < 45);
});

test('gate & ring zero-wipe evicted buffers and guard against repeated failures', () => {
  const ring = new FrameRing(2);
  const gate = new ChangeGate();
  const f1 = makeSolidFrame(120, 200, 10, 20, 30);
  const f2 = makeSolidFrame(120, 200, 100, 110, 120);
  const f3 = makeSolidFrame(120, 200, 200, 210, 220);
  const ref1 = f1.rgb;
  ring.push(f1, gate.check(f1, 1000), 1000);
  ring.push(f2, gate.check(f2, 2000), 2000);
  ring.push(f3, gate.check(f3, 3000), 3000);
  assert.equal(ring.frames.length, 2);
  assert.ok(ref1.every(v => v === 0), 'evicted RGB buffer must be zeroed');

  const stall = new StallGuard();
  const h = dHash64(f2);
  const act = { action: 'drag', from: [376, 580], to: [501, 580] };
  assert.equal(stall.isRepeatedFailure(h, act), false);
  stall.record({ dhash: h, action: act, verified: false, stage: 'unchanged', feedback: 'no change' });
  assert.equal(stall.isRepeatedFailure(h, { action: 'drag', from: [380, 582], to: [505, 578] }), true);
  assert.match(stall.recentFeedback(h), /no change/);
});

test('vlm safety gate hard-blocks payments, ads, accounts, and settles budget cleanly even on HTTP failure', async () => {
  const pay = parseVlmDecision(JSON.stringify({
    scene: 'popup', risk: 'payment', action: 'tap', point: [500, 700], confidence: 0.99, reason: 'Buy $4.99 pack',
  }));
  assert.equal(evaluateSafety(pay).allowed, false);

  const disguised = parseVlmDecision(JSON.stringify({
    scene: 'popup', risk: 'safe', action: 'tap', point: [500, 700], confidence: 0.95, reason: 'Tap to spend 20 gems',
  }));
  assert.equal(evaluateSafety(disguised).allowed, false);
  assert.equal(evaluateSafety(disguised).code, 'forbidden_intent');

  // Match-3 gem swaps & negated safe explanations must NOT false-trigger forbidden_intent
  const m3GemSwap = parseVlmDecision(JSON.stringify({
    scene: 'board', risk: 'safe', action: 'drag', from: [400, 500], to: [500, 500], confidence: 0.95, reason: 'Swap two red gems for 4-in-a-row',
  }));
  assert.equal(evaluateSafety(m3GemSwap).allowed, true);
  const negatedSafe = parseVlmDecision(JSON.stringify({
    scene: 'terms', risk: 'safe', action: 'tap', point: [500, 820], confidence: 0.95, reason: 'Tap Agree; no payment or account risk',
  }));
  assert.equal(evaluateSafety(negatedSafe).allowed, true);

  const safeMerge = parseVlmDecision(JSON.stringify({
    scene: 'tutorial', risk: 'safe', action: 'drag', from: [376, 580], to: [501, 580], duration_ms: 480, confidence: 0.94,
    reason: 'Merge highlighted items', grid: [64, 264, 939, 686, 7, 6],
    event: { name: 'Summer Feast', kind: 'event', countdown: '2d 4h' },
  }));
  assert.equal(evaluateSafety(safeMerge).allowed, true);
  assert.deepEqual(safeMerge.grid, { x0: 64, y0: 264, x1: 939, y1: 686, cols: 7, rows: 6 });
  assert.equal(safeMerge.event.name, 'Summer Feast');

  // Native zoom crop projection ("coord_space": "zoom") -> exact full-screen [0..999]
  const zoomProjected = parseVlmDecision(JSON.stringify({
    scene: 'tutorial', risk: 'safe', coord_space: 'zoom', action: 'drag', from: [500, 350], to: [500, 650], confidence: 0.96,
    reason: 'Merge vertical bowls in zoomed crop',
  }), { zoomBboxNorm: [313, 425, 692, 664], zoomNative: true });
  assert.deepEqual(zoomProjected.from, [503, 509]);
  assert.deepEqual(zoomProjected.to, [503, 580]);

  // Verified badge resolution ("from_badge"/"to_badge") -> exact tile centers
  const badgeResolved = parseVlmDecision(JSON.stringify({
    scene: 'tutorial', risk: 'safe', coord_space: 'full', action: 'drag', from_badge: 'A', to_badge: 'H',
    from: [620, 580], to: [500, 720], confidence: 0.97, reason: 'Merge identical orange cups',
  }), { zoomMarks: [{ label: 'A', nx: 625, ny: 578 }, { label: 'H', nx: 500, ny: 718 }] });
  assert.deepEqual(badgeResolved.from, [625, 578]);
  assert.deepEqual(badgeResolved.to, [500, 718]);

  // Test budget settlement on success AND on HTTP 500 (must NOT deadlock reservedMicros!)
  const vault = mkdtempSync(join(tmpdir(), 'sky-vault-'));
  try {
    initBudget(vault);
    writeFileSync(join(vault, 'pilot-hk.key'), 'sk-testkey1234567890abcdefghij123456', { mode: 0o600 });
    const f = makeBoardFrame(720, 1280);

    // 1. Success call -> settles exact 1 fen
    const okRes = await planWithVlm({
      gameName: 'Tasty Travels',
      frames: [f],
      vault,
      fetchImpl: async () => ({
        ok: true, status: 200, redirected: false,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ scene: 'tutorial', risk: 'safe', action: 'drag', from: [376, 580], to: [501, 580], confidence: 0.95, reason: 'Merge tutorial items' }) } }],
          usage: { prompt_tokens: 620, completion_tokens: 48, total_tokens: 668 },
        }),
      }),
    });
    assert.equal(okRes.feeMicros, 10_000);
    assert.equal(budgetStatus(vault).reservedMicros, 0);
    assert.equal(budgetStatus(vault).spentMicros, 10_000);

    // 2. HTTP 500 -> settles hold conservatively, does NOT leave reservedMicros > 0
    await assert.rejects(() => planWithVlm({
      gameName: 'Tasty Travels',
      frames: [f],
      vault,
      fetchImpl: async () => ({ ok: false, status: 500, redirected: false }),
    }), /VLM_HTTP_500/);
    const afterErr = budgetStatus(vault);
    assert.equal(afterErr.halted, false);
    assert.equal(afterErr.canReserve, true);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('phone driver validates route/identity, supports recent own-input continuity, and aborts on human takeover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sky-phone-'));
  const sessionFile = join(dir, 'session.json');
  const androidId = '0123456789abcdef';
  const digest = createHash('sha256').update(androidId).digest('hex');
  let activityTs = 5_000_000;
  let activityAge = 90_000;
  const f = makeBoardFrame(720, 1280);
  const rawFrame = makeRawBuffer(f, 16);

  const makeExec = () => async (file, args) => {
    if (file === '/usr/sbin/ip') {
      return { stdout: Buffer.from('10.97.42.2 dev grphone src 10.97.42.1\n'), stderr: Buffer.alloc(0) };
    }
    const joined = args.join(' ');
    if (args[0] === 'connect') return { stdout: Buffer.from('connected to 10.97.42.2:5555\n'), stderr: Buffer.alloc(0) };
    if (joined.includes('android_id')) return { stdout: Buffer.from(androidId + '\n'), stderr: Buffer.alloc(0) };
    if (joined.includes('dumpsys window policy')) {
      return {
        stdout: Buffer.from(
          `  showing=false\n  inputRestricted=false\n  mWakefulness=Awake\n  mLastUserActivityTime=${activityTs} (${activityAge} ms ago)\n  mCurrentFocus=Window{abc u0 com.fatmerge.global/com.unity3d.player.UnityPlayerActivity}\n`,
        ),
        stderr: Buffer.alloc(0),
      };
    }
    if (joined.includes('screencap -p')) return { stdout: encodePngRgb(f, 1), stderr: Buffer.alloc(0) };
    if (joined.includes('exec-out screencap')) return { stdout: rawFrame, stderr: Buffer.alloc(0) };
    if (joined.includes('input swipe')) {
      activityTs += 500;
      activityAge = 50;
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  };

  try {
    const phone = createSkyPhone({
      env: { RADAR_PRIVATE_WINDOW: 'unattended', RADAR_DEVICE_SHA256: digest },
      execFile: makeExec(),
      sleep: async () => {},
      sessionFile,
      captureMode: 'raw',
    });
    const tasty = { id: 'tasty', name: 'Tasty Travels', pkg: 'com.fatmerge.global' };
    await phone.beginSession();
    const cap = await phone.capture(tasty);
    assert.equal(cap.mode, 'raw');
    const receipt = await phone.drag(tasty, 271, 743, 361, 743, 480);
    assert.equal(receipt.ok, true);

    // Start a second session immediately (activityAge is 50ms from OUR swipe) -> allowed!
    const phone2 = createSkyPhone({
      env: { RADAR_PRIVATE_WINDOW: 'unattended', RADAR_DEVICE_SHA256: digest },
      execFile: makeExec(),
      sleep: async () => {},
      sessionFile,
      captureMode: 'raw',
    });
    await phone2.beginSession();

    // Now simulate a HUMAN touching the phone (+5000ms jump in activityTs!) -> immediately aborts!
    activityTs += 5000;
    await assert.rejects(() => phone2.capture(tasty), /HUMAN_TAKEOVER/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end runSkyTurn: Tasty tutorial merge -> verified -> Tier-1 local merge (0 VLM) -> play-cli bridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sky-e2e-'));
  const memoryPath = join(dir, 'sky-memory.json');
  const telemetryPath = join(dir, 'sky-telemetry.json');
  const shotsDir = join(dir, 'sky-shots');

  let boardState = 'tutorial';
  let frameTick = 0;
  let vlmCallCount = 0;

  // Board 1: tutorial pair at (4,2)->(4,3)
  // Board 2: after merge #1, another matching pair at (2,1)->(2,2) so Tier-1 local scanner handles it with 0 VLM!
  function renderState() {
    frameTick++;
    if (boardState === 'tutorial') {
      return makeBoardFrame(720, 1280, { pairPresent: true, handOffsetX: frameTick % 2 === 0 ? 50 : 0 });
    }
    if (boardState === 'after_merge_1') {
      const f = makeBoardFrame(720, 1280, { pairPresent: false, upgraded: true });
      // Add a second identical bright sprite pair at (2,1) and (2,2)
      const itemB = (x, y) => Math.hypot(x - 36, y - 36) < 26 ? [40, 180 + (x % 30), 235] : [54, 60, 66];
      paintRect(f, 46 + 1 * 90 + 9, 338 + 2 * 90 + 9, 72, 72, itemB);
      paintRect(f, 46 + 2 * 90 + 9, 338 + 2 * 90 + 9, 72, 72, itemB);
      return f;
    }
    return makeBoardFrame(720, 1280, { pairPresent: false, upgraded: true });
  }

  const fakePhone = {
    getCaptureMode: () => 'raw',
    async launch() { return { launched: false, alreadyForeground: true }; },
    async getState() { return { pkg: 'com.fatmerge.global', sensitive: false }; },
    async capture() { return { ...renderState(), captureMs: 65, mode: 'raw' }; },
    async drag(game, x1, y1, x2, y2, durationMs) {
      if (boardState === 'tutorial' && Math.hypot(x1 - 271, y1 - 743) < 40 && Math.hypot(x2 - 361, y2 - 743) < 40) {
        boardState = 'after_merge_1';
      } else if (boardState === 'after_merge_1') {
        boardState = 'after_merge_2';
      }
      return { ok: true, kind: 'drag', coords: [x1, y1, x2, y2], durationMs, sentAt: new Date().toISOString(), actMs: 510 };
    },
    async tap() { return { ok: true, kind: 'tap', coords: [360, 640], sentAt: new Date().toISOString(), actMs: 40 }; },
    async back() { return { ok: true, kind: 'back', sentAt: new Date().toISOString(), actMs: 40 }; },
  };

  try {
    const result = await runSkyTurn({
      device: { apps: [{ game: 'tasty', playInstalled: true, version: '70.0.0' }] },
      phone: fakePhone,
      sleep: async () => {},
      vlmReadyCheck: () => ({ ready: true }),
      vlmPlanner: async () => {
        vlmCallCount++;
        return {
          decision: {
            scene: 'board',
            risk: 'safe',
            action: 'drag',
            from: [376, 580],
            to: [501, 580],
            point: null,
            durationMs: 480,
            confidence: 0.96,
            reason: 'Merge highlighted items',
            grid: { x0: 64, y0: 264, x1: 939, y1: 686, cols: 7, rows: 6 },
            event: { name: 'Travel Album', kind: 'album', countdown: '5d 12h' },
          },
          vlmMs: 1120,
          feeMicros: 10_000,
          tokens: { in: 680, out: 65 },
        };
      },
      memoryPath,
      telemetryPath,
      shotsDir,
      maxSteps: 2,
      maxVlmCalls: 2,
    });

    assert.equal(result.game, 'tasty');
    assert.equal(result.actionsSent, 2);
    assert.equal(result.actionsConfirmed, 2);
    // Step 1 used VLM (1 call) & learned grid; Step 2 used Tier-1 Local Merge Scanner (0 VLM calls)!
    assert.equal(vlmCallCount, 1);
    assert.equal(result.steps[0].tier, 'vlm');
    assert.equal(result.steps[0].verify.verified, true);
    assert.equal(result.steps[1].tier, 'tier1');
    assert.equal(result.steps[1].verify.verified, true);
    assert.equal(result.memory.mergesConfirmed, 2);
    assert.equal(result.memory.events[0].name, 'Travel Album');

    // Verify real screenshot files & play-cli bridge export
    const tel = new SkyTelemetry({ telemetryPath, shotsDir });
    const exported = tel.exportLatestShots();
    assert.equal(exported.inline, true);
    assert.ok(existsSync(join(shotsDir, exported.before.file)));
    assert.ok(existsSync(join(shotsDir, exported.after.file)));

    const bridge = skyReview({
      sky: { engine: 'sky-engine/v1', games: { tasty: result.memory }, telemetry: tel.summary() },
      skyShots: exported,
    });
    assert.equal(bridge.schema, 'sky-play-bridge/v1');
    assert.equal(bridge.playEvidence.verdict, 'PASS');
    assert.equal(bridge.playEvidence.metrics.confirmed, 2);
    assert.equal(bridge.hasRealScreenshots, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local performance benchmark: pure-Node vision pipeline speed & memory footprint', () => {
  const beforeMem = sampleSystemMetrics();
  const f1 = makeBoardFrame(720, 1280, { pairPresent: true, handOffsetX: 0 });
  const f2 = makeBoardFrame(720, 1280, { pairPresent: false, upgraded: true });
  const grid = { x0: 64, y0: 264, x1: 939, y1: 686, cols: 7, rows: 6 };

  const tGate = performance.now();
  const th1 = thumbnailGray(f1);
  const th2 = thumbnailGray(f2);
  const mad = madDiff(th1, th2);
  const hash = dHash64(f1);
  const gateMs = performance.now() - tGate;

  const tEncode = performance.now();
  const scaled = downscaleRgb(f1, 360, 640);
  const png = encodePngRgb(scaled, 3);
  const encodeMs = performance.now() - tEncode;

  const tScan = performance.now();
  const pair = findLocalMergePair(f1, grid);
  const scanMs = performance.now() - tScan;

  const tVerify = performance.now();
  const ver = verifyDrag(f1, f2, f2, [271, 743], [361, 743]);
  const verifyMs = performance.now() - tVerify;

  const afterMem = sampleSystemMetrics();
  assert.ok(mad >= 0 && hash.length === 16 && png.length > 500 && pair && ver.verified);
  // Sanity bounds for low-spec CPU
  assert.ok(gateMs < 50, `ChangeGate+dHash too slow: ${gateMs.toFixed(1)}ms`);
  assert.ok(encodeMs < 250, `Downscale+PNG too slow: ${encodeMs.toFixed(1)}ms`);
  assert.ok(scanMs < 50, `Local merge scan too slow: ${scanMs.toFixed(1)}ms`);
  assert.ok(verifyMs < 50, `VerifyDrag too slow: ${verifyMs.toFixed(1)}ms`);
  assert.ok(afterMem.peakRssMiB < 220, `Peak RSS too high: ${afterMem.peakRssMiB} MiB`);
  console.log(
    `[SkyEngine Bench] gate+dHash=${gateMs.toFixed(2)}ms | downscale+PNG(${(png.length / 1024).toFixed(1)}KB)=${encodeMs.toFixed(1)}ms | localScan=${scanMs.toFixed(2)}ms | verifyDrag=${verifyMs.toFixed(2)}ms | idleRSS=${beforeMem.rssMiB}MiB | peakRSS=${afterMem.peakRssMiB}MiB`,
  );
});

test('sky/notify formats rich Feishu progress & budget card and posts safely to verified webhook only', async () => {
  const status = {
    sky: {
      engine: 'sky-engine/v1',
      budget: { limitRmb: 30, spentRmb: 0.78, availableRmb: 29.22, reservedRmb: 0, requests: 78, expiresAt: '2027-01-15T00:00:00Z', halted: false, expired: false, canReserve: true },
      games: {
        tasty: { stage: 'active_play', mergesConfirmed: 12, actionsConfirmed: 14, grid: { cols: 7, rows: 9, verified: true }, events: [{ name: 'Winter Feast', countdown: '2d 5h' }], lastRunAt: '2026-12-16T04:43:18Z', lastBlocker: null },
        foodstars: { stage: 'active_play', mergesConfirmed: 4, actionsConfirmed: 18, grid: null, events: [], lastRunAt: '2026-12-16T04:58:19Z', lastBlocker: null },
        gossip: { stage: 'onboarding', mergesConfirmed: 0, actionsConfirmed: 0, grid: null, events: [], lastRunAt: '2026-12-16T03:07:43Z', lastBlocker: { code: 'app_blank' } },
      },
      telemetry: {
        totals: { turns: 36, steps: 112, vlmCalls: 75, tier0Hits: 29, tier1Hits: 8, costMicros: 750000, actionsSent: 108, actionsConfirmed: 32, mergesConfirmed: 16, vlmSaveRatio: 0.33, avgCostFenPerAction: 0.69 },
        today: { day: '2026-12-16', turns: 36, mergesConfirmed: 16, actionsConfirmed: 32, costMicros: 750000 },
        latestRun: { idleRssMiB: 58.4, peakRssMiB: 122.7, sysTotalMiB: 895, sysFreeMiB: 459, cpuMs: 2138 },
        recentSteps: [{ at: '2026-12-16T04:42:55Z', game: 'tasty', tier: 'tier1', action: 'drag', verify: { verified: true }, reason: 'tier1_fast_merge' }],
      },
    },
  };
  const card = formatSkyCard(status, {
    prevState: { turns: 34, mergesConfirmed: 14, actionsConfirmed: 29, costMicros: 710000, games: { tasty: { mergesConfirmed: 10, actionsConfirmed: 12 } } },
    timerInfo: 'gr-observer.timer 运行中（下次 13:12 CST）',
  });
  assert.equal(card.header.template, 'green');
  const txt = JSON.stringify(card);
  assert.match(txt, /¥0\.78/);
  assert.match(txt, /¥29\.22/);
  assert.match(txt, /Winter Feast/);
  assert.match(txt, /\+2/);

  // Rejects non-Feishu URLs and posts valid Feishu webhook cleanly
  await assert.rejects(() => sendSkyCard(card, { webhook: 'https://evil.example/hook' }), /SKY_WEBHOOK_INVALID/);
  let posted = null;
  const ok = await sendSkyCard(card, {
    webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/11111111-2222-3333-4444-555555555555',
    fetchImpl: async (url, init) => {
      posted = { url, body: JSON.parse(init.body) };
      return { ok: true, status: 200, json: async () => ({ code: 0 }) };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(posted.body.msg_type, 'interactive');
});

test('6-game rotation, 30-min cadence gating, and H.264 clip export', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sky-v212-'));
  try {
    const mem = new SkyMemory(join(dir, 'mem.json'));
    // Fairly rotates across all 6 target games by oldest lastRunAt
    const all6 = ['tasty', 'foodstars', 'flambe', 'yumtopia', 'royalmatch', 'monopolygo'];
    mem.touchRun('tasty', '2026-12-16T05:00:00Z');
    mem.touchRun('foodstars', '2026-12-16T05:30:00Z');
    const next = selectNextGame(all6, mem);
    assert.equal(next.id, 'flambe');
    mem.save();

    // 30-minute cadence gate skips intermediate 15-min timer wakeup cleanly with 0 ADB/VLM calls
    const recentMem = new SkyMemory(join(dir, 'mem2.json'));
    recentMem.touchRun('tasty', new Date(Date.now() - 10 * 60_000).toISOString());
    recentMem.save();
    const gated = await runSkyTurn({
      device: { apps: [{ game: 'tasty', playInstalled: true, version: '70.0.0' }] },
      memoryPath: join(dir, 'mem2.json'),
      telemetryPath: join(dir, 'tel2.json'),
      shotsDir: join(dir, 'shots2'),
      minTurnIntervalMs: 27 * 60_000,
    });
    assert.equal(gated.stage, 'cadence_wait');
    assert.equal(gated.skipped, true);
    assert.equal(gated.vlmCalls, 0);

    // Clip save & inline export
    const tel = new SkyTelemetry({ telemetryPath: join(dir, 'tel3.json'), shotsDir: join(dir, 'shots3') });
    const fakeH264 = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x67, 0x42]), Buffer.alloc(6000, 0x11)]);
    const saved = tel.saveClip({ h264: fakeH264, game: 'tasty', seconds: 10, width: 368, height: 640 });
    assert.equal(saved.game, 'tasty');
    const exp = tel.exportLatestClip();
    assert.equal(exp.inline, true);
    assert.equal(Buffer.from(exp.h264Base64, 'base64').length, fakeH264.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v3.0 Tier-1 Match-3 swap solver, Meta-Play Tips/UIGraph, and genre-native Feishu reporting', () => {
  // 1. Matrix evaluator detects Royal Match booster shapes (Light Ball 5 > TNT T/L > Propeller 2x2 > Rocket 4 > Match-3)
  const mProp = [
    [0, 0, 1, 2, 3],
    [0, 2, 0, 1, 4],
    [3, 1, 4, 2, 1],
    [4, 2, 3, 4, 0],
    [1, 3, 2, 0, 4],
  ];
  const propEv = evaluateMatch3Matrix(mProp, 1, 1, 1, 2);
  assert.equal(propEv.shape, 'propeller_2x2');
  assert.ok(propEv.score >= 65);

  // 2. Unsupervised HSV clustering on a synthetic 6x6 Royal Match portrait board finds a 4-in-a-row Rocket swap at 0 VLM!
  const f = makeSolidFrame(360, 640, 26, 32, 46);
  const palette = [
    [225, 45, 55],   // 0: Red Crown
    [45, 130, 235],  // 1: Blue Shield
    [45, 200, 75],   // 2: Green Leaf
    [240, 205, 35],  // 3: Yellow Book
    [215, 70, 215],  // 4: Pink Gem
  ];
  // Carefully constructed 6x6 board: zero pre-existing 3-matches, ONE 4-in-a-row vertical Rocket at col 2 by swapping (2,2)<->(2,3)
  const layout = [
    [0, 1, 0, 2, 3, 4],
    [1, 2, 0, 3, 4, 1],
    [2, 3, 4, 0, 1, 2], // swap (2,2)=4 <-> (2,3)=0 makes col 2 all Red (0) at rows 0,1,2,3 -> rocket_4!
    [3, 4, 0, 1, 2, 3],
    [4, 0, 1, 2, 3, 4],
    [1, 2, 3, 4, 0, -1], // bottom-right crate blocker (-1)
  ];
  const gx0 = 30, gy0 = 160, cell = 50;
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      const id = layout[r][c];
      const base = id >= 0 ? palette[id] : [132, 118, 102]; // wooden crate
      paintRect(f, gx0 + c * cell + 5, gy0 + r * cell + 5, cell - 10, cell - 10, (x, y) => {
        const shade = ((x + y) % 5 === 0) ? 18 : 0;
        return [Math.min(255, base[0] + shade), Math.min(255, base[1] + shade), Math.min(255, base[2] + shade)];
      });
    }
  }
  const grid = {
    x0: Math.round((gx0 / 360) * 1000),
    y0: Math.round((gy0 / 640) * 1000),
    x1: Math.round(((gx0 + 6 * cell) / 360) * 1000),
    y1: Math.round(((gy0 + 6 * cell) / 640) * 1000),
    cols: 6,
    rows: 6,
    verified: true,
  };
  const swap = findLocalMatch3Swap(f, grid);
  assert.ok(swap, 'expected Tier-1 Match-3 swap');
  assert.equal(swap.shape, 'rocket_4');
  assert.deepEqual(swap.fromCell, [2, 2]);
  assert.deepEqual(swap.toCell, [2, 3]);

  // 3. Genre-native Memory & Feishu Card (Royal Match = 消除/城堡Meta, Monopoly GO! = 掷骰/地标Meta; NO "合成"!)
  const dir = mkdtempSync(join(tmpdir(), 'sky-v3-'));
  try {
    const mem = new SkyMemory(join(dir, 'mem.json'));
    mem.recordOutcome('royalmatch', { dhash: '0123456789abcdef', scene: 'board', prevScene: 'meta', action: 'drag', from: [400, 500], to: [500, 500], verified: true, stage: 'source-clear-target-changed', reason: 'tier1_match3_rocket_4' });
    mem.recordOutcome('royalmatch', { dhash: '1123456789abcdef', scene: 'meta', prevScene: 'board', action: 'tap', point: [500, 820], verified: true, stage: 'screen-changed', reason: 'Tap Castle Tasks to renovate throne room' });
    mem.recordProgress('royalmatch', { level: 'Level 12', metaGoal: '装修城堡大厅 2/5', resources: '星星 3' });
    mem.recordTip('royalmatch', 'Tap green Level button on Castle hub to launch next match-3 stage');

    mem.recordOutcome('monopolygo', { dhash: '2123456789abcdef', scene: 'board', prevScene: 'title', action: 'tap', point: [500, 880], verified: true, stage: 'screen-changed', reason: 'Tap bottom-center GO dice roll button' });
    mem.recordOutcome('monopolygo', { dhash: '3123456789abcdef', scene: 'minigame', prevScene: 'board', action: 'tap', point: [500, 460], verified: true, stage: 'screen-changed', reason: 'Tap glowing target in Shutdown minigame' });
    mem.recordProgress('monopolygo', { level: 'Board 2', metaGoal: '建造纽约地标 3/5', resources: '骰子 42' });

    const s = mem.summary();
    assert.equal(s.royalmatch.mergesConfirmed, 0);
    assert.equal(s.royalmatch.coreConfirmed, 1);
    assert.equal(s.royalmatch.metaConfirmed, 1);
    assert.equal(s.royalmatch.tipsCount, 1);
    assert.equal(s.royalmatch.uiTransitions, 2);
    assert.equal(s.monopolygo.mergesConfirmed, 0);
    assert.equal(s.monopolygo.coreConfirmed, 1);
    assert.equal(s.monopolygo.metaConfirmed, 1);

    const card = formatSkyCard({
      sky: {
        engine: 'sky-engine/v1',
        games: s,
        telemetry: {
          totals: { turns: 5, steps: 10, vlmCalls: 4, tier0Hits: 2, tier1Hits: 4, costMicros: 40000, actionsSent: 4, actionsConfirmed: 4, coreConfirmed: 2, metaConfirmed: 2, vlmSaveRatio: 0.6, avgCostFenPerAction: 1.0 },
          today: { day: '2026-12-16', turns: 5, actionsConfirmed: 4, coreConfirmed: 2, metaConfirmed: 2, costMicros: 40000 },
          recentSteps: [],
        },
      },
    }, { imgKey: 'img_v3_0123456789abcdef', imgCaption: 'Royal Match 实机对比' });

    assert.equal(card.schema, '2.0');
    const tableEl = card.body.elements.find(e => e.tag === 'table');
    const chartEl = card.body.elements.find(e => e.tag === 'chart');
    assert.ok(tableEl && tableEl.rows.length === 6, 'expected 6-game native Feishu table');
    assert.ok(chartEl && chartEl.chart_spec.type === 'bar' && chartEl.chart_spec.stack === true, 'expected VChart stacked bar');
    const rmRow = tableEl.rows.find(r => r.game === 'Royal Match');
    const mgRow = tableEl.rows.find(r => r.game === 'Monopoly GO!');
    assert.equal(rmRow.genre[0].text, '三消');
    assert.equal(rmRow.core, '消除 1');
    assert.equal(rmRow.meta, '1');
    assert.equal(mgRow.genre[0].text, '大富翁');
    assert.equal(mgRow.core, '掷骰 1');
    assert.equal(mgRow.meta, '1');
    const md = JSON.stringify(card);
    assert.match(md, /"tag":"img","img_key":"img_v3_0123456789abcdef"/);
    assert.doesNotMatch(JSON.stringify(rmRow), /合成/);
    assert.doesNotMatch(JSON.stringify(mgRow), /合成/);

    const mini = formatGameMiniReport({
      sky: {
        engine: 'sky-engine/v1',
        budget: { limitRmb: 30, spentRmb: 1.34, availableRmb: 28.66 },
        games: s,
        telemetry: {
          latestRun: { game: 'royalmatch', at: '2026-12-16T06:00:00Z', elapsedMs: 42000, actionsSent: 3, actionsConfirmed: 2, vlmCalls: 2, costMicros: 20000, stopReason: 'completed' },
          recentSteps: [{ game: 'royalmatch', tier: 'tier1', action: 'drag', verify: { verified: true }, reason: 'tier1_match3_rocket_4' }],
        },
      },
    }, { imgKey: 'img_v3_0123456789abcdef', mediaLinks: { clipUrl: 'https://kbcineyoxn.feishu.cn/file/abc' }, roundProgress: '4/6 款' });
    assert.match(mini, /Royal Match \[三消\] 推进小报/);
    assert.match(mini, new RegExp(`RadarPilot ${RADARPILOT_VERSION.replace(/\./g, '\\.')} \\(Rust SIMD128\\)`));
    assert.match(mini, /!\[Royal Match 实机画面\]\(img_v3_0123456789abcdef\)/);
    assert.match(mini, /消除 \*\*1\*\*/);
    assert.match(mini, /4\/6 款/);

    // 4. SkyDive v4.0: Multi-pair disjoint volley finder + VLM followups + 10-min focus lock
    const f2 = makeBoardFrame(720, 1280, { pairPresent: true });
    const itemC = (x, y) => Math.hypot(x - 36, y - 36) < 26 ? [35, 195 + (x % 20), 235] : [54, 60, 66];
    paintRect(f2, 46 + 0 * 90 + 9, 338 + 1 * 90 + 9, 72, 72, itemC);
    paintRect(f2, 46 + 1 * 90 + 9, 338 + 1 * 90 + 9, 72, 72, itemC);
    const allPairs = findAllLocalMergePairs(f2, { x0: 64, y0: 264, x1: 939, y1: 686, cols: 7, rows: 6 }, new Set(), 4);
    assert.equal(allPairs.length, 2, 'expected 2 disjoint merge pairs for 1-trip volley');

    const withFollowups = parseVlmDecision(JSON.stringify({
      scene: 'board', risk: 'safe', action: 'tap', point: [500, 880], confidence: 0.95, reason: 'Tap Monopoly GO roll',
      followups: [
        { action: 'tap', point: [500, 880], reason: 'Roll again' },
        { action: 'tap', point: [500, 880], reason: 'Buy $4.99 dice pack' }, // MUST be stripped by safety filter!
      ],
    }));
    assert.equal(withFollowups.followups.length, 1);
    assert.equal(withFollowups.followups[0].reason, 'Roll again');

    // Focus slot lock keeps selecting same game during 9-min window
    const t0 = Date.now();
    const locked1 = selectNextGame(['tasty', 'flambe', 'royalmatch'], mem, t0, { focusWindowMs: 9 * 60_000 });
    mem.touchRun(locked1.id, new Date(t0 + 60_000).toISOString());
    const locked2 = selectNextGame(['tasty', 'flambe', 'royalmatch'], mem, t0 + 90_000, { focusWindowMs: 9 * 60_000 });
    assert.equal(locked2.id, locked1.id, 'expected 10-min focus lock to stay on same game across bursts');
    const rotated = selectNextGame(['tasty', 'flambe', 'royalmatch'], mem, t0 + 10 * 60_000, { focusWindowMs: 9 * 60_000 });
    assert.notEqual(rotated.id, locked1.id, 'expected clean rotation after focus window expires');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v5.0 Rust SIMD128 radarpilot-core + Online Sprite Atlas + 2-Ply Match-3 head-to-head benchmark', () => {
  assert.equal(isRustCoreActive(), true, 'expected compiled Rust SIMD128 radarpilot_core.wasm to load');
  const dir = mkdtempSync(join(tmpdir(), 'rp-v5-'));
  try {
    const atlas = new SkyAtlas(join(dir, 'atlas.json'));
    const f1 = makeBoardFrame(360, 640, { pairPresent: true });
    // Paint a distinctive Monopoly GO green/red roll button at [500, 880] -> px (180, 563)
    const drawGoBtn = (fr, cx, cy) => {
      paintRect(fr, cx - 22, cy - 16, 44, 32, (x, y) => {
        const ring = Math.hypot(x - 22, y - 16);
        if (ring < 10) return [245, 245, 250];
        if (ring < 16) return [230, 50, 55];
        return [40, 195, 75];
      });
    };
    drawGoBtn(f1, 180, 563);
    const learned = atlas.learn('monopolygo', f1, { point: [500, 880], scene: 'board', reason: 'Tap bottom-center GO dice roll button', genre: 'board_dice' });
    assert.ok(learned && learned.kind === 'dice_roll');
    atlas.save();

    // Slightly shifted frame (+6px X, -4px Y) -> Rust SIMD ROI matcher recovers exact new center in <1ms!
    const f2 = makeBoardFrame(360, 640, { pairPresent: true });
    drawGoBtn(f2, 186, 559);
    const tAtlas = performance.now();
    const hit = atlas.match('monopolygo', f2);
    const atlasMs = performance.now() - tAtlas;
    assert.ok(hit, 'expected Rust SIMD Online Sprite Atlas hit on shifted GO button');
    assert.equal(hit.sprite.kind, 'dice_roll');
    assert.ok(hit.ncc >= 0.94, `expected high NCC, got ${hit.ncc}`);
    assert.ok(Math.abs(hit.point[0] - Math.round((186 / 360) * 1000)) <= 22);
    assert.ok(Math.abs(hit.point[1] - Math.round((559 / 640) * 1000)) <= 22);

    // 100-iteration Rust SIMD128 micro-benchmark on 360x640 frames
    const grid = { x0: 64, y0: 264, x1: 939, y1: 686, cols: 7, rows: 6 };
    const tA = thumbnailGray(f1);
    const tB = thumbnailGray(f2);
    const N = 50;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) rustMadDiff(tA, tB);
    const madUs = ((performance.now() - t0) / N) * 1000;

    const t1 = performance.now();
    for (let i = 0; i < N; i++) rustPatchMetrics(f1, f2, 180, 563, 28);
    const patchUs = ((performance.now() - t1) / N) * 1000;

    const t2 = performance.now();
    for (let i = 0; i < N; i++) rustFindMerge2Volley(f1, grid, new Set(), 4);
    const volleyMs = (performance.now() - t2) / N;

    console.log(
      `[RadarPilot v5.0 Rust SIMD128] madDiff=${madUs.toFixed(1)}µs | patchMetrics=${patchUs.toFixed(1)}µs | merge2Volley=${volleyMs.toFixed(2)}ms | spriteAtlasMatch=${atlasMs.toFixed(2)}ms`,
    );
    assert.ok(volleyMs < 10, `Rust merge2Volley too slow: ${volleyMs}ms`);
    assert.ok(atlasMs < 15, `Rust spriteAtlasMatch too slow: ${atlasMs}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v5.5 persistent ADB TCP shell, Rust JPEG VLM payload, and fused PNG decode', async () => {
  // 1. Fused Rust PNG decode + JPEG encode check
  const f = makeBoardFrame(720, 1280, { pairPresent: true });
  const png = encodePngRgb(f, 1);
  const dec = decodePng(png, { halfRes: true });
  assert.equal(dec.width, 360);
  assert.equal(dec.height, 640);
  assert.ok(dec._preThumb instanceof Uint8Array && dec._preThumb.length === 96 * 60);
  assert.equal(typeof dec._preDhash, 'string');
  assert.equal(dec._preDhash.length, 16);
  assert.equal(dec._preStats.isBlank, false);

  const jpg = encodeJpegRgb(dec, 80);
  assert.ok(Buffer.isBuffer(jpg) && jpg.length > 1000);
  assert.equal(jpg[0], 0xff);
  assert.equal(jpg[1], 0xd8);
  assert.equal(jpg[jpg.length - 2], 0xff);
  assert.equal(jpg[jpg.length - 1], 0xd9);

  // 2. Verify planWithVlm uses compact Rust JPEG + genre-pruned prompt!
  const vault = mkdtempSync(join(tmpdir(), 'rp-v55-'));
  let capturedBody = null;
  try {
    initBudget(vault);
    writeFileSync(join(vault, 'pilot-hk.key'), 'sk-testkey1234567890abcdefghij123456', { mode: 0o600 });
    await planWithVlm({
      gameName: 'Royal Match',
      gameGenre: 'match3',
      frames: [dec],
      vault,
      fetchImpl: async (_url, opts) => {
        capturedBody = JSON.parse(opts.body);
        return {
          ok: true, status: 200, redirected: false,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ scene: 'board', risk: 'safe', action: 'tap', point: [500, 800], confidence: 0.95, reason: 'Tap Play' }) } }],
            usage: { prompt_tokens: 420, completion_tokens: 40, total_tokens: 460 },
          }),
        };
      },
    });
    const sysText = capturedBody.messages[0].content;
    assert.match(sysText, /MATCH-3 RULES/);
    assert.doesNotMatch(sysText, /BOARD-DICE RULES/);
    const imgUrl = capturedBody.messages[1].content[0].image_url.url;
    assert.ok(imgUrl.startsWith('data:image/jpeg;base64,'), 'expected Rust JPEG data URL for VLM upload');
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }

  // 3. Persistent interactive ADB TCP shell (1 socket handles multiple commands cleanly!)
  let connections = 0;
  const srv = net.createServer(sock => {
    connections++;
    let stage = 0;
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (stage === 0 && buf.includes('host:transport:')) {
        buf = '';
        stage = 1;
        sock.write('OKAY');
      } else if (stage === 1 && buf.includes('exec:sh')) {
        buf = '';
        stage = 2;
        sock.write('OKAY');
      } else if (stage === 2) {
        const m = /'(__RPM_[a-f0-9-]+_)'/.exec(buf);
        if (m) {
          const marker = m[1];
          const isPing = buf.includes('echo RP_OK');
          const isSecond = buf.includes('cmd_two');
          buf = '';
          if (isPing) sock.write(`RP_OK\n${marker}0__\n`);
          else if (isSecond) sock.write(`SECOND_OUT\n${marker}7__\n`);
          else sock.write(`FIRST_OUT\n${marker}0__\n`);
        }
      }
    });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  try {
    const sh = await createAdbShell('10.97.42.2:5555', { host: '127.0.0.1', port });
    const r1 = await sh.exec('cmd_one');
    const r2 = await sh.exec('cmd_two');
    assert.equal(r1.stdout.trim(), 'FIRST_OUT');
    assert.equal(r1.code, 0);
    assert.equal(r2.stdout.trim(), 'SECOND_OUT');
    assert.equal(r2.code, 7);
    assert.equal(connections, 1, 'persistent shell must reuse ONE single TCP connection');
    sh.close();
  } finally {
    srv.close();
  }
});

test('v5.6 Scheme A two-stage icebreaker priority, stamina depletion, and 3h recharge gating', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rp-v56-'));
  try {
    const mem = new SkyMemory(join(dir, 'mem.json'));
    const all6 = ['tasty', 'foodstars', 'flambe', 'yumtopia', 'royalmatch', 'monopolygo'];
    // First 3 games already icebroken (coreConfirmed >= 3)
    for (const id of ['tasty', 'foodstars', 'flambe']) {
      mem.game(id).coreConfirmed = 5;
      mem.touchRun(id, '2026-12-16T01:00:00Z');
    }
    mem.touchRun('yumtopia', '2026-12-16T04:00:00Z');
    mem.touchRun('royalmatch', '2026-12-16T03:00:00Z');
    mem.touchRun('monopolygo', '2026-12-16T05:00:00Z');
    // Stage 1 must prioritize oldest non-icebroken game (royalmatch) even though tasty/foodstars are older!
    const picked = selectNextGame(all6, mem, Date.parse('2026-12-16T06:00:00Z'));
    assert.equal(picked.id, 'royalmatch');

    // Stamina depletion detector
    assert.equal(isStaminaDepleted({ progress: { resources: 'energy 0 / coins 100' }, action: 'tap' }), true);
    assert.equal(isStaminaDepleted({ action: 'hold', risk: 'payment', reason: 'Out of dice; buy dice pack' }), true);
    assert.equal(isStaminaDepleted({ progress: { resources: 'energy 85' }, action: 'drag', reason: 'Merge cups' }), false);

    // evaluateSchemeA: Stage 1 when some games < 3 coreConfirmed; Stage 2 skips until 3h recharge!
    const now = Date.parse('2026-12-16T08:00:00Z');
    const st1 = evaluateSchemeA({
      sky: {
        games: {
          tasty: { coreConfirmed: 16, lastRunAt: '2026-12-16T06:00:00Z' },
          foodstars: { coreConfirmed: 4, lastRunAt: '2026-12-16T06:30:00Z' },
          flambe: { coreConfirmed: 7, lastRunAt: '2026-12-16T07:00:00Z' },
          yumtopia: { coreConfirmed: 0, lastRunAt: '2026-12-16T07:10:00Z' },
          royalmatch: { coreConfirmed: 0, lastRunAt: '2026-12-16T07:12:00Z' },
          monopolygo: { coreConfirmed: 0, lastRunAt: '2026-12-16T07:15:00Z' },
        },
      },
    }, { nowMs: now, staminaCycleMin: 180 });
    assert.equal(st1.phase, 'stage1_icebreak');
    assert.equal(st1.shouldRun, true);
    assert.deepEqual(st1.needIcebreak, ['yumtopia', 'royalmatch', 'monopolygo']);

    const st2Wait = evaluateSchemeA({
      sky: {
        games: Object.fromEntries(all6.map(id => [id, { coreConfirmed: 5, lastRunAt: '2026-12-16T06:30:00Z' }])),
      },
    }, { nowMs: now, staminaCycleMin: 180 });
    assert.equal(st2Wait.phase, 'stage2_stamina');
    assert.equal(st2Wait.shouldRun, false);
    assert.equal(st2Wait.nextEligibleInMin, 90);

    const st2Ready = evaluateSchemeA({
      sky: {
        games: Object.fromEntries(all6.map(id => [id, { coreConfirmed: 5, lastRunAt: '2026-12-16T04:00:00Z' }])),
      },
    }, { nowMs: now, staminaCycleMin: 180 });
    assert.equal(st2Ready.phase, 'stage2_stamina');
    assert.equal(st2Ready.shouldRun, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v5.7 assessMergePairCandidate vetoes empty tiles & mismatched items while allowing valid pairs', () => {
  const f = downscaleRgb(makeBoardFrame(720, 1280, { pairPresent: true }), 360, 640);
  // (4,2) & (4,3) are identical bright items -> valid!
  const good = assessMergePairCandidate(f, [376, 580], [501, 580]);
  assert.equal(good.valid, true);
  assert.ok(good.ncc >= 0.85);
  // Empty uniform background tile -> vetoed before touching device!
  const emptySrc = assessMergePairCandidate(f, [130, 310], [501, 580]);
  assert.equal(emptySrc.valid, false);
  assert.equal(emptySrc.code, 'empty_source');
});
