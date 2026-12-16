#!/usr/bin/env node
// RadarPilot v6.4 Local Mac Hub — Full Replacement for Hong Kong Cloud Server!
// Runs 100% locally on Mac over USB ADB (zero cloud fees):
//   - Live OpenAI $220 USD real-time quota & token cache monitor
//   - 50ms USB Hot-Update engine (watches hot_config.json + web UI editor)
//   - Automatic multi-game detection & 10-min unattended USB game rotation
//   - Local real-device screenshot archiver + 15s H.264->MP4 hardware clip recorder
//   - Continuous Feishu reporting: single-game inline-image mini-reports + Feishu Card 2.0 multi-game dashboard + Drive MP4 links
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HOST = '127.0.0.1';
const PORT = Number(process.env.RADARPILOT_USB_PORT || 4790);
const ADB_BIN = existsSync('/opt/homebrew/bin/adb')
  ? '/opt/homebrew/bin/adb'
  : join(homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb');
const FFMPEG_BIN = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg';
const HOT_CONFIG_PATH = '/Users/mac/work/gamerader/android/radarpilot-v6/hot_config.json';
const NOTIFY_CFG_PATH = join(homedir(), '.config', 'gamerader', 'sky-notify.json');
const HUB_STATE_PATH = '/Users/mac/work/game-rader/usb-hub-state.json';
const MEDIA_DIR = '/Users/mac/work/game-rader/recordings';
const SHOTS_ARCHIVE_DIR = join(MEDIA_DIR, 'usb-shots');
const REMOTE_DIR = '/sdcard/Android/data/com.gamerader.pilot/files';

mkdirSync(MEDIA_DIR, { recursive: true });
mkdirSync(SHOTS_ARCHIVE_DIR, { recursive: true });

const GAME_CATALOG = [
  { id: 'tasty', name: 'Tasty Travels', genre: 'merge2', genreLabel: '二合', coreLabel: '合成', pkgMatch: ['fatmerge'] },
  { id: 'foodstars', name: 'Foodstars', genre: 'merge2', genreLabel: '二合', coreLabel: '合成', pkgMatch: ['foodstars'] },
  { id: 'flambe', name: 'Flambé', genre: 'merge2', genreLabel: '二合', coreLabel: '合成', pkgMatch: ['com.cola.game', 'flambe'] },
  { id: 'yumtopia', name: 'Yumtopia', genre: 'merge2', genreLabel: '二合', coreLabel: '合成', pkgMatch: ['merge.foodie', 'yumtopia'] },
  { id: 'gossip', name: 'Gossip Harbor', genre: 'merge2', genreLabel: '二合', coreLabel: '合成', pkgMatch: ['gossipharbor'] },
  { id: 'royalmatch', name: 'Royal Match', genre: 'match3', genreLabel: '三消', coreLabel: '消除', pkgMatch: ['royalmatch'] },
];

function loadHubState() {
  const fresh = {
    schema: 'radarpilot-usb-hub/v1',
    createdAt: new Date().toISOString(),
    autoFeishuMin: 12,
    autoRotate: true,
    rotateMin: 10,
    rotationIdx: 0,
    roundCount: 0,
    installed: {},
    games: {},
    sessionsSeen: {},
    lastFeishuAt: 0,
    lastRotateAt: 0,
    lastRoundCardAt: 0,
    totals: {
      steps: 0,
      confirmed: 0,
      core: 0,
      meta: 0,
      lockedUnlocked: 0,
      orders: 0,
      vlmCalls: 0,
      zeroVlm: 0,
      costUsd: 0,
      reportsSent: 0,
    },
  };
  try {
    if (existsSync(HUB_STATE_PATH)) {
      const parsed = JSON.parse(readFileSync(HUB_STATE_PATH, 'utf8'));
      if (parsed?.schema === fresh.schema) return { ...fresh, ...parsed, totals: { ...fresh.totals, ...(parsed.totals || {}) } };
    }
  } catch { /* fallback fresh */ }
  return fresh;
}

let hub = loadHubState();
function saveHubState() {
  const tmp = `${HUB_STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(hub, null, 2) + '\n', 'utf8');
  renameSync(tmp, HUB_STATE_PATH);
}

let activeSerial = null;
let lastSession = null;
let lastAfterPng = null;
let lastBeforePng = null;
let lastAfterMtime = 0;
let lastPkgScanAt = 0;
let lastError = null;
let lastHotPush = { at: null, version: null, ok: false };
let lastFeishu = { at: null, ok: false, msg: '本地中控已就绪（自动飞书默认每 15 分钟）' };
let polling = false;
let recordingClip = false;
let rotatingBusy = false;

const EXEC_ENV = { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}` };

async function adb(args, { timeout = 5000, encoding = 'utf8', maxBuffer = 6 * 1024 * 1024 } = {}) {
  const fullArgs = activeSerial ? ['-s', activeSerial, ...args] : args;
  const { stdout } = await execFileAsync(ADB_BIN, fullArgs, { encoding, timeout, maxBuffer, env: EXEC_ENV });
  return stdout;
}

async function detectDevice() {
  try {
    const out = await execFileAsync(ADB_BIN, ['devices'], { encoding: 'utf8', timeout: 3000, env: EXEC_ENV });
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

async function scanInstalledGames() {
  if (!activeSerial) return;
  try {
    const out = await adb(['shell', 'pm list packages 2>/dev/null'], { timeout: 5000 });
    const pkgs = out.split(/\r?\n/).map(l => l.trim().replace(/^package:/, '')).filter(Boolean);
    const found = {};
    for (const g of GAME_CATALOG) {
      const hit = pkgs.find(p => g.pkgMatch.some(sub => p.toLowerCase().includes(sub)));
      if (hit) found[g.id] = hit;
    }
    hub.installed = found;
    lastPkgScanAt = Date.now();
    saveHubState();
  } catch { /* ignore */ }
}

function gameEntry(gameId) {
  const id = gameId || 'active_game';
  if (!hub.games[id]) {
    const meta = GAME_CATALOG.find(g => g.id === id);
    hub.games[id] = {
      id,
      name: meta?.name || id,
      genre: meta?.genre || 'merge2',
      steps: 0,
      confirmed: 0,
      core: 0,
      meta: 0,
      lockedUnlocked: 0,
      orders: 0,
      vlmCalls: 0,
      zeroVlm: 0,
      costUsd: 0,
      activities: [],
      progress: '',
      lastClipUrl: '',
      lastShotFile: '',
      lastPlayedAt: null,
    };
  }
  return hub.games[id];
}

function ingestSessionIntoHub(s) {
  if (!s?.sessionId || !s.stepsExecuted) return;
  const sid = s.sessionId;
  const prev = hub.sessionsSeen[sid] || {
    steps: 0, confirmed: 0, core: 0, meta: 0, lockedUnlocked: 0, orders: 0, vlmCalls: 0, zeroVlm: 0, costUsd: 0,
  };
  const zeroNow = (s.tier0Hits || 0) + (s.tier1Hits || 0);
  const dSteps = Math.max(0, (s.stepsExecuted || 0) - prev.steps);
  const dConf = Math.max(0, (s.actionsConfirmed || 0) - prev.confirmed);
  const dCore = Math.max(0, (s.coreConfirmed || 0) - prev.core);
  const dMeta = Math.max(0, (s.metaConfirmed || 0) - prev.meta);
  const dUnlock = Math.max(0, (s.lockedUnlocked || 0) - prev.lockedUnlocked);
  const dOrders = Math.max(0, (s.ordersSubmitted || 0) - prev.orders);
  const dVlm = Math.max(0, (s.vlmCalls || 0) - prev.vlmCalls);
  const dZero = Math.max(0, zeroNow - prev.zeroVlm);
  const dCost = Math.max(0, Number(s.sessionCostUsd || 0) - prev.costUsd);

  const g = gameEntry(s.gameId || 'tasty');
  if (s.gameName && s.gameName !== '当前游戏') g.name = s.gameName;
  if (s.progress) g.progress = s.progress;
  if (Array.isArray(s.activities)) {
    for (const a of s.activities) {
      if (a && !g.activities.includes(a)) g.activities.push(a);
    }
    if (g.activities.length > 20) g.activities = g.activities.slice(-20);
  }

  if (dSteps || dConf || dCore || dMeta || dUnlock || dOrders || dVlm || dZero || dCost > 0) {
    g.steps += dSteps;
    g.confirmed += dConf;
    g.core += dCore;
    g.meta += dMeta;
    g.lockedUnlocked += dUnlock;
    g.orders += dOrders;
    g.vlmCalls += dVlm;
    g.zeroVlm += dZero;
    g.costUsd += dCost;
    g.lastPlayedAt = new Date().toISOString();

    hub.totals.steps += dSteps;
    hub.totals.confirmed += dConf;
    hub.totals.core += dCore;
    hub.totals.meta += dMeta;
    hub.totals.lockedUnlocked += dUnlock;
    hub.totals.orders += dOrders;
    hub.totals.vlmCalls += dVlm;
    hub.totals.zeroVlm += dZero;
    hub.totals.costUsd += dCost;

    hub.sessionsSeen[sid] = {
      steps: s.stepsExecuted || 0,
      confirmed: s.actionsConfirmed || 0,
      core: s.coreConfirmed || 0,
      meta: s.metaConfirmed || 0,
      lockedUnlocked: s.lockedUnlocked || 0,
      orders: s.ordersSubmitted || 0,
      vlmCalls: s.vlmCalls || 0,
      zeroVlm: zeroNow,
      costUsd: Number(s.sessionCostUsd || 0),
    };
    // Trim old session watermarks beyond 50
    const sKeys = Object.keys(hub.sessionsSeen);
    if (sKeys.length > 50) delete hub.sessionsSeen[sKeys[0]];
    saveHubState();
  }
}

let lastHotRaw = '';
async function pushHotConfig(rawJson, { writeLocal = true } = {}) {
  if (!activeSerial) await detectDevice();
  if (!activeSerial) throw new Error('未检测到 USB 连接的安卓设备');
  const parsed = JSON.parse(rawJson);
  const formatted = JSON.stringify(parsed, null, 2) + '\n';
  if (!writeLocal && formatted === lastHotRaw) {
    return lastHotPush;
  }
  lastHotRaw = formatted;
  if (writeLocal) {
    writeFileSync(HOT_CONFIG_PATH, formatted, 'utf8');
  }
  await adb(['push', HOT_CONFIG_PATH, `${REMOTE_DIR}/hot_config.json`], { timeout: 5000 });
  await adb(['shell', 'am broadcast -a com.gamerader.pilot.HOT_RELOAD -p com.gamerader.pilot'], { timeout: 4000 });
  lastHotPush = { at: new Date().toISOString(), version: parsed.version || 'hot', ok: true };
  return lastHotPush;
}

async function recordRealMp4(seconds = 14) {
  if (!activeSerial) await detectDevice();
  if (!activeSerial) throw new Error('未检测到 USB 设备');
  if (recordingClip) throw new Error('正在录制中，请稍候');
  recordingClip = true;
  const sec = Math.max(5, Math.min(25, Number(seconds) || 14));
  const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().slice(5, 19).replace(/[:T]/g, '-');
  const gameId = lastSession?.gameId || 'game';
  const h264Path = join(MEDIA_DIR, `usb-${gameId}-${stamp}.h264`);
  const mp4Path = join(MEDIA_DIR, `usb-${gameId}-${stamp}.mp4`);
  try {
    const chunks = [];
    await new Promise((resolve, reject) => {
      const child = spawn(ADB_BIN, [
        '-s', activeSerial, 'exec-out', 'screenrecord',
        '--output-format=h264', '--size', '360x800', '--time-limit', String(sec), '--bit-rate', '400000', '-',
      ], { stdio: ['ignore', 'pipe', 'ignore'], env: EXEC_ENV });
      const guard = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, (sec + 6) * 1000);
      child.stdout.on('data', b => chunks.push(b));
      child.on('error', err => { clearTimeout(guard); reject(err); });
      child.on('close', () => { clearTimeout(guard); resolve(); });
    });
    const buf = Buffer.concat(chunks);
    if (buf.length < 4096) throw new Error('录屏数据为空');
    writeFileSync(h264Path, buf);
    execFileSync(FFMPEG_BIN, [
      '-y', '-loglevel', 'error', '-f', 'h264', '-framerate', '25', '-i', h264Path,
      '-c:v', 'copy', '-movflags', '+faststart', mp4Path,
    ], { timeout: 15_000, env: EXEC_ENV });

    let driveUrl = '';
    if (existsSync(NOTIFY_CFG_PATH)) {
      const cfg = JSON.parse(readFileSync(NOTIFY_CFG_PATH, 'utf8'));
      if (cfg.driveFolderToken) {
        try {
          const upRaw = execFileSync('platform-cli', [
            'lark', 'drive', '+upload', '--as', 'user',
            '--folder-token', cfg.driveFolderToken,
            '--name', `${gameId}-${stamp}-vivo.mp4`,
            '--file', `./usb-${gameId}-${stamp}.mp4`,
          ], { cwd: MEDIA_DIR, encoding: 'utf8', timeout: 35_000, env: EXEC_ENV });
          const up = JSON.parse(upRaw);
          if (up?.ok && up.data?.url) driveUrl = up.data.url;
        } catch { /* drive optional */ }
      }
    }
    if (driveUrl) {
      gameEntry(gameId).lastClipUrl = driveUrl;
      saveHubState();
    }
    return { ok: true, mp4Path, driveUrl, bytes: buf.length };
  } finally {
    recordingClip = false;
  }
}

function buildSideBySidePairPng(beforeBuf, afterBuf, outPath) {
  if (beforeBuf && afterBuf) {
    const bFile = join(MEDIA_DIR, 'tmp-usb-before.png');
    const aFile = join(MEDIA_DIR, 'tmp-usb-after.png');
    writeFileSync(bFile, beforeBuf);
    writeFileSync(aFile, afterBuf);
    try {
      execFileSync(FFMPEG_BIN, [
        '-y', '-loglevel', 'error', '-i', bFile, '-i', aFile,
        '-filter_complex', '[0:v]scale=288:-2[l];[1:v]scale=288:-2[r];[l][r]hstack=inputs=2',
        outPath,
      ], { timeout: 10_000, env: EXEC_ENV });
      return true;
    } catch { /* fallback single frame */ }
  }
  if (afterBuf) {
    writeFileSync(outPath, afterBuf);
    return true;
  }
  return false;
}

function readNotifyCfg() {
  if (!existsSync(NOTIFY_CFG_PATH)) throw new Error('未找到本地飞书配置 sky-notify.json');
  return JSON.parse(readFileSync(NOTIFY_CFG_PATH, 'utf8'));
}

async function sendUsbFeishuMiniReport({ includeClip = false } = {}) {
  if (!lastSession) throw new Error('暂无真机运行数据');
  const cfg = readNotifyCfg();
  const chatId = cfg.chatId || 'oc_45b57fb745d2ed04489a792ab4417c62';

  let clipUrl = gameEntry(lastSession.gameId || 'tasty').lastClipUrl || '';
  if (includeClip && activeSerial && !recordingClip) {
    try {
      const rec = await recordRealMp4(12);
      if (rec.driveUrl) clipUrl = rec.driveUrl;
    } catch { /* optional */ }
  }

  // Archive & upload Before/After side-by-side PNG
  const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().slice(5, 19).replace(/[:T]/g, '-');
  const pairFile = join(SHOTS_ARCHIVE_DIR, `${lastSession.gameId || 'game'}-${stamp}.png`);
  let imgKey = '';
  if (buildSideBySidePairPng(lastBeforePng, lastAfterPng, pairFile)) {
    gameEntry(lastSession.gameId || 'tasty').lastShotFile = pairFile;
    try {
      const upRaw = execFileSync('platform-cli', [
        'lark', 'im', 'images', 'create', '--as', 'user',
        '--data', '{"image_type":"message"}',
        '--file', `./usb-shots/${lastSession.gameId || 'game'}-${stamp}.png`,
      ], { cwd: MEDIA_DIR, encoding: 'utf8', timeout: 25_000, env: EXEC_ENV });
      const up = JSON.parse(upRaw);
      if (up?.ok && up.data?.image_key) imgKey = up.data.image_key;
    } catch { /* best effort */ }
  }

  const s = lastSession;
  const g = gameEntry(s.gameId || 'tasty');
  const initB = Number(s.initialBalanceUsd ?? 220);
  const ltSpent = Number(s.lifetimeCostUsd ?? hub.totals.costUsd ?? 0);
  const rem = Math.max(0, initB - ltSpent);
  const freeSteps = (s.tier0Hits || 0) + (s.tier1Hits || 0);
  const freePct = s.stepsExecuted > 0 ? Math.round((freeSteps / s.stepsExecuted) * 100) : 0;
  const mins = Math.max(0.05, (s.elapsedMs || 1000) / 60000);
  const spm = ((s.stepsExecuted || 0) / mins).toFixed(1);
  const acc = s.actionsSent > 0 ? Math.round((s.actionsConfirmed / s.actionsSent) * 100) : 0;
  const cst = new Date(Date.now() + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ');

  const lines = [
    `### 📱 ${s.gameName || g.name} · RadarPilot ${s.version || 'v6.4'} 本地真机战报 · ${cst}`,
    `- **架构**：本机 Mac 汇总中心 + USB 真机（\`${s.model || 'gpt-6.1-terra'}\` · 热配置 \`${s.hotConfigVersion || 'hot'}\`）`,
    `- **本局实机**：确认 **${s.actionsConfirmed || 0} / ${s.actionsSent || 0}** 步（命中率 **${acc}%** · **${spm} 步/分** · 0元本地 **${freePct}%** · VLM 均耗 **${s.avgVlmMs || 0}ms**）`,
    `- **累计进度**：合成 **${g.core}** · 🔓 锁定解锁 **${g.lockedUnlocked}** · 📦 交单 **${g.orders}** · 总确认 **${g.confirmed}**`,
    `- **💰 OpenAI 实时额度**：本局 **$${(s.sessionCostUsd || 0).toFixed(4)}** · 累计已花 **$${ltSpent.toFixed(4)}** · 预估剩余 **$${rem.toFixed(4)} / $${initB.toFixed(0)}**`,
  ];
  if (g.activities?.length) lines.push(`- **🎯 已发现活动**：${g.activities.slice(-4).join(' / ')}`);
  const recent = (s.steps || []).slice(-3).reverse();
  if (recent.length) {
    lines.push('- **最新动作**：');
    for (const st of recent) {
      const icon = st.verified ? '✅' : '↩️';
      const tag = st.tier === 'vlm' ? `VLM ${st.vlmMs || 0}ms` : '0元本地';
      lines.push(`  ${icon} [${tag}] ${st.action} · ${st.thought || ''}`);
    }
  }
  const linkParts = [];
  if (clipUrl) linkParts.push(`[🎬 播放真机录屏](${clipUrl})`);
  if (cfg.driveFolderUrl) linkParts.push(`[📁 全部录屏云盘](${cfg.driveFolderUrl})`);
  if (linkParts.length) lines.push(`- ${linkParts.join('　|　')}`);
  if (imgKey) lines.push('', `![前后对比](${imgKey})`);

  const sendRaw = execFileSync('platform-cli', [
    'lark', 'im', '+messages-send', '--as', 'user',
    '--chat-id', chatId, '--markdown', lines.join('\n'),
  ], { encoding: 'utf8', timeout: 25_000, env: EXEC_ENV });
  const parsed = JSON.parse(sendRaw);
  if (!parsed?.ok) throw new Error('飞书推送失败');

  hub.lastFeishuAt = Date.now();
  hub.totals.reportsSent = (hub.totals.reportsSent || 0) + 1;
  saveHubState();
  lastFeishu = { at: new Date().toISOString(), ok: true, msg: `单游戏战报已推送 (${cst})` };
  return lastFeishu;
}

async function sendFeishuSummaryCard() {
  const cfg = readNotifyCfg();
  if (!cfg.webhook) throw new Error('未找到飞书群机器人 webhook');
  const cst = new Date(Date.now() + 8 * 3600_000).toISOString().slice(5, 16).replace('T', ' ');
  const s = lastSession || {};
  const initB = Number(s.initialBalanceUsd ?? 220);
  const ltSpent = Number(s.lifetimeCostUsd ?? hub.totals.costUsd ?? 0);
  const rem = Math.max(0, initB - ltSpent);
  const freePct = hub.totals.steps > 0 ? ((hub.totals.zeroVlm / hub.totals.steps) * 100).toFixed(1) : '0.0';

  const rows = GAME_CATALOG.map(meta => {
    const g = hub.games[meta.id];
    const installed = Boolean(hub.installed[meta.id]);
    const st = !installed ? '未安装' : (g?.confirmed > 0 ? '推进中' : '已安装待跑');
    return {
      game: meta.name,
      genre: meta.genreLabel,
      status: st,
      core: `${meta.coreLabel} ${g?.core || 0}`,
      unlock_order: `🔓${g?.lockedUnlocked || 0} / 📦${g?.orders || 0}`,
      confirmed: String(g?.confirmed || 0),
      activities: g?.activities?.length ? g.activities.slice(-2).join(', ') : '—',
    };
  });

  const card = {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: `📊 GameRader 本地真机汇总看板 · ${cst}` },
      subtitle: { tag: 'plain_text', content: `RadarPilot ${s.version || 'v6.4'} (本机 Mac + USB 真机 · ${s.model || 'gpt-6.1-terra'}) · 零云服务器成本` },
    },
    body: {
      elements: [
        {
          tag: 'column_set',
          flex_mode: 'none',
          background_style: 'grey',
          columns: [
            { tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'markdown', content: `**实机确认**\n<font color='green'>**${hub.totals.confirmed} / ${hub.totals.steps}**</font>\n已装 ${Object.keys(hub.installed).length}/6 款` }] },
            { tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'markdown', content: `**合成 / 解锁 / 交单**\n<font color='blue'>**${hub.totals.core} / 🔓${hub.totals.lockedUnlocked} / 📦${hub.totals.orders}**</font>\n全自动推进` }] },
            { tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'markdown', content: `**0元本地占比**\n<font color='blue'>**${freePct}%**</font>\nVLM ${hub.totals.vlmCalls} 次` }] },
            { tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'markdown', content: `**OpenAI 剩余余额**\n<font color='green'>**$${rem.toFixed(3)}**</font>\n已花 $${ltSpent.toFixed(4)} / $${initB.toFixed(0)}` }] },
          ],
        },
        {
          tag: 'table',
          page_size: 8,
          row_height: 'low',
          header_style: { text_align: 'left', text_size: 'normal', background_style: 'grey', bold: true },
          columns: [
            { name: 'game', display_name: '游戏', data_type: 'text', width: 'auto' },
            { name: 'genre', display_name: '品类', data_type: 'text', width: 'auto' },
            { name: 'status', display_name: '状态', data_type: 'text', width: 'auto' },
            { name: 'core', display_name: '核心玩法', data_type: 'text', width: 'auto' },
            { name: 'unlock_order', display_name: '解锁/交单', data_type: 'text', width: 'auto' },
            { name: 'confirmed', display_name: '总确认', data_type: 'text', width: 'auto' },
            { name: 'activities', display_name: '活动追踪', data_type: 'text', width: 'auto' },
          ],
          rows,
        },
        {
          tag: 'markdown',
          content: `<font color='grey'>本机 USB 中控台（http://127.0.0.1:4790/）自动汇总 · 北京时间 ${cst}${cfg.driveFolderUrl ? ` · [📁 真机录屏云盘](${cfg.driveFolderUrl})` : ''}</font>`,
        },
      ],
    },
  };

  const payload = { msg_type: 'interactive', card };
  if (cfg.secret) {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', `${ts}\n${cfg.secret}`).update('').digest('base64');
    payload.timestamp = ts;
    payload.sign = sig;
  }
  const resp = await fetch(cfg.webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await resp.json();
  if (body?.code !== 0 && body?.StatusCode !== 0) {
    throw new Error('飞书卡片发送失败: ' + JSON.stringify(body).slice(0, 80));
  }
  hub.lastRoundCardAt = Date.now();
  hub.totals.reportsSent = (hub.totals.reportsSent || 0) + 1;
  saveHubState();
  lastFeishu = { at: new Date().toISOString(), ok: true, msg: `多游戏汇总看板已推送 (${cst})` };
  return lastFeishu;
}

async function launchAndStartGame(gameId) {
  if (!activeSerial) await detectDevice();
  if (!activeSerial) throw new Error('未检测到 USB 设备');
  const meta = GAME_CATALOG.find(g => g.id === gameId);
  const pkg = hub.installed[gameId];
  if (!meta || !pkg) throw new Error(`手机上未检测到游戏: ${gameId}`);

  // Pause current session cleanly, launch target game, then start RadarPilot v6.4!
  await adb(['shell', "am broadcast -a com.gamerader.pilot.CONTROL -p com.gamerader.pilot --es cmd 'pause'"], { timeout: 4000 }).catch(() => {});
  await adb(['shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`], { timeout: 6000 });
  await new Promise(r => setTimeout(r, 3500));
  const sid = `mac-${gameId}-${Date.now().toString(36)}`;
  const budgetSec = Math.max(120, (hub.rotateMin || 10) * 60);
  await adb(['shell', [
    'am broadcast -a com.gamerader.pilot.CONTROL -p com.gamerader.pilot',
    "--es cmd 'start'",
    `--es session_id '${sid}'`,
    `--es game '${meta.id}'`,
    `--es game_name '${meta.name}'`,
    `--es genre '${meta.genre}'`,
    '--ei max_steps 200',
    `--ei budget_sec ${budgetSec}`,
  ].join(' ')], { timeout: 4500 });
  hub.lastRotateAt = Date.now();
  saveHubState();
  return { ok: true, game: meta.name, pkg, sid };
}

async function rotateToNextGame() {
  if (rotatingBusy || !activeSerial) return;
  const installedIds = GAME_CATALOG.map(g => g.id).filter(id => Boolean(hub.installed[id]));
  if (installedIds.length < 2) return;
  rotatingBusy = true;
  try {
    if (lastSession && (lastSession.stepsExecuted || 0) > 0) {
      await sendUsbFeishuMiniReport({ includeClip: true }).catch(() => {});
    }
    hub.rotationIdx = (hub.rotationIdx + 1) % installedIds.length;
    if (hub.rotationIdx === 0) {
      hub.roundCount++;
      await sendFeishuSummaryCard().catch(() => {});
    }
    const nextId = installedIds[hub.rotationIdx];
    await launchAndStartGame(nextId);
  } finally {
    rotatingBusy = false;
  }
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
    if (Date.now() - lastPkgScanAt > 60_000) {
      await scanInstalledGames();
    }
    const raw = await adb(['shell', `cat ${REMOTE_DIR}/session.json 2>/dev/null`], { timeout: 3500 });
    if (raw && raw.trim().startsWith('{')) {
      lastSession = JSON.parse(raw.trim());
      lastError = null;
      ingestSessionIntoHub(lastSession);

      const now = Date.now();
      if (lastSession.hasPairShots && now - lastAfterMtime > 2000) {
        const b64A = await adb(['shell', `base64 ${REMOTE_DIR}/after.png 2>/dev/null`], { timeout: 4500 });
        if (b64A && b64A.length > 100) {
          const bufA = Buffer.from(b64A.replace(/\s+/g, ''), 'base64');
          if (bufA.length > 64 && bufA.readUInt32BE(0) === 0x89504e47) {
            lastAfterPng = bufA;
            lastAfterMtime = now;
          }
        }
        const b64B = await adb(['shell', `base64 ${REMOTE_DIR}/before.png 2>/dev/null`], { timeout: 4500 }).catch(() => '');
        if (b64B && b64B.length > 100) {
          const bufB = Buffer.from(b64B.replace(/\s+/g, ''), 'base64');
          if (bufB.length > 64 && bufB.readUInt32BE(0) === 0x89504e47) lastBeforePng = bufB;
        }
      }

      // Autonomous local scheduler: periodic Feishu reporting + optional multi-game USB rotation!
      if (hub.autoFeishuMin > 0 && lastSession.state === 'running' && (lastSession.stepsExecuted || 0) > 0) {
        if (now - (hub.lastFeishuAt || 0) >= hub.autoFeishuMin * 60_000) {
          hub.lastFeishuAt = now;
          sendUsbFeishuMiniReport({ includeClip: false }).catch(e => {
            lastFeishu = { at: new Date().toISOString(), ok: false, msg: String(e?.message || e) };
          });
        }
      }
      if (hub.autoRotate && !rotatingBusy) {
        const elapsedSinceRot = now - (hub.lastRotateAt || 0);
        if (elapsedSinceRot >= (hub.rotateMin || 10) * 60_000 || lastSession.state === 'completed') {
          rotateToNextGame().catch(() => {});
        }
      }
    } else {
      lastError = 'RadarPilot v6.4 尚未启动悬浮球';
    }
  } catch (err) {
    lastError = String(err?.message || err).slice(0, 120);
    activeSerial = null;
  } finally {
    polling = false;
  }
}

setInterval(() => { pollDevice(); }, 1800);
pollDevice();

// Auto-push hot_config.json over USB ONLY when actual content changes (no self-trigger loop!)
let watchDebounce = null;
if (existsSync(HOT_CONFIG_PATH)) {
  try { lastHotRaw = JSON.stringify(JSON.parse(readFileSync(HOT_CONFIG_PATH, 'utf8')), null, 2) + '\n'; } catch {}
  watch(HOT_CONFIG_PATH, () => {
    clearTimeout(watchDebounce);
    watchDebounce = setTimeout(async () => {
      try {
        const raw = readFileSync(HOT_CONFIG_PATH, 'utf8');
        await pushHotConfig(raw, { writeLocal: false });
      } catch { /* ignore transient write */ }
    }, 350);
  });
}

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>RadarPilot v6.4 · 本地真机中控台（额度 + 飞书汇总 + 50ms 热更新）</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif; background:#070d1a; color:#e2e8f0; }
  .wrap { max-width:1240px; margin:0 auto; padding:18px; }
  .hdr { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px; margin-bottom:14px; }
  .title { font-size:19px; font-weight:700; display:flex; align-items:center; gap:10px; }
  .pill { font-size:12px; padding:4px 10px; border-radius:999px; background:#0f2942; border:1px solid #38bdf8; color:#7dd3fc; }
  .grid4 { display:grid; grid-template-columns:repeat(4,1fr); gap:12px; margin-bottom:14px; }
  .card { background:#0f172a; border:1px solid #1e293b; border-radius:14px; padding:14px; }
  .kpi-label { font-size:12px; color:#94a3b8; margin-bottom:6px; }
  .kpi-val { font-size:23px; font-weight:700; color:#f8fafc; }
  .kpi-sub { font-size:12px; color:#64748b; margin-top:4px; }
  .green { color:#34d399; } .blue { color:#38bdf8; } .amber { color:#fbbf24; }
  .main { display:grid; grid-template-columns:290px 1fr; gap:14px; }
  .phone-box img { width:100%; border-radius:12px; border:1px solid #1e3a5f; background:#020617; display:block; }
  .row { display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px; }
  label { display:block; font-size:12px; color:#94a3b8; margin-bottom:4px; }
  input, select, textarea { width:100%; box-sizing:border-box; background:#020617; color:#f8fafc; border:1px solid #334155; border-radius:8px; padding:7px 9px; font-size:13px; }
  textarea { min-height:52px; resize:vertical; }
  .btn { cursor:pointer; border:none; border-radius:9px; padding:8px 12px; font-weight:600; font-size:12.5px; color:#fff; background:#0284c7; }
  .btn:hover { background:#0369a1; }
  .btn-green { background:#059669; } .btn-green:hover { background:#047857; }
  .btn-sub { background:#1e293b; border:1px solid #334155; color:#cbd5e1; }
  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  th, td { text-align:left; padding:7px 6px; border-bottom:1px solid #1e293b; }
  th { color:#94a3b8; font-weight:600; }
  .steps { max-height:220px; overflow:auto; font-size:12px; }
  .step-item { display:flex; justify-content:space-between; gap:8px; padding:6px 0; border-bottom:1px solid #1e293b; }
  .tag { display:inline-block; padding:1px 6px; border-radius:6px; font-size:11px; font-weight:600; background:#1e3a5f; color:#7dd3fc; margin-right:6px; }
  .tag.free { background:#064e3b; color:#6ee7b7; }
  .status-msg { font-size:12px; color:#7dd3fc; }
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <div class="title">⚡ RadarPilot v6.4 本地真机总控台 <span class="pill" id="devBadge">检测 USB 中…</span></div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
      <button class="btn btn-green" onclick="sendFeishu('mini')">📣 发单游戏战报</button>
      <button class="btn" onclick="sendFeishu('card')">📊 发6款汇总看板</button>
      <button class="btn btn-sub" onclick="recordMp4()">🎬 录14s视频传云盘</button>
      <select id="autoFeishuSel" onchange="saveSched()" style="width:auto">
        <option value="0">自动飞书：关</option>
        <option value="10">自动飞书：10分</option>
        <option value="15">自动飞书：15分</option>
        <option value="30">自动飞书：30分</option>
      </select>
      <select id="autoRotSel" onchange="saveSched()" style="width:auto">
        <option value="0">多游戏轮换：手动</option>
        <option value="10">自动轮换：每10分</option>
        <option value="15">自动轮换：每15分</option>
        <option value="20">自动轮换：每20分</option>
      </select>
      <button class="btn btn-sub" onclick="sendCtrl('pause')">⏸ 暂停</button>
    </div>
  </div>

  <div class="grid4">
    <div class="card">
      <div class="kpi-label">💰 OpenAI 实时预估余额（$220 基准）</div>
      <div class="kpi-val green" id="remUsd">—</div>
      <div class="kpi-sub" id="spentSub">累计消耗 — · 缓存命中 —</div>
    </div>
    <div class="card">
      <div class="kpi-label">⚡ 推进速度 & VLM 延迟</div>
      <div class="kpi-val blue" id="speedVal">—</div>
      <div class="kpi-sub" id="vlmSub">VLM 均耗 — · 0元本地占比 —</div>
    </div>
    <div class="card">
      <div class="kpi-label">✅ 本局确认 & 历史总计</div>
      <div class="kpi-val" id="accVal">—</div>
      <div class="kpi-sub" id="coreSub">累计确认 — · 飞书已发 —</div>
    </div>
    <div class="card">
      <div class="kpi-label">🔓 锁定解锁 & 📦 提交订单</div>
      <div class="kpi-val amber" id="unlockVal">—</div>
      <div class="kpi-sub" id="orderSub">本局 / 累计 · 热配置 —</div>
    </div>
  </div>

  <div class="main">
    <div class="card phone-box">
      <div class="kpi-label" style="display:flex;justify-content:space-between">
        <span>📱 真机实时画面</span>
        <span id="gameLbl" class="blue">—</span>
      </div>
      <img id="shot" src="/api/after.png" alt="等待首帧…" />
      <div class="kpi-sub" id="progLbl" style="margin-top:8px">—</div>
      <div class="status-msg" id="feishuMsg" style="margin-top:6px">—</div>
    </div>

    <div style="display:flex;flex-direction:column;gap:14px">
      <div class="card">
        <div class="kpi-label" style="display:flex;justify-content:space-between">
          <span>🎮 本机 6 款游戏汇总（新装游戏 1 分钟自动识别加入）</span>
          <span class="blue" id="installedCount">—</span>
        </div>
        <table>
          <thead><tr><th>游戏</th><th>品类</th><th>状态</th><th>核心玩法</th><th>解锁/交单</th><th>总确认</th><th>一键切游</th></tr></thead>
          <tbody id="gamesTbody"></tbody>
        </table>
      </div>

      <div class="card">
        <div class="kpi-label">🔥 50ms USB 热更新（免重装 APK / 免重开权限）</div>
        <div class="row">
          <div><label>主视觉模型</label><input id="fastModel" value="gpt-6.1-terra" /></div>
          <div><label>升级复盘模型</label><input id="strongModel" value="gpt-6.1-terra" /></div>
        </div>
        <div class="row">
          <div><label>推理深度 (effort)</label><select id="effort"><option value="none">none (最快)</option><option value="low">low</option><option value="medium">medium</option></select></div>
          <div><label>清晰度 (detail)</label><select id="detail"><option value="auto">auto (像素精准推荐)</option><option value="low">low</option><option value="high">high</option></select></div>
        </div>
        <div class="row">
          <div><label>锁定元素合并阈值 (0.75~0.92)</label><input id="lockedUpperNccMin" type="number" step="0.01" value="0.82" /></div>
          <div><label>初始余额 / 每日上限 (USD)</label><div style="display:flex;gap:6px"><input id="initialBalanceUsd" type="number" value="220" /><input id="dailyLimitUsd" type="number" value="20" /></div></div>
        </div>
        <div style="margin-bottom:8px"><label>附加策略 Prompt</label><textarea id="merge2ExtraRules"></textarea></div>
        <div style="display:flex;align-items:center;gap:10px">
          <button class="btn" onclick="pushHot()">⚡ 50ms 热更新到手机</button>
          <span class="status-msg" id="hotMsg"></span>
        </div>
      </div>

      <div class="card">
        <div class="kpi-label">🕹️ 实时动作流</div>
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
  base.lockedUpperNccMin = Number(document.getElementById('lockedUpperNccMin').value) || 0.82;
  base.initialBalanceUsd = Number(document.getElementById('initialBalanceUsd').value) || 220;
  base.dailyLimitUsd = Number(document.getElementById('dailyLimitUsd').value) || 20;
  base.merge2ExtraRules = document.getElementById('merge2ExtraRules').value.trim();
  const res = await fetch('/api/hot-config', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(base) });
  const j = await res.json();
  document.getElementById('hotMsg').textContent = j.ok ? '✅ 已热更新生效：' + j.version : '❌ ' + j.error;
}
async function sendCtrl(cmd) { await fetch('/api/control?cmd=' + encodeURIComponent(cmd), { method:'POST' }); }
async function switchGame(id) {
  document.getElementById('feishuMsg').textContent = '⏳ 正在切到 ' + id + ' 并启动开跑…';
  const r = await fetch('/api/switch?game=' + encodeURIComponent(id), { method:'POST' });
  const j = await r.json();
  document.getElementById('feishuMsg').textContent = j.ok ? ('✅ 已切入 ' + j.game + ' 并开跑') : ('❌ ' + j.error);
}
async function sendFeishu(kind) {
  document.getElementById('feishuMsg').textContent = '⏳ 正在上传截图并推送飞书群…';
  const r = await fetch('/api/feishu?kind=' + kind, { method:'POST' });
  const j = await r.json();
  document.getElementById('feishuMsg').textContent = j.ok ? ('✅ ' + j.msg) : ('❌ ' + (j.error || j.msg));
}
async function recordMp4() {
  document.getElementById('feishuMsg').textContent = '🎬 正在录制 14 秒真机视频并上传飞书云盘…';
  const r = await fetch('/api/record', { method:'POST' });
  const j = await r.json();
  document.getElementById('feishuMsg').textContent = j.ok ? ('✅ 录屏已保存' + (j.driveUrl ? '并传飞书云盘' : '')) : ('❌ ' + j.error);
}
async function saveSched() {
  const fm = Number(document.getElementById('autoFeishuSel').value) || 0;
  const rm = Number(document.getElementById('autoRotSel').value) || 0;
  await fetch('/api/schedule?feishuMin=' + fm + '&rotateMin=' + rm, { method:'POST' });
  document.getElementById('feishuMsg').textContent = '✅ 调度已更新（飞书:' + (fm?fm+'分':'关') + ' · 轮换:' + (rm?rm+'分':'手动') + '）';
}
async function tick() {
  try {
    if (!cfgLoaded) await loadCfg();
    const res = await fetch('/api/state'); const d = await res.json();
    document.getElementById('devBadge').textContent = d.serial ? ('USB 真机 · ' + d.serial) : (d.error || '未连接');
    document.getElementById('autoFeishuSel').value = String(d.hub.autoFeishuMin || 0);
    document.getElementById('autoRotSel').value = d.hub.autoRotate ? String(d.hub.rotateMin || 10) : '0';
    if (d.lastFeishu?.msg) document.getElementById('feishuMsg').textContent = (d.lastFeishu.ok ? '📣 ' : '⚠️ ') + d.lastFeishu.msg;

    const instCnt = Object.keys(d.hub.installed || {}).length;
    document.getElementById('installedCount').textContent = '手机已装 ' + instCnt + ' / 6 款';
    document.getElementById('gamesTbody').innerHTML = d.catalog.map(m => {
      const g = (d.hub.games || {})[m.id] || {};
      const ok = Boolean((d.hub.installed || {})[m.id]);
      const st = !ok ? '<span style="color:#64748b">待安装</span>' : (g.confirmed > 0 ? '<span class="green">推进中</span>' : '<span class="blue">已就绪</span>');
      const btn = ok ? '<button class="btn btn-sub" style="padding:3px 8px;font-size:11px" onclick="switchGame(\\'' + m.id + '\\')">▶ 切入</button>' : '—';
      return '<tr><td><b>' + m.name + '</b></td><td>' + m.genreLabel + '</td><td>' + st + '</td><td>' + m.coreLabel + ' ' + (g.core||0) + '</td><td>🔓' + (g.lockedUnlocked||0) + ' / 📦' + (g.orders||0) + '</td><td>' + (g.confirmed||0) + '</td><td>' + btn + '</td></tr>';
    }).join('');

    const s = d.session;
    if (!s) return;
    const initB = s.initialBalanceUsd ?? 220;
    const ltSpent = s.lifetimeCostUsd ?? d.hub.totals.costUsd ?? 0;
    const rem = Math.max(0, initB - ltSpent);
    const cachePct = s.lifetimeInputTokens > 0 ? Math.round((s.lifetimeCachedTokens / s.lifetimeInputTokens) * 100) : 0;
    document.getElementById('remUsd').textContent = '$' + rem.toFixed(4);
    document.getElementById('spentSub').textContent = '累计已花 $' + ltSpent.toFixed(4) + '（本局 $' + (s.sessionCostUsd||0).toFixed(4) + '）· 缓存 ' + cachePct + '%';

    const mins = Math.max(0.05, (s.elapsedMs || 1000) / 60000);
    const spm = ((s.stepsExecuted || 0) / mins).toFixed(1);
    const freeSteps = (s.tier0Hits || 0) + (s.tier1Hits || 0);
    const freePct = s.stepsExecuted > 0 ? Math.round((freeSteps / s.stepsExecuted) * 100) : 0;
    document.getElementById('speedVal').textContent = spm + ' 步/分';
    document.getElementById('vlmSub').textContent = 'VLM 均耗 ' + (s.avgVlmMs || 0) + 'ms · 0元本地 ' + freePct + '%';

    const acc = s.actionsSent > 0 ? Math.round((s.actionsConfirmed / s.actionsSent) * 100) : 0;
    document.getElementById('accVal').textContent = acc + '% (' + (s.actionsConfirmed||0) + '/' + (s.actionsSent||0) + ')';
    document.getElementById('coreSub').textContent = '总确认 ' + (d.hub.totals.confirmed||0) + ' · 飞书已汇报 ' + (d.hub.totals.reportsSent||0) + ' 次';

    document.getElementById('unlockVal').textContent = '🔓 ' + (s.lockedUnlocked||0) + ' · 📦 ' + (s.ordersSubmitted||0);
    document.getElementById('orderSub').textContent = '累计 🔓' + (d.hub.totals.lockedUnlocked||0) + ' / 📦' + (d.hub.totals.orders||0) + ' · ' + (s.hotConfigVersion||'builtin');

    document.getElementById('gameLbl').textContent = (s.gameName || '游戏中') + ' · ' + (s.model || 'gpt-6.1-terra');
    document.getElementById('progLbl').textContent = s.progress || ('状态：' + s.state + ' · 配置 ' + (s.hotConfigEffort||'none') + '/' + (s.hotConfigDetail||'auto'));
    document.getElementById('shot').src = '/api/after.png?t=' + Date.now();

    document.getElementById('stepsList').innerHTML = (s.steps || []).slice().reverse().map(st => {
      const isFree = st.tier !== 'vlm';
      return '<div class="step-item"><div>' + (st.verified?'✅':'↩️') + ' <span class="tag ' + (isFree?'free':'') + '">' + (isFree?'0元本地':st.tier) + '</span><b>' + st.action + '</b> · ' + (st.thought||'') + '</div><div style="color:#64748b;white-space:nowrap">#' + st.step + ' · ' + (st.vlmMs?st.vlmMs+'ms':'0ms') + '</div></div>';
    }).join('') || '暂无步骤';
  } catch {}
}
setInterval(tick, 1800);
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
    res.end(JSON.stringify({ serial: activeSerial, error: lastError, session: lastSession, hub, catalog: GAME_CATALOG, lastHotPush, lastFeishu }));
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
  if (url.pathname === '/api/feishu' && req.method === 'POST') {
    const kind = url.searchParams.get('kind') || 'mini';
    try {
      const out = kind === 'card' ? await sendFeishuSummaryCard() : await sendUsbFeishuMiniReport({ includeClip: false });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }
  if (url.pathname === '/api/record' && req.method === 'POST') {
    try {
      const out = await recordRealMp4(14);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }
  if (url.pathname === '/api/switch' && req.method === 'POST') {
    try {
      const out = await launchAndStartGame(url.searchParams.get('game') || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }
  if (url.pathname === '/api/schedule' && req.method === 'POST') {
    hub.autoFeishuMin = Math.max(0, Math.min(180, Number(url.searchParams.get('feishuMin')) || 0));
    const rm = Math.max(0, Math.min(60, Number(url.searchParams.get('rotateMin')) || 0));
    hub.autoRotate = rm > 0;
    if (rm > 0) hub.rotateMin = rm;
    hub.lastRotateAt = Date.now();
    saveHubState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, autoFeishuMin: hub.autoFeishuMin, autoRotate: hub.autoRotate, rotateMin: hub.rotateMin }));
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
  console.log(`RadarPilot v6.4 Local Mac Hub running at http://${HOST}:${PORT}/`);
});
