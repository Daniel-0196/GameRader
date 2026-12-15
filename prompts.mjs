// Diagnostic only. No raw OCR, coordinates, device metadata or action requests.
import { execFileSync } from 'node:child_process';
import {countdown} from './event-clock.mjs';

// First matching category in each layout. A hint such as a currency symbol
// can be an OCR artifact. Even a weak or one-sided match still blocks.
// A bare "block" can occur in a game tutorial. Keep the stop, and record
// only the highest-priority marker per layout, never the matched text.
const riskPatterns = [
  ['restriction', /\b(?:banned|suspend(?:ed)?|restricted|unauthorized)\b|封禁/i],
  ['challenge', /\bcaptcha\b/i],
  ['verification', /\b(?:verify|verification)\b|验证/i],
  ['security-notice', /\bsecurity\b/i],
  ['warning-notice', /\bwarning\b/i],
  ['blocked-word', /\bblocked\b/i],
  ['block-word', /\bblock\b/i],
];
const riskCategories = new Set(riskPatterns.map(([name])=>name));
const guards = [
  ['payment', /\b(?:bill(?:ing)?|pay(?:ments?)?|buy|purchases?|order confirmation|shop|checkout|wallet|subscribe|subscriptions?|free trial)\b|支付|购买|充值|订阅/i],
  ['sign-in', /\b(?:sign[\s-]*(?:up|in)|log[\s-]*in|password|passkey)\b|登录|密码/i],
  ['consent', /\b(?:consent|privacy|terms|accept|agree|allow|permissions?)\b|协议|隐私|同意|允许|授权/i],
  ['personal', /\b(?:account|profile|user|chat|email|player id|uid)\b|账号|账户/i],
  ['provider', /\bgoogle\b/i],
  ['link', /https?:|www\./i],
  ['long-number', /\d{5}/],
  ['price', /[$€£¥]\s*\d|\d\s*[$€£¥]/],
  ['currency', /[$€£¥]/],
  ['at-sign', /@/],
];
const categories = new Set(['none','invalid','account-risk',...guards.map(([name])=>name)]);

// Rebuild at each storage/output boundary. Never trust a caller's agreement
// flag or propagate text fields. Agreement is on a category, not exact OCR.
export function cleanGuard({psm11,psm6,risk11,risk6} = {}) {
  if (!categories.has(psm11) || !categories.has(psm6) ||
      (psm11==='none' && psm6==='none')) throw Error('Invalid guard evidence');
  const result={psm11,psm6,agree:psm11===psm6 && psm11!=='invalid'};
  // Older records have no per-layout detail. Never infer it later.
  for (const [category,key,risk] of [[psm11,'risk11',risk11],[psm6,'risk6',risk6]]) {
    if (risk===undefined) continue;
    if (category!=='account-risk' || !riskCategories.has(risk)) throw Error('Invalid guard evidence');
    result[key]=risk;
  }
  if (risk11!==undefined && risk6!==undefined) result.riskAgree=risk11===risk6;
  return result;
}

function guardCategory(value) {
  if (value===null) return {category:'invalid'};
  const risk=riskPatterns.find(([,pattern])=>pattern.test(value))?.[0];
  if (risk) return {category:'account-risk',risk};
  return {category:guards.find(([,pattern])=>pattern.test(value))?.[0] ?? 'none'};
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

// Secondary visual cues for short, independent checks. Game text is
// untrusted. Never emit the matched text, quantities, costs or an action.
const cues = new Map([
  ['album',/\b(?:albums?|card collection|sticker book|card packs?)\b/i],
  ['workshop',/\b(?:workshops?|crafting station)\b/i],
  ['generator',/\b(?:generators?|producers?|item source|tap to produce)\b/i],
  ['cooldown',/\b(?:cooldown|recharging|ready in)\b/i],
  ['orders',/\b(?:orders?|customers?|deliveries|serve dishes)\b/i],
  ['season',/\b(?:season(?:al)? pass|winter pass|season rewards?)\b/i],
  ['milestone',/\b(?:milestones?|next reward|daily goals?|daily tasks?)\b/i],
  ['timer',/\b(?:ends? in|starts? in|time left|time remaining)\b/i],
]);
export function cleanCues(value) {
  if (!Array.isArray(value) || value.length>cues.size ||
      !value.every(k=>cues.has(k)) || new Set(value).size!==value.length) throw Error('Invalid cue');
  return [...cues.keys()].filter(k=>value.includes(k));
}

export function diagnosePrompts(readings,{explain=false,eventTime=false}={}) {
  if (!Array.isArray(readings) || readings.length !== 2) return {tags:['unknown']};
  const results = [readings[0],readings[1]].map(s => typeof s === 'string' && s.length <= 8192
    ? s.normalize('NFKC').replace(/\s+/g, ' ') : null);
  const [{category:psm11,risk:risk11},{category:psm6,risk:risk6}]=results.map(guardCategory);
  if (psm11!=='none' || psm6!=='none') return {tags:['hold'],guard:cleanGuard({psm11,psm6,risk11,risk6})};
  const shared = [...tags].filter(([tag,pattern]) =>
    ['energy','loading'].includes(tag) ? results.some(s=>pattern.test(s)) : results.every(s=>pattern.test(s)));
  const features=[...cues].filter(([,pattern])=>results.every(s=>pattern.test(s))).map(([key])=>key);
  const out={tags:shared.length ? shared.map(([key]) => key) : ['unknown'],
    ...(features.length?{features}:{})};
  if(eventTime && out.tags.includes('event') && !out.tags.some(k=>['energy','loading'].includes(k))){
    const timer=countdown(results,features);
    if(timer)out.countdown=timer;
  }
  if (explain) {
    const blank=results.filter(s=>!s.trim()).length;
    out.reading=blank===2?'empty':blank===1?'partial':out.tags.includes('advance')?'advance':
      out.tags.includes('unknown')?'no-cue':'mixed';
  }
  return out;
}

export function classifyPrompts(readings) {
  return diagnosePrompts(readings).tags;
}

// Only on an already validated privatePhone PNG. Signals cannot authorize a touch.
export function localDiagnosis(image,remaining=()=>Infinity,options) {
  const text = ['11','6'].map(mode=>{
    try {
      const timeout=Math.min(10000,Math.floor(remaining()));
      if (!Number.isSafeInteger(timeout) || timeout<=0) return null;
      return execFileSync('/usr/bin/tesseract',
        ['stdin','stdout','-l','eng','--psm',mode], { input:image, timeout,killSignal:'SIGKILL',
          maxBuffer:32768, encoding:'utf8', stdio:['pipe','pipe','ignore'],
          env:{LANG:'C.UTF-8',OMP_THREAD_LIMIT:'1'}, cwd:'/' });
    } catch { return null; }
  });
  return diagnosePrompts(text,options);
}

export function localPrompts(image) {
  return localDiagnosis(image).tags;
}
