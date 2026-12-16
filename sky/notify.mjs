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

const STAGE_LABEL = {
  active_play: '开放棋盘持续推进',
  tutorial: '新手引导推进中',
  onboarding: '启动/初始化',
  blocked: '暂停/异常冷却',
};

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
    costMicros: totals.costMicros || 0,
    budgetSpentRmb: sky.budget?.spentRmb ?? null,
    games,
  };
}

/**
 * Format a clean, structured Feishu Interactive Card for SkyEngine live progress + budget consumption.
 */
export function formatSkyCard(status, { prevState = null, timerInfo = '', now = new Date() } = {}) {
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
  const deltaMerges = prevState ? Math.max(0, (totals.mergesConfirmed || 0) - (prevState.mergesConfirmed || 0)) : 0;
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
  } else if (deltaMerges > 0 || deltaActions > 0 || (latestRun?.actionsConfirmed || 0) > 0) {
    template = 'green';
    statusBadge = '持续推进中';
  }

  const savePct = Number(((totals.vlmSaveRatio || 0) * 100).toFixed(1));
  const avgFen = totals.avgCostFenPerAction ?? 0;
  const kpiLines = [
    `**状态**：${statusBadge}　·　**累计轮次**：${totals.turns || 0}${fmtDelta(totals.turns, prevState?.turns, '+')}`,
    `**验证合成**：**${totals.mergesConfirmed || 0}** 次${fmtDelta(totals.mergesConfirmed, prevState?.mergesConfirmed, '+', ' 次')}　·　**确认动作**：**${totals.actionsConfirmed || 0}** / ${totals.actionsSent || 0}${fmtDelta(totals.actionsConfirmed, prevState?.actionsConfirmed, '+')}`,
    `**零 VLM 节省**：**${savePct}%**（Tier-0 命中 ${totals.tier0Hits || 0} + Tier-1 命中 ${totals.tier1Hits || 0}）　·　**均摊单步**：${avgFen} 分/动作`,
  ];
  if (today && today.turns > 0) {
    kpiLines.push(`**今日 (${today.day})**：${today.turns} 轮 · ${today.mergesConfirmed} 次合成 · ${today.actionsConfirmed} 次确认动作 · 消耗 ${fmtRmb(today.costMicros, true)}`);
  }

  // Per-game progress breakdown across the 6 primary games (plus installed extras)
  const installedMap = new Map((sky.installed?.apps || []).map(a => [a.id, a]));
  const gameLines = [];
  for (const id of PRIMARY_ROSTER) {
    const g = games[id];
    const inst = installedMap.get(id);
    const name = GAME_NAMES[id] || id;
    if (!g && inst && !inst.installed) {
      gameLines.push(`• **${name}**：⚪ 云手机尚未安装（安装后自动加入 30 分钟轮转）`);
      continue;
    }
    if (!g) {
      gameLines.push(`• **${name}**：⏳ 待下一轮探测/启动`);
      continue;
    }
    const prevG = prevState?.games?.[id];
    const stageText = STAGE_LABEL[g.stage] || g.stage || '—';
    const dM = fmtDelta(g.mergesConfirmed, prevG?.mergesConfirmed, '+');
    const dA = fmtDelta(g.actionsConfirmed, prevG?.actionsConfirmed, '+');
    const lastAt = cstTime(g.lastRunAt, false);
    if (g.lastBlocker?.code === 'app_blank') {
      gameLines.push(`• **${name}**：白屏冷却中（0 VLM / 0 元自动避让 · 上次检测 ${lastAt}）`);
      continue;
    }
    const evList = (g.events || []).slice(-2).map(e =>
      cleanText(e.name, 20) + (e.countdown ? `(${cleanText(e.countdown, 12)})` : ''),
    );
    const evText = evList.length ? ` · 活动：${evList.join('、')}` : '';
    const gridTag = g.grid?.verified ? ` · 已学 ${g.grid.cols}×${g.grid.rows} 棋盘` : '';
    gameLines.push(
      `• **${name}**（${stageText}）：合成 **${g.mergesConfirmed || 0}**${dM} · 确认动作 **${g.actionsConfirmed || 0}**${dA}${gridTag}${evText} · 活跃 ${lastAt}`,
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
    { tag: 'hr' },
    { tag: 'markdown', content: '**🎮 各游戏最新进度**\n' + (gameLines.join('\n') || '暂无记录') },
    { tag: 'hr' },
    { tag: 'markdown', content: '**💰 额度消耗与主机健康**\n' + quotaLines.join('\n') },
  ];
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

async function main(argv) {
  const args = new Set(argv);
  const getArg = flag => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const configPath = getArg('--webhook-file') || DEFAULT_CONFIG_PATH;
  const statePath = getArg('--state-file') || DEFAULT_STATE_PATH;
  const dryRun = args.has('--dry-run');
  const fromStdin = args.has('--status-stdin');

  let status, timerInfo = '';
  if (fromStdin) {
    status = JSON.parse(readFileSync(0, 'utf8'));
  } else {
    ({ status, timerInfo } = fetchHkStatus(getArg('--ssh-config') || DEFAULT_SSH_CONFIG));
  }
  const prevState = loadNotifyState(statePath);
  const card = formatSkyCard(status, { prevState, timerInfo });

  if (dryRun) {
    console.log(JSON.stringify(card, null, 2));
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
    mergesConfirmed: nextSnapshot.mergesConfirmed,
    actionsConfirmed: nextSnapshot.actionsConfirmed,
    budgetSpentRmb: nextSnapshot.budgetSpentRmb,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(err => {
    console.error('SkyNotify error:', err?.message || err);
    process.exitCode = 1;
  });
}
