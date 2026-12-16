#!/usr/bin/env node
// RadarPilot Live Spectator Console — local-only (127.0.0.1) minimalist real-time viewer.
// Features GameLab-style 60fps Canvas blue touch circle + tapered comet trail animation
// seamlessly transitioning Before -> Gesture -> After on every live step, plus 25fps MP4 replay.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { skyGenreMeta } from './catalog.mjs';
import { RADARPILOT_VERSION } from './engine.mjs';

const execFileAsync = promisify(execFile);
const HOST = '127.0.0.1';
const PORT = Number(process.env.RADARPILOT_VIEWER_PORT || 4789);
const SSH_CONFIG = join(homedir(), '.ssh', 'gamerader-hk', 'config');
const MEDIA_DIR = '/Users/mac/work/game-rader/recordings';
const FEEDBACK_LOG = join(MEDIA_DIR, 'live-feedback.jsonl');
const PRIMARY_ROSTER = ['tasty', 'foodstars', 'flambe', 'yumtopia', 'royalmatch', 'monopolygo'];
const GAME_NAMES = {
  tasty: 'Tasty Travels',
  foodstars: 'Foodstars',
  flambe: 'Flambé',
  yumtopia: 'Yumtopia',
  royalmatch: 'Royal Match',
  monopolygo: 'Monopoly GO!',
  gossip: 'Gossip Harbor',
};

mkdirSync(MEDIA_DIR, { recursive: true });

let latestState = null;
let lastFetchAt = 0;
let lastError = null;
let fetching = false;
let activeBurst = null;
let lastClipAt = '';
let lastClipReady = false;
let cachedShots = { before: null, after: null, live: null, meta: null };

async function pollHkStatus() {
  if (fetching) return latestState;
  fetching = true;
  try {
    const { stdout } = await execFileAsync('ssh', [
      '-T', '-F', SSH_CONFIG,
      '-o', 'ConnectTimeout=8',
      '-o', 'ServerAliveInterval=15',
      'gamerader-hk', 'status',
    ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 18_000 });
    const parsed = JSON.parse(stdout);
    const sky = parsed.sky || {};
    const shots = parsed.skyShots || {};
    const clip = parsed.skyClip || null;

    const pair = shots.latestStep?.inline ? shots.latestStep : (shots.inline ? shots : null);
    if (pair?.before?.pngBase64) cachedShots.before = Buffer.from(pair.before.pngBase64, 'base64');
    if (pair?.after?.pngBase64) cachedShots.after = Buffer.from(pair.after.pngBase64, 'base64');
    if (shots.latestLive?.pngBase64) cachedShots.live = Buffer.from(shots.latestLive.pngBase64, 'base64');
    cachedShots.meta = {
      stepGame: pair?.game || null,
      stepAt: pair?.at || null,
      stepAction: pair?.action || null,
      liveGame: shots.latestLive?.game || null,
      liveAt: shots.latestLive?.at || null,
      liveTag: shots.latestLive?.tag || null,
    };

    if (clip?.inline && clip.h264Base64 && clip.at && clip.at !== lastClipAt) {
      try {
        const hPath = join(MEDIA_DIR, 'viewer-live.h264');
        const mPath = join(MEDIA_DIR, 'viewer-live.mp4');
        writeFileSync(hPath, Buffer.from(clip.h264Base64, 'base64'));
        execFileSync('/opt/homebrew/bin/ffmpeg', [
          '-y', '-loglevel', 'error', '-f', 'h264', '-framerate', '25',
          '-i', hPath, '-c:v', 'copy', '-movflags', '+faststart', mPath,
        ], { timeout: 10_000 });
        lastClipAt = clip.at;
        lastClipReady = true;
      } catch { /* keep previous mp4 */ }
    } else if (!lastClipReady && existsSync(join(MEDIA_DIR, 'latest-live.mp4'))) {
      lastClipReady = true;
    }

    const recentSteps = (sky.telemetry?.recentSteps || []).slice(-20).reverse();
    const games = PRIMARY_ROSTER.map(id => {
      const g = sky.games?.[id] || {};
      const gm = skyGenreMeta(id);
      const core = g.coreConfirmed ?? (gm.id === 'merge2' ? (g.mergesConfirmed || 0) : 0);
      const meta = g.metaConfirmed ?? Math.max(0, (g.actionsConfirmed || 0) - core);
      return {
        id,
        name: GAME_NAMES[id] || id,
        genre: gm.label,
        coreLabel: gm.coreLabel,
        core,
        meta,
        confirmed: g.actionsConfirmed || 0,
        icebroken: core >= 3,
        stage: g.stage || 'init',
        grid: g.grid?.verified ? `${g.grid.cols}×${g.grid.rows}` : null,
        progress: g.progress || null,
        lastRunAt: g.lastRunAt || null,
        lastBlocker: g.lastBlocker || null,
      };
    });

    latestState = {
      fetchedAt: new Date().toISOString(),
      pilotVersion: sky.telemetry?.latestRun?.pilotVersion || sky.pilotVersion || RADARPILOT_VERSION,
      rustCore: sky.telemetry?.latestRun?.rustCore ?? true,
      transportMode: sky.telemetry?.latestRun?.transportMode || 'tcp-adb',
      atlasSprites: sky.telemetry?.latestRun?.atlasSprites ?? 0,
      budget: sky.budget || null,
      latestRun: sky.telemetry?.latestRun || null,
      totals: sky.telemetry?.totals || null,
      games,
      recentSteps,
      shotsMeta: cachedShots.meta,
      hasBefore: Boolean(cachedShots.before),
      hasAfter: Boolean(cachedShots.after),
      hasLive: Boolean(cachedShots.live),
      hasClip: lastClipReady,
      clipAt: lastClipAt,
      clipGame: clip?.game || null,
      burstRunning: Boolean(activeBurst),
      burstStartedAt: activeBurst?.startedAt || null,
      error: null,
    };
    lastFetchAt = Date.now();
    lastError = null;
  } catch (err) {
    lastError = String(err?.message || err).slice(0, 120);
    if (latestState) latestState.error = lastError;
  } finally {
    fetching = false;
  }
  return latestState;
}

function triggerLiveBurst() {
  if (activeBurst) return { started: false, reason: 'already_running' };
  const child = spawn('ssh', [
    '-T', '-F', SSH_CONFIG,
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=6',
    'gamerader-hk', 'watch',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  activeBurst = { pid: child.pid, startedAt: new Date().toISOString(), child };
  child.once('close', () => {
    activeBurst = null;
    pollHkStatus().catch(() => {});
  });
  child.once('error', () => { activeBurst = null; });
  return { started: true, startedAt: activeBurst.startedAt };
}

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>RadarPilot Live</title>
<style>
  :root {
    --bg:#090d16; --surface:#111827; --surface2:#162033; --line:#1f2d45;
    --text:#eef2ff; --muted:#7f92b5; --blue:#38bdf8; --blue2:#2563eb;
    --ok:#34d399; --warn:#fbbf24; --err:#fb7185;
  }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif; background:var(--bg); color:var(--text); }

  header {
    display:flex; align-items:center; justify-content:space-between;
    padding:10px 22px; background:rgba(17,24,39,.92); border-bottom:1px solid var(--line);
    backdrop-filter:blur(10px); position:sticky; top:0; z-index:10;
  }
  .h-left { display:flex; align-items:center; gap:14px; font-size:14px; }
  .h-title { font-weight:700; letter-spacing:.2px; }
  .h-sub { color:var(--muted); font-size:12.5px; }
  .status-dot { width:8px; height:8px; border-radius:50%; display:inline-block; background:var(--ok); margin-right:5px; }
  .status-dot.busy { background:var(--blue); box-shadow:0 0 10px var(--blue); animation:blink 1s infinite; }
  @keyframes blink { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:.45;transform:scale(.82)} }

  .h-right { display:flex; align-items:center; gap:10px; }
  button {
    background:var(--surface2); color:var(--text); border:1px solid var(--line);
    border-radius:8px; padding:6px 13px; font-size:12.5px; cursor:pointer; font-weight:600;
    transition:border-color .15s, background .15s;
  }
  button:hover { border-color:var(--blue); }
  button.primary { background:var(--blue2); border-color:#3b82f6; color:#fff; }
  button.primary:hover { background:#1d4ed8; }
  button.primary:disabled { opacity:.55; cursor:not-allowed; }

  main {
    display:grid; grid-template-columns:390px 1fr; gap:18px;
    padding:16px 22px; max-width:1360px; margin:0 auto; align-items:start;
  }
  @media (max-width: 920px) { main { grid-template-columns:1fr; } }

  .stage-card {
    background:var(--surface); border:1px solid var(--line); border-radius:16px;
    padding:12px; display:flex; flex-direction:column; align-items:center;
  }
  .phone-frame {
    position:relative; width:360px; max-width:100%; aspect-ratio:9/16;
    border-radius:14px; overflow:hidden; background:#04070f; border:1px solid #243554;
    box-shadow:0 16px 40px rgba(0,0,0,.45);
  }
  .phone-frame canvas, .phone-frame video {
    position:absolute; inset:0; width:100%; height:100%; display:block; object-fit:contain;
  }
  .phone-frame video { display:none; background:#000; }
  .phone-frame.video-mode video { display:block; }
  .phone-frame.video-mode canvas { display:none; }

  .corner-switch {
    position:absolute; top:10px; right:10px; z-index:4;
    background:rgba(9,13,22,.72); backdrop-filter:blur(6px);
    border:1px solid rgba(148,163,184,.25); border-radius:999px;
    padding:4px 10px; font-size:11.5px; color:#e2e8f0; cursor:pointer;
  }
  .corner-switch:hover { border-color:var(--blue); color:#fff; }

  .live-bar {
    position:absolute; left:0; right:0; bottom:0; z-index:4;
    padding:8px 12px; background:linear-gradient(transparent, rgba(5,8,18,.88));
    display:flex; align-items:center; justify-content:space-between; font-size:11.5px; color:#cbd5e1;
  }
  .progress-line {
    position:absolute; left:0; bottom:0; height:2.5px; background:linear-gradient(90deg, #2563eb, #38bdf8);
    width:0%; transition:width .1s linear;
  }

  .right-col { display:flex; flex-direction:column; gap:14px; }
  .card { background:var(--surface); border:1px solid var(--line); border-radius:14px; padding:14px 16px; }
  .card-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:10px; }
  .card-title { font-size:13.5px; font-weight:600; color:#dbeafe; }
  .card-meta { font-size:12px; color:var(--muted); }

  .steps { max-height:390px; overflow-y:auto; display:flex; flex-direction:column; gap:6px; }
  .step {
    padding:9px 11px; border-radius:10px; background:var(--surface2);
    border:1px solid transparent; cursor:pointer; transition:border-color .15s, background .15s;
  }
  .step:hover { border-color:#2c4268; }
  .step.selected { border-color:var(--blue); background:#172742; }
  .step-row { display:flex; align-items:center; gap:8px; font-size:13px; }
  .dot { width:7px; height:7px; border-radius:50%; flex-shrink:0; }
  .dot.ok { background:var(--ok); }
  .dot.fail { background:var(--err); }
  .dot.wait { background:var(--warn); }
  .step-game { font-weight:600; }
  .step-act { color:var(--blue); font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  .step-time { margin-left:auto; color:var(--muted); font-size:11.5px; font-variant-numeric:tabular-nums; }
  .step-reason { font-size:12px; color:#b7c5df; margin-top:4px; line-height:1.4; }
  .step-foot { font-size:11px; color:var(--muted); margin-top:3px; }

  .fb-row { display:flex; gap:8px; margin-top:11px; }
  input[type=text] {
    flex:1; background:#0b1220; color:var(--text); border:1px solid var(--line);
    border-radius:8px; padding:8px 11px; font-size:13px; outline:none;
  }
  input[type=text]:focus { border-color:var(--blue); }
  .fb-msg { font-size:11.5px; color:var(--ok); margin-top:5px; min-height:16px; }

  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  th, td { padding:7px 6px; text-align:left; border-bottom:1px solid #19243a; }
  th { color:var(--muted); font-weight:500; font-size:11.5px; }
  tr:last-child td { border-bottom:none; }
  .st-ok { color:var(--ok); }
  .st-wait { color:var(--warn); }
  .st-err { color:var(--err); }
</style>
</head>
<body>
<header>
  <div class="h-left">
    <span class="h-title">RadarPilot Live</span>
    <span id="metaLine" class="h-sub">正在连接香港云手机...</span>
  </div>
  <div class="h-right">
    <span id="liveState" class="h-sub"><span id="liveDot" class="status-dot"></span><span id="liveTxt">同步中</span></span>
    <button id="runBtn" class="primary" onclick="triggerBurst()">▶ 立刻实机打一轮</button>
  </div>
</header>

<main>
  <section class="stage-card">
    <div id="phoneFrame" class="phone-frame">
      <canvas id="stageCanvas" width="360" height="640"></canvas>
      <video id="clipVideo" controls autoplay loop muted playsinline></video>
      <button id="modeToggle" class="corner-switch" onclick="toggleVideoMode()">🎬 25fps 真机录屏</button>
      <div class="live-bar">
        <span id="stageCaption">等待画面...</span>
        <span id="phaseLabel"></span>
      </div>
      <div id="progressLine" class="progress-line"></div>
    </div>
  </section>

  <section class="right-col">
    <div class="card">
      <div class="card-head">
        <span class="card-title">实时动作流（点击任意步重播蓝色触控轨迹）</span>
        <span id="syncLabel" class="card-meta"></span>
      </div>
      <div id="stepsList" class="steps"></div>
      <div class="fb-row">
        <input id="fbInput" type="text" placeholder="边看边写实时反馈（回车记录）..." onkeydown="if(event.key==='Enter')sendFeedback()" />
        <button onclick="sendFeedback()">记录反馈</button>
      </div>
      <div id="fbStatus" class="fb-msg"></div>
    </div>

    <div class="card">
      <div class="card-head">
        <span class="card-title">6 款游戏进度</span>
        <span id="budgetLine" class="card-meta"></span>
      </div>
      <table>
        <thead><tr><th>游戏</th><th>状态</th><th>核心</th><th>Meta</th><th>进度</th><th>活跃</th></tr></thead>
        <tbody id="gamesBody"></tbody>
      </table>
    </div>
  </section>
</main>

<script>
const canvas = document.getElementById('stageCanvas');
const ctx = canvas.getContext('2d');
let videoMode = false;
let lastState = null;
let selectedIdx = 0;
let lastStepKey = '';
let lastClipAt = '';

const imgBefore = new Image();
const imgAfter = new Image();
let beforeReady = false;
let afterReady = false;
imgBefore.onload = () => { beforeReady = true; };
imgAfter.onload = () => { afterReady = true; };

// 60fps GameLab-style blue touch circle + tapered comet trail animation cycle
// Cycle (2.4s): 0..0.35s hold Before | 0.35..1.15s blue touch/drag trail | 1.15..1.45s fade -> After | 1.45..2.4s hold After
let animStart = performance.now();
const CYCLE_MS = 2500;

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function drawCoverImage(img, alpha = 1) {
  if (!img || !img.naturalWidth) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  const cw = canvas.width, ch = canvas.height;
  const iw = img.naturalWidth, ih = img.naturalHeight;
  const scale = Math.min(cw / iw, ch / ih);
  const dw = iw * scale, dh = ih * scale;
  ctx.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  ctx.restore();
}

function drawBlueTouchCircle(x, y, radius, alpha = 1, rippleT = -1) {
  ctx.save();
  // Soft expanding outer ripple on touch-down / tap
  if (rippleT >= 0 && rippleT <= 1) {
    const rr = radius + rippleT * 30;
    ctx.beginPath();
    ctx.arc(x, y, rr, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(56, 189, 248, ' + ((1 - rippleT) * 0.65 * alpha).toFixed(3) + ')';
    ctx.lineWidth = 2.5 * (1 - rippleT * 0.5);
    ctx.stroke();
  }
  // Luminous blue touch circle (GameLab-style translucent fill + crisp sky-blue rim + soft glow)
  ctx.shadowColor = 'rgba(56, 189, 248, 0.85)';
  ctx.shadowBlur = 16;
  const grad = ctx.createRadialGradient(x, y, 2, x, y, radius);
  grad.addColorStop(0, 'rgba(186, 230, 253, ' + (0.72 * alpha).toFixed(3) + ')');
  grad.addColorStop(0.55, 'rgba(56, 189, 248, ' + (0.42 * alpha).toFixed(3) + ')');
  grad.addColorStop(1, 'rgba(37, 99, 235, ' + (0.18 * alpha).toFixed(3) + ')');
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.lineWidth = 2.4;
  ctx.strokeStyle = 'rgba(125, 211, 252, ' + (0.95 * alpha).toFixed(3) + ')';
  ctx.stroke();

  // Crisp inner center dot
  ctx.shadowBlur = 0;
  ctx.beginPath();
  ctx.arc(x, y, 3.2, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(240, 249, 255, ' + (0.95 * alpha).toFixed(3) + ')';
  ctx.fill();
  ctx.restore();
}

function drawBlueCometTrail(x1, y1, x2, y2, progress) {
  const curX = x1 + (x2 - x1) * progress;
  const curY = y1 + (y2 - y1) * progress;
  const tailFrac = Math.max(0, progress - 0.58);
  const tailX = x1 + (x2 - x1) * tailFrac;
  const tailY = y1 + (y2 - y1) * tailFrac;

  const dx = curX - tailX, dy = curY - tailY;
  const len = Math.hypot(dx, dy);
  if (len > 2) {
    // Draw smooth tapered glowing blue ribbon (narrow transparent tail -> plump glowing head)
    const nx = -dy / len, ny = dx / len;
    const headR = 11.5;
    const tailR = 1.4;
    ctx.save();
    ctx.shadowColor = 'rgba(56, 189, 248, 0.7)';
    ctx.shadowBlur = 12;
    const grad = ctx.createLinearGradient(tailX, tailY, curX, curY);
    grad.addColorStop(0, 'rgba(37, 99, 235, 0)');
    grad.addColorStop(0.35, 'rgba(37, 99, 235, 0.28)');
    grad.addColorStop(0.75, 'rgba(56, 189, 248, 0.58)');
    grad.addColorStop(1, 'rgba(125, 211, 252, 0.82)');

    ctx.beginPath();
    ctx.moveTo(tailX + nx * tailR, tailY + ny * tailR);
    ctx.lineTo(curX + nx * headR, curY + ny * headR);
    ctx.arc(curX, curY, headR, Math.atan2(ny, nx), Math.atan2(-ny, -nx), false);
    ctx.lineTo(tailX - nx * tailR, tailY - ny * tailR);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Subtle faint anchor ring at drag start
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.arc(x1, y1, 7, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.32)';
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.restore();
  }
  drawBlueTouchCircle(curX, curY, 16, 1, progress < 0.25 ? progress / 0.25 : -1);
}

function renderFrame(now) {
  requestAnimationFrame(renderFrame);
  if (videoMode) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const step = lastState?.recentSteps?.[selectedIdx] || null;
  const elapsed = (now - animStart) % CYCLE_MS;
  const p = elapsed / CYCLE_MS;
  document.getElementById('progressLine').style.width = Math.round(p * 100) + '%';

  const hasPair = beforeReady && afterReady && step?.normCoords;
  if (!hasPair) {
    if (afterReady) drawCoverImage(imgAfter, 1);
    else if (beforeReady) drawCoverImage(imgBefore, 1);
    document.getElementById('phaseLabel').textContent = lastState?.burstRunning ? '实机推进中...' : '实时画面';
    return;
  }

  const W = canvas.width, H = canvas.height;
  const c = step.normCoords;

  if (elapsed < 320) {
    drawCoverImage(imgBefore, 1);
    document.getElementById('phaseLabel').textContent = '动作前';
  } else if (elapsed < 1220) {
    drawCoverImage(imgBefore, 1);
    const t = (elapsed - 320) / 900;
    if (step.action === 'drag' && c.from && c.to) {
      const x1 = (c.from[0] / 1000) * W, y1 = (c.from[1] / 1000) * H;
      const x2 = (c.to[0] / 1000) * W, y2 = (c.to[1] / 1000) * H;
      drawBlueCometTrail(x1, y1, x2, y2, easeInOutCubic(t));
      document.getElementById('phaseLabel').textContent = '拖动中';
    } else if (c.point) {
      const px = (c.point[0] / 1000) * W, py = (c.point[1] / 1000) * H;
      const r = 17 - Math.sin(Math.min(1, t * 1.4) * Math.PI) * 3.5;
      drawBlueTouchCircle(px, py, r, 1 - Math.max(0, (t - 0.72) / 0.28), Math.min(1, t * 1.25));
      document.getElementById('phaseLabel').textContent = '点击中';
    }
  } else if (elapsed < 1540) {
    const fade = (elapsed - 1220) / 320;
    drawCoverImage(imgBefore, 1);
    drawCoverImage(imgAfter, fade);
    if (step.action === 'drag' && c.to) {
      const x2 = (c.to[0] / 1000) * W, y2 = (c.to[1] / 1000) * H;
      drawBlueTouchCircle(x2, y2, 16, 1 - fade, fade);
    }
    document.getElementById('phaseLabel').textContent = '生效中';
  } else {
    drawCoverImage(imgAfter, 1);
    document.getElementById('phaseLabel').textContent = step.verify?.verified ? '动作后 · 已确认' : '动作后';
  }
}
requestAnimationFrame(renderFrame);

function cst(iso) {
  if (!iso) return '—';
  return new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(11, 19);
}

function toggleVideoMode() {
  videoMode = !videoMode;
  document.getElementById('phoneFrame').classList.toggle('video-mode', videoMode);
  document.getElementById('modeToggle').textContent = videoMode ? '👆 触控动效回放' : '🎬 25fps 真机录屏';
  if (videoMode) {
    const v = document.getElementById('clipVideo');
    if (v.src) v.play().catch(() => {});
  }
}

function render(st) {
  lastState = st;
  const run = st.latestRun || {};
  document.getElementById('metaLine').textContent =
    'RadarPilot ' + st.pilotVersion + (st.rustCore ? ' · Rust SIMD128' : '') +
    (run.game ? ' · 当前 ' + run.game : '');

  const dot = document.getElementById('liveDot');
  dot.className = 'status-dot' + (st.burstRunning ? ' busy' : '');
  document.getElementById('liveTxt').textContent = st.burstRunning ? '实机游玩中' : '待机监听';
  document.getElementById('runBtn').disabled = Boolean(st.burstRunning);
  document.getElementById('syncLabel').textContent = '同步 ' + cst(st.fetchedAt);

  if (st.budget) {
    document.getElementById('budgetLine').textContent =
      '余额 ¥' + st.budget.availableRmb.toFixed(2) + ' / ¥' + st.budget.limitRmb.toFixed(2) +
      ' · 累计确认 ' + (st.totals?.actionsConfirmed ?? 0) + ' 步';
  }

  const key = (st.shotsMeta?.stepAt || '') + '|' + (st.shotsMeta?.liveAt || '');
  if (key !== lastStepKey) {
    lastStepKey = key;
    const qs = '?t=' + encodeURIComponent(key || st.fetchedAt);
    if (st.hasBefore) imgBefore.src = '/api/frame/before' + qs;
    if (st.hasAfter) imgAfter.src = '/api/frame/after' + qs;
    else if (st.hasLive) imgAfter.src = '/api/frame/live' + qs;
    animStart = performance.now();
  }
  const meta = st.shotsMeta || {};
  document.getElementById('stageCaption').textContent =
    (meta.stepGame || meta.liveGame || '—') + ' · ' + cst(meta.stepAt || meta.liveAt);

  if (st.hasClip && st.clipAt !== lastClipAt) {
    lastClipAt = st.clipAt || 'init';
    const v = document.getElementById('clipVideo');
    v.src = '/api/clip.mp4?t=' + encodeURIComponent(lastClipAt);
  }

  const list = document.getElementById('stepsList');
  list.innerHTML = (st.recentSteps || []).map((s, idx) => {
    const ok = s.verify?.verified;
    const dCls = ok ? 'ok' : s.action === 'wait' ? 'wait' : 'fail';
    const coords = s.normCoords?.from ? '['+s.normCoords.from+'] → ['+s.normCoords.to+']' : s.normCoords?.point ? '['+s.normCoords.point+']' : '';
    const tier = s.tier === 'vlm' ? 'VLM' : '0元本地';
    const clk = s.clocks ? (s.clocks.vlmMs ? 'VLM '+s.clocks.vlmMs+'ms · ' : '') + '触控 '+(s.clocks.actMs||0)+'ms' : '';
    return '<div class="step'+(idx===selectedIdx?' selected':'')+'" onclick="selectStep('+idx+')">' +
      '<div class="step-row"><span class="dot '+dCls+'"></span><span class="step-game">'+s.game+'</span><span class="step-act">'+s.action+' '+coords+'</span><span class="step-time">'+cst(s.at)+'</span></div>' +
      '<div class="step-reason">'+(s.reason || '—')+'</div>' +
      '<div class="step-foot">'+tier+(clk ? ' · '+clk : '')+(ok ? ' · 已确认' : s.verify?.stage ? ' · '+s.verify.stage : '')+'</div></div>';
  }).join('');

  document.getElementById('gamesBody').innerHTML = (st.games || []).map(g => {
    const stHtml = g.icebroken ? '<span class="st-ok">已破冰</span>'
      : g.lastBlocker?.code==='app_blank' ? '<span class="st-err">白屏冷却</span>'
      : '<span class="st-wait">破冰中</span>';
    const prog = [g.grid, g.progress?.level, g.progress?.metaGoal].filter(Boolean).join(' · ') || '—';
    return '<tr><td><strong>'+g.name+'</strong></td><td>'+stHtml+'</td><td>'+g.coreLabel+' '+g.core+'</td><td>'+g.meta+'</td><td>'+prog+'</td><td>'+cst(g.lastRunAt)+'</td></tr>';
  }).join('');
}

function selectStep(i) {
  selectedIdx = i;
  animStart = performance.now();
  render(lastState);
}

async function poll() {
  try {
    const r = await fetch('/api/state');
    if (r.ok) render(await r.json());
  } catch {}
  setTimeout(poll, lastState?.burstRunning ? 1500 : 3000);
}

async function triggerBurst() {
  document.getElementById('runBtn').disabled = true;
  await fetch('/api/run-burst', { method: 'POST' });
  const r = await fetch('/api/state');
  if (r.ok) render(await r.json());
}

async function sendFeedback() {
  const inp = document.getElementById('fbInput');
  const text = inp.value.trim();
  if (!text) return;
  const r = await fetch('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, game: lastState?.latestRun?.game || null, stepAt: lastState?.recentSteps?.[selectedIdx]?.at || null }),
  });
  if (r.ok) {
    inp.value = '';
    document.getElementById('fbStatus').textContent = '已记录反馈（' + new Date().toLocaleTimeString() + '）';
  }
}

poll();
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(HTML);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/state') {
    if (!latestState || Date.now() - lastFetchAt > 1300) {
      await pollHkStatus();
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(latestState || { error: lastError || 'initializing' }));
    return;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/frame/')) {
    const kind = url.pathname.slice('/api/frame/'.length);
    const buf = kind === 'before' ? cachedShots.before : kind === 'live' ? cachedShots.live : cachedShots.after;
    if (!buf) { res.writeHead(404); res.end('no frame'); return; }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    res.end(buf);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/clip.mp4') {
    const p = existsSync(join(MEDIA_DIR, 'viewer-live.mp4'))
      ? join(MEDIA_DIR, 'viewer-live.mp4')
      : join(MEDIA_DIR, 'latest-live.mp4');
    if (!existsSync(p)) { res.writeHead(404); res.end('no clip'); return; }
    const buf = readFileSync(p);
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
    res.end(buf);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/run-burst') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(triggerLiveBurst()));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/feedback') {
    const chunks = [];
    req.on('data', d => chunks.push(d));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const rec = { at: new Date().toISOString(), game: body.game || null, stepAt: body.stepAt || null, text: String(body.text || '').slice(0, 400) };
        appendFileSync(FEEDBACK_LOG, JSON.stringify(rec) + '\n', { mode: 0o600 });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch {
        res.writeHead(400); res.end('bad json');
      }
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, HOST, () => {
  console.log(`RadarPilot Live Viewer listening at http://${HOST}:${PORT}/`);
  pollHkStatus().catch(() => {});
});
