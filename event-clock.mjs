// Only categorical cues and a bounded countdown leave the OCR pass.
// Require one explicit event context, one clock and consistent layouts.
// Never infer a calendar deadline from a relative or menu countdown.
const allowed=['album','workshop','season','milestone'];
const pattern=/\b(starts? in|begins? in|ends? in|time left|time remaining)\b/gi;
const context=/\b(events?|tournaments?|season(?:al)? pass|sticker album|card collection|festivals?)\b/i;
const reject=/\b(cooldown|production|recharge|refill|generator|lives?|energy|stamina|shipments?|sale|offers?|buy|watch|ad|ads|rewarded|promo|trial|vip|membership|link|account|payment|inventory)\b/i;
const bound=n=>Number.isSafeInteger(n) && n>0 && n<=90*86400;
function clock(text) {
  if(typeof text!=='string' || text.length>8192 || !context.test(text) || reject.test(text) ||
      /[$¥￥€£%]/.test(text))return;
  const marks=[...text.matchAll(pattern)];
  if(marks.length!==1 || /\d\s*(?:[:]|d(?:ays?)?\b|h(?:ours?|rs?)?\b|m(?:in(?:ute)?s?)?\b|s(?:ec(?:ond)?s?)?\b)/i.test(text.slice(0,marks[0].index)))return;
  const key=marks[0][0].toLowerCase();
  const phase=/^(?:start|begin)/.test(key)?'start':key.startsWith('end')?'end':'left';
  const tail=text.slice(marks[0].index+key.length).trim().replace(/^:\s*/,'');
  const watch=/^(\d{1,2}):([0-5]\d):([0-5]\d)(?=\s|$|[!.])/.exec(tail);
  let seconds=0,unit=1;
  if(watch) {
    if(/[\d:]/.test(tail.slice(watch[0].length)))return;
    seconds=+watch[1]*3600 + +watch[2]*60 + +watch[3];
  }
  else {
    const match=/^(?:(\d{1,2})\s*d(?:ays?)?\s*)?(?:(\d{1,2})\s*h(?:ours?|rs?)?\s*)?(?:(\d{1,2})\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d{1,2})\s*s(?:ec(?:ond)?s?)?\s*)?(?=$|\b)/i.exec(tail);
    if(!match?.[0] || /[\d:]|^[+\-]/.test(tail.slice(match[0].length).trim()) ||
       (match[1] && +match[2]>=24) || +match[3]>=60 || +match[4]>=60)return;
    for(const [i,u] of [86400,3600,60,1].entries())if(match[i+1]!==undefined){
      unit=u;
      seconds+=Number(match[i+1])*unit;
    }
  }
  if(!bound(seconds))return;
  return {phase,seconds,unit};
}
export function cleanCountdown(value) {
  if(!value || !['start','end','left'].includes(value.phase) || !bound(value.seconds) ||
    ![86400,3600,60,1].includes(value.unit) || value.seconds%value.unit ||
    !['event',...allowed].includes(value.topic))return;
  const {phase,seconds,unit,topic}=value;
  return {phase,seconds,unit,topic};
}
export function countdown(readings,cues) {
  if(!Array.isArray(readings)||readings.length!==2 || !Array.isArray(cues) || !cues.includes('timer'))return;
  if(['orders','generator','cooldown'].some(t=>cues.includes(t)))return;
  const [a,b]=readings.map(clock);
  if(!a || !b || a.phase!==b.phase || a.unit!==b.unit || a.seconds!==b.seconds)return;
  const topics=allowed.filter(t=>cues.includes(t));
  if(topics.length>1)return;
  return {...a,topic:topics[0]||'event'};
}
export function repeatedCountdown(first,second,spanMs) {
  const a=cleanCountdown(first),b=cleanCountdown(second);
  if(!a || !b || a.phase!==b.phase || a.unit!==b.unit || a.topic!==b.topic ||
     !Number.isFinite(spanMs)||spanMs<0 || spanMs>18000 ||
     a.seconds<b.seconds || a.seconds-b.seconds>Math.ceil(spanMs/1000)+1)return;
  return b;
}
