#!/usr/bin/env node
// SkyEngine Feishu Interactive Card Progress & Budget Notifier.
// Reads real HK server status (with live SQLite budget + telemetry) and pushes
// a structured Feishu card to a configured webhook without ever storing secrets in Git.
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { skyGenreMeta } from './catalog.mjs';

const WEBHOOK_RE = /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[\da-fA-F]{8}-(?:[\da-fA-F]{4}-){3}[\da-fA-F]{12}$/;
const DEFAULT_CONFIG_PATH = join(homedir(), '.config', 'gamerader', 'sky-notify.json');
const DEFAULT_STATE_PATH = join(homedir(), '.config', 'gamerader', 'sky-notify-state.json');
const DEFAULT_SSH_CONFIG = join(homedir(), '.ssh', 'gamerader-hk', 'config');

const GAME_NAMES = {
  tasty: 'Tasty Travels',
  foodstars: 'Foodstars',
  flambe: 'Flambé',
  yumtopia: 'Yumtopia',
  royalmatch: 'Royal Match',
  monopolygo: 'Monopoly GO!',
  gossip: 'Gossip Harbor',
};
const PRIMARY_ROSTER = ['tasty', 'foodstars', 'flambe', 'yumtopia', 'royalmatch', 'monopolygo'];

const SCENE_LABEL = {
  board: '核心对局',
  meta: 'Meta 养成/装扮',
  minigame: '小游戏/拆家抢劫',
  event: '线上活动',
  tutorial: '新手引导',
  story: '剧情对话',
  popup: '弹窗交互',
  title: '标题页',
  loading: '加载中',
};

function stageLabel(gameId, stage) {
  const gm = skyGenreMeta(gameId);
  if (stage === 'active_play') return gm.stageActiveLabel;
  if (stage === 'tutorial') return '新手引导中';
  if (stage === 'onboarding') return '启动/初始化';
  if (stage === 'blocked') return '暂停/冷却';
  return stage || '—';
}

function cstTime(iso, withDate = false) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const s = new Date(ms + 8 * 3600_000).toISOString();
  return withDate ? `${s.slice(5, 10)} ${s.slice(11, 16)}` : s.slice(11, 16);
}

function cleanText(value, max = 64) {
  const s = String(value ?? '').normalize('NFKC')
    .replace(/[\p{Cf}\p{Cc}]/gu, ' ')
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '')
    .replace(/->/g, '→')
    .replace(/[<>@]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

function fmtDelta(cur, prev, prefix = '+', suffix = '') {
  if (!Number.isFinite(cur) || !Number.isFinite(prev)) return '';
  const d = cur - prev;
  if (d <= 0) return '';
  return ` (${prefix}${d}${suffix})`;
}

function fmtRmb(microsOrRmb, isMicros = false) {
  const val = isMicros ? (Number(microsOrRmb || 0) / 1_000_000) : Number(microsOrRmb || 0);
  if (!Number.isFinite(val)) return '—';
  return `¥${val.toFixed(2)}`;
}

export function loadNotifyState(statePath = DEFAULT_STATE_PATH) {
  try {
    const st = lstatSync(statePath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > 128 * 1024) return null;
    return JSON.parse(readFileSync(statePath, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }));
  } catch {
    return null;
  }
}

export function saveNotifyState(snapshot, statePath = DEFAULT_STATE_PATH) {
  const dir = dirname(statePath);
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${statePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
  renameSync(tmp, statePath);
}

export function loadWebhookConfig({ env = process.env, configPath = DEFAULT_CONFIG_PATH } = {}) {
  if (env.SKY_FEISHU_WEBHOOK) {
    return { webhook: env.SKY_FEISHU_WEBHOOK.trim(), secret: env.SKY_FEISHU_SECRET?.trim() || '' };
  }
  const st = lstatSync(configPath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > 8192) throw new Error('SKY_NOTIFY_CONFIG_MISSING');
  const parsed = JSON.parse(readFileSync(configPath, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }));
  return {
    webhook: String(parsed?.webhook || '').trim(),
    secret: String(parsed?.secret || '').trim(),
  };
}

export function extractSnapshot(status) {
  const sky = status?.sky || {};
  const totals = sky.telemetry?.totals || {};
  const games = {};
  for (const [id, g] of Object.entries(sky.games || {})) {
    games[id] = {
      stage: g.stage,
      mergesConfirmed: g.mergesConfirmed || 0,
      coreConfirmed: g.coreConfirmed ?? g.mergesConfirmed ?? 0,
      metaConfirmed: g.metaConfirmed ?? 0,
      actionsConfirmed: g.actionsConfirmed || 0,
      actionsSent: g.actionsSent || 0,
      eventsCount: (g.events || []).length,
    };
  }
  return {
    at: new Date().toISOString(),
    turns: totals.turns || 0,
    steps: totals.steps || 0,
    vlmCalls: totals.vlmCalls || 0,
    tier0Hits: totals.tier0Hits || 0,
    tier1Hits: totals.tier1Hits || 0,
    actionsSent: totals.actionsSent || 0,
    actionsConfirmed: totals.actionsConfirmed || 0,
    mergesConfirmed: totals.mergesConfirmed || 0,
    coreConfirmed: totals.coreConfirmed ?? totals.mergesConfirmed ?? 0,
    metaConfirmed: totals.metaConfirmed ?? 0,
    costMicros: totals.costMicros || 0,
    budgetSpentRmb: sky.budget?.spentRmb ?? null,
    games,
  };
}

/**
 * Format a clean, genre-aware Feishu Interactive Card for SkyEngine live progress + Meta play + budget consumption.
 */
export function formatSkyCard(status, { prevState = null, timerInfo = '', imgKey = '', imgCaption = '', now = new Date() } = {}) {
  const sky = status?.sky;
  if (!sky || sky.engine !== 'sky-engine/v1') throw new Error('SKY_STATUS_UNAVAILABLE');
  const tel = sky.telemetry || {};
  const totals = tel.totals || {};
  const today = tel.today || null;
  const latestRun = tel.latestRun || null;
  const budget = sky.budget || null;
  const games = sky.games || {};

  const nowIso = now.toISOString();
  const nowCst = cstTime(nowIso, true);
  const coreTotal = totals.coreConfirmed ?? totals.mergesConfirmed ?? 0;
  const prevCoreTotal = prevState ? (prevState.coreConfirmed ?? prevState.mergesConfirmed ?? 0) : null;
  const metaTotal = totals.metaConfirmed ?? Math.max(0, (totals.actionsConfirmed || 0) - coreTotal);
  const deltaCore = prevCoreTotal !== null ? Math.max(0, coreTotal - prevCoreTotal) : 0;
  const deltaActions = prevState ? Math.max(0, (totals.actionsConfirmed || 0) - (prevState.actionsConfirmed || 0)) : 0;
  const deltaTurns = prevState ? Math.max(0, (totals.turns || 0) - (prevState.turns || 0)) : 0;
  const deltaCostMicros = prevState ? Math.max(0, (totals.costMicros || 0) - (prevState.costMicros || 0)) : 0;

  let template = 'blue';
  let statusBadge = '持续巡检中';
  if (budget?.halted || budget?.expired || budget?.canReserve === false) {
    template = 'red';
    statusBadge = '额度停机预警';
  } else if (budget && budget.availableRmb < 5) {
    template = 'orange';
    statusBadge = '额度偏低提醒';
  } else if (deltaCore > 0 || deltaActions > 0 || (latestRun?.actionsConfirmed || 0) > 0) {
    template = 'green';
    statusBadge = '持续推进中';
  }

  const savePct = Number(((totals.vlmSaveRatio || 0) * 100).toFixed(1));
  const avgFen = totals.avgCostFenPerAction ?? 0;
  const kpiLines = [
    `**状态**：${statusBadge}　·　**累计轮次**：${totals.turns || 0}${fmtDelta(totals.turns, prevState?.turns, '+')}`,
    `**实机验证推进**：**${totals.actionsConfirmed || 0}** / ${totals.actionsSent || 0} 步${fmtDelta(totals.actionsConfirmed, prevState?.actionsConfirmed, '+')}（核心玩法 **${coreTotal}**${fmtDelta(coreTotal, prevCoreTotal, '+')} · Meta/引导/活动 **${metaTotal}**）`,
    `**零 VLM 节省**：**${savePct}%**（Tier-0 命中 ${totals.tier0Hits || 0} + Tier-1 本地求解 ${totals.tier1Hits || 0}）　·　**均摊单步**：${avgFen} 分/动作`,
  ];
  if (today && today.turns > 0) {
    const todayCore = today.coreConfirmed ?? today.mergesConfirmed ?? 0;
    kpiLines.push(`**今日 (${today.day})**：${today.turns} 轮 · ${today.actionsConfirmed} 步实机确认（核心 ${todayCore}） · 消耗 ${fmtRmb(today.costMicros, true)}`);
  }

  // Per-game genre-native progress breakdown across all 6 target games (NEVER hardcode "合成" for Match-3 / Monopoly!)
  const installedMap = new Map((sky.installed?.apps || []).map(a => [a.id, a]));
  const gameLines = [];
  for (const id of PRIMARY_ROSTER) {
    const g = games[id];
    const inst = installedMap.get(id);
    const gm = skyGenreMeta(id);
    const name = GAME_NAMES[id] || id;
    if (!g && inst && !inst.installed) {
      gameLines.push(`• **${name}** [${gm.label}]：⚪ 云手机尚未安装（安装后自动加入 30 分钟轮转）`);
      continue;
    }
    if (!g) {
      gameLines.push(`• **${name}** [${gm.label}]：⏳ 待下一轮探测/启动`);
      continue;
    }
    const prevG = prevState?.games?.[id];
    const stageText = stageLabel(id, g.stage);
    const coreCnt = g.coreConfirmed ?? (gm.id === 'merge2' ? (g.mergesConfirmed || 0) : 0);
    const prevCoreCnt = prevG ? (prevG.coreConfirmed ?? (gm.id === 'merge2' ? (prevG.mergesConfirmed || 0) : 0)) : null;
    const metaCnt = g.metaConfirmed ?? Math.max(0, (g.actionsConfirmed || 0) - coreCnt);
    const dC = fmtDelta(coreCnt, prevCoreCnt, '+');
    const dA = fmtDelta(g.actionsConfirmed, prevG?.actionsConfirmed, '+');
    const lastAt = cstTime(g.lastRunAt, false);
    if (g.lastBlocker?.code === 'app_blank') {
      gameLines.push(`• **${name}** [${gm.label}]：白屏冷却中（0 VLM 自动避让 · 上次 ${lastAt}）`);
      continue;
    }
    const progParts = [];
    if (g.progress?.level) progParts.push(cleanText(g.progress.level, 18));
    if (g.progress?.metaGoal) progParts.push(cleanText(g.progress.metaGoal, 24));
    const progText = progParts.length ? ` · 进度：${progParts.join(' / ')}` : '';
    const evList = (g.events || []).slice(-2).map(e =>
      cleanText(e.name, 20) + (e.countdown ? `(${cleanText(e.countdown, 12)})` : ''),
    );
    const evText = evList.length ? ` · 活动：${evList.join('、')}` : '';
    const gridTag = g.grid?.verified ? ` · 已学 ${g.grid.cols}×${g.grid.rows} 棋盘` : '';
    const sceneTag = g.lastScene && SCENE_LABEL[g.lastScene] ? ` · ${SCENE_LABEL[g.lastScene]}` : '';
    const metricSummary = `${gm.coreLabel} **${coreCnt}**${dC} · ${gm.metaLabel} **${metaCnt}** · 总确认 **${g.actionsConfirmed || 0}**${dA}`;
    gameLines.push(
      `• **${name}** [${gm.label}]（${stageText}${sceneTag}）：${metricSummary}${progText}${gridTag}${evText} · 活跃 ${lastAt}`,
    );
  }

  // Quota & Host health section
  const quotaLines = [];
  if (budget) {
    const usedPct = budget.limitRmb > 0 ? ((budget.spentRmb / budget.limitRmb) * 100).toFixed(1) : '0.0';
    const remPct = budget.limitRmb > 0 ? ((budget.availableRmb / budget.limitRmb) * 100).toFixed(1) : '0.0';
    const expDay = budget.expiresAt ? budget.expiresAt.slice(0, 10) : '—';
    const deltaCostStr = deltaCostMicros > 0 ? `（本周期 +${fmtRmb(deltaCostMicros, true)}）` : '';
    quotaLines.push(
      `**香港 Qwen3-VL 账本**：已用 **${fmtRmb(budget.spentRmb)}** / ${fmtRmb(budget.limitRmb)}（${usedPct}%）${deltaCostStr} · **剩余 ${fmtRmb(budget.availableRmb)}**（${remPct}%）`,
    );
    quotaLines.push(
      `**账本明细**：累计请求 ${budget.requests} 次 · 冻结 ${fmtRmb(budget.reservedRmb)} · SkyEngine 累计模型费 ${fmtRmb(totals.costMicros, true)} · 到期 ${expDay}`,
    );
  } else {
    quotaLines.push(
      `**SkyEngine 累计模型费**：**${fmtRmb(totals.costMicros, true)}**（共 ${totals.vlmCalls || 0} 次 VLM 调用${deltaCostMicros > 0 ? `，本周期 +${fmtRmb(deltaCostMicros, true)}` : ''}）`,
    );
  }
  if (latestRun) {
    const hostLine = `**香港低配主机（${latestRun.sysTotalMiB || 895} MiB）**：Idle ${latestRun.idleRssMiB} MiB / Peak ${latestRun.peakRssMiB} MiB · 剩余 ${latestRun.sysFreeMiB} MiB · CPU ${latestRun.cpuMs} ms/轮`;
    quotaLines.push(hostLine);
  }
  if (timerInfo) {
    quotaLines.push(`**无人值守守护**：${cleanText(timerInfo, 96)}`);
  }

  // Recent actions (latest 5)
  const recent = (tel.recentSteps || []).slice(-5).reverse();
  const recentLines = recent.map(s => {
    const t = cstTime(s.at, false);
    const gName = GAME_NAMES[s.game] || s.game;
    const tierTag = s.tier === 'tier1' ? 'Tier-1(0元)' : s.tier === 'tier0' ? 'Tier-0(0元)' : 'VLM';
    const okIcon = s.verify?.verified ? '✅' : s.action === 'wait' ? '⏳' : '↩️';
    const summary = cleanText(s.reason || s.verify?.stage || s.action, 44);
    return `${okIcon} \`${t}\` ${gName} [${tierTag}] ${s.action} · ${summary}`;
  });

  const elements = [
    { tag: 'markdown', content: kpiLines.join('\n') },
  ];
  if (imgKey && /^img_[A-Za-z0-9_-]{8,128}$/.test(imgKey)) {
    elements.push(
      { tag: 'hr' },
      {
        tag: 'img',
        img_key: imgKey,
        mode: 'fit_horizontal',
        alt: { tag: 'plain_text', content: cleanText(imgCaption || '最新云手机实机画面', 64) },
      },
    );
  }
  elements.push(
    { tag: 'hr' },
    { tag: 'markdown', content: '**🎮 各游戏最新进度（按品类与 Meta 维度）**\n' + (gameLines.join('\n') || '暂无记录') },
    { tag: 'hr' },
    { tag: 'markdown', content: '**💰 额度消耗与主机健康**\n' + quotaLines.join('\n') },
  );
  if (recentLines.length) {
    elements.push(
      { tag: 'hr' },
      { tag: 'markdown', content: '**🕹️ 最近 5 步实机记录**\n' + recentLines.join('\n') },
    );
  }
  elements.push({
    tag: 'note',
    elements: [{
      tag: 'plain_text',
      content: `GameRader SkyEngine · 北京时间 ${nowCst}${deltaTurns ? ` · 较上次播报推进 ${deltaTurns} 轮` : ''} · 每 30 分钟自动轮转游玩 1 款游戏，每 30 分钟飞书播报进度与额度`,
    }],
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: `GameRader 自主游玩播报 · ${nowCst}` },
    },
    elements,
  };
}

export async function sendSkyCard(card, { webhook, secret = '', fetchImpl = globalThis.fetch } = {}) {
  if (typeof webhook !== 'string' || !WEBHOOK_RE.test(webhook)) {
    throw new Error('SKY_WEBHOOK_INVALID');
  }
  const payload = { msg_type: 'interactive', card };
  if (secret) {
    payload.timestamp = String(Math.floor(Date.now() / 1000));
    payload.sign = createHmac('sha256', payload.timestamp + '\n' + secret).digest('base64');
  }
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 20_000) throw new Error('SKY_CARD_OVERSIZE');
  const res = await fetchImpl(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body,
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error('SKY_WEBHOOK_HTTP_' + res.status);
  const data = await res.json();
  const code = data?.code ?? data?.StatusCode;
  if (code !== 0) throw new Error(`SKY_WEBHOOK_CODE_${code}${data?.msg ? ':' + data.msg : ''}`);
  return { ok: true, code };
}

function fetchHkStatus(sshConfig = DEFAULT_SSH_CONFIG) {
  const raw = execFileSync('ssh', ['-T', '-F', sshConfig, 'gamerader-hk', 'status'], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 25_000,
  });
  let timerInfo = '';
  try {
    const tOut = execFileSync('ssh', ['-T', '-F', sshConfig, 'gamerader-hk', 'timer-status'], {
      encoding: 'utf8',
      timeout: 12_000,
    });
    const line = tOut.split('\n').find(l => l.includes('gr-observer.timer'));
    if (line) {
      const m = line.match(/(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+\S+)\s+(\S+(?:\s+\S+)?)\s+/);
      timerInfo = m ? `gr-observer.timer 运行中（下次 ${m[1].slice(11, 16)} CST）` : 'gr-observer.timer 运行中';
    }
  } catch { /* optional */ }
  return { status: JSON.parse(raw), timerInfo };
}

export function exportStatusMedia(status, mediaDir) {
  if (!mediaDir) return null;
  mkdirSync(mediaDir, { recursive: true });
  const out = { previewPng: null, livePng: null, clipMp4: null, clipCoverPng: null, caption: '' };
  const shots = status?.skyShots;
  if (shots?.inline && shots.before?.pngBase64 && shots.after?.pngBase64) {
    const bPath = join(mediaDir, 'latest-before.png');
    const aPath = join(mediaDir, 'latest-after.png');
    const pPath = join(mediaDir, 'latest-preview.png');
    writeFileSync(bPath, Buffer.from(shots.before.pngBase64, 'base64'));
    writeFileSync(aPath, Buffer.from(shots.after.pngBase64, 'base64'));
    const gName = GAME_NAMES[shots.game] || shots.game || 'Game';
    out.caption = `${gName} 实机对比 (${shots.action || 'step'} · ${cstTime(shots.at, false)})`;
    try {
      execFileSync('ffmpeg', [
        '-y', '-loglevel', 'error',
        '-i', bPath, '-i', aPath,
        '-filter_complex', '[0:v]scale=320:568,pad=328:568:0:0:color=0x111827[l];[1:v]scale=320:568[r];[l][r]hstack=inputs=2',
        pPath,
      ], { timeout: 10_000 });
      out.previewPng = pPath;
    } catch {
      out.previewPng = aPath;
    }
  }
  if (shots?.latestLive?.pngBase64) {
    const lPath = join(mediaDir, 'latest-live-frame.png');
    writeFileSync(lPath, Buffer.from(shots.latestLive.pngBase64, 'base64'));
    out.livePng = lPath;
    if (!out.previewPng) out.previewPng = lPath;
  }
  const clip = status?.skyClip;
  if (clip?.inline && clip.h264Base64) {
    const hPath = join(mediaDir, 'latest-clip.h264');
    const mPath = join(mediaDir, 'latest-live.mp4');
    const cPath = join(mediaDir, 'latest-live-cover.png');
    writeFileSync(hPath, Buffer.from(clip.h264Base64, 'base64'));
    try {
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'h264', '-framerate', '25', '-i', hPath, '-c:v', 'copy', '-movflags', '+faststart', mPath], { timeout: 10_000 });
      out.clipMp4 = mPath;
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', mPath, '-frames:v', '1', cPath], { timeout: 10_000 });
      out.clipCoverPng = cPath;
    } catch { /* optional ffmpeg remux */ }
  }
  return out;
}

async function main(argv) {
  const args = new Set(argv);
  const getArg = flag => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const configPath = getArg('--webhook-file') || DEFAULT_CONFIG_PATH;
  const statePath = getArg('--state-file') || DEFAULT_STATE_PATH;
  const exportDir = getArg('--export-media') || null;
  const imgKey = getArg('--img-key') || '';
  const dryRun = args.has('--dry-run');
  const fromStdin = args.has('--status-stdin');

  let status, timerInfo = '';
  if (fromStdin) {
    status = JSON.parse(readFileSync(0, 'utf8'));
  } else {
    ({ status, timerInfo } = fetchHkStatus(getArg('--ssh-config') || DEFAULT_SSH_CONFIG));
  }
  const media = exportDir ? exportStatusMedia(status, exportDir) : null;
  const prevState = loadNotifyState(statePath);
  const card = formatSkyCard(status, { prevState, timerInfo, imgKey, imgCaption: media?.caption || '' });

  if (dryRun) {
    console.log(JSON.stringify({ card, media }, null, 2));
    return;
  }
  const { webhook, secret } = loadWebhookConfig({ configPath });
  const result = await sendSkyCard(card, { webhook, secret });
  const nextSnapshot = extractSnapshot(status);
  saveNotifyState(nextSnapshot, statePath);
  console.log(JSON.stringify({
    sent: true,
    code: result.code,
    turns: nextSnapshot.turns,
    coreConfirmed: nextSnapshot.coreConfirmed,
    metaConfirmed: nextSnapshot.metaConfirmed,
    mergesConfirmed: nextSnapshot.mergesConfirmed,
    actionsConfirmed: nextSnapshot.actionsConfirmed,
    budgetSpentRmb: nextSnapshot.budgetSpentRmb,
    media,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(err => {
    console.error('SkyNotify error:', err?.message || err);
    process.exitCode = 1;
  });
}
