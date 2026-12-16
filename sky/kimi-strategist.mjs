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
      '--output-format', 'text',
      '-p', prompt,
    ], {
      cwd: dirname(imagePath),
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, PATH: `/opt/homebrew/bin:${dirname(kimiBin)}:${process.env.PATH || ''}` },
    });
    // Strip trailing "To resume this session: ..." and grab the final "• <answer>" block
    const beforeResume = String(raw || '').split(/\nTo resume this session:/i)[0];
    const blocks = beforeResume
      .split(/\n(?=•\s)/)
      .map(b => b.replace(/^•\s*/, '').replace(/\s+/g, ' ').replace(/[*`#]/g, '').trim())
      .filter(b => b.length >= 6 && !/^kimi version\b/i.test(b));
    const line = blocks.pop() || '';
    if (!line) return null;
    return line.length > 84 ? line.slice(0, 83) + '…' : line;
  } catch {
    return null;
  }
}
