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
import { RADARPILOT_VERSION } from './engine.mjs';
import { reviewScreenshotWithKimi } from './kimi-strategist.mjs';
import { decodePng, frameStats } from './pixels.mjs';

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

const GAME_SHORT = {
  tasty: 'Tasty',
  foodstars: 'Foodstars',
  flambe: 'Flambé',
  yumtopia: 'Yumtopia',
  royalmatch: 'Royal Match',
  monopolygo: 'Monopoly GO',
  gossip: 'Gossip',
};

const GENRE_COLOR = {
  merge2: 'blue',
  match3: 'purple',
  board_dice: 'orange',
};

function stageBadge(gameId, g, inst) {
  if (!g && inst && !inst.installed) return { text: '未安装', color: 'neutral' };
  if (!g) return { text: '待探测', color: 'neutral' };
  if (g.lastBlocker?.code === 'app_blank') return { text: '白屏冷却', color: 'red' };
  if (g.stage === 'active_play') return { text: '推进中', color: 'green' };
  if (g.stage === 'tutorial') return { text: '引导中', color: 'turquoise' };
  if (g.stage === 'blocked') return { text: '暂停冷却', color: 'orange' };
  return { text: '初始化', color: 'neutral' };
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
    return {
      webhook: env.SKY_FEISHU_WEBHOOK.trim(),
      secret: env.SKY_FEISHU_SECRET?.trim() || '',
      driveFolderToken: env.SKY_DRIVE_FOLDER_TOKEN?.trim() || '',
      driveFolderUrl: env.SKY_DRIVE_FOLDER_URL?.trim() || '',
      highlightsUrl: env.SKY_HIGHLIGHTS_URL?.trim() || '',
      mediaDir: env.SKY_MEDIA_DIR?.trim() || '',
      chatId: env.SKY_FEISHU_CHAT_ID?.trim() || '',
    };
  }
  const st = lstatSync(configPath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > 8192) throw new Error('SKY_NOTIFY_CONFIG_MISSING');
  const parsed = JSON.parse(readFileSync(configPath, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }));
  return {
    webhook: String(parsed?.webhook || '').trim(),
    secret: String(parsed?.secret || '').trim(),
    driveFolderToken: String(parsed?.driveFolderToken || '').trim(),
    driveFolderUrl: String(parsed?.driveFolderUrl || '').trim(),
    highlightsUrl: String(parsed?.highlightsUrl || '').trim(),
    mediaDir: String(parsed?.mediaDir || '').trim(),
    chatId: String(parsed?.chatId || '').trim(),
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
 * Format a Feishu Card JSON 2.0 executive dashboard with KPI columns, VChart stacked bar chart,
 * and native structured tables for all 6 games, Meta-play progress, budget, and recent actions.
 */
function fmtPilotTag(sky, run) {
  const ver = run?.pilotVersion || sky?.pilotVersion || RADARPILOT_VERSION;
  if (run?.mode === 'v6-hybrid' || String(ver).includes('hybrid')) {
    const pm = run?.phoneModel ? String(run.phoneModel).replace(/^.*\//, '').slice(0, 16) : 'OpenAI';
    return `RadarPilot ${ver} (端侧${pm} + 云端Qwen管家)`;
  }
  const accel = run?.rustCore === false ? 'Pure-JS' : 'Rust SIMD128';
  return `RadarPilot ${ver} (${accel})`;
}

export function formatSkyCard(status, { prevState = null, timerInfo = '', imgKey = '', imgCaption = '', mediaLinks = null, now = new Date() } = {}) {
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
  const subtitleParts = [statusBadge];
  if (today && today.turns > 0) {
    const todayCore = today.coreConfirmed ?? today.mergesConfirmed ?? 0;
    subtitleParts.push(`今日 ${today.turns} 轮 · ${today.actionsConfirmed} 步实机确认（核心 ${todayCore}） · 消耗 ${fmtRmb(today.costMicros, true)}`);
  } else {
    subtitleParts.push('6 款游戏每 10 分钟集中轮转');
  }

  // 1. 4-Column KPI Dashboard
  const budgetKpi = budget
    ? `<font color='${budget.availableRmb < 5 ? 'red' : 'green'}'>**${fmtRmb(budget.availableRmb)}**</font>\n<font color='grey'>已用 ${fmtRmb(budget.spentRmb)} / ${fmtRmb(budget.limitRmb)}</font>`
    : `**${fmtRmb(totals.costMicros, true)}**\n<font color='grey'>VLM ${totals.vlmCalls || 0} 次</font>`;

  const kpiColumns = {
    tag: 'column_set',
    flex_mode: 'none',
    background_style: 'grey',
    horizontal_spacing: 'small',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'markdown',
          content: `**实机确认**\n<font color='green'>**${totals.actionsConfirmed || 0}**</font> / ${totals.actionsSent || 0}${fmtDelta(totals.actionsConfirmed, prevState?.actionsConfirmed, '+')}\n<font color='grey'>累计 ${totals.turns || 0} 轮${fmtDelta(totals.turns, prevState?.turns, '+')}</font>`,
        }],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'markdown',
          content: `**核心 / Meta**\n<font color='blue'>**${coreTotal}**</font>${fmtDelta(coreTotal, prevCoreTotal, '+')} / **${metaTotal}**\n<font color='grey'>分品类实机统计</font>`,
        }],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'markdown',
          content: `**零 VLM 节省**\n<font color='blue'>**${savePct}%**</font>\n<font color='grey'>均摊 ${avgFen} 分/步</font>`,
        }],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'markdown',
          content: `**剩余额度**\n${budgetKpi}`,
        }],
      },
    ],
  };

  // 2. Per-game Structured Table + VChart Stacked Bar Data
  const installedMap = new Map((sky.installed?.apps || []).map(a => [a.id, a]));
  const gameRows = [];
  const chartValues = [];
  for (const id of PRIMARY_ROSTER) {
    const g = games[id];
    const inst = installedMap.get(id);
    const gm = skyGenreMeta(id);
    const name = GAME_NAMES[id] || id;
    const shortName = GAME_SHORT[id] || name;
    const prevG = prevState?.games?.[id];
    const coreCnt = g ? (g.coreConfirmed ?? (gm.id === 'merge2' ? (g.mergesConfirmed || 0) : 0)) : 0;
    const prevCoreCnt = prevG ? (prevG.coreConfirmed ?? (gm.id === 'merge2' ? (prevG.mergesConfirmed || 0) : 0)) : null;
    const metaCnt = g ? (g.metaConfirmed ?? Math.max(0, (g.actionsConfirmed || 0) - coreCnt)) : 0;
    const dC = g ? fmtDelta(coreCnt, prevCoreCnt, '+') : '';

    chartValues.push(
      { game: shortName, type: '核心玩法', count: coreCnt },
      { game: shortName, type: 'Meta/引导/活动', count: metaCnt },
    );

    const detailParts = [];
    if (g?.progress?.level) detailParts.push(cleanText(g.progress.level, 14));
    if (g?.progress?.metaGoal) detailParts.push(cleanText(g.progress.metaGoal, 18));
    if (g?.grid?.verified) detailParts.push(`${g.grid.cols}×${g.grid.rows} 棋盘`);
    if (g?.events?.length) {
      const ev = g.events[g.events.length - 1];
      detailParts.push(`活动:${cleanText(ev.name, 14)}${ev.countdown ? '(' + cleanText(ev.countdown, 8) + ')' : ''}`);
    }
    if (!detailParts.length && g?.lastScene && SCENE_LABEL[g.lastScene]) {
      detailParts.push(SCENE_LABEL[g.lastScene]);
    }

    gameRows.push({
      game: name,
      genre: [{ text: gm.label, color: GENRE_COLOR[gm.id] || 'blue' }],
      status: [stageBadge(id, g, inst)],
      core: `${gm.coreLabel} ${coreCnt}${dC}`,
      meta: `${metaCnt}`,
      progress: detailParts.join(' · ') || '待进入对局',
      active: g?.lastRunAt ? cstTime(g.lastRunAt, false) : '—',
    });
  }

  const gameTable = {
    tag: 'table',
    page_size: 6,
    row_height: 'low',
    freeze_first_column: true,
    header_style: {
      text_align: 'left',
      text_size: 'normal',
      background_style: 'grey',
      bold: true,
    },
    columns: [
      { name: 'game', display_name: '游戏', data_type: 'text', width: 'auto' },
      { name: 'genre', display_name: '品类', data_type: 'options', width: 'auto' },
      { name: 'status', display_name: '状态', data_type: 'options', width: 'auto' },
      { name: 'core', display_name: '核心', data_type: 'text', width: 'auto' },
      { name: 'meta', display_name: 'Meta', data_type: 'text', width: 'auto' },
      { name: 'progress', display_name: '进度/棋盘', data_type: 'text', width: 'auto' },
      { name: 'active', display_name: '活跃', data_type: 'text', width: 'auto' },
    ],
    rows: gameRows,
  };

  const progressChart = {
    tag: 'chart',
    aspect_ratio: '16:9',
    color_theme: 'brand',
    chart_spec: {
      type: 'bar',
      title: { visible: true, text: '6 款游戏实机推进对比（核心玩法 vs Meta/引导）' },
      data: [{ id: 'progressData', values: chartValues }],
      xField: 'game',
      yField: 'count',
      seriesField: 'type',
      stack: true,
      legends: { visible: true, position: 'top' },
    },
  };

  // 3. Quota & Host Health 2-Column Section
  const quotaMd = budget
    ? [
      '**💰 香港 Qwen3-VL 账本**',
      `已用 **${fmtRmb(budget.spentRmb)}** / ${fmtRmb(budget.limitRmb)}（${budget.limitRmb > 0 ? ((budget.spentRmb / budget.limitRmb) * 100).toFixed(1) : '0.0'}%）${deltaCostMicros > 0 ? ` · 本周期 +${fmtRmb(deltaCostMicros, true)}` : ''}`,
      `剩余 **${fmtRmb(budget.availableRmb)}** · 请求 ${budget.requests} 次 · 冻结 ${fmtRmb(budget.reservedRmb)}`,
      `RadarPilot 累计模型费 ${fmtRmb(totals.costMicros, true)} · 到期 ${budget.expiresAt ? budget.expiresAt.slice(0, 10) : '—'}`,
    ].join('\n')
    : [
      '**💰 模型费用**',
      `RadarPilot 累计模型费 **${fmtRmb(totals.costMicros, true)}**（共 ${totals.vlmCalls || 0} 次 VLM 调用）`,
    ].join('\n');

  const hostMd = [
    `**🖥️ 香港低配主机（${latestRun?.sysTotalMiB || 895} MiB）**`,
    latestRun
      ? `Idle **${latestRun.idleRssMiB} MiB** / Peak **${latestRun.peakRssMiB} MiB** · 空闲 ${latestRun.sysFreeMiB} MiB`
      : '主机运行正常',
    latestRun ? `单轮 CPU **${latestRun.cpuMs} ms** · Tier-0(${totals.tier0Hits || 0}) + Tier-1(${totals.tier1Hits || 0})` : '',
    timerInfo ? `守护：${cleanText(timerInfo, 64)}` : '守护：每 10 分钟集中推进 1 款游戏',
  ].filter(Boolean).join('\n');

  const healthColumns = {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: 'default',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'markdown', content: quotaMd }] },
      { tag: 'column', width: 'weighted', weight: 1, elements: [{ tag: 'markdown', content: hostMd }] },
    ],
  };

  // 4. Recent 5 Live Actions Table
  const recent = (tel.recentSteps || []).slice(-5).reverse();
  const recentRows = recent.map(s => {
    const tierBadge = s.tier === 'tier1'
      ? { text: 'Tier-1 0元', color: 'green' }
      : s.tier === 'tier0'
        ? { text: 'Tier-0 0元', color: 'turquoise' }
        : { text: 'VLM', color: 'blue' };
    const resultBadge = s.verify?.verified
      ? { text: `✓ ${s.action}`, color: 'green' }
      : s.action === 'wait'
        ? { text: '⏳ wait', color: 'neutral' }
        : { text: `↩ ${s.action}`, color: 'orange' };
    return {
      time: cstTime(s.at, false),
      game: GAME_SHORT[s.game] || GAME_NAMES[s.game] || s.game,
      tier: [tierBadge],
      result: [resultBadge],
      summary: cleanText(s.reason || s.verify?.stage || s.action, 38),
    };
  });

  const elements = [
    kpiColumns,
  ];
  if (imgKey && /^img_[A-Za-z0-9_-]{8,128}$/.test(imgKey)) {
    elements.push({
      tag: 'img',
      img_key: imgKey,
      mode: 'fit_horizontal',
      alt: { tag: 'plain_text', content: cleanText(imgCaption || '最新云手机实机画面', 64) },
    });
  }
  // Clickable Feishu Cloud Drive links for real screenshots & MP4 recordings (opens natively in Feishu!)
  if (mediaLinks && (mediaLinks.previewUrl || mediaLinks.clipUrl || mediaLinks.highlightsUrl || mediaLinks.folderUrl)) {
    const btnCols = [];
    const addBtn = (label, url, type = 'default') => {
      if (!url || !/^https:\/\/[a-z0-9.-]*feishu\.cn\//i.test(url)) return;
      btnCols.push({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: label },
          type,
          size: 'small',
          width: 'fill',
          behaviors: [{ type: 'open_url', default_url: url }],
        }],
      });
    };
    addBtn('📷 最新实机截图', mediaLinks.previewUrl, 'primary_filled');
    addBtn('🎬 最新真机录屏', mediaLinks.clipUrl, 'primary_filled');
    addBtn('🏆 精选合集录屏', mediaLinks.highlightsUrl, 'default');
    addBtn('📂 全部录屏云盘', mediaLinks.folderUrl, 'default');

    const extraLinks = [];
    if (mediaLinks.flambeImgUrl) extraLinks.push(`[🖼️ Flambé 首秀对比图](${mediaLinks.flambeImgUrl})`);
    if (mediaLinks.flambeClipUrl) extraLinks.push(`[🎞️ Flambé 实机](${mediaLinks.flambeClipUrl})`);
    if (mediaLinks.tastyClipUrl) extraLinks.push(`[🎞️ Tasty 实机](${mediaLinks.tastyClipUrl})`);
    if (mediaLinks.foodstarsClipUrl) extraLinks.push(`[🎞️ Foodstars 实机](${mediaLinks.foodstarsClipUrl})`);

    const captionNote = mediaLinks.caption ? `（${cleanText(mediaLinks.caption, 42)}）` : '';
    elements.push({
      tag: 'markdown',
      content: `**🎬 实机截图与录屏直达**${captionNote}` + (extraLinks.length ? `\n${extraLinks.join('　·　')}` : ''),
    });
    if (btnCols.length) {
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        columns: btnCols,
      });
    }
  }
  elements.push(
    { tag: 'markdown', content: '**🎮 各游戏最新进度（按品类与 Meta 维度）**' },
    gameTable,
    progressChart,
    { tag: 'hr' },
    healthColumns,
  );
  if (recentRows.length) {
    elements.push(
      { tag: 'hr' },
      { tag: 'markdown', content: '**🕹️ 最近 5 步实机记录**' },
      {
        tag: 'table',
        page_size: 5,
        row_height: 'low',
        header_style: {
          text_align: 'left',
          text_size: 'normal',
          background_style: 'grey',
          bold: true,
        },
        columns: [
          { name: 'time', display_name: '时间', data_type: 'text', width: 'auto' },
          { name: 'game', display_name: '游戏', data_type: 'text', width: 'auto' },
          { name: 'tier', display_name: '决策层', data_type: 'options', width: 'auto' },
          { name: 'result', display_name: '结果', data_type: 'options', width: 'auto' },
          { name: 'summary', display_name: '说明', data_type: 'text', width: 'auto' },
        ],
        rows: recentRows,
      },
    );
  }
  const pilotTag = fmtPilotTag(sky, latestRun);
  elements.push({
    tag: 'markdown',
    content: `<font color='grey'>${pilotTag} · 北京时间 ${nowCst}${deltaTurns ? ` · 较上次汇总推进 ${deltaTurns} 轮` : ''} · 单游戏带图小报 + 整轮 6 款汇总看板</font>`,
  });

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      template,
      title: { tag: 'plain_text', content: `📊 GameRader 整轮汇总看板 · ${nowCst}` },
      subtitle: { tag: 'plain_text', content: [pilotTag, ...subtitleParts].join(' · ') },
    },
    body: {
      elements,
    },
  };
}

/**
 * Format a concise single-game mini report (Markdown for Feishu post with inline real screenshot!)
 * sent right after each 10-minute focused play turn.
 */
export function formatGameMiniReport(status, { imgKey = '', mediaLinks = null, roundProgress = '', sessionStats = null, kimiNote = '', now = new Date() } = {}) {
  const sky = status?.sky;
  if (!sky || sky.engine !== 'sky-engine/v1') throw new Error('SKY_STATUS_UNAVAILABLE');
  const tel = sky.telemetry || {};
  const run = tel.latestRun || {};
  const gameId = sessionStats?.game || run.game || Object.keys(sky.games || {})[0] || 'tasty';
  const g = sky.games?.[gameId] || {};
  const gm = skyGenreMeta(gameId);
  const name = GAME_NAMES[gameId] || gameId;
  const budget = sky.budget || null;
  const nowCst = cstTime(run.at || now.toISOString(), true);
  const coreCnt = g.coreConfirmed ?? (gm.id === 'merge2' ? (g.mergesConfirmed || 0) : 0);
  const metaCnt = g.metaConfirmed ?? Math.max(0, (g.actionsConfirmed || 0) - coreCnt);
  const sConfirmed = sessionStats ? (sessionStats.actionsConfirmed ?? 0) : (run.actionsConfirmed ?? 0);
  const sSent = sessionStats ? (sessionStats.actionsSent ?? 0) : (run.actionsSent ?? 0);
  const sVlm = sessionStats ? (sessionStats.vlmCalls ?? 0) : (run.vlmCalls ?? 0);
  const turnCost = fmtRmb(sessionStats ? (sessionStats.costMicros || 0) : (run.costMicros || 0), true);
  const rawMs = sessionStats ? (sessionStats.elapsedMs || 0) : (run.elapsedMs || 0);
  const durStr = rawMs >= 60_000
    ? `${Math.floor(rawMs / 60_000)}m${Math.round((rawMs % 60_000) / 1000)}s`
    : (rawMs ? `${Math.round(rawMs / 1000)}s` : '—');
  const burstTag = sessionStats?.bursts > 1 ? ` · 连打 ${sessionStats.bursts} 段` : '';
  const endTag = sessionStats?.stopWhy || run.stopReason || 'done';

  const progParts = [];
  if (g.progress?.level) progParts.push(cleanText(g.progress.level, 18));
  if (g.progress?.metaGoal) progParts.push(cleanText(g.progress.metaGoal, 28));
  if (g.progress?.resources) progParts.push(cleanText(g.progress.resources, 28));
  if (g.grid?.verified) progParts.push(`已学 ${g.grid.cols}×${g.grid.rows} 棋盘`);

  const pilotTag = fmtPilotTag(sky, run);
  const phaseTag = sessionStats?.schemeLabel ? ` · ${sessionStats.schemeLabel}` : '';
  const lines = [
    `### 🎮 ${name} [${gm.label}] 推进小报 · ${nowCst}`,
    `- **引擎版本**：\`${pilotTag}\`${phaseTag}`,
    `- **本轮实机**：确认 **${sConfirmed} / ${sSent}** 步（耗时 ${durStr}${burstTag} · VLM ${sVlm} 次 · 花费 ${turnCost} · 结束：\`${endTag}\`）`,
    `- **累计进度**：${gm.coreLabel} **${coreCnt}** · ${gm.metaLabel} **${metaCnt}** · 总确认 **${g.actionsConfirmed || 0}**${progParts.length ? ` · ${progParts.join(' / ')}` : ''}`,
  ];
  if (run.qwenEvent) {
    lines.push(`- **🎯 发现活动**：**${cleanText(run.qwenEvent, 48)}**`);
  }
  if (run.qwenSummary) {
    const hintStr = run.qwenNextHint ? `（下局提示：${cleanText(run.qwenNextHint, 52)}）` : '';
    lines.push(`- **🧭 云端 Qwen 管家**：${cleanText(run.qwenSummary, 64)}${hintStr}`);
  }
  if (budget) {
    lines.push(`- **云端 Qwen 额度**：剩余 **${fmtRmb(budget.availableRmb)}** / ${fmtRmb(budget.limitRmb)}（已用 ${fmtRmb(budget.spentRmb)}）${roundProgress ? `　·　**本轮进度**：${roundProgress}` : ''}`);
  }
  const gameSteps = (tel.recentSteps || []).filter(s => s.game === gameId).slice(-3).reverse();
  if (gameSteps.length) {
    const stepStr = gameSteps.map(s => {
      const icon = s.verify?.verified ? '✅' : s.action === 'wait' ? '⏳' : '↩️';
      const tier = s.tier === 'tier1' ? 'T1-0元' : s.tier === 'tier0' ? 'T0-0元' : 'VLM';
      return `${icon} [${tier}] ${s.action} · ${cleanText(s.reason || s.verify?.stage || '', 34)}`;
    }).join('\n  ');
    lines.push(`- **关键动作**：\n  ${stepStr}`);
  }
  if (kimiNote) {
    lines.push(`- **🧠 Kimi 免费复盘**：${cleanText(kimiNote, 84)}`);
  }
  if (imgKey && /^img_[A-Za-z0-9_-]{8,128}$/.test(imgKey)) {
    lines.push('', `![${name} 实机画面](${imgKey})`, '');
  }
  const linkParts = [];
  if (mediaLinks?.clipUrl) linkParts.push(`[🎬 播放本局真机录屏](${mediaLinks.clipUrl})`);
  if (mediaLinks?.previewUrl) linkParts.push(`[📷 高清原图](${mediaLinks.previewUrl})`);
  if (mediaLinks?.folderUrl) linkParts.push(`[📂 全部录屏云盘](${mediaLinks.folderUrl})`);
  if (linkParts.length) lines.push(linkParts.join('　｜　'));
  return lines.join('\n');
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

export function exportStatusMedia(status, mediaDir, expectedGame = null) {
  if (!mediaDir) return null;
  mkdirSync(mediaDir, { recursive: true });
  const out = { previewPng: null, livePng: null, shotGame: null, shotAt: null, clipMp4: null, clipCoverPng: null, caption: '' };
  const targetGame = expectedGame || status?.sky?.telemetry?.latestRun?.game || null;
  const shots = status?.skyShots;
  // Strictly match shot game to targetGame so Game A's report can NEVER display Game B's screenshot!
  const pair = (shots?.latestStep?.inline && (!targetGame || shots.latestStep.game === targetGame))
    ? shots.latestStep
    : (shots?.inline && (!targetGame || shots.game === targetGame) ? shots : null);

  if (pair?.inline && pair.before?.pngBase64 && pair.after?.pngBase64) {
    const bBuf = Buffer.from(pair.before.pngBase64, 'base64');
    const aBuf = Buffer.from(pair.after.pngBase64, 'base64');
    let pairBlank = bBuf.length < 4000 && aBuf.length < 4000;
    if (!pairBlank) {
      try {
        const db = decodePng(bBuf);
        const da = decodePng(aBuf);
        pairBlank = frameStats(db).isBlank && frameStats(da).isBlank;
        db.rgb.fill(0);
        da.rgb.fill(0);
      } catch { /* keep */ }
    }
    if (!pairBlank) {
      const bPath = join(mediaDir, 'latest-before.png');
      const aPath = join(mediaDir, 'latest-after.png');
      const pPath = join(mediaDir, 'latest-preview.png');
      writeFileSync(bPath, bBuf);
      writeFileSync(aPath, aBuf);
      const gName = GAME_NAMES[pair.game] || pair.game || 'Game';
      out.shotGame = pair.game;
      out.shotAt = pair.at;
      out.caption = `${gName} 实机对比 (${pair.action || 'step'} · ${cstTime(pair.at, false)})`;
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
  }
  if (shots?.latestLive?.pngBase64) {
    const lBuf = Buffer.from(shots.latestLive.pngBase64, 'base64');
    let liveBlank = lBuf.length < 4000;
    if (!liveBlank) {
      try {
        const dec = decodePng(lBuf);
        liveBlank = frameStats(dec).isBlank;
        dec.rgb.fill(0);
      } catch { /* keep as non-blank */ }
    }
    if (!liveBlank && (!targetGame || shots.latestLive.game === targetGame)) {
      const lPath = join(mediaDir, 'latest-live-frame.png');
      writeFileSync(lPath, lBuf);
      out.livePng = lPath;
      const liveNewer = !out.shotAt || Date.parse(shots.latestLive.at || 0) > Date.parse(out.shotAt || 0);
      if (!out.previewPng || (targetGame && shots.latestLive.game === targetGame && out.shotGame !== targetGame) || (targetGame && shots.latestLive.game === targetGame && liveNewer)) {
        out.previewPng = lPath;
        out.shotGame = shots.latestLive.game;
        out.shotAt = shots.latestLive.at;
        const gName = GAME_NAMES[shots.latestLive.game] || shots.latestLive.game || 'Game';
        out.caption = `${gName} 实机画面 (${shots.latestLive.tag || 'live'} · ${cstTime(shots.latestLive.at, false)})`;
      }
    }
  }
  const clip = status?.skyClip;
  if (clip?.inline && clip.h264Base64 && (!targetGame || clip.game === targetGame)) {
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

function uploadFeishuImImage(absFile) {
  if (!absFile) return '';
  const cwd = dirname(absFile);
  const rel = './' + absFile.slice(cwd.length + 1);
  try {
    const raw = execFileSync('platform-cli', [
      'lark', 'im', 'images', 'create',
      '--as', 'user',
      '--data', '{"image_type":"message"}',
      '--file', rel,
    ], { cwd, encoding: 'utf8', timeout: 25_000 });
    const parsed = JSON.parse(raw);
    return parsed?.ok ? (parsed.data?.image_key || '') : '';
  } catch {
    return '';
  }
}

function sendFeishuImMarkdown(chatId, markdown) {
  if (!chatId || !markdown) throw new Error('SKY_CHAT_ID_MISSING');
  const raw = execFileSync('platform-cli', [
    'lark', 'im', '+messages-send',
    '--as', 'user',
    '--chat-id', chatId,
    '--markdown', markdown,
  ], { encoding: 'utf8', timeout: 25_000 });
  const parsed = JSON.parse(raw);
  if (!parsed?.ok) throw new Error('SKY_IM_SEND_FAILED');
  return parsed.data;
}

function uploadFileToFeishuDrive(absFile, folderToken, uploadName) {
  if (!absFile || !folderToken) return null;
  const cwd = dirname(absFile);
  const rel = './' + absFile.slice(cwd.length + 1);
  try {
    const raw = execFileSync('platform-cli', [
      'lark', 'drive', '+upload',
      '--as', 'user',
      '--folder-token', folderToken,
      '--name', uploadName,
      '--file', rel,
    ], { cwd, encoding: 'utf8', timeout: 30_000 });
    const parsed = JSON.parse(raw);
    if (parsed?.ok && parsed.data?.url) {
      return { url: parsed.data.url, token: parsed.data.file_token || null };
    }
  } catch { /* best-effort upload */ }
  return null;
}

function syncDriveMedia(status, media, cfg, prevState) {
  const prevLinks = prevState?.mediaLinks || {};
  const links = {
    folderUrl: cfg.driveFolderUrl || prevLinks.folderUrl || '',
    highlightsUrl: cfg.highlightsUrl || prevLinks.highlightsUrl || '',
    previewUrl: prevLinks.previewUrl || '',
    previewAt: prevLinks.previewAt || '',
    clipUrl: prevLinks.clipUrl || '',
    clipAt: prevLinks.clipAt || '',
    flambeImgUrl: prevLinks.flambeImgUrl || '',
    flambeClipUrl: prevLinks.flambeClipUrl || '',
    tastyClipUrl: prevLinks.tastyClipUrl || '',
    foodstarsClipUrl: prevLinks.foodstarsClipUrl || '',
    caption: media?.caption || prevLinks.caption || '',
  };
  if (!cfg.driveFolderToken || !media) return links;

  const shotAt = media.shotAt || status?.skyShots?.at || '';
  const shotGame = media.shotGame || status?.skyShots?.game || 'game';
  if (media.previewPng && shotAt && shotAt !== links.previewAt) {
    const stamp = cstTime(shotAt, true).replace(/[:\s]/g, '-');
    const up = uploadFileToFeishuDrive(media.previewPng, cfg.driveFolderToken, `${shotGame}-${stamp}-preview.png`);
    if (up?.url) {
      links.previewUrl = up.url;
      links.previewAt = shotAt;
    }
  }

  const clipAt = status?.skyClip?.at || '';
  const clipGame = status?.skyClip?.game || 'game';
  if (media.clipMp4 && clipAt && clipAt !== links.clipAt) {
    const stamp = cstTime(clipAt, true).replace(/[:\s]/g, '-');
    const up = uploadFileToFeishuDrive(media.clipMp4, cfg.driveFolderToken, `${clipGame}-${stamp}-live.mp4`);
    if (up?.url) {
      links.clipUrl = up.url;
      links.clipAt = clipAt;
      if (clipGame === 'flambe') links.flambeClipUrl = up.url;
      else if (clipGame === 'tasty') links.tastyClipUrl = up.url;
      else if (clipGame === 'foodstars') links.foodstarsClipUrl = up.url;
    }
  }
  return links;
}

async function main(argv) {
  const args = new Set(argv);
  const getArg = flag => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const configPath = getArg('--webhook-file') || DEFAULT_CONFIG_PATH;
  const statePath = getArg('--state-file') || DEFAULT_STATE_PATH;
  const mode = getArg('--mode') || 'summary'; // 'game' | 'summary' | 'auto'
  const imgKeyArg = getArg('--img-key') || '';
  const sessionRaw = getArg('--session-json') || '';
  let sessionStats = null;
  if (sessionRaw) {
    try { sessionStats = JSON.parse(sessionRaw); } catch { sessionStats = null; }
  }
  const dryRun = args.has('--dry-run');
  const fromStdin = args.has('--status-stdin');
  const wantKimi = args.has('--kimi-review');

  const cfg = dryRun ? (() => { try { return loadWebhookConfig({ configPath }); } catch { return {}; } })() : loadWebhookConfig({ configPath });
  const exportDir = getArg('--export-media') || cfg.mediaDir || null;

  let status, timerInfo = '';
  if (fromStdin) {
    status = JSON.parse(readFileSync(0, 'utf8'));
  } else {
    ({ status, timerInfo } = fetchHkStatus(getArg('--ssh-config') || DEFAULT_SSH_CONFIG));
  }
  const expectedGame = mode === 'game' || mode === 'auto'
    ? (sessionStats?.game || status?.sky?.telemetry?.latestRun?.game || null)
    : null;
  const media = exportDir ? exportStatusMedia(status, exportDir, expectedGame) : null;
  const prevState = loadNotifyState(statePath);
  const mediaLinks = dryRun ? (prevState?.mediaLinks || null) : syncDriveMedia(status, media, cfg, prevState);

  // Track 1-round completion across all 6 primary games
  const latestGame = sessionStats?.game || status?.sky?.telemetry?.latestRun?.game || null;
  const prevRoundGames = Array.isArray(prevState?.roundGames) ? prevState.roundGames : [];
  const nextRoundGames = [...prevRoundGames];
  if (latestGame && PRIMARY_ROSTER.includes(latestGame) && !nextRoundGames.includes(latestGame)) {
    nextRoundGames.push(latestGame);
  }
  const roundCompleted = nextRoundGames.length >= PRIMARY_ROSTER.length;
  const roundProgress = `${nextRoundGames.length}/${PRIMARY_ROSTER.length} 款`;

  const shouldSendGame = mode === 'game' || mode === 'auto';
  const shouldSendSummary = mode === 'summary' || (mode === 'auto' && roundCompleted);

  if (dryRun) {
    const out = { mode, roundProgress, roundCompleted, media, mediaLinks };
    if (shouldSendGame) out.miniReport = formatGameMiniReport(status, { imgKey: imgKeyArg || 'img_dry_run', mediaLinks, roundProgress, sessionStats });
    if (shouldSendSummary) out.card = formatSkyCard(status, { prevState, timerInfo, imgKey: imgKeyArg, imgCaption: media?.caption || '', mediaLinks });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  let kimiNote = '';
  if (wantKimi && !dryRun && media?.previewPng) {
    const gId = expectedGame || latestGame || 'game';
    const gm = skyGenreMeta(gId);
    kimiNote = reviewScreenshotWithKimi({
      imagePath: media.previewPng,
      gameName: GAME_NAMES[gId] || gId,
      genreLabel: gm.label,
      stopWhy: sessionStats?.stopWhy || status?.sky?.telemetry?.latestRun?.stopReason || '',
      confirmed: sessionStats?.actionsConfirmed ?? status?.sky?.telemetry?.latestRun?.actionsConfirmed ?? 0,
      sent: sessionStats?.actionsSent ?? status?.sky?.telemetry?.latestRun?.actionsSent ?? 0,
    }) || '';
  }

  let gameSent = null;
  let summarySent = null;
  if (shouldSendGame && cfg.chatId) {
    const imImgKey = imgKeyArg || (media?.previewPng ? uploadFeishuImImage(media.previewPng) : '');
    const md = formatGameMiniReport(status, { imgKey: imImgKey, mediaLinks, roundProgress, sessionStats, kimiNote });
    gameSent = sendFeishuImMarkdown(cfg.chatId, md);
  }
  if (shouldSendSummary) {
    const card = formatSkyCard(status, { prevState, timerInfo, imgKey: imgKeyArg, imgCaption: media?.caption || '', mediaLinks });
    summarySent = await sendSkyCard(card, { webhook: cfg.webhook, secret: cfg.secret });
  }

  const nextSnapshot = {
    ...extractSnapshot(status),
    mediaLinks,
    roundGames: shouldSendSummary ? [] : nextRoundGames,
    roundsCompleted: (prevState?.roundsCompleted || 0) + (shouldSendSummary && mode === 'auto' ? 1 : 0),
  };
  saveNotifyState(nextSnapshot, statePath);
  console.log(JSON.stringify({
    mode,
    gameSent: Boolean(gameSent),
    gameMessageId: gameSent?.message_id || null,
    summarySent: Boolean(summarySent),
    summaryCode: summarySent?.code ?? null,
    roundProgress: shouldSendSummary ? '6/6 (整轮已汇总，开启新一轮)' : roundProgress,
    turns: nextSnapshot.turns,
    coreConfirmed: nextSnapshot.coreConfirmed,
    metaConfirmed: nextSnapshot.metaConfirmed,
    actionsConfirmed: nextSnapshot.actionsConfirmed,
    budgetSpentRmb: nextSnapshot.budgetSpentRmb,
    kimiNote: kimiNote || null,
    mediaLinks,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(err => {
    console.error('SkyNotify error:', err?.message || err);
    process.exitCode = 1;
  });
}
