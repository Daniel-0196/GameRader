// Diagnostic only. No raw OCR, coordinates, device metadata or action requests.
import { execFileSync } from 'node:child_process';

const denied = /[@$€£¥]|\d{5}|https?:|www\.|\b(?:account|bill(?:ing)?|pay(?:ment)?|sign\s*(?:up|in)|buy|purchase|order confirmation|shop|checkout|password|consent|privacy|terms|profile|user|chat|login|google|verify|banned|suspend(?:ed)?|captcha|restricted|unauthorized|block(?:ed)?|warning|security|wallet|subscribe|email|player id|uid)\b|封禁|账号|登录|支付|验证|购买/i;
const tags = new Map([
  ['continue', /\b(?:tap|touch|click)(?: (?:the )?(?:screen|anywhere))? to continue\b/i],
  ['advance', /\b(?:next|skip|continue|start|play)\b/i],
  ['instruction', /\b(?:tap|touch|drag|move|slide|swipe|drop|press|click)\b/i],
  ['merge', /\b(?:merge|merging|combine|match|identical|same)\b/i],
  ['order', /\b(?:order|submit|deliver|serve|customer)\b/i],
  ['energy', /\b(?:energy|stamina|refill)\b/i],
  ['event', /\b(?:events?|starts? in|ends? in|remaining)\b/i],
  ['loading', /\b(?:loading|download|update|connecting|try again|retry)\b/i],
]);

export function classifyPrompts(readings) {
  if (!Array.isArray(readings) || readings.length !== 2) return ['unknown'];
  const results = readings.map(s => typeof s === 'string' && s.length <= 8192
    ? s.normalize('NFKC').replace(/\s+/g, ' ') : null);
  if (results.some(s => s === null || denied.test(s))) return ['hold'];
  const shared = [...tags].filter(([,pattern]) => results.every(s => pattern.test(s)));
  return shared.length ? shared.map(([key]) => key) : ['unknown'];
}

// Only on an already validated privatePhone PNG. Signals cannot authorize a touch.
export function localPrompts(image) {
  try {
    const text = ['11', '6'].map(mode => execFileSync('/usr/bin/tesseract',
      ['stdin','stdout','-l','eng','--psm',mode], { input:image, timeout:10000,
        maxBuffer:32768, encoding:'utf8', stdio:['pipe','pipe','ignore'],
        env:{LANG:'C.UTF-8',OMP_THREAD_LIMIT:'1'}, cwd:'/' }));
    return classifyPrompts(text);
  } catch { return ['unknown']; }
}
