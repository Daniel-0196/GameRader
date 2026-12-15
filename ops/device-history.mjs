// A short, private log of device observations. It never receives a picture,
// an OCR string, a public calendar or a capability that can act on the phone.
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {cleanCountdown} from '../event-clock.mjs';
import {timeline} from './session-view.mjs';

const path='observer/device-history.v1',cap=96;
const games=['tasty','foodstars','gossip'];
const iso=s=>typeof s==='string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
const bounded=(n,max)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
const need=b=>{if(!b)throw Error('Device history unavailable');};
const hints=['event','feature','merge','order','continue','instruction'];
const topics=['album','season','workshop','milestone','orders','generator','timer','cooldown'];
const scenes=['board','story','event'];
const decisions=['merge','story','terms','google-login','play'];
const types=new Set(['scene-board','scene-story','scene-event','board-measured','motion-right','motion-left',
  'no-action','paid-guard','terms-guard','entry-guard','study-held','proposal-merge','preflight-miss','post-cells',
  'display-light','display-dark','return-light','return-dark','post-changed','post-unknown','post-same','pending',...hints.map(v=>'hint-'+v),...decisions.map(v=>'sent-'+v)]);
function item(v) {
  if(!v||!games.includes(v.game)||!iso(v.at)||!types.has(v.kind))return;
  const {game,at,kind}=v;
  const row={game,at,kind};
  if(kind.startsWith('hint-')) {
    if(Array.isArray(v.features) && v.features.length<=topics.length && v.features.every(t=>topics.includes(t))) {
      const fields=topics.filter(t=>v.features.includes(t));
      if(fields.length)row.features=fields;
    }
    if(kind==='hint-event' && row.features?.includes('timer')){
      const c=cleanCountdown(v.countdown);
      if(c && (c.topic==='event' || row.features.includes(c.topic))) row.countdown=c;
    }
  }
  return row;
}
export function cleaned(rows) {
  if(!Array.isArray(rows) || rows.length>cap*4)return [];
  const map=new Map();
  for(const x of rows) {
    const r=item(x);
    if(r)map.set([r.game,r.at,r.kind].join('/'),r);
  }
  return [...map.values()].sort((a,b)=>a.at.localeCompare(b.at)).slice(-cap);
}
function stages(g,s,trace,history) {
  if(!s)return;
  const emit=(at,kind)=>history.push({at,game:g,kind});
  if(s.board?.stage==='measured')emit(s.board.at,'board-measured');
  const m=trace?.motion;
  if(s.hand && trace?.at===s.hand.at && ['animation','tracked'].includes(s.hand.stage) && m && [-1,1].includes(m.direction) &&
       bounded(m.frames,360) && m.frames>=40 && Array.isArray(m.votes) && m.votes.length>=2 &&
       m.votes.length<=5 && m.votes.every(v=>Array.isArray(v)&&v[0]===m.direction))
    emit(s.hand.at,m.direction===1?'motion-right':'motion-left');
  if(s.batch && s.batch.stage!=='ready')emit(s.batch.at,'study-held');
  if (s.model?.decision==='merge')emit(s.model.at,'proposal-merge');
  if (s.preflight)emit(s.preflight.at,'preflight-miss');
  if (s.submittedAt)emit(s.submittedAt,'sent-merge');
  if (s.effect)emit(s.effect.at,s.effect.stage==='source-clear-target-changed'?'post-cells':
    s.effect.stage==='same-pair'?'post-same':'post-unknown');
}
export function deviceEvidence(data,observations=[]) {
  const history=[];
  for(const row of observations.slice(-cap)){
    const {at,game,current:c}=row??{};
    if(row?.source==='foreground' && row.executed===0 && row.modelCalls===0 && c?.observed===true && c.cost==='unknown' && hints.some(v=>'hint-'+v===c.phase))
      history.push({game,at,kind:c.phase,features:c.features,countdown:c.countdown});
  }
  const {last,review}=data.advisor??{};
  if(data.advisor?.stage==='ready' && last && iso(last.at) && scenes.includes(last.scene) &&
     review?.game===last.game && review.stage==='success' && iso(review.at) &&
     review.at>=last.at && Date.parse(review.at)-Date.parse(last.at)<2500)
    history.push({game:last.game,at:last.at,kind:'scene-'+last.scene});
  const session=timeline(data);
  for(const s of [session?.previous,session?.latest])stages('tasty',s,data.handTrace,history);
  if(Array.isArray(data.pilot?.games))for(const r of data.pilot.games) {
    if (!r || !iso(r.at) || !bounded(r.rounds,1e7) || !r.rounds || !bounded(r.used,20) ||
      !bounded(r.submitted,r.used+2) || !bounded(r.confirmed,r.submitted))continue;
    const {game,at}=r;
    const post=r.tutorial?.submittedAt || r.tutorial?.checkedAt;
    let kind;
    if(r.outcome==='submitted' && r.submitted>0 && decisions.includes(r.decision) && r.decision===r.fact &&
       !r.tutorial?.submittedAt)kind='sent-'+r.decision;
    if(r.outcome==='changed' && r.confirmed>0 && !post)kind='post-changed';
    if(r.outcome==='unchanged' && r.submitted>0 && !post)kind='post-same';
    if(r.outcome==='pending')kind='pending';
    if(['foodstars','gossip'].includes(game) && r.outcome==='review' && r.intro==='unverified' &&
        r.submitted===1 && !r.confirmed && r.fact==='unknown' && r.surfaceChecked===true &&
        ['light','dark'].includes(r.surface?.kind) && r.surface.fixed===true)
      kind=(r.surface.returned===true?'return-':'display-')+r.surface.kind;
    if(r.outcome==='guard' && r.fact==='blocked')kind=r.reason==='purchase'?'paid-guard':
      ['data','tracking','consent','settings','age'].includes(r.reason)?'terms-guard':'entry-guard';
    if(r.outcome==='guard' && r.fact==='unknown' && r.decision==='hold' &&
      !(game===last?.game && iso(last.at) && at>=last.at && Date.parse(at)-Date.parse(last.at)<2500))kind='no-action';
    if(kind)history.push({at,game,kind});
  }
  return cleaned(history);
}
const trusted=s=>s.uid===process.getuid() && !(s.mode&0o077);
function current() {
  const dir=lstatSync('observer');
  need(dir.isDirectory() && trusted(dir));
  if(!lstatSync(path,{throwIfNoEntry:false}))return [];
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=fstatSync(fd);
    need(s.isFile() && s.nlink===1 && trusted(s) && s.size<50000);
    const rows=JSON.parse(readFileSync(fd,'utf8'));
    need(Array.isArray(rows) && rows.length<=cap && rows.every(r=>item(r)));
    return cleaned(rows);
  } finally {closeSync(fd);}
}
export function experience(data,rows) {
  const fresh=deviceEvidence(data,rows);
  try {return cleaned([...current(),...fresh]);}
  catch {return fresh;}
}
export function updateExperience(data,rows) {
  // The caller holds the observer lock. Preserve previous good records on
  // invalid state and keep this secondary task independent of gameplay.
  let temp;
  try {
    const saved=current();
    const next=cleaned([...saved,...deviceEvidence(data,rows)]);
    if(JSON.stringify(next)===JSON.stringify(saved))return;
    const name=path+'.'+randomUUID();
    const fd=openSync(name,'wx',0o600);
    temp=name;
    try {writeFileSync(fd,JSON.stringify(next));}finally{closeSync(fd);}
    renameSync(name,path);
    temp=null;
  } finally {if(temp)try{unlinkSync(temp);}catch{}}
}
