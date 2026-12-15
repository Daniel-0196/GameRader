// Fixed, local opt-in for the four selected games. The web service never imports
// this module. Only the device operator can activate the schedule.
import {constants,readFileSync,writeFileSync,lstatSync,renameSync,unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {selectedGames,selectedIds} from '../phone-catalog.mjs';

const dir='observer/';
const grant=dir+'focus-four.v1', progress=dir+'focus-progress.v1';
const stat=p=>lstatSync(p,{throwIfNoEntry:false});
const ok=cond=>{if(!cond) throw Error('invalid observation state');};
const statuses=['check-storage','check-source','verify-install','submitted','installed',
  'check-screen','check-app','blocked','observed','expired','check-listing','opening','reserved',
  'check-focus','check-device','manual-review','loading','pause','check-page','no-space','cooldown'];
const limit=4*3600000;
const slot=game=>{ok(selectedIds.includes(game));return dir+'play-'+game+'.reserved';};
const incompatible=game=>{ok(selectedIds.includes(game));return dir+'play-'+game+'.incompatible';};
function validFile(p) {
  const f=stat(p);
  ok(f?.isFile() && f.uid===process.getuid() && !(f.mode&0o077) && f.size<=4096 && f.nlink===1);
  return readFileSync(p,{encoding:'utf8',flag:constants.O_NOFOLLOW|constants.O_RDONLY});
}
function record(p,body) {
  writeFileSync(p,JSON.stringify(body)+'\n',{mode:0o600,flag:'wx',flush:true});
}
export function enabled() {return Boolean(stat(grant));}
function activation() {
  const c=JSON.parse(validFile(grant));
  ok(Number.isSafeInteger(c.at) && c.at<=Date.now() && c.at>0 &&
    Array.isArray(c.ids) && JSON.stringify(c.ids)===JSON.stringify(selectedIds));
  return c.at;
}
function clean({game,stage,at,detail}) {
  ok((game===null||selectedIds.includes(game)) && statuses.includes(stage) &&
    Number.isSafeInteger(at) && at<=Date.now());
  const result={game,stage,at};
  if (typeof detail==='string' && pageStates.includes(detail)) result.detail=detail;
  return result;
}
export const pageStates=['idle-check','page-read','focus-changed','page-ready','not-store','focus-invalid','store-window',
  'games-profile','google-service','permissions','launcher','other-window','target',
  'blocked-account','blocked-subscription','blocked-payment','blocked-safety','blocked-overlay','blocked-disclosure','blocked-other',
  'package','blocked','button','obscured','detail','unavailable','ambiguous','guard','title','publisher','install','invalid',
  'layout','unstable','window','bounds','metadata','loading','identity','dialog','anchor','action','size',
  'wrong-app','developer','no-install','sensitive','wrong-size','no-page','invalid-xml','no-button'];
export function focusStatus() {
  if (!enabled()) return null;
  try {
    const since=activation();
    const state=stat(progress)?clean(JSON.parse(validFile(progress))):null;
    const unsupported=selectedIds.filter(game=>{
      const p=incompatible(game);
      if (!stat(p)) return false;
      const item=JSON.parse(validFile(p));
      ok(item.game===game && item.reason==='incompatible' && Number.isSafeInteger(item.since));
      return item.since===since;
    });
    return {since,installUntil:since+limit,selected:selectedIds,state,unsupported,
      reserved:selectedIds.filter(g=>stat(slot(g)))};
  } catch {return {unavailable:true};}
}
export function choose(device,rows,reserved,mayInstall,unsupported=[]) {
  // Never use an expired receipt or assume that an unknown source is absent.
  for (const game of selectedIds) {
    const app=device.apps.find(row=>row.game===game);
    if (!app || app.playInstalled===null || (app.playInstalled===false && app.version!==null) ||
        (app.playInstalled===true && !app.version)) return {game,stage:'check-source'};
    if (app.playInstalled) continue;
    if (reserved.includes(game)) return {game,stage:'verify-install'};
    if (!mayInstall || unsupported.includes(game)) continue;
    if (!Number.isSafeInteger(device.freeMiB)) return {game,stage:'check-storage'};
    if (device.freeMiB<4096) return {game,stage:'no-space'};
    return {game,stage:'check-listing'};
  }
  const queue=selectedIds.filter(g=>device.apps.some(a=>a.game===g && a.playInstalled===true))
    .map(game=>({game,last:rows.findLast(r=>r.game===game)}))
    .sort((a,b)=>(a.last?.at||'').localeCompare(b.last?.at||''));
  // Quarantine an interrupted game. Only a later operator-provided, clean
  // observation can put that title back in rotation.
  for (const {game,last} of queue) {
    if (!last || last.current.observed || last.current.reason==='loading') return {game,stage:'check-app'};
  }
  return {game:null,stage:queue.length?'manual-review':'expired'};
}
export async function rotate({phone,device,rows,active,observe,sleep,refresh,now=()=>Date.now()}) {
  const auth=focusStatus();
  ok(auth && !auth.unavailable);
  const check=()=>ok(active() && enabled() && activation()===auth.since);
  const fresh=()=>ok(now()>=Date.parse(device.at) && now()-Date.parse(device.at)<60000);
  const put=(game,stage,detail)=>{
    const state=clean({game,stage,at:Date.now(),detail});
    const file=progress+'.'+randomUUID()+'.tmp';
    record(file,state);
    renameSync(file,progress);
    return state;
  };
  check();fresh();
  const previous=auth.state;
  // Retire only a confirmed incompatibility, never a generic missing CTA.
  // This is a per-activation exclusion. It neither consumes an install slot
  // nor allows any interaction with the incompatible listing.
  let unavailable=false;
  if (previous?.stage==='check-page' && previous.detail==='metadata' && now()<auth.installUntil &&
      !auth.reserved.includes(previous.game) && typeof phone.explainListing==='function' &&
      device.apps.some(a=>a.game===previous.game && a.playInstalled===false && a.version===null)) {
    const target=selectedGames.find(g=>g.id===previous.game);
    const read=async()=>{
      const p=await phone.explainListing(target).catch(()=>null);
      check();fresh();
      return p?.verdict==='metadata' && p.window?.join(',')==='0,0,720,1208' &&
        p.titles===1 && p.publishers===1 && p.installs===0 && p.guards?.join(',')==='other' &&
        p.reasons?.includes('device') && p.reasons.includes('incompatible') &&
        p.reasons.every(r=>['device','incompatible','play-games','more-info','unavailable'].includes(r))
        ?p.reasons.join(','):null;
    };
    const a=await read();
    if (!a) return previous;
    await sleep(600);
    if (a!==await read() || now()>=auth.installUntil) return previous;
    const file=incompatible(previous.game), tmp=file+'.'+randomUUID()+'.tmp';
    record(tmp,{game:previous.game,since:auth.since,reason:'incompatible'});
    renameSync(tmp,file);
    auth.unsupported=focusStatus().unsupported;
    unavailable=auth.unsupported.includes(previous.game);
  }
  // A completed installation alone does not resolve an account or payment
  // prompt over Play. Never navigate past an ambiguous handoff.
  if (previous && ['submitted','verify-install','reserved'].includes(previous.stage) &&
      auth.reserved.includes(previous.game) && typeof phone.explainListing==='function' &&
      device.apps.some(a=>a.game===previous.game && a.playInstalled===true && a.version)) {
    const target=selectedGames.find(g=>g.id===previous.game);
    const game=await phone.visibleGame();
    check();
    if (!game) {
      const page=await phone.explainListing(target).catch(()=>null);
      check();
      if (!page || page.titles!==1 || page.installs || page.guards.some(k=>k!=='other') ||
          page.transfer!=='open') return put(previous.game,'verify-install','guard');
    }
  }
  let verified=false;
  // Older builds rejected the 720x1208 content rectangle before checking
  // its controls. Only a fully validated, still-visible page can qualify.
  const dimensions=previous?.stage==='check-page' && previous.detail==='window';
  if ((previous?.stage==='check-focus' || dimensions) && !auth.reserved.includes(previous.game) &&
      device.apps.some(a=>a.game===previous.game && a.playInstalled===false && a.version===null) &&
      typeof phone.inspectListing==='function' && now()<auth.installUntil) {
    const detail=await phone.inspectListing(selectedGames.find(g=>g.id===previous.game));
    check();
    // Only the first input is outstanding. An older check-focus record must
    // be requalified on the already-open page before resolving a new URI.
    verified=detail==='page-ready' && typeof refresh==='function' &&
      (dimensions || ['store-window','page-ready','idle-check','page-read',undefined].includes(previous.detail));
    if (!verified) {
      if (dimensions && ['window','layout','detail','bounds','size','metadata','identity','button','ambiguous'].includes(detail))
        return previous;
      const transient=['store-window','page-ready','idle-check','page-read'].includes(detail);
      return put(previous.game,transient?'check-focus':'check-page',detail);
    }
  }
  // A rejected store screen or a pending/ambiguous installation is never retried.
  if (!verified && !unavailable && previous && ['check-page','check-focus','opening','check-device','reserved'].includes(previous.stage) &&
      !device.apps.some(a=>a.game===previous.game && a.playInstalled===true)) return previous;
  // One extra *read* of a still-visible unclassified launch. No navigation,
  // no second chance for a guard, and no repeated sampling of static screens.
  if (previous?.stage==='blocked' && now()-previous.at>=65000 &&
      device.apps.some(a=>a.game===previous.game && a.playInstalled===true && a.version)) {
    const recent=rows.filter(r=>r.game===previous.game).slice(-2);
    if (recent.at(-1)?.current.reason==='unclassified' && recent.at(-2)?.current.reason!=='unclassified'
        && await phone.visibleGame()===previous.game) {
      check();fresh();
      const row=await observe(previous.game);
      ok(row.game===previous.game);
      return put(row.game,row.current.observed?'observed':row.current.reason==='loading'?'loading':'blocked');
    }
  }
  const {game,stage}=choose(device,rows,auth.reserved,now()<auth.installUntil,auth.unsupported);
  if (verified && (game!==previous.game || stage!=='check-listing')) return previous;
  const target=selectedGames.find(g=>g.id===game);
  if (!['check-listing','check-app'].includes(stage)) return put(game,stage);
  if (previous && now()-previous.at<65000 && ['submitted','observed','blocked','loading'].includes(previous.stage))
    return previous;
  let stop='check-focus';
  try {
    check();fresh();
    if (stage==='check-listing') {
      put(game,'opening');
      const result=await phone.freeListing(target,()=>{
        check();fresh();
        ok(now()<auth.installUntil && !stat(slot(game)));
        record(slot(game),{game,at:Date.now()});
        stop='reserved';
        put(game,stop);
        check();
      },async()=>{
        check();
        ok(typeof refresh==='function' && now()<auth.installUntil);
        device=await refresh();
        check();fresh();
        const current=focusStatus();
        const latest=choose(device,rows,current.reserved,now()<auth.installUntil,current.unsupported);
        ok(latest.game===game && latest.stage==='check-listing');
      });
      if (result==='submitted' && stat(slot(game))) return put(game,'submitted');
      return put(game,'check-page',result);
    }
    stop='check-app';
    check();
    if (previous?.stage==='check-app' && previous.game===game) {
      // A launch may already have succeeded under a system dialog. Never
      // relaunch over it. Resume only if the expected game is now visible.
      const detail=await phone.launchState(target);
      check();
      if (detail!=='target') return put(game,stop,detail);
      ok(await phone.visibleGame()===game);
    } else if (await phone.visibleGame()!==game) {
      check();fresh();
      ok(await phone.launch(target)===true);
      await sleep(63000);
    }
    check();
    ok(await phone.foreground(target)===true);
    stop='check-screen';
    const row=await observe(game);
    ok(row.game===game);
    return put(game,row.current.observed?'observed':row.current.reason==='loading'?'loading':'blocked');
  } catch {
    if (stop==='check-app' && typeof phone.launchState==='function' && active())
      return put(game,stop,await phone.launchState(target).catch(()=>'idle-check'));
    return put(game,stop);
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    process.umask(0o077);
    const info=stat('observer');
    ok(process.argv.length===3 && process.getuid()!==0 && info?.isDirectory() &&
      info.uid===process.getuid() && !(info.mode&0o077) && validFile(dir+'device.conf'));
    if (process.argv[2]==='activate-four') {
      ok(!stat('pause') && !stat(dir+'pause') && !stat('recording/pause'));
      if (!enabled()) record(grant,{at:Date.now(),ids:selectedIds});
      activation();
      console.log('Four games selected. Each free installation can be requested once in the next 4 hours.');
    } else if (process.argv[2]==='pause-four') {
      if (enabled()) {activation();unlinkSync(grant);}
      console.log('Rotation disabled. Reservations preserved.');
    } else throw Error();
  } catch { console.error('Selection unavailable'); process.exitCode=1; }
}
