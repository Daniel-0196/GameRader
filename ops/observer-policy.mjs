// Pure diagnostics for a 15-minute foreground sampler. A repeated cue is
// evidence of an unchanged observation, never of user inactivity or progress.
const minute=60_000;
import {phoneIds as games} from '../phone-catalog.mjs';
const previousStates=['absent','recorded','reserved-unknown','advanced-unknown','unavailable'];
const stops=['idle','paused','foreground','capture','screen','loading','cost-or-guard',
  'screen-guard','energy-hint','detector','unclassified','disagreement'];
const tutorials=['order','other-merge','generator','adjacent-boxes'];
const hints=['hint-event','hint-order','hint-merge','hint-continue','hint-instruction','hint-feature'];

function read(row) {
  const {at,game,previous,source,executed,modelCalls,current:c}=row;
  if (source!=='foreground' || executed!==0 || modelCalls!==0 || !previousStates.includes(previous) ||
      typeof at!=='string' || at.length!==24 || (game!==null && !games.includes(game))) return null;
  const ms=Date.parse(at);
  if (!Number.isFinite(ms) || new Date(ms).toISOString()!==at) return null;
  // Ignore extra diagnostics, including any OCR subtype. Only return known enums.
  if (c?.observed===false && stops.includes(c.reason) && c.phase===undefined && c.cost===undefined &&
      (game || ['idle','paused','foreground'].includes(c.reason))) {
    const cue=['cost-or-guard','screen-guard'].includes(c.reason)?'guard':c.reason;
    return {ms,game,previous,cue};
  }
  if (c?.observed!==true || !game || c.reason!==undefined) return null;
  if (game==='yumtopia' ? !tutorials.includes(c.phase) || !['free','unknown'].includes(c.cost)
                        : !hints.includes(c.phase) || c.cost!=='unknown') return null;
  return {ms,game,previous,cue:c.phase,cost:c.cost};
}

function labCheck(cue) {
  if (['guard','energy-hint'].includes(cue)) return 'verifyOverlayBlocksInput';
  if (['adjacent-boxes','other-merge','hint-merge'].includes(cue)) return 'verifyConsumptionAndUpgrade';
  if (cue==='generator') return 'verifySpawnAndCost';
  if (cue==='hint-event') return 'verifyEventWindow';
  if (['order','hint-order'].includes(cue)) return 'verifyOrderReadOnly';
  return 'verifyStableFrames';
}

// Input must be the last <=96 records in chronological order. No raw strings,
// screen descriptions, gesture parameters or executable plans leave this module.
export function plan(rows, now=new Date()) {
  const empty={game:null,streak:0,spanMinutes:0,stalled:false,stale:true,receiptUnknown:true,
    nextCheck:'validateHistory',needsHuman:true,labCheck:'verifyObservationHealth',executed:0,modelCalls:0};
  try {
    const time=now.getTime();
    if (!Number.isFinite(time) || !Array.isArray(rows) || rows.length>96) return empty;
    if (!rows.length) return {...empty,nextCheck:'awaitObservation',needsHuman:false};
    let last,start,streak=0,unresolved=false;
    for (const row of rows) {
      const r=read(row);
      if (!r || r.ms>time || (last && r.ms<=last.ms)) return empty;
      // A later cue cannot settle an unknown reservation or restore a lost receipt.
      if (['reserved-unknown','advanced-unknown'].includes(r.previous)) unresolved=true;
      if (!last || r.game!==last.game || r.cue!==last.cue || r.cost!==last.cost ||
          r.ms-last.ms>25*minute) {
        start=r.ms;
        streak=0;
      }
      streak++;
      last=r;
    }
    const {game,cue,cost}=last;
    const stale=time-last.ms>35*minute;
    const spanMinutes=Math.floor((last.ms-start)/minute);
    const stalled=!stale && cue!=='paused' && streak>=3 && spanMinutes>=45;
    const receiptUnknown=unresolved || last.previous==='unavailable';
    const result=(nextCheck,needsHuman,check=labCheck(cue))=>({
      game,streak,spanMinutes,stalled,stale,receiptUnknown,nextCheck,needsHuman,
      labCheck:check,executed:0,modelCalls:0});
    if (stale) return result('checkTimer',true,'verifyObservationHealth');
    if (cue==='paused') return result('respectPause',false,'verifyPause');
    if (['guard','energy-hint'].includes(cue)) {
      return streak>1 ? result('reviewGuard',true) : result('holdOnGuard',false);
    }
    if (game==='yumtopia' && receiptUnknown) return result('reviewReceipt',true);
    if (stalled) return result('reviewUnchangedCue',true);
    if (!game || ['idle','foreground'].includes(cue)) return result('verifyForeground',false);
    if (!cost) return result('waitForStableFrame',false);
    if (['order','hint-order'].includes(cue)) return result('reviewOrder',true);
    if (cue==='generator' && cost==='unknown') return result('verifyCost',true);
    // A positive observation already passed the observer's two-frame agreement test.
    return result('compareNextCue',false);
  } catch { return empty; }
}
