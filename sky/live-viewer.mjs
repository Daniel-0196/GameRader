#!/usr/bin/env node
// RadarPilot Live Spectator Console — local-only (127.0.0.1) real-time web viewer.
// Polls sanctioned `ssh gamerader-hk status` every 3s, renders live phone screenshots
// with exact Tap/Drag SVG overlays, step-by-step VLM/Rust decisions, H.264->MP4 replay,
// and lets the user trigger live bursts & submit timestamped feedback.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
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

    // Extract inline PNG frames cleanly for instant serving over /api/frame/:kind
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

    // Remux latest H.264 clip to MP4 when new clip arrives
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
      } catch { /* keep previous mp4 if ffmpeg fails */ }
    } else if (!lastClipReady && existsSync(join(MEDIA_DIR, 'latest-live.mp4'))) {
      lastClipReady = true;
    }

    const recentSteps = (sky.telemetry?.recentSteps || []).slice(-25).reverse();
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
        metaLabel: gm.metaLabel,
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
      today: sky.telemetry?.today || null,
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
<title>RadarPilot Live 实机观战台</title>
<style>
  :root { --bg:#0b1020; --panel:#121a2f; --card:#192340; --border:#273558; --text:#e8eefc; --muted:#8fa2c9; --accent:#4ea1ff; --green:#2dd4bf; --orange:#fbbf24; --red:#f87171; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; align-items:center; justify-content:space-between; padding:12px 20px; background:var(--panel); border-bottom:1px solid var(--border); gap:12px; flex-wrap:wrap; }
  .brand { display:flex; align-items:center; gap:10px; font-weight:700; font-size:16px; }
  .pill { font-size:12px; padding:3px 9px; border-radius:999px; background:#1e3a5f; color:#93c5fd; font-weight:600; }
  .pill.live { background:#113e38; color:var(--green); }
  .pill.busy { background:#4a2b10; color:var(--orange); animation:pulse 1.2s infinite; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.55} }
  .controls { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  button { background:var(--card); color:var(--text); border:1px solid var(--border); border-radius:8px; padding:7px 13px; font-size:13px; cursor:pointer; font-weight:600; }
  button:hover { border-color:var(--accent); }
  button.primary { background:#2563eb; border-color:#3b82f6; color:#fff; }
  button.primary:disabled { opacity:.5; cursor:not-allowed; }
  main { display:grid; grid-template-columns: 390px 1fr; gap:16px; padding:16px 20px; max-width:1480px; margin:0 auto; }
  @media (max-width: 960px) { main { grid-template-columns: 1fr; } }
  .panel { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:14px; }
  .phone-wrap { position:relative; width:360px; max-width:100%; margin:0 auto; border-radius:14px; overflow:hidden; background:#050814; border:2px solid #2b3c66; aspect-ratio:9/16; }
  .phone-wrap img { width:100%; height:100%; object-fit:contain; display:block; }
  .phone-wrap svg { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; }
  .tabs { display:flex; gap:6px; margin-bottom:10px; justify-content:center; }
  .tabs button.active { background:#1e3a5f; border-color:var(--accent); color:#fff; }
  .kpis { display:grid; grid-template-columns:repeat(4, 1fr); gap:10px; margin-bottom:14px; }
  .kpi { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:10px 12px; }
  .kpi .label { font-size:11px; color:var(--muted); margin-bottom:4px; }
  .kpi .val { font-size:18px; font-weight:700; }
  .kpi .sub { font-size:11px; color:var(--muted); margin-top:2px; }
  h3 { margin:0 0 10px 0; font-size:14px; color:#cbd8f7; display:flex; align-items:center; justify-content:space-between; }
  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  th, td { padding:7px 8px; text-align:left; border-bottom:1px solid #1e2a47; }
  th { color:var(--muted); font-weight:600; font-size:11.5px; }
  .tag { display:inline-block; padding:2px 6px; border-radius:5px; font-size:11px; font-weight:600; }
  .tag.ok { background:#113e38; color:var(--green); }
  .tag.fail { background:#451a22; color:var(--red); }
  .tag.wait { background:#3f3213; color:var(--orange); }
  .tag.vlm { background:#2a2559; color:#c4b5fd; }
  .tag.free { background:#113e38; color:#5eead4; }
  .steps { max-height:360px; overflow-y:auto; display:flex; flex-direction:column; gap:7px; }
  .step { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:8px 10px; cursor:pointer; font-size:12.5px; }
  .step:hover, .step.selected { border-color:var(--accent); background:#1d2b4e; }
  .step-top { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px; }
  .step-reason { color:#cbd8f7; line-height:1.4; }
  .step-meta { font-size:11px; color:var(--muted); margin-top:4px; }
  .feedback-row { display:flex; gap:8px; margin-top:10px; }
  input[type=text] { flex:1; background:#0d1426; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:8px 10px; font-size:13px; }
  video { width:100%; border-radius:10px; background:#000; margin-top:10px; max-height:260px; }
  .caption { font-size:12px; color:var(--muted); text-align:center; margin-top:8px; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>🎮 RadarPilot 实机观战台</span>
    <span id="verPill" class="pill">loading...</span>
    <span id="livePill" class="pill live">● 3s 实时同步</span>
  </div>
  <div class="controls">
    <button id="runBtn" class="primary" onclick="triggerBurst()">▶ 立刻实机打一轮</button>
    <button id="pauseBtn" onclick="toggleAuto()">⏸ 暂停刷新</button>
    <button onclick="refreshNow()">🔄 立即刷新</button>
  </div>
</header>

<main>
  <section class="panel">
    <div class="tabs">
      <button id="tab-after" class="active" onclick="setFrameMode('after')">动作后 (After)</button>
      <button id="tab-before" onclick="setFrameMode('before')">动作前+坐标</button>
      <button id="tab-live" onclick="setFrameMode('live')">最新实时帧</button>
    </div>
    <div class="phone-wrap">
      <img id="phoneImg" alt="云手机实机画面" />
      <svg id="overlaySvg" viewBox="0 0 1000 1000" preserveAspectRatio="none"></svg>
    </div>
    <div id="shotCaption" class="caption">正在拉取香港云手机实机画面...</div>
    <h3 style="margin-top:14px;">🎬 最新真机录屏 <span id="clipMeta" style="font-size:11px;color:var(--muted)"></span></h3>
    <video id="clipVideo" controls loop muted playsinline></video>
  </section>

  <section style="display:flex;flex-direction:column;gap:14px;">
    <div class="kpis">
      <div class="kpi"><div class="label">当前游戏 / 传输</div><div id="kpiGame" class="val">—</div><div id="kpiTransport" class="sub">—</div></div>
      <div class="kpi"><div class="label">累计实机确认</div><div id="kpiConf" class="val">—</div><div id="kpiTurns" class="sub">—</div></div>
      <div class="kpi"><div class="label">Qwen 额度余额</div><div id="kpiBudget" class="val">—</div><div id="kpiSpent" class="sub">—</div></div>
      <div class="kpi"><div class="label">香港低配主机</div><div id="kpiHost" class="val">—</div><div id="kpiAtlas" class="sub">—</div></div>
    </div>

    <div class="panel">
      <h3>🕹️ 实时动作流（点击任意步骤在左侧叠画坐标） <span id="syncTime" style="font-size:11px;color:var(--muted)"></span></h3>
      <div id="stepsList" class="steps"></div>
      <div class="feedback-row">
        <input id="fbInput" type="text" placeholder="边看边记实时反馈（如：Yumtopia 手指指向种子袋要点击而不是拖）..." onkeydown="if(event.key==='Enter')sendFeedback()" />
        <button onclick="sendFeedback()">记录反馈</button>
      </div>
      <div id="fbStatus" style="font-size:11.5px;color:var(--green);margin-top:5px;"></div>
    </div>

    <div class="panel">
      <h3>📊 6 款游戏破冰与推进进度</h3>
      <table>
        <thead><tr><th>游戏</th><th>品类</th><th>破冰状态</th><th>核心</th><th>Meta</th><th>网格 / 进度</th><th>活跃</th></tr></thead>
        <tbody id="gamesBody"></tbody>
      </table>
    </div>
  </section>
</main>

<script>
let frameMode = 'after';
let autoRefresh = true;
let selectedStepIdx = 0;
let lastState = null;
let lastClipAt = '';

function cst(iso) {
  if (!iso) return '—';
  const d = new Date(Date.parse(iso) + 8 * 3600000);
  return d.toISOString().slice(11, 19);
}

function setFrameMode(m) {
  frameMode = m;
  ['after','before','live'].forEach(k => document.getElementById('tab-'+k).classList.toggle('active', k===m));
  updateImage();
  renderOverlay();
}

function toggleAuto() {
  autoRefresh = !autoRefresh;
  document.getElementById('pauseBtn').textContent = autoRefresh ? '⏸ 暂停刷新' : '▶ 恢复刷新';
}

function updateImage() {
  if (!lastState) return;
  const img = document.getElementById('phoneImg');
  const m = frameMode === 'before' && lastState.hasBefore ? 'before'
          : frameMode === 'after' && lastState.hasAfter ? 'after'
          : lastState.hasLive ? 'live' : 'after';
  img.src = '/api/frame/' + m + '?t=' + encodeURIComponent(lastState.shotsMeta?.stepAt || lastState.fetchedAt);
  const meta = lastState.shotsMeta || {};
  document.getElementById('shotCaption').textContent =
    (m === 'live' ? (meta.liveGame || '') + ' · 实时帧 ' + cst(meta.liveAt)
                  : (meta.stepGame || '') + ' · ' + (meta.stepAction || 'step') + ' · ' + cst(meta.stepAt));
}

function renderOverlay() {
  const svg = document.getElementById('overlaySvg');
  svg.innerHTML = '';
  const step = lastState?.recentSteps?.[selectedStepIdx];
  if (!step || !step.normCoords) return;
  const c = step.normCoords;
  if (step.action === 'drag' && c.from && c.to) {
    svg.innerHTML =
      '<defs><marker id="arr" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0,0 L0,6 L7,3 z" fill="#2dd4bf"/></marker></defs>' +
      '<line x1="'+c.from[0]+'" y1="'+c.from[1]+'" x2="'+c.to[0]+'" y2="'+c.to[1]+'" stroke="#2dd4bf" stroke-width="10" stroke-dasharray="16 10" marker-end="url(#arr)" />' +
      '<circle cx="'+c.from[0]+'" cy="'+c.from[1]+'" r="22" fill="rgba(248,113,113,0.35)" stroke="#f87171" stroke-width="7"/>' +
      '<circle cx="'+c.to[0]+'" cy="'+c.to[1]+'" r="22" fill="rgba(45,212,191,0.35)" stroke="#2dd4bf" stroke-width="7"/>';
  } else if (c.point) {
    svg.innerHTML =
      '<circle cx="'+c.point[0]+'" cy="'+c.point[1]+'" r="32" fill="rgba(251,191,36,0.28)" stroke="#fbbf24" stroke-width="8"/>' +
      '<circle cx="'+c.point[0]+'" cy="'+c.point[1]+'" r="8" fill="#fbbf24"/>';
  }
}

function render(st) {
  lastState = st;
  document.getElementById('verPill').textContent = 'RadarPilot ' + st.pilotVersion + (st.rustCore ? ' · Rust SIMD128' : '');
  const lp = document.getElementById('livePill');
  lp.className = 'pill ' + (st.burstRunning ? 'busy' : 'live');
  lp.textContent = st.burstRunning ? '🔥 实机运行中 (每3s刷新)' : '● 3s 实时同步';
  document.getElementById('runBtn').disabled = Boolean(st.burstRunning);

  const run = st.latestRun || {};
  document.getElementById('kpiGame').textContent = run.game || '—';
  document.getElementById('kpiTransport').textContent = (st.transportMode || 'adb') + ' · CPU ' + (run.cpuMs ?? '—') + 'ms';
  document.getElementById('kpiConf').textContent = (st.totals?.actionsConfirmed ?? 0) + ' 步';
  document.getElementById('kpiTurns').textContent = '累计 ' + (st.totals?.turns ?? 0) + ' 轮 · 零VLM ' + ((st.totals?.tier0Hits||0)+(st.totals?.tier1Hits||0)) + ' 次';
  if (st.budget) {
    document.getElementById('kpiBudget').textContent = '¥' + st.budget.availableRmb.toFixed(2);
    document.getElementById('kpiSpent').textContent = '已用 ¥' + st.budget.spentRmb.toFixed(2) + ' / ¥' + st.budget.limitRmb.toFixed(2);
  }
  document.getElementById('kpiHost').textContent = (run.peakRssMiB ?? '—') + ' / ' + (run.sysTotalMiB ?? 895) + ' MiB';
  document.getElementById('kpiAtlas').textContent = 'Atlas 模板 ' + (st.atlasSprites ?? 0) + ' · 剩余内存 ' + (run.sysFreeMiB ?? '—') + ' MiB';
  document.getElementById('syncTime').textContent = '同步于 ' + cst(st.fetchedAt) + (st.error ? ' · ' + st.error : '');

  updateImage();
  renderOverlay();

  if (st.hasClip && st.clipAt !== lastClipAt) {
    lastClipAt = st.clipAt || 'init';
    const v = document.getElementById('clipVideo');
    v.src = '/api/clip.mp4?t=' + encodeURIComponent(lastClipAt);
    document.getElementById('clipMeta').textContent = (st.clipGame || '') + ' ' + cst(st.clipAt);
  }

  const list = document.getElementById('stepsList');
  list.innerHTML = (st.recentSteps || []).map((s, idx) => {
    const ok = s.verify?.verified;
    const cls = ok ? 'ok' : s.action === 'wait' ? 'wait' : 'fail';
    const label = ok ? '✅ 成功' : s.action === 'wait' ? '⏳ 等待' : '❌ ' + (s.verify?.stage || '未变');
    const tierCls = s.tier === 'vlm' ? 'vlm' : 'free';
    const tierTxt = s.tier === 'tier1' ? 'T1-Rust 0元' : s.tier === 'tier0' ? 'T0 0元' : 'VLM';
    const coords = s.normCoords?.from ? '['+s.normCoords.from+']→['+s.normCoords.to+']' : s.normCoords?.point ? '['+s.normCoords.point+']' : '';
    const clk = s.clocks ? '抓图 ' + (s.clocks.captureMs||0) + 'ms · VLM ' + (s.clocks.vlmMs||0) + 'ms · 触控 ' + (s.clocks.actMs||0) + 'ms · 校验 ' + (s.clocks.verifyMs||0) + 'ms' : '';
    return '<div class="step'+(idx===selectedStepIdx?' selected':'')+'" onclick="selectStep('+idx+')">' +
      '<div class="step-top"><span class="tag '+cls+'">'+label+'</span><span class="tag '+tierCls+'">'+tierTxt+'</span><strong>'+s.game+'</strong> <code>'+s.action+' '+coords+'</code> <span style="margin-left:auto;color:var(--muted)">'+cst(s.at)+'</span></div>' +
      '<div class="step-reason">'+(s.reason || '—')+'</div>' +
      '<div class="step-meta">'+clk+(s.tokens ? ' · tokens '+s.tokens.in+'/'+s.tokens.out : '')+'</div></div>';
  }).join('');

  const tbody = document.getElementById('gamesBody');
  tbody.innerHTML = (st.games || []).map(g => {
    const badge = g.icebroken ? '<span class="tag ok">已破冰</span>' : g.lastBlocker?.code==='app_blank' ? '<span class="tag fail">白屏冷却</span>' : '<span class="tag wait">破冰中</span>';
    const prog = [g.grid, g.progress?.level, g.progress?.metaGoal].filter(Boolean).join(' · ') || g.stage;
    return '<tr><td><strong>'+g.name+'</strong></td><td>'+g.genre+'</td><td>'+badge+'</td><td>'+g.coreLabel+' '+g.core+'</td><td>'+g.meta+'</td><td>'+prog+'</td><td>'+cst(g.lastRunAt)+'</td></tr>';
  }).join('');
}

function selectStep(i) {
  selectedStepIdx = i;
  render(lastState);
}

async function refreshNow() {
  try {
    const r = await fetch('/api/state');
    if (r.ok) render(await r.json());
  } catch {}
}

async function triggerBurst() {
  const btn = document.getElementById('runBtn');
  btn.disabled = true;
  await fetch('/api/run-burst', { method: 'POST' });
  await refreshNow();
}

async function sendFeedback() {
  const inp = document.getElementById('fbInput');
  const text = inp.value.trim();
  if (!text) return;
  const r = await fetch('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, game: lastState?.latestRun?.game || null, stepAt: lastState?.recentSteps?.[selectedStepIdx]?.at || null }),
  });
  if (r.ok) {
    inp.value = '';
    document.getElementById('fbStatus').textContent = '已记录反馈（' + new Date().toLocaleTimeString() + '），可直接发给我或让我读取 live-feedback.jsonl！';
  }
}

refreshNow();
setInterval(() => { if (autoRefresh) refreshNow(); }, 3000);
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
    if (!latestState || Date.now() - lastFetchAt > 2500) {
      await pollHkStatus();
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(latestState || { error: lastError || 'initializing' }));
    return;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/frame/')) {
    const kind = url.pathname.slice('/api/frame/'.length);
    const buf = kind === 'before' ? cachedShots.before : kind === 'live' ? cachedShots.live : cachedShots.after;
    if (!buf) {
      res.writeHead(404);
      res.end('no frame');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    res.end(buf);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/clip.mp4') {
    const p = existsSync(join(MEDIA_DIR, 'viewer-live.mp4'))
      ? join(MEDIA_DIR, 'viewer-live.mp4')
      : join(MEDIA_DIR, 'latest-live.mp4');
    if (!existsSync(p)) {
      res.writeHead(404);
      res.end('no clip');
      return;
    }
    const buf = readFileSync(p);
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
    res.end(buf);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/run-burst') {
    const out = triggerLiveBurst();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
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
        res.writeHead(400);
        res.end('bad json');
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
