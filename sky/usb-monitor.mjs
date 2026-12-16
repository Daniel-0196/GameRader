#!/usr/bin/env node
// RadarPilot v6.3 USB Real-Time Quota Monitor, Telemetry Viewer & <50ms Hot-Updater (127.0.0.1:4790)
// Connects directly to your USB-attached Android phone (zero cloud cost, zero reinstall hot-config!).
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOST = '127.0.0.1';
const PORT = Number(process.env.RADARPILOT_USB_PORT || 4790);
const ADB_BIN = existsSync('/opt/homebrew/bin/adb')
  ? '/opt/homebrew/bin/adb'
  : join(homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb');
const HOT_CONFIG_PATH = '/Users/mac/work/gamerader/android/radarpilot-v6/hot_config.json';
const NOTIFY_CFG_PATH = join(homedir(), '.config', 'gamerader', 'sky-notify.json');
const MEDIA_DIR = '/Users/mac/work/game-rader/recordings';
const REMOTE_DIR = '/sdcard/Android/data/com.gamerader.pilot/files';

mkdirSync(MEDIA_DIR, { recursive: true });

let activeSerial = null;
let lastSession = null;
let lastAfterPng = null;
let lastAfterMtime = 0;
let lastError = null;
let lastHotPush = { at: null, version: null, ok: false };
let lastFeishu = { at: null, ok: false, msg: '尚未汇报' };
let autoFeishuMin = 0; // 0 = off; e.g. 15 = auto-report every 15 min
let lastAutoFeishuAt = 0;
let polling = false;

async function adb(args, { timeout = 4500, encoding = 'utf8', maxBuffer = 4 * 1024 * 1024 } = {}) {
  const fullArgs = activeSerial ? ['-s', activeSerial, ...args] : args;
  const { stdout } = await execFileAsync(ADB_BIN, fullArgs, { encoding, timeout, maxBuffer });
  return stdout;
}

async function detectDevice() {
  try {
    const out = await execFileAsync(ADB_BIN, ['devices'], { encoding: 'utf8', timeout: 3000 });
    for (const line of out.stdout.split(/\r?\n/)) {
      const m = /^(\S+)\s+device\b/.exec(line.trim());
      if (m && !m[1].includes('10.97.42.2')) {
        activeSerial = m[1];
        return activeSerial;
      }
    }
    activeSerial = null;
  } catch {
    activeSerial = null;
  }
  return null;
}

async function pushHotConfig(rawJson) {
  if (!activeSerial) await detectDevice();
  if (!activeSerial) throw new Error('未检测到 USB 连接的安卓设备');
  const parsed = JSON.parse(rawJson);
  writeFileSync(HOT_CONFIG_PATH, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  await adb(['push', HOT_CONFIG_PATH, `${REMOTE_DIR}/hot_config.json`], { timeout: 5000 });
  await adb(['shell', 'am broadcast -a com.gamerader.pilot.HOT_RELOAD -p com.gamerader.pilot'], { timeout: 4000 });
  lastHotPush = { at: new Date().toISOString(), version: parsed.version || 'hot', ok: true };
  return lastHotPush;
}

async function pollDevice() {
  if (polling) return;
  polling = true;
  try {
    if (!activeSerial) await detectDevice();
    if (!activeSerial) {
      lastError = '等待 USB 安卓设备连接…';
      return;
    }
    const raw = await adb(['shell', `cat ${REMOTE_DIR}/session.json 2>/dev/null`], { timeout: 3500 });
    if (raw && raw.trim().startsWith('{')) {
      lastSession = JSON.parse(raw.trim());
      lastError = null;
      const now = Date.now();
      if (lastSession.hasPairShots && now - lastAfterMtime > 1800) {
        const b64 = await adb(['shell', `base64 ${REMOTE_DIR}/after.png 2>/dev/null`], { timeout: 4500 });
        if (b64 && b64.length > 100) {
          const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
          if (buf.length > 64 && buf.readUInt32BE(0) === 0x89504e47) {
            lastAfterPng = buf;
            lastAfterMtime = now;
          }
        }
      }
    } else {
      lastError = 'RadarPilot v6.3 尚未启动悬浮球';
    }
  } catch (err) {
    lastError = String(err?.message || err).slice(0, 120);
    activeSerial = null;
  } finally {
    polling = false;
  }
}

async function sendUsbFeishuReport() {
  if (!lastSession) throw new Error('暂无真机运行数据');
  if (!existsSync(NOTIFY_CFG_PATH)) throw new Error('未找到本地飞书配置 sky-notify.json');
  const cfg = JSON.parse(readFileSync(NOTIFY_CFG_PATH, 'utf8'));
  const chatId = cfg.chatId || 'oc_45b57fb745d2ed04489a792ab4417c62';

  // Upload latest real device screenshot inline
  let imgKey = '';
  if (lastAfterPng) {
    const imgFile = join(MEDIA_DIR, 'usb-vivo-latest.png');
    writeFileSync(imgFile, lastAfterPng);
    try {
      const upRaw = execFileSync('platform-cli', [
        'lark', 'im', 'images', 'create',
        '--as', 'user',
        '--data', '{"image_type":"message"}',
        '--file', './usb-vivo-latest.png',
      ], { cwd: MEDIA_DIR, encoding: 'utf8', timeout: 25_000, env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH || ''}` } });
      const up = JSON.parse(upRaw);
      if (up?.ok && up.data?.image_key) imgKey = up.data.image_key;
    } catch { /* best-effort image */ }
  }

  const s = lastSession;
  const initB = Number(s.initialBalanceUsd ?? 220);
  const ltSpent = Number(s.lifetimeCostUsd ?? 0);
  const rem = Math.max(0, initB - ltSpent);
  const freeSteps = (s.tier0Hits || 0) + (s.tier1Hits || 0);
  const freePct = s.stepsExecuted > 0 ? Math.round((freeSteps / s.stepsExecuted) * 100) : 0;
  const mins = Math.max(0.05, (s.elapsedMs || 1000) / 60000);
  const spm = ((s.stepsExecuted || 0) / mins).toFixed(1);
  const acc = s.actionsSent > 0 ? Math.round((s.actionsConfirmed / s.actionsSent) * 100) : 0;
  const cst = new Date(Date.now() + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ');

  const lines = [
    `### 📱 ${s.gameName || '真机游玩'} · RadarPilot ${s.version || 'v6.3'} 实机战报 · ${cst}`,
    `- **执行设备**：本机 USB 真机（\`${activeSerial || 'Android'}\` · 模型 \`${s.model || 'gpt-6.1-terra'}\` · 热配置 \`${s.hotConfigVersion || 'builtin'}\`）`,
    `- **本局实机**：确认 **${s.actionsConfirmed || 0} / ${s.actionsSent || 0}** 步（命中率 **${acc}%** · **${spm} 步/分** · 0元本地占比 **${freePct}%** · VLM 均耗 **${s.avgVlmMs || 0}ms**）`,
    `- **玩法推进**：核心合成 **${s.coreConfirmed || 0}** · 🔓 锁定解锁 **${s.lockedUnlocked || 0}**（累计 ${s.lifetimeLockedUnlocked || 0}）· 📦 提交订单 **${s.ordersSubmitted || 0}**（累计 ${s.lifetimeOrders || 0}）`,
    `- **💰 OpenAI 实时额度**：本局 **$${(s.sessionCostUsd || 0).toFixed(4)}** · 累计已用 **$${ltSpent.toFixed(4)}** · 预估剩余 **$${rem.toFixed(4)} / $${initB.toFixed(0)}**`,
  ];
  if (Array.isArray(s.activities) && s.activities.length) {
    lines.push(`- **🎯 发现活动**：${s.activities.join(' / ')}`);
  }
  const recent = (s.steps || []).slice(-3).reverse();
  if (recent.length) {
    lines.push('- **最新动作**：');
    for (const st of recent) {
      const icon = st.verified ? '✅' : '↩️';
      const tag = st.tier === 'vlm' ? `VLM ${st.vlmMs || 0}ms` : '0元本地';
      lines.push(`  ${icon} [${tag}] ${st.action} · ${st.thought || ''}`);
    }
  }
  if (imgKey) {
    lines.push('', `![真机实况](${imgKey})`);
  }

  const md = lines.join('\n');
  const sendRaw = execFileSync('platform-cli', [
    'lark', 'im', '+messages-send',
    '--as', 'user',
    '--chat-id', chatId,
    '--markdown', md,
  ], { encoding: 'utf8', timeout: 25_000, env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH || ''}` } });
  const parsed = JSON.parse(sendRaw);
  if (!parsed?.ok) throw new Error('飞书推送失败');
  lastFeishu = { at: new Date().toISOString(), ok: true, msg: `已推送到 GameRader 群 (${cst})` };
  return lastFeishu;
}

setInterval(() => {
  pollDevice();
  if (autoFeishuMin > 0 && lastSession?.state === 'running' && (lastSession.stepsExecuted || 0) > 0) {
    if (Date.now() - lastAutoFeishuAt >= autoFeishuMin * 60_000) {
      lastAutoFeishuAt = Date.now();
      sendUsbFeishuReport().catch(e => {
        lastFeishu = { at: new Date().toISOString(), ok: false, msg: String(e?.message || e) };
      });
    }
  }
}, 1500);
pollDevice();

// Auto-push hot_config.json over USB whenever edited on Mac (<50ms live hot-update!)
let watchDebounce = null;
if (existsSync(HOT_CONFIG_PATH)) {
  watch(HOT_CONFIG_PATH, () => {
    clearTimeout(watchDebounce);
    watchDebounce = setTimeout(async () => {
      try {
        const raw = readFileSync(HOT_CONFIG_PATH, 'utf8');
        await pushHotConfig(raw);
        console.log(`[USB-HotReload] Pushed hot_config.json -> ${activeSerial}`);
      } catch { /* ignore transient write */ }
    }, 250);
  });
}

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>RadarPilot v6.3 · USB 实时额度监控 & 50ms 热更新台</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif; background:#070d1a; color:#e2e8f0; }
  .wrap { max-width:1180px; margin:0 auto; padding:18px; }
  .hdr { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:16px; }
  .title { font-size:20px; font-weight:700; display:flex; align-items:center; gap:10px; }
  .pill { font-size:12px; padding:4px 10px; border-radius:999px; background:#0f2942; border:1px solid #38bdf8; color:#7dd3fc; }
  .grid4 { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; margin-bottom:14px; }
  .card { background:#0f172a; border:1px solid #1e293b; border-radius:14px; padding:14px; }
  .kpi-label { font-size:12px; color:#94a3b8; margin-bottom:6px; }
  .kpi-val { font-size:24px; font-weight:700; color:#f8fafc; }
  .kpi-sub { font-size:12px; color:#64748b; margin-top:4px; }
  .green { color:#34d399; } .blue { color:#38bdf8; } .amber { color:#fbbf24; }
  .main { display:grid; grid-template-columns:300px 1fr; gap:14px; }
  .phone-box img { width:100%; border-radius:12px; border:1px solid #1e3a5f; background:#020617; display:block; }
  .row { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px; }
  label { display:block; font-size:12px; color:#94a3b8; margin-bottom:4px; }
  input, select, textarea { width:100%; box-sizing:border-box; background:#020617; color:#f8fafc; border:1px solid #334155; border-radius:8px; padding:8px 10px; font-size:13px; }
  textarea { min-height:58px; resize:vertical; }
  .btn { cursor:pointer; border:none; border-radius:9px; padding:9px 14px; font-weight:600; font-size:13px; color:#fff; background:#0284c7; }
  .btn:hover { background:#0369a1; }
  .btn-sub { background:#1e293b; border:1px solid #334155; color:#cbd5e1; }
  .steps { max-height:260px; overflow:auto; font-size:12.5px; }
  .step-item { display:flex; justify-content:space-between; gap:8px; padding:7px 0; border-bottom:1px solid #1e293b; }
  .tag { display:inline-block; padding:1px 7px; border-radius:6px; font-size:11px; font-weight:600; background:#1e3a5f; color:#7dd3fc; margin-right:6px; }
  .tag.free { background:#064e3b; color:#6ee7b7; }
  .status-msg { font-size:12px; margin-top:8px; color:#7dd3fc; }
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <div class="title">⚡ RadarPilot v6.3 实时额度 & 热更新中控台 <span class="pill" id="devBadge">检测 USB 中…</span></div>
    <div>
      <button class="btn" onclick="sendFeishu()" style="background:#059669">📣 立即汇报飞书</button>
      <select id="autoFeishuSel" onchange="setAutoFeishu()" style="width:auto;display:inline-block;margin-left:6px;padding:8px 10px">
        <option value="0">自动飞书：关</option>
        <option value="10">每 10 分钟汇报</option>
        <option value="15">每 15 分钟汇报</option>
        <option value="30">每 30 分钟汇报</option>
      </select>
      <button class="btn btn-sub" onclick="sendCtrl('pause')" style="margin-left:6px">⏸ 暂停</button>
      <button class="btn btn-sub" onclick="sendCtrl('reset_quota')" style="margin-left:6px">🔄 归零</button>
    </div>
  </div>

  <div class="grid4">
    <div class="card">
      <div class="kpi-label">💰 OpenAI 实时预估余额（\$220 基准）</div>
      <div class="kpi-val green" id="remUsd">—</div>
      <div class="kpi-sub" id="spentSub">累计消耗 — · 缓存命中 —</div>
    </div>
    <div class="card">
      <div class="kpi-label">⚡ 推进速度 & VLM 延迟</div>
      <div class="kpi-val blue" id="speedVal">—</div>
      <div class="kpi-sub" id="vlmSub">VLM 均耗 — · 0元本地占比 —</div>
    </div>
    <div class="card">
      <div class="kpi-label">✅ 实机成功率 & 核心合成</div>
      <div class="kpi-val" id="accVal">—</div>
      <div class="kpi-sub" id="coreSub">确认 — · 均摊成本 —</div>
    </div>
    <div class="card">
      <div class="kpi-label">🔓 锁定解锁 & 📦 订单提交</div>
      <div class="kpi-val amber" id="unlockVal">—</div>
      <div class="kpi-sub" id="orderSub">本局 / 累计 · 热配置 —</div>
    </div>
  </div>

  <div class="main">
    <div class="card phone-box">
      <div class="kpi-label" style="display:flex;justify-content:space-between">
        <span>📱 真机最新画面</span>
        <span id="gameLbl" class="blue">—</span>
      </div>
      <img id="shot" src="/api/after.png" alt="等待首帧…" />
      <div class="kpi-sub" id="progLbl" style="margin-top:8px">—</div>
    </div>

    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="card">
        <div class="kpi-label">🔥 USB 秒级热更新（改完 50ms 生效，免重装 APK / 免重新授权）</div>
        <div class="row">
          <div><label>主视觉模型</label><input id="fastModel" value="gpt-6.1-terra" /></div>
          <div><label>升级复盘模型</label><input id="strongModel" value="gpt-6.1-terra" /></div>
        </div>
        <div class="row">
          <div>
            <label>日常推理深度 (effort)</label>
            <select id="effort"><option value="none">none (最快 ~1.2s)</option><option value="low">low (偏稳 ~3-5s)</option><option value="medium">medium</option></select>
          </div>
          <div>
            <label>图片清晰度 (detail)</label>
            <select id="detail"><option value="low">low (85 tok · 极速最省)</option><option value="auto">auto (高清切片)</option><option value="high">high</option></select>
          </div>
        </div>
        <div class="row">
          <div><label>锁定元素合并阈值 (0.75~0.92，越低越积极)</label><input id="lockedUpperNccMin" type="number" step="0.01" value="0.83" /></div>
          <div><label>初始余额 / 每日消费保护上限 (USD)</label><div style="display:flex;gap:6px"><input id="initialBalanceUsd" type="number" step="1" value="220" /><input id="dailyLimitUsd" type="number" step="1" value="20" /></div></div>
        </div>
        <div style="margin-bottom:10px">
          <label>附加策略指令（热更新直达视觉模型）</label>
          <textarea id="merge2ExtraRules"></textarea>
        </div>
        <div style="display:flex;align-items:center;gap:10px">
          <button class="btn" onclick="pushHot()">⚡ 50ms 热更新到手机</button>
          <span class="status-msg" id="hotMsg"></span>
        </div>
      </div>

      <div class="card">
        <div class="kpi-label">🕹️ 实时动作流（每 1.5s 自动刷新）</div>
        <div class="steps" id="stepsList">等待数据…</div>
      </div>
    </div>
  </div>
</div>
<script>
let cfgLoaded = false;
async function loadCfg() {
  const r = await fetch('/api/hot-config'); const c = await r.json();
  for (const k of ['fastModel','strongModel','effort','detail','lockedUpperNccMin','initialBalanceUsd','dailyLimitUsd','merge2ExtraRules']) {
    const el = document.getElementById(k);
    if (el && c[k] !== undefined) el.value = c[k];
  }
  cfgLoaded = true;
}
async function pushHot() {
  const r0 = await fetch('/api/hot-config'); const base = await r0.json();
  base.version = 'hot-' + new Date().toTimeString().slice(0,8).replace(/:/g,'');
  base.fastModel = document.getElementById('fastModel').value.trim();
  base.strongModel = document.getElementById('strongModel').value.trim();
  base.effort = document.getElementById('effort').value;
  base.detail = document.getElementById('detail').value;
  base.lockedUpperNccMin = Number(document.getElementById('lockedUpperNccMin').value) || 0.83;
  base.initialBalanceUsd = Number(document.getElementById('initialBalanceUsd').value) || 220;
  base.dailyLimitUsd = Number(document.getElementById('dailyLimitUsd').value) || 20;
  base.merge2ExtraRules = document.getElementById('merge2ExtraRules').value.trim();
  const res = await fetch('/api/hot-config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(base) });
  const j = await res.json();
  document.getElementById('hotMsg').textContent = j.ok ? '✅ 已热更新生效：' + j.version : '❌ ' + j.error;
}
async function sendCtrl(cmd) {
  await fetch('/api/control?cmd=' + encodeURIComponent(cmd), { method:'POST' });
}
async function sendFeishu() {
  document.getElementById('hotMsg').textContent = '⏳ 正在上传实机截图并推送飞书群…';
  const r = await fetch('/api/feishu', { method:'POST' });
  const j = await r.json();
  document.getElementById('hotMsg').textContent = j.ok ? ('✅ ' + j.msg) : ('❌ ' + (j.error || j.msg));
}
async function setAutoFeishu() {
  const mins = Number(document.getElementById('autoFeishuSel').value) || 0;
  await fetch('/api/feishu-auto?minutes=' + mins, { method:'POST' });
  document.getElementById('hotMsg').textContent = mins > 0 ? ('✅ 已开启每 ' + mins + ' 分钟自动发飞书战报') : '已关闭自动飞书汇报';
}
async function tick() {
  try {
    if (!cfgLoaded) await loadCfg();
    const res = await fetch('/api/state'); const d = await res.json();
    document.getElementById('devBadge').textContent = d.serial ? ('USB 已连 · ' + d.serial) : (d.error || '未连接');
    const s = d.session;
    if (!s) return;
    const initB = s.initialBalanceUsd ?? 220;
    const ltSpent = s.lifetimeCostUsd ?? 0;
    const rem = Math.max(0, initB - ltSpent);
    const cachePct = s.lifetimeInputTokens > 0 ? Math.round((s.lifetimeCachedTokens / s.lifetimeInputTokens) * 100) : 0;
    document.getElementById('remUsd').textContent = '$' + rem.toFixed(4);
    document.getElementById('spentSub').textContent = '累计已花 $' + ltSpent.toFixed(4) + '（本局 $' + (s.sessionCostUsd||0).toFixed(4) + '）· 缓存命中 ' + cachePct + '%';

    const mins = Math.max(0.05, (s.elapsedMs || 1000) / 60000);
    const spm = ((s.stepsExecuted || 0) / mins).toFixed(1);
    const freeSteps = (s.tier0Hits || 0) + (s.tier1Hits || 0);
    const freePct = s.stepsExecuted > 0 ? Math.round((freeSteps / s.stepsExecuted) * 100) : 0;
    document.getElementById('speedVal').textContent = spm + ' 步/分';
    document.getElementById('vlmSub').textContent = 'VLM 均耗 ' + (s.avgVlmMs || 0) + 'ms · 0元本地占比 ' + freePct + '%';

    const acc = s.actionsSent > 0 ? Math.round((s.actionsConfirmed / s.actionsSent) * 100) : 0;
    const perStepCents = s.actionsConfirmed > 0 ? (((s.sessionCostUsd || 0) * 100) / s.actionsConfirmed).toFixed(3) : '0.000';
    document.getElementById('accVal').textContent = acc + '% (' + (s.actionsConfirmed||0) + '/' + (s.actionsSent||0) + ')';
    document.getElementById('coreSub').textContent = '合成 ' + (s.coreConfirmed||0) + ' 次 · 均摊 ' + perStepCents + ' 美分/步';

    document.getElementById('unlockVal').textContent = '🔓 ' + (s.lockedUnlocked||0) + ' · 📦 ' + (s.ordersSubmitted||0);
    document.getElementById('orderSub').textContent = '累计解锁 ' + (s.lifetimeLockedUnlocked||0) + ' · 交单 ' + (s.lifetimeOrders||0) + ' · ' + (s.hotConfigVersion||'builtin');

    document.getElementById('gameLbl').textContent = (s.gameName || '游戏中') + ' · ' + (s.model || 'gpt-6.1-terra');
    document.getElementById('progLbl').textContent = s.progress || ('状态：' + s.state + ' · 配置 ' + (s.hotConfigEffort||'none') + '/' + (s.hotConfigDetail||'low'));
    document.getElementById('shot').src = '/api/after.png?t=' + Date.now();

    const rows = (s.steps || []).slice().reverse().map(st => {
      const isFree = st.tier !== 'vlm';
      const icon = st.verified ? '✅' : '↩️';
      const ms = st.vlmMs ? (st.vlmMs + 'ms') : '0ms';
      return '<div class="step-item"><div>' + icon + ' <span class="tag ' + (isFree?'free':'') + '">' + (isFree?'0元本地':st.tier) + '</span><b>' + st.action + '</b> · ' + (st.thought||'') + '</div><div style="color:#64748b;white-space:nowrap">#' + st.step + ' · ' + ms + '</div></div>';
    }).join('');
    document.getElementById('stepsList').innerHTML = rows || '暂无步骤';
  } catch {}
}
setInterval(tick, 1500);
tick();
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
    return;
  }
  if (url.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ serial: activeSerial, error: lastError, session: lastSession, lastHotPush, lastFeishu, autoFeishuMin }));
    return;
  }
  if (url.pathname === '/api/feishu' && req.method === 'POST') {
    try {
      const out = await sendUsbFeishuReport();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }
  if (url.pathname === '/api/feishu-auto' && req.method === 'POST') {
    autoFeishuMin = Math.max(0, Math.min(180, Number(url.searchParams.get('minutes')) || 0));
    lastAutoFeishuAt = Date.now();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, autoFeishuMin }));
    return;
  }
  if (url.pathname === '/api/after.png') {
    if (lastAfterPng) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(lastAfterPng);
    } else {
      res.writeHead(404); res.end();
    }
    return;
  }
  if (url.pathname === '/api/hot-config' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(existsSync(HOT_CONFIG_PATH) ? readFileSync(HOT_CONFIG_PATH, 'utf8') : '{}');
    return;
  }
  if (url.pathname === '/api/hot-config' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const out = await pushHotConfig(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }
  if (url.pathname === '/api/control' && req.method === 'POST') {
    const cmd = url.searchParams.get('cmd') || '';
    try {
      if (['pause', 'status', 'reload', 'reset_quota'].includes(cmd) && activeSerial) {
        await adb(['shell', `am broadcast -a com.gamerader.pilot.CONTROL -p com.gamerader.pilot --es cmd '${cmd}'`]);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }
  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log(`RadarPilot v6.3 USB Quota Monitor & Hot-Updater running at http://${HOST}:${PORT}/`);
});
