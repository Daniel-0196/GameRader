// Diagnostic only. No raw OCR, coordinates, device metadata or action requests.
import { execFileSync } from 'node:child_process';

// First matching category in each layout. A hint such as a currency symbol
// can be an OCR artifact. Even a weak or one-sided match still blocks.
const guards = [
  ['account-risk', /\b(?:verify|verification|banned|suspend(?:ed)?|captcha|restricted|unauthorized|block(?:ed)?|warning|security)\b|封禁|验证/i],
  ['payment', /\b(?:bill(?:ing)?|pay(?:ment)?|buy|purchase|order confirmation|shop|checkout|wallet|subscribe)\b|支付|购买|充值/i],
  ['sign-in', /\b(?:sign\s*(?:up|in)|log\s*in|password)\b|登录|密码/i],
  ['consent', /\b(?:consent|privacy|terms)\b|协议|隐私/i],
  ['personal', /\b(?:account|profile|user|chat|email|player id|uid)\b|账号|账户/i],
  ['provider', /\bgoogle\b/i],
  ['link', /https?:|www\./i],
  ['long-number', /\d{5}/],
  ['price', /[$€£¥]\s*\d|\d\s*[$€£¥]/],
  ['currency', /[$€£¥]/],
  ['at-sign', /@/],
];
const categories = new Set(['none','invalid',...guards.map(([name])=>name)]);

// Rebuild at each storage/output boundary. Never trust a caller's agreement
// flag or propagate text fields. Agreement is on a category, not exact OCR.
export function cleanGuard({psm11,psm6} = {}) {
  if (!categories.has(psm11) || !categories.has(psm6) ||
      (psm11==='none' && psm6==='none')) throw Error('Invalid guard evidence');
  return {psm11,psm6,agree:psm11===psm6 && psm11!=='invalid'};
}

function guardCategory(value) {
  if (value===null) return 'invalid';
  return guards.find(([,pattern])=>pattern.test(value))?.[0] ?? 'none';
}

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

export function diagnosePrompts(readings) {
  if (!Array.isArray(readings) || readings.length !== 2) return {tags:['unknown']};
  const results = [readings[0],readings[1]].map(s => typeof s === 'string' && s.length <= 8192
    ? s.normalize('NFKC').replace(/\s+/g, ' ') : null);
  const [psm11,psm6]=results.map(guardCategory);
  if (psm11!=='none' || psm6!=='none') return {tags:['hold'],guard:cleanGuard({psm11,psm6})};
  const shared = [...tags].filter(([,pattern]) => results.every(s => pattern.test(s)));
  return {tags:shared.length ? shared.map(([key]) => key) : ['unknown']};
}

export function classifyPrompts(readings) {
  return diagnosePrompts(readings).tags;
}

// Only on an already validated privatePhone PNG. Signals cannot authorize a touch.
export function localDiagnosis(image) {
  const text = ['11','6'].map(mode=>{
    try {
      return execFileSync('/usr/bin/tesseract',
        ['stdin','stdout','-l','eng','--psm',mode], { input:image, timeout:10000,
          maxBuffer:32768, encoding:'utf8', stdio:['pipe','pipe','ignore'],
          env:{LANG:'C.UTF-8',OMP_THREAD_LIMIT:'1'}, cwd:'/' });
    } catch { return null; }
  });
  return diagnosePrompts(text);
}

export function localPrompts(image) {
  return localDiagnosis(image).tags;
}
