// Official Kimi CLI (Kimi Ultra OAuth, ¥0 marginal API cost) offline visual strategist.
// Inspects the latest real screenshot after a focus session finishes to surface LiveOps events,
// blocker diagnosis, and next Meta/core play advice in 1 concise Chinese line.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const DEFAULT_KIMI_BIN = join(homedir(), '.local', 'bin', 'kimi');

export function reviewScreenshotWithKimi({
  imagePath,
  gameName,
  genreLabel = '二合',
  stopWhy = '',
  confirmed = 0,
  sent = 0,
  kimiBin = DEFAULT_KIMI_BIN,
  timeoutMs = 28_000,
} = {}) {
  if (!imagePath || !existsSync(imagePath) || !existsSync(kimiBin)) return null;
  const prompt = [
    `查看图片 ${imagePath}（手游 ${gameName}，品类：${genreLabel}；本轮动作确认 ${confirmed}/${sent}，结束原因：${stopWhy || 'done'}）。`,
    '只用**一行简洁中文**（不超过65字，不要Markdown、不要换行、不要代码）直接回答：当前画面状态/卡点、是否看到新活动弹窗、以及下一步最具性价比的安全操作或Meta目标。',
  ].join('\n');
  try {
    const raw = execFileSync(kimiBin, [
      '--auto',
      '--output-format', 'text',
      '-p', prompt,
    ], {
      cwd: dirname(imagePath),
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, PATH: `/opt/homebrew/bin:${dirname(kimiBin)}:${process.env.PATH || ''}` },
    });
    const line = String(raw || '')
      .split(/\r?\n/)
      .map(s => s.replace(/^[-*•#\s>`]+/, '').trim())
      .filter(s => s.length >= 6 && !/^(thinking|tool|read|done)/i.test(s))
      .pop();
    if (!line) return null;
    const clean = line.replace(/\s+/g, ' ').replace(/[*`#]/g, '').trim();
    return clean.length > 80 ? clean.slice(0, 79) + '…' : clean;
  } catch {
    return null;
  }
}
