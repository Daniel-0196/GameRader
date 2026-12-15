// On-device action selection runs only inside the Hong Kong observer timer.
// The policy and the vision checker must agree. Model output is never a command.
import {readFileSync,lstatSync,writeFileSync,renameSync,constants} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {selectedGames} from '../phone-catalog.mjs';
import {consentStatus} from './entry-review.mjs';
import {inspectTitle,releaseTitle,titleStages,titleNotes,titleScan} from './title-screen.mjs';
import {takeProof,reference,postResult} from './still-board.mjs';

const ids=['gossip','tasty','foodstars'];
const versions={gossip:'4.14.0',tasty:'70.0.0',foodstars:'1.60.0'};
const limit=20;
const actions=['terms','google-login','story','merge','play'];
const facts=[...actions,'observe','blocked','unknown','loading'];
const decisions=[...actions,'hold','observe','wait'];
const cues=['agree','accept','sign','play','start','continue','tap','merge','privacy','terms','age','tracking','settings','data','connect','purchase','verify','loading','resource','spend','privacy-risk'];
const signals=new Set(['amount','symbol','store','subscription','balance','energy','time','promotion',
  'data','personal','collect','process','sharing','choice','third-party','document','accept','agree','play','begin']);
function barrier({layouts,buttons,detail,notice}) {
  if(!layouts?.every(p=>Array.isArray(p.evidence)) || !Array.isArray(buttons) || !Array.isArray(detail))return;
  const reports=layouts.map(p=>p.evidence);
  const named=detail.map(([count,labels,extra])=> {
    const short=labels?.length===1 && labels[0];
    return short && ['play','accept','agree','start'].includes(short[0]) && short[5]>=82 &&
      short[6]===1 && count===1 && extra===false?short[0]:'unclear';
  });
  return sanitizeBarrier({reports,notice,targets:buttons.filter(([x,y,w,h])=>
    y>480 && y<1180 && w>=145 && w<=620 && h>=48).length,named});
}
function buttonEvidence({basis,probes,registered}) {
  function fields(rows,limits,max) {
    need(Array.isArray(rows) && rows.length<=max);
    return rows.map(row=>{
      need(Array.isArray(row) && row.length===limits.length && row.every((n,i)=>Number.isInteger(n) &&
        n>=0 && n<=limits[i]));
      return [...row];
    });
  }
  need([1,2].includes(basis) && registered?.length===2);
  return {basis,probes:fields(probes,[19,100,30,64,20,1],3),registered:fields(registered,[19,100,30],2)};
}
function sanitizeBarrier({reports,targets,named,notice}) {
  need(Array.isArray(reports) && reports.length===2 && Number.isInteger(targets) && targets>=0 && targets<=12 &&
    Array.isArray(named) && named.length<=4 && named.every(k=>['play','accept','agree','start','unclear'].includes(k)));
  return {reports:reports.map(list=>{
    need(Array.isArray(list) && list.length<=signals.size && new Set(list.map(r=>r[0])).size===list.length);
    return list.map(row=>{
      need(Array.isArray(row) && row.length===3 && signals.has(row[0]) && [0,1,2].includes(row[1]) && [0,1].includes(row[2]));
      return [...row];
    });
  }),targets,named:[...named],...(notice?{notice:buttonEvidence(notice)}:{})};
}
function screenCues({layouts}) {
  const sets=layouts.map(p=>new Set([...(p.flags||[]),...(p.labels||[]).map(label=>label[0]),
    ...(p.spend?['spend']:[]),...(['drag','same'].includes(p.mergeCue)?['merge']:[])]));
  return {both:cues.filter(k=>sets.every(set=>set.has(k))),one:cues.filter(k=>sets[0].has(k)!==sets[1].has(k))};
}
const outcomes=['pending','submitted','changed','unchanged','held','waiting','unavailable','budget','guard','observed','mismatch','review','technical'];
const reasons=['consent','login','energy','purchase','verification','account','ambiguous','unknown','loading','foreground','idle','same-screen','unsupported','unsafe','model','review','none',
  'age','settings','tracking','data','profile','permission','recognition','unstable'];
const code='SmolLM2-135M-Instruct-Q8_0';
const dir='observer/';
const info=p=>lstatSync(p,{throwIfNoEntry:false});
const need=x=>{if(!x)throw Error('pilot unavailable');};
const sha=s=>createHash('sha256').update(s).digest('hex');
const clock=()=>new Date().toISOString();
const path=id=>{need(ids.includes(id));return dir+'pilot-'+id;};
const slot=(id,k)=>path(id)+'-'+k+'.reserved';
const robot=fileURLToPath(new URL('./edge_model.py',import.meta.url));
export function enabledFor(g) {
  return Boolean(g && !g.unavailable && sha('cloud-pilot-v1/'+g.since)==='540d717d0c739008bc39300c5626721337287f6df9a91cb5ebe2e4e5346add46' &&
    ids.every(id=>g.reserved.includes(id)) && g.unsupported.includes('travel'));
}
export function scheduled() {
  try {return /\/gr-observer\.service(?:\/|$)/m.test(readFileSync('/proc/self/cgroup','utf8'));}
  catch {return false;}
}
export function infer(fact) {
  need(facts.includes(fact));
  const raw=execFileSync('/usr/bin/python3',['-I','-B',robot,fact],{timeout:15500,maxBuffer:2048,
    stdio:['ignore','pipe','ignore'],env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',LANG:'C.UTF-8'}});
  const r=JSON.parse(raw);
  need(r.stage==='decided' && decisions.includes(r.action) && Number.isSafeInteger(r.ms));
  return r;
}
const count=v=>Number.isSafeInteger(v)&&v>=0&&v<1e8;
// Receipt dates only. No model prompt or reusable motion proof is persisted
// in this public section. A subsequent observation can replace the row's
// decision but cannot turn that observation into a second submission.
function receipt(raw) {
  const {traceAt,matchedAt,decidedAt,proposal,reservedAt,submittedAt,checkedAt}=raw;
  const valid=t=>typeof t==='string' && Number.isFinite(Date.parse(t)) && new Date(t).toISOString()===t;
  need([traceAt,matchedAt,decidedAt].every(valid) && traceAt<=matchedAt && matchedAt<=decidedAt &&
    decisions.includes(proposal));
  const view={traceAt,matchedAt,decidedAt,proposal};
  if(reservedAt!==undefined) {
    need(proposal==='merge' && valid(reservedAt) && reservedAt>=decidedAt);
    view.reservedAt=reservedAt;
  }
  if(submittedAt!==undefined) {
    need(reservedAt && valid(submittedAt) && submittedAt>=reservedAt);
    view.submittedAt=submittedAt;
  }
  if(checkedAt!==undefined) {
    need(submittedAt && valid(checkedAt) && checkedAt>=submittedAt);
    view.checkedAt=checkedAt;
  }
  return view;
}
function surface(values) {
  const max=[255,128,100,100,100,1000,99,99,12];
  if(!Array.isArray(values) || values.length!==max.length ||
      !max.every((limit,i)=>Number.isInteger(values[i]) && values[i]>=0 && values[i]<=limit))return;
  return values.slice();
}
function displayProbe(raw) {
  const a=surface(raw?.first),b=surface(raw?.second);
  if(!a || !b || typeof raw.fixed!=='boolean')return;
  const blank=v=>v[2]+v[3]>=98 && v[4]===0 && v[5]<=2 && !v[6] && !v[7] && !v[8];
  const kind=[a,b].every(v=>v[2]>=99 && v[0]<=12 || (blank(v) && v[2]>=90))?'dark':
    [a,b].every(v=>v[3]>=99 && v[0]>=240 || (blank(v) && v[3]>=90))?'light':
    [a,b].every(v=>v[1]<=3 && v[5]<=1)?'flat':
    [a,b].every(v=>v[1]>15 && v[5]>5)?'detail':'unclear';
  const inspect=kind==='light' && raw.fixed && raw.returned===true &&
    ['details','launcher-blank','secondary-blank'].includes(raw.inspected);
  const detail=inspect && raw.inspected==='details' && ['launcher','secondary'].includes(raw.owner) &&
    ['plain','faint','edges','muted','sparse','content'].includes(raw.tone);
  return {first:a,second:b,fixed:raw.fixed,kind,...(raw.returned===true?{returned:true}:{}),
    ...(inspect?{inspected:raw.inspected}:{}),...(detail?{owner:raw.owner,tone:raw.tone}:{})};
}
function clean(r) {
  const {game,at,rounds,used,submitted,confirmed,fact,decision,outcome,reason,calls,ms}=r;
  need(ids.includes(game) && typeof at==='string' && new Date(at).toISOString()===at &&
    [rounds,used,submitted,confirmed,calls,ms].every(count) && used<=limit && submitted<=limit+2 &&
    confirmed<=submitted && facts.includes(fact) && decisions.includes(decision) && outcomes.includes(outcome) && reasons.includes(reason));
  const result={game,at,rounds,used,submitted,confirmed,fact,decision,outcome,reason,calls,ms};
  if(r.barrier && fact==='blocked')result.barrier=sanitizeBarrier(r.barrier);
  if(r.intro!==undefined) {
    need(['foodstars','gossip'].includes(game) && titleStages.includes(r.intro));
    result.intro=r.intro;
    if(r.intro==='unverified' && submitted===1 && !confirmed && outcome==='review') {
      if(r.surfaceChecked===true)result.surfaceChecked=true;
      const scene=displayProbe(r.surface);
      if(scene && fact==='unknown')result.surface=scene;
    }
    if(titleNotes.includes(r.introNote))result.introNote=r.introNote;
    if(game==='foodstars' && r.intro==='price' && r.introNote==='charge-unit' && titleScan(r.unit))
      result.unit=titleScan(r.unit);
  }
  if(r.tutorial) {
    need(game==='tasty');
    result.tutorial=receipt(r.tutorial);
    need((!result.tutorial.reservedAt || used>0) && (!result.tutorial.submittedAt || submitted>0) &&
      (!result.tutorial.checkedAt || r.effect));
  }
  if(game==='tasty' && r.reframed===true)result.reframed=true;
  if(r.deferred===true) {
    need(game==='tasty' && outcome==='guard' && fact==='unknown' && reason==='unknown' && decision==='hold' &&
      !used && !submitted);
    result.deferred=true;
  }
  if (r.effect!==undefined) {
    need(game==='tasty' && used>0 && submitted>0);
    result.effect=postResult(r.effect);
  }
  if (r.cues && fact!=='observe') {
    const {both,one}=r.cues;
    need([both,one].every(list=>Array.isArray(list) && list.length<=cues.length && list.every(k=>cues.includes(k))));
    result.cues={both,one};
  }
  return result;
}
function row(id) {
  const name=path(id)+'.json',s=info(name);
  const existing=Array.from({length:limit},(_,i)=>!!info(slot(id,i+1)));
  const used=existing.filter(Boolean).length;
  const reserved=used+Number(!!info(slot(id,'terms')))+Number(!!info(slot(id,'google-login')));
  need(existing.slice(0,used).every(Boolean));
  if(!s) {
    need(!reserved);
    return {game:id,at:new Date(0).toISOString(),rounds:0,used,submitted:0,confirmed:0,
      fact:'observe',decision:'hold',outcome:'waiting',reason:'none',calls:0,ms:0};
  }
  need(s.isFile() && s.size<=2048 && !(s.mode&0o077) && s.uid===process.getuid() && s.nlink===1);
  const data=JSON.parse(readFileSync(name,{encoding:'utf8',flag:constants.O_RDONLY|constants.O_NOFOLLOW}));
  const result=clean(data);
  need(result.game===id && result.used===used);
  // A crash can leave a slot on disk before the journal is replaced. Neither
  // ignore the reservation nor manufacture a fresh state for that title.
  const unsettled=reserved-result.submitted;
  need(unsettled===0 || (unsettled===1 && ['pending','review'].includes(result.outcome)));
  need(result.outcome!=='pending' || unsettled===1);
  need(!reserved || data.proof!==undefined);
  if (data.reference!==undefined) {
    need(id==='tasty' && used===1 && data.proof!==undefined && result.fact==='merge' &&
      ['pending','submitted','review'].includes(result.outcome));
    result.reference=reference(data.reference);
  }
  if (data.proof!==undefined) {
    need(typeof data.proof==='string' && /^[a-f0-9]{64}$/.test(data.proof));
    result.proof=data.proof;
  }
  return result;
}
function ledger(id) {
  try {return row(id);}
  catch {return {game:id,outcome:'review',reason:'ledger'};}
}
function persist(r) {
  const file=path(r.game)+'.json',tmp=file+'.'+randomUUID()+'.tmp';
  r.at=clock();
  const view=clean(r);
  writeFileSync(tmp,JSON.stringify({...view,proof:r.proof,reference:r.reference})+'\n',{mode:0o600,flag:'wx',flush:true});
  renameSync(tmp,file);
  return view;
}
export function pilotStatus(grant) {
  const enabled=enabledFor(grant);
  if (!enabled) return null;
  try {
    const games=ids.map(ledger).map(r=>r.reason==='ledger'?r:clean(r));
    const updated=games.filter(g=>g.rounds).map(g=>g.at).sort().at(-1)??null;
    return {model:code,enabled,mode:'autonomous',updated,limit,games};
  } catch {return {model:code,enabled:false,mode:'review'};}
}
export function describe(s) {
  const flags=new Set(s?.layouts?.flatMap(p=>p.flags||[])||[]);
  for (const [tag,why] of [['purchase','purchase'],['verify','verification'],['privacy-risk','account'],
    ['tracking','tracking'],['age','age'],['settings','settings'],['data','data']])
    if (flags.has(tag)) return 'blocked'===s.kind?why:'unsafe';
  if (s?.layouts?.some(p=>p.spend)) return 'energy';
  if (flags.has('connect')) return 'login';
  if (['terms','privacy','accepted'].some(k=>flags.has(k)))return 'consent';
  if (s?.kind==='loading')return 'loading';
  return s?.kind==='blocked'?'ambiguous':s?.kind==='unknown'?'unknown':'none';
}
function firstTitle(r) {
  return r.game==='foodstars' && r.used===0 && r.submitted===0 &&
    consentStatus().some(e=>e.game===r.game && e.terms==='submitted');
}
function titleHint(r) {
  if(!firstTitle(r) || !r.cues?.both.includes('play') || r.cues.both.length!==1 ||
     !r.cues.one.every(k=>['agree','purchase','spend'].includes(k)))return false;
  const b=r.barrier;
  return b?.targets===0 && b.reports.length===2 && b.reports.every(list=>
    list.some(([k,c])=>k==='play' && c===2) && list.every(([k,c,alone])=>
      k==='play' || (['agree','symbol'].includes(k) && c===0 && !alone)));
}
function documentHint(r) {
  if(r.game!=='gossip' || r.used!==0 || r.submitted!==0 || r.proof ||
    !onBudget({...r,fact:'terms'}) || r.cues?.one?.length!==0 || r.cues.both?.length!==5 ||
    !['agree','accept','privacy','terms','data'].every(k=>r.cues.both.includes(k)))return false;
  const b=r.barrier;
  const expected=['document','personal','collect','agree','accept'];
  return b?.targets===1 && b.reports.length===2 && b.reports.every(list=>list.length===5 &&
    list.every(([k,c,alone])=>expected.includes(k) && c===2 && !alone)) &&
    b.notice?.basis===1 && b.notice.probes.filter(([key,c,n,count,,centered])=>
      key===2 && c>=90 && n===1 && count===6 && centered).length>=2;
}
export function onBudget(r) {
  if(r.fact==='play')return firstTitle(r);
  if(['story','merge'].includes(r.fact)) return r.used<limit;
  if (!['terms','google-login'].includes(r.fact)) return false;
  return !info(slot(r.game,r.fact)) && !(r.fact==='terms' && info(dir+'entry-'+r.game+'-terms.reserved'));
}
function reserve(r) {
  need(onBudget(r));
  const sequence=['story','merge','play'].includes(r.fact)?++r.used:r.fact;
  writeFileSync(slot(r.game,sequence),'reserved\n',{mode:0o600,flag:'wx',flush:true});
  r.outcome='pending';persist(r);
}

export function nextTitle(rows,now=Date.now()) {
  // Settle an input first. Repeated, unresolved entry notices should not
  // consume two of every three slots while a tutorial is in progress.
  const healthy=rows.filter(r=>r.reason!=='ledger');
  const post=healthy.find(r=>['submitted','pending'].includes(r.outcome));
  if(post)return post;
  // One passive check of a still-unidentified screen immediately after
  // an acknowledged entry. This does not change the held action state.
  const last=healthy.reduce((a,b)=>!a || b.at>a.at?b:a,null);
  if(last?.outcome==='review' && last.intro==='unverified' && last.submitted===1 &&
      last.confirmed===0 && last.fact==='unknown' && !last.surfaceChecked &&
      now>=Date.parse(last.at) && now-Date.parse(last.at)<20*60000)return last;
  // Only a first, uninspected title prompt may skip the repeated-block
  // cooldown. Never override a receipt or use this hint as action evidence.
  const first=healthy.filter(r=>r.outcome==='guard' && r.fact==='blocked' && (!r.intro || r.intro==='time' ||
    (r.intro==='unavailable' && !r.introNote) ||
    (r.game==='foodstars' && r.intro==='price' && r.introNote==='price-text')));
  const intro=first.find(titleHint) || first.find(documentHint);
  if(intro)return intro;
  const mark=healthy.find(r=>r.game==='foodstars' && r.outcome==='guard' && r.fact==='blocked' &&
    r.intro==='price' && r.introNote==='charge-unit' && titleHint(r) &&
    (!r.unit || (r.unit.length===8 && r.unit[0]===1 && r.unit[2]===1 && r.unit[3]===0 &&
      r.unit[4]===1 && r.unit[6]===0 && r.unit[7]===0) ||
      (r.unit.length===19 && r.unit[0]===1 && r.unit[1]<80 && r.unit[2]===1 && !r.unit[3] &&
        r.unit[4] && r.unit[5] && !r.unit[6] && !r.unit[7] && !r.unit[8] && r.unit[9]===1 &&
        !r.unit[10] && !r.unit[12] && r.unit[13] && r.unit[14] && !r.unit[15] &&
        r.unit[16] && !r.unit[17] && !r.unit[18])));
  if(mark)return mark;
  const sorted=healthy.sort((a,b)=>a.at.localeCompare(b.at));
  const ready=sorted.filter(r=>{
    const age=now-Date.parse(r.at);
    return !(r.rounds>=2 && r.fact==='blocked' && r.outcome==='guard' &&
      r.decision==='hold' && r.barrier && ['purchase','data'].includes(r.reason) &&
      age>=0 && age<90*60000);
  });
  return ready[0]??sorted[0];
}

// A new, unused grant may have arrived just after the last unknown scene.
// Only the scheduled worker can revisit it. A new round and new evidence are
// mandatory; the old row can never be submitted as an image or an action.
function initialView(rows, {advisor, last}={}) {
  const budget=advisor?.budget;
  if (advisor?.stage!=='ready' || advisor.review || advisor.last ||
      !budget?.canReserve || budget.requests!==0 || budget.reservedMicros!==0 ||
      budget.spentMicros!==0 || last?.current?.observed!==false ||
      last.current.guard || last.current.reason!=='unclassified' || last.current.reading!=='no-cue' ||
      rows.some(r=>r.reason==='ledger'||['submitted','pending'].includes(r.outcome))) return;
  const r=rows.find(item=>item.game===last.game);
  if (!r || r.fact!=='unknown' || r.outcome!=='guard' || r.reason!=='unknown' || r.decision!=='hold') return;
  const frame=Date.parse(last.at), held=Date.parse(r.at), since=Date.parse(budget.startedAt), now=Date.now();
  if (frame<=held && held<since && since<=now && now-frame<=15*60_000 &&
      rows.every(item=>Date.parse(item.at)<=held)) return r;
}

// App startup includes the Android inactivity check. If it leaves too
// little time before the first request, re-read once in the next full turn.
// Never repeat an API call, launch another app, or use the earlier pixels.
function unfinishedLayout(rows,advisor) {
  const held=rows.find(r=>r.game==='tasty');
  const age=Date.now()-Date.parse(held?.at);
  if (held?.deferred!==true || !(age>=0 && age<=20*60000) || held.outcome!=='guard' ||
      held.reason!=='unknown' || held.fact!=='unknown' || held.decision!=='hold' || held.used || held.submitted ||
      held.cues?.both.length || held.cues?.one.length || advisor?.stage!=='ready' ||
      !advisor.budget?.canReserve || advisor.budget.reservedMicros!==0 ||
      (advisor.review && !(Date.parse(advisor.review.at)<Date.parse(held.at))) ||
      rows.some(r=>r.reason==='ledger' || r.at>held.at || ['pending','submitted'].includes(r.outcome)))return;
  return held;
}

// A preflight which found no matching frame is not a device action.
// Only one priority re-observation, with the old proposal discarded. A
// changed foreground, reservation, lost acknowledgement or newer row vetoes it.
export function stalePreflight(rows,still,now=Date.now()){
  const r=rows.find(row=>row.game==='tasty'),m=r?.tutorial;
  if(!r || r.reframed || r.used || r.submitted || r.proof || r.outcome!=='technical' ||
     r.reason!=='foreground' || r.fact!=='merge' || r.decision!=='merge' ||
     m?.proposal!=='merge' || m.reservedAt || m.submittedAt || m.checkedAt ||
     still?.game!=='tasty' || still.stage!=='ready' || m.matchedAt!==still.matchedAt ||
     m.traceAt!==still.traceAt || still.readback?.[0]!==12 || still.readback[1]!==0 ||
     still.changes?.some(v=>v[3]>1024) || !(
       Date.parse(m.matchedAt)<=Date.parse(m.decidedAt) && Date.parse(m.decidedAt)<=Date.parse(r.at) &&
       Date.parse(r.at)<=Date.parse(still.at) && Date.parse(still.at)-Date.parse(r.at)<2500 &&
       now>=Date.parse(still.at) && now-Date.parse(still.at)<20*60000) ||
     rows.some(row=>row.reason==='ledger' || row.at>r.at || ['pending','submitted'].includes(row.outcome)))return;
  return r;
}

export async function cycle({device,phone,read,active,wait,left,python,verifyTitle=inspectTitle,think=infer,record=()=>{},firstReview,tutorial,postStudy,advisor,lastStudy}) {
  const rows=ids.map(ledger);
  const evidence=takeProof(tutorial);
  const current=rows.find(r=>r.game==='tasty');
  // A new study can nominate only this previously unidentified tutorial.
  // Never substitute it for an outstanding receipt, another game or a replay.
  if(tutorial!==undefined && (!evidence || evidence.game!=='tasty' || current?.at!==evidence.prior ||
      current.outcome!=='guard' || current.reason!=='unknown' || current.decision!=='hold' ||
      current.fact!=='unknown' || current.used!==0 || current.submitted!==0 || current.proof ||
      rows.some(r=>r.reason==='ledger' || r.at>current.at || ['pending','submitted'].includes(r.outcome))))
    return {outcome:'held',reason:'unstable'};
  const stale=stalePreflight(rows,lastStudy);
  const revisit=initialView(rows,firstReview)||unfinishedLayout(rows,advisor)||stale;
  const r=evidence?current:revisit||nextTitle(rows);
  if (!r) return {outcome:'review',reason:'ledger'};
  const id=r.game;
  const target=selectedGames.find(g=>g.id===id);
  const post=['submitted','pending'].includes(r.outcome);
  if (post && Date.now()-Date.parse(r.at)<65000) return {...clean(r),outcome:'waiting'};
  // Do not let a changing animation or a later transient error clear an
  // ambiguous input. Keep reading this title while others remain actionable.
  const readOnly=['review','unchanged','pending'].includes(r.outcome);
  const lastFact=r.fact;
  const checkSurface=readOnly && r.outcome==='review' && r.intro==='unverified' &&
    r.submitted===1 && !r.confirmed;
  const priorDisplay=checkSurface && displayProbe(r.surface);
  if(checkSurface)r.surfaceChecked=true;
  delete r.surface;
  r.fact='observe';
  r.decision='hold';
  delete r.cues;
  delete r.barrier;
  delete r.deferred;
  const finish=(outcome,reason='none')=>{
    if(outcome!=='submitted')delete r.reference;
    r.outcome=readOnly?'review':outcome;
    r.reason=readOnly?'review':reason;
    return persist(r);
  };
  const check=()=>need(active() && left()>1500);
  const ask=fact=>{
    check();
    r.fact=fact;
    const answer=think(fact);
    check();
    need(answer.stage==='decided' && decisions.includes(answer.action));
    r.calls++; r.ms=answer.ms;
    r.decision=answer.action;
    return r.decision;
  };
  r.rounds++;
  let reason='model';
  try {
    check();
    const app=device.apps.find(a=>a.game===id);
    if (!app?.playInstalled || app.version!==versions[id]) return finish(post?'review':'unavailable','unsupported');
    if (!post && ask('observe')!=='observe') return finish('mismatch','model');
    reason='foreground';
    const visible=await phone.visibleGame();
    check();
    if (visible!==id) {
      if (post) return finish('review','foreground');
      if (revisit || evidence) return finish('held','foreground');
      if (left()<86000 || !await phone.launch(target)) return finish('technical','idle');
      await wait(68500);
    }
    check();
    const state=await phone.launchState(target);
    if (state!=='target') {
      const kind=({'games-profile':'profile','google-service':'account',permissions:'permission','idle-check':'idle'})[state];
      return finish(post?'review':'held',kind||'foreground');
    }
    reason='recognition';
    if(evidence) {
      // The two independent identical screens and the fresh video are already
      // verified. The small on-host model may refuse the resulting merge fact.
      reason='model';
      const proposal=ask('merge');
      r.tutorial=receipt({traceAt:evidence.traceAt,matchedAt:evidence.matchedAt,decidedAt:clock(),proposal});
      if (proposal!=='merge')return finish('mismatch','model');
      if (!onBudget(r))return finish('budget','review');
      check();
      if(left()<16000 || Date.now()-evidence.at>16000 || Date.now()<evidence.at)
        return finish('held','unstable');
      reason='foreground';
      const sent=await phone.executeProposal(target,{decision:proposal,kind:'merge',animated:true,
        box:evidence.box,first:evidence.first,second:evidence.second,lock:evidence.lock},()=>{
        check();
        need(Date.now()-Date.parse(device.at)<105000 && Date.now()>=Date.parse(device.at) &&
          Date.now()>=evidence.at && Date.now()-evidence.at<35000 && r.outcome==='guard');
        r.proof=evidence.first;
        r.reference=reference(evidence);
        r.tutorial.reservedAt=clock();
        reserve(r);
      });
      need(sent===true && r.outcome==='pending');
      r.submitted++;
      r.tutorial.submittedAt=clock();
      return finish('submitted');
    }
    const a=await read(id);
    need(a.game===id && a.stage==='screen' && a.proof && a.summary?.layouts?.length===2);
    check();
    const fact=a.summary.kind;
    if(stale===r)r.reframed=true;
    need(facts.includes(fact) && !['play','observe'].includes(fact));
    r.cues=screenCues(a.summary);
    if(fact==='blocked')r.barrier=barrier(a.summary);
    const why=describe(a.summary);
    const unchanged=r.proof===a.proof;
    // The local foreground sampler takes its own pair, checks the package
    // again and excludes payment, identity, energy and other guarded cues.
    // Passive follow-ups must never call the paid classifier or send input.
    const passive=async()=>{
      if(!active() || left()<18500 ||
         !((fact==='unknown' && why==='unknown') || (fact==='loading' && why==='loading')))return;
      const since=Date.now();
      try {
        const note=await record(id,fact,{localOnly:true});
        const at=Date.parse(note?.at);
        const c=note?.current;
        if(active() && at>=since && at<=Date.now() && note.game===id &&
           note.source==='foreground' && note.executed===0 && note.modelCalls===0 &&
           c?.observed===true && c.cost==='unknown' && !c.guard && !c.reason)return c.phase;
      } catch { /* Losing a passive reading can never release a held action. */ }
    };
    // "play" as a flag includes many in-game words. A literal Play label,
    // terms text or any unresolved option precludes a positive transition.
    const inGame=s=>s.layouts?.length===2 && s.layouts.every(p=>
      (p.flags||[]).every(k=>k==='play') && (p.labels||[]).every(l=>
        ['next','continue','tap','touch'].includes(l[0])));
    const tutorialView=async()=>{
      if(unchanged || r.outcome!=='submitted' || fact!=='unknown' || why!=='unknown' ||
         !inGame(a.summary))return false;
      const phase=await passive();
      return ['hint-merge','hint-order','hint-instruction','hint-continue'].includes(phase);
    };
    if (post && r.reference) {
      // A different PNG, a new modal or a changed category is not the effect
      // of the merge. Check both original cells again on the same lattice.
      r.fact=fact;
      if (r.outcome!=='submitted' || lastFact!=='merge' || unchanged ||
          !['unknown','story','merge'].includes(fact) || !['unknown','none'].includes(why) ||
          typeof postStudy!=='function')return finish('review','review');
      r.effect=postResult(await postStudy(r.reference));
      if(r.tutorial?.submittedAt)r.tutorial.checkedAt=clock();
      check();
      if (r.effect.stage!=='source-clear-target-changed')return finish('review','review');
      r.confirmed++;
      return finish('changed',why);
    }
    if(post && lastFact==='terms' && id==='gossip' && r.intro==='sent') {
      r.fact=fact;
      const same=r.cues.both.some(k=>['terms','privacy','data','agree','accept'].includes(k));
      const changed=!unchanged && !same && r.outcome==='submitted' &&
        ((['story','merge','loading','google-login'].includes(fact) && ['none','loading','login'].includes(why))
          || await tutorialView());
      r.intro=same?'same':changed?'departed':'unverified';
      if(changed)r.confirmed++;
      return finish(same?'unchanged':changed?'changed':'review',same?'same-screen':changed?why:'review');
    }
    if(post && lastFact==='play') {
      // Artwork on the title screen moves even without a tap. Require a
      // second, positive in-game reading before counting a transition.
      r.fact=fact;
      const same=r.cues.both.includes('play') && fact==='blocked';
      r.intro=same?'same':'unverified';
      if(!unchanged && id==='foodstars' && r.outcome==='submitted' && !same &&
        ['unknown','story','merge'].includes(fact) && ['unknown','none'].includes(why) &&
        left()>19000) {
        await wait(800);
        const b=await read(id);
        check();
        const cue=s=>s.layouts?.length===2 && (['merge','story'].includes(s.kind) ||
          s.layouts.every(p=>['drag','same'].includes(p.mergeCue) || p.labels?.some(l=>
            ['continue','tap','touch','next'].includes(l[0]) && l[5]>=82)));
        if(b.game===id && b.stage==='screen' && b.proof && b.proof!==r.proof && b.summary?.kind===fact &&
          describe(b.summary)===why && inGame(a.summary) && inGame(b.summary) &&
          ((cue(a.summary) && cue(b.summary)) || await tutorialView())) {
          r.intro='departed';
          r.confirmed++;
          return finish('changed',why);
        }
      }
      return finish(same?'unchanged':'review',same?'same-screen':'review');
    }
    if (post) {
      const changed=!unchanged && lastFact!==fact;
      if (changed && r.outcome==='submitted') r.confirmed++;
      r.fact=fact;
      return finish(changed?'changed':'unchanged',changed?why:'same-screen');
    }
    const entry=!readOnly && !revisit && fact==='blocked' && !r.proof &&
      (['purchase','ambiguous'].includes(why) && titleHint(r)?'play':
        why==='data' && documentHint(r)?'terms':null);
    if(entry) {
      const title=await verifyTitle({id,device,phone,active,wait,left,python});
      try {
        check();
        need(titleStages.includes(title.stage));
        r.intro=title.stage;
        delete r.introNote;
        delete r.unit;
        if(titleScan(title.scan))r.unit=titleScan(title.scan);
        if(titleNotes.includes(title.note))r.introNote=title.note;
        if(title.stage==='matched') {
          reason='model';
          const decision=ask(entry);
          if(decision!==entry) {
            r.intro='declined';
            return finish('mismatch','model');
          }
          if(!onBudget(r))return finish('budget','review');
          if(left()<8500) {
            r.intro='time';
            return finish('held','unstable');
          }
          reason='foreground';
          const sent=await phone.executeProposal(target,{decision,kind:entry,box:title.box,
            ticket:title.ticket,first:title.first,second:title.second},()=>{
            check();
            const age=Date.now()-Date.parse(device.at);
            need(age>=0 && age<105000 && onBudget(r));
            r.proof=a.proof;
            r.intro='reserved';
            reserve(r);
          });
          need(sent===true && r.outcome==='pending');
          r.submitted++;
          r.intro='sent';
          return finish('submitted');
        }
      } finally {releaseTitle(title?.ticket);}
    }
    if (readOnly) {
      r.fact=fact;
      r.decision='hold';
      const returned=visible!==id && ids.includes(visible);
      // Acknowledged consent, followed by a blank white view, can be
      // settled on a later normal launch. This turn remains input-free.
      // Never clear a lost receipt, a same-screen check or a spend guard.
      if(priorDisplay?.kind==='light' && priorDisplay.fixed && returned && id==='gossip' &&
         !r.used && r.proof && !unchanged && info(slot(id,'terms')) &&
         ['story','merge'].includes(fact) && why==='none' && inGame(a.summary) &&
         Array.isArray(a.summary.box) && left()>18000) {
        await wait(900);
        const b=await read(id);
        check();
        if(b.game===id && b.stage==='screen' && b.proof===a.proof && b.summary?.kind===fact &&
            inGame(b.summary) && describe(b.summary)==='none' &&
            JSON.stringify(a.summary.box)===JSON.stringify(b.summary.box)) {
          r.intro='departed';
          r.confirmed++;
          r.outcome='changed';
          r.reason='none';
          return persist(r);
        }
      }
      if(checkSurface && fact==='unknown' && why==='unknown' && surface(a.summary.surface) &&
         left()>24000) {
        await wait(1400);
        const b=await read(id);
        check();
        if(b.game===id && b.stage==='screen' && b.proof && b.summary?.kind==='unknown' &&
           describe(b.summary)==='unknown' && b.summary.layouts?.length===2) {
          r.surface=displayProbe({first:a.summary.surface,second:b.summary.surface,fixed:a.proof===b.proof,returned});
          if(returned && id==='gossip' && priorDisplay?.kind==='light' && priorDisplay.fixed &&
             !r.used && r.proof && !unchanged && info(slot(id,'terms')) && r.surface?.kind==='light' &&
             r.surface.fixed && left()>11000 && typeof phone.inspectBlankReturn==='function'){
            try {
              const inspected=await phone.inspectBlankReturn(target,a.proof);
              check();
              r.surface=displayProbe({...r.surface,...(typeof inspected==='string'?{inspected}:
                {inspected:'details',owner:inspected?.owner,tone:inspected?.tone})});
            } catch { /* Diagnostics never clear the review state. */ }
          }
        }
      }
      await passive();
      return finish('review','review');
    }
    reason='model';
    const proposal=ask(fact);
    // Even an apparently actionable new scene must wait for its normal turn.
    if (revisit && !(fact==='unknown' && why==='unknown' && proposal==='hold'))
      return finish('held',why);
    // An unrecognised interaction can still contain an independently verifiable
    // event, feature or timer. This branch can only record, never act.
    if ((fact==='unknown' && why==='unknown' && proposal==='hold') ||
        (fact==='loading' && why==='loading' && proposal==='wait')) {
      const canDefer=!revisit && id==='tasty' && fact==='unknown' && !r.used && !r.submitted &&
        !r.cues.both.length && !r.cues.one.length && advisor?.stage==='ready' &&
        advisor.budget?.canReserve && advisor.budget.reservedMicros===0;
      if (active() && left()>18000) {
        try {
          const note=await record(id,fact);
          if(canDefer && note?.layoutTimeShort===true)r.deferred=true;
          // The previous proposal never reached a reservation. Keep its
          // time in device history; no command or motion survives this turn.
          if(id==='tasty' && !r.proof && !r.used && !r.submitted && !r.tutorial?.reservedAt &&
             note?.game===id && note?.source==='foreground' && note.current?.reading==='no-cue' &&
             note.current?.reason==='unclassified' && !note.current?.guard && note.at>r.at)
            delete r.tutorial;
        } catch { /* Preserve the original decision. */ }
      } else if (canDefer && active() && left()>1500)r.deferred=true;
      return fact==='loading'?finish('waiting','loading'):finish('guard',why);
    }
    if (['unknown','blocked'].includes(fact)) return finish('guard',why);
    if (fact==='loading') return finish('waiting','loading');
    if (why!==({terms:'consent','google-login':'login',story:'none',merge:'none'})[fact])
      return finish('guard',why);
    if (proposal!==fact || !actions.includes(fact)) return finish('mismatch','model');
    if (!onBudget(r)) return finish('budget','review');
    if (unchanged) return finish('held','same-screen');
    if (left()<16000) return finish('technical','idle');
    reason='foreground';
    await wait(650);
    const b=await read(id);
    check();
    if (b.game!==id || b.stage!=='screen' || b.summary?.kind!==fact || a.proof!==b.proof ||
        JSON.stringify(a.summary.box)!==JSON.stringify(b.summary.box)) return finish('held','unstable');
    const sent=await phone.executeProposal(target,{decision:proposal,kind:fact,box:b.summary.box,
      first:a.proof,second:b.proof},()=>{
      check();
      need(Date.now()-Date.parse(device.at)<105000 && Date.now()>=Date.parse(device.at));
      r.proof=a.proof;
      reserve(r);
    });
    need(sent===true && r.outcome==='pending');
    r.submitted++;
    return finish('submitted');
  } catch {
    if(r.outcome==='pending') return finish('review','review');
    if(post) return finish('review','foreground');
    return finish('technical',reason);
  }
}
