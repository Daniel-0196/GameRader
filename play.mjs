import {scoreVision} from './ops/visual-score.mjs';
import {cleaned as deviceRows,deviceEvidence} from './ops/device-history.mjs';
import {timeline} from './ops/session-view.mjs';
import {validCellChecks} from './ops/cell-effect.mjs';
import {isatty} from 'node:tty';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { clock, games as catalog } from './history.mjs';
import { phoneIds as games, selectedIds } from './phone-catalog.mjs';

// Offline evidence only. Never deserialize executable plans, paths or screenshots.
const schema = 'play-evidence/v1';
const intents = ['observe', 'dismissPopups', 'routeTo', 'mergeBestPair', 'tapGenerator', 'submitReadyOrder', 'other'];
const outcomes = ['confirmed', 'partial', 'failed', 'blocked', 'unknown', 'skipped'];
const sensitive = /login|sign[ -]?in|password|account|credential|payment|paywall|purchase|checkout|buy|recharge|billing|wallet|verifycode|充值|支付|付款|购买|账号|密码|登录|验证码/i;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function check(cond) {
  if (!cond) throw Error('无法验证样本格式或两次验收不匹配');
}

function classify(s) {
  const label = typeof s.label === 'string' ? s.label : '';
  if (Object.hasOwn(s, 'merges')) return 'mergeBestPair';
  if (s.generator) return 'tapGenerator';
  if (s.order) return 'submitReadyOrder';
  if (s.route) return 'routeTo';
  if (s.ui || s.action?.type === 'uiSnapshot') return 'observe';
  if (label === '安全清理弹窗') return 'dismissPopups';
  if (label === '语义界面快照') return 'observe';
  const type = s.action?.type ?? label.split('(')[0];
  return intents.includes(type) ? type : 'other';
}

function labStep(s) {
  check(record(s));
  const intent = classify(s);
  const step = result => ({ intent, result });
  // A delivered touch, permissive PASS, or missing postcondition is insufficient.
  const targets = [s.label, s.action?.type, s.action?.target, s.route?.target, s.route?.resolvedTarget,
    s.receivedBy, s.ui?.screen, s.ui?.window, ...(Array.isArray(s.ui?.activeWindows) ? s.ui.activeWindows : []),
    ...(Array.isArray(s.route?.hops) ? s.route.hops.map(h => h?.target) : [])];
  if (s.blockedBy || s.status === 'blocked' || targets.some(t =>
    typeof t === 'string' && sensitive.test(t.normalize('NFKC')))) return step('blocked');
  if (s.status === 'unknown') return step('unknown');
  if (s.status === 'partial') return step('partial');
  if (s.ok === false || s.error || s.status === 'failed') return step('failed');
  if (s.status === 'none') return step('skipped');
  const expected = intent === 'observe' ? 'uiSnapshot' : intent;
  if (s.ok !== true || s.action?.expression || (s.action && s.action.type !== expected)) return step('unknown');
  if (intent === 'observe' && s.ui?.ok === true) return step('confirmed');
  if (s.status !== 'confirmed') return step('unknown');
  switch (intent) {
    case 'mergeBestPair':
      if (Array.isArray(s.merges) && s.merges.length > 0 && s.merges.every(m => m?.confirmed === true)
          && s.merges.length === s.confirmed && s.confirmed === s.executed) {
        return step(s.requested === s.executed ? 'confirmed' : 'partial');
      }
      break;
    case 'tapGenerator':
      if (Number.isSafeInteger(s.requested) && s.requested > 0 && s.executed === s.requested &&
          Number.isSafeInteger(s.confirmed) && s.generator?.spawnedCount === s.confirmed && s.confirmed > 0) {
        return step(s.confirmed >= s.requested ? 'confirmed' : 'partial');
      }
      break;
    case 'submitReadyOrder':
      if (s.order?.submitted === true && s.order.afterReadable === true &&
          s.order.orderStillPresent === false) return step('confirmed');
      break;
    case 'routeTo':
      if (Array.isArray(s.route?.hops) && s.route.hops.length > 0) {
        const last = s.route.hops.at(-1);
        const reached = [s.route.target, s.route.resolvedTarget].some(t =>
          typeof t === 'string' && t && (t === last?.landedScreen || t === last?.landedWindow));
        if (reached) return step('confirmed');
      }
      break;
    case 'dismissPopups':
      if (s.popupRecovered === true && Array.isArray(s.dismissedPopups) &&
          s.dismissedPopups.length) return step('confirmed');
  }
  return step('unknown');
}

function countResults(steps, field = 'result') {
  return Object.fromEntries(outcomes.map(k => [k, steps.filter(s => s[field] === k).length]));
}

function evidence(source, verdict, steps) {
  return { schema, source, verdict, steps, metrics: countResults(steps) };
}

// Autonomous reports have low-level inputs and deltas, not high-level skill proofs.
// Keep a separate vocabulary so a cell drag can never count as a successful merge.
const autoIntents = new Map([
  ['tapCell', 'cellTap'], ['dragCell', 'cellDrag'], ['submitOrder', 'orderProgress'],
  ['closeTopWindow', 'overlay'], ['resolveTopOverlay', 'overlay'],
  ['advanceGuideOnce', 'guide'], ['takeFromChannel', 'collect'],
  ['tapNode', 'navigation'], ['tapScreen', 'screenInput'], ['dragControls', 'controlDrag'],
  ['wait', 'wait'],
]);
const checks = new Map([
  ['cellTap', 'verifySpawnCount'], ['cellDrag', 'verifyConsumptionAndUpgrade'],
  ['orderProgress', 'verifyOrderRemoval'], ['overlay', 'verifyOverlayCleared'],
  ['guide', 'verifyGuideAdvance'], ['collect', 'verifyInventoryGain'],
  ['navigation', 'verifyDestination'], ['screenInput', 'replaceWithSemanticProbe'],
  ['controlDrag', 'verifyControlEffect'], ['other', 'classifyUnknownInput'],
]);

const positive = n => Number.isSafeInteger(n) && n > 0;
function autoStep(s, i) {
  check(s?.step === i + 1 && typeof s.action?.type === 'string' && typeof s.ok === 'boolean' &&
    !stops.has(s.stopReason));
  const a = s.action, e = s.evidence || {};
  const intent = autoIntents.get(a.type) || 'other';
  const framework = outcomes.includes(s.status) ? s.status : 'unknown';
  const risky = [a.type, a.target, a.controlId, a.fromControlId, a.toControlId].some(t =>
    typeof t === 'string' && sensitive.test(t.normalize('NFKC'))) ||
    ['diamond', 'speedUpCoupon'].some(k => Number.isFinite(e.resourceDelta?.[k]) && e.resourceDelta[k] < 0);
  const effect = positive(e.progressDelta?.completedDayDelta) ? 'day' :
    positive(e.progressDelta?.ordersDelta) ? 'orders' :
      positive(e.boardRevisionDelta) ? 'board' :
        e.screenChanged === true || e.windowChanged === true ? 'ui' : 'unproven';
  let result = 'unknown';
  if (risky || framework === 'blocked') result = 'blocked';
  else if (!s.ok || framework === 'failed') result = 'failed';
  else if (intent === 'wait') result = 'skipped';
  else if (framework === 'partial') result = 'partial';
  else if (framework === 'confirmed' && intent === 'orderProgress' &&
      (effect === 'orders' || effect === 'day')) result = 'confirmed';
  return { intent, framework, effect, result };
}

const stops = new Map([
  ['PLANNER_BLOCKED', 'plannerBlocked'], ['CLEAR_OBSTRUCTION_STUCK', 'obstruction'],
  ['AUTONOMOUS_PROGRESS_CYCLE', 'cycle'], ['AUTONOMOUS_NO_PROGRESS', 'noProgress'],
]);

function fromAutonomous(report) {
  check(report.trace.length <= 2000 && report.trace.length === report.stepsExecuted &&
    typeof report.goalReached === 'boolean' && typeof report.ok === 'boolean');
  // play-cli includes a planner stop in stepsExecuted. Its proposed action
  // was never sent. Only accept a matching, evidence-free terminal record.
  const last = report.trace.at(-1);
  const termination = stops.get(last?.stopReason);
  if (termination) {
    check(report.ok === false && report.goalReached === false &&
      report.stopReason === last.stopReason && last.status === 'blocked' &&
      last.step === report.stepsExecuted && !['ok', 'evidence', 'durationMs'].some(k => Object.hasOwn(last,k)));
  }
  const steps = (termination ? report.trace.slice(0,-1) : report.trace).map(autoStep);
  const target = report.goal?.targetDay;
  const verified = report.goal?.type === 'reach_day' && positive(target) &&
    Number.isSafeInteger(report.completedDay) && report.completedDay >= target &&
    report.finalProgress?.completedDay === report.completedDay;
  const verdict = !report.ok || !report.goalReached ? 'FAIL' : verified && steps.length ? 'PASS' : 'INCONCLUSIVE';
  return { ...evidence('lab', verdict, steps), mode: 'autonomous', ...(termination ? {termination} : {}) };
}

// A streaming diagnostic, not an actuator. Retain only the current run.
// Unknown resource deltas are not proof that an action is free.
export function createPaceMonitor() {
  let run;
  return s => {
    const e = s?.evidence, action = s?.action;
    const waiting = action?.type === 'wait' && s.status === 'confirmed';
    const tapping = action?.type === 'tapCell' && s.status === 'partial' &&
      Number.isSafeInteger(action.cellIndex) && action.cellIndex >= 0;
    const unchanged = positive(s?.step) && s.ok === true && (waiting || tapping) &&
      Number.isSafeInteger(s.durationMs) && s.durationMs >= 0 && s.durationMs <= 60000 &&
      Number.isSafeInteger(e?.boardRevisionBefore) && e.boardRevisionBefore >= 0 &&
      e.boardRevisionBefore === e.boardRevisionAfter && e.boardRevisionDelta === 0 &&
      e.screenChanged === false && e.windowChanged === false &&
      e.progressDelta?.completedDayDelta === 0 && e.progressDelta.ordersDelta === 0 &&
      Object.values(e.progressDelta).every(d => d === 0) &&
      (e.resourceDelta === null || (record(e.resourceDelta) && Object.values(e.resourceDelta).every(d => d === 0))) &&
      autoStep(s, s.step-1).result === (waiting ? 'skipped' : 'partial');
    if (!unchanged) { run = undefined; return null; }
    const cell = tapping ? action.cellIndex : null;
    if (!run || run.last+1 !== s.step || run.cell !== cell || run.revision !== e.boardRevisionBefore) {
      run = { revision:e.boardRevisionBefore, cell, first:s.step, count:0, ms:0 };
    }
    run.last = s.step;
    run.count++;
    run.ms += s.durationMs;
    if (!run.alert && (waiting ? run.count >= 3 && run.ms >= 30000 : run.count >= 12)) {
      run.alert = s.step;
      run.atMs = run.ms;
    }
    if (!run.alert) return null;
    return {check:waiting ? 'refreshObservation' : 'inspectCell', first:run.first,
      alert:run.alert, last:run.last, atMs:run.atMs, durationMs:run.ms};
  };
}

export function cadence(report) {
  check(Array.isArray(report?.trace) && !Array.isArray(report.steps));
  const {steps, verdict, termination} = fromAutonomous(report);
  const monitor = createPaceMonitor(), alerts = [];
  for (const item of report.trace.slice(0, steps.length)) {
    const state = monitor(item);
    if (!state) continue;
    if (state.alert === state.last) alerts.push(state);
    else alerts[alerts.length-1] = state;
  }
  return {verdict, ...(termination ? {termination} : {}), total:steps.length, alerts};
}

// Review explicit failures before requests for stronger instrumentation.
// Never replay an input or treat a wait as a skill, even if progress arrives while idle.
export function coach(report) {
  const sample = Array.isArray(report?.trace) ? fromAutonomous(report) : checkedTrace(report);
  check(sample.mode === 'autonomous');
  const { steps, verdict, metrics } = sample;
  const active = steps.filter(s => s.intent !== 'wait');
  const priorities = [];
  for (const [intent, retest] of checks) {
    const group = active.filter(s => s.intent === intent);
    const { blocked, failed, partial, unknown } = countResults(group);
    if (blocked + failed + partial + unknown) priorities.push({ intent, attempts: group.length,
      blocked, failed, partial, unknown, retest });
  }
  const issues = p => p.blocked + p.failed + p.partial;
  priorities.sort((a, b) => issues(b) - issues(a) || b.blocked - a.blocked || b.unknown - a.unknown);
  return { verdict, ...(sample.termination ? {termination:sample.termination} : {}),
    total: steps.length, waits: steps.length - active.length, active: active.length,
    framework: countResults(steps, 'framework'), outcomes: metrics,
    additionalBlocks: steps.filter(s => s.result === 'blocked' && s.framework !== 'blocked').length,
    effects: Object.fromEntries(['day','orders','board','ui','unproven'].map(k =>
      [k, active.filter(s => s.effect === k).length])),
    priorities };
}

export function fromPlay(report) {
  if (Array.isArray(report?.trace) && !Array.isArray(report.steps)) return fromAutonomous(report);
  check(report?.schemaVersion === 1 && Array.isArray(report.steps) && report.steps.length <= 2000 &&
    ['PASS', 'FAIL', 'INCONCLUSIVE'].includes(report.verdict));
  const steps = report.steps.map(labStep);
  const failed = report.verdict === 'FAIL' || report.ok === false || report.diagnostics?.errors?.length ||
    steps.some(s => s.result === 'failed' || s.result === 'blocked');
  return evidence('lab', failed ? 'FAIL' : report.ok === true && steps.length ? report.verdict : 'INCONCLUSIVE', steps);
}

export function fromRadar(report) {
  check(Array.isArray(report?.entries));
  const steps = [];
  for (const game of games) {
    const matches = report.entries.filter(e => e?.source === 'screen' && e.game?.id === game);
    check(matches.length <= 1);
    if (!matches.length) continue;
    const { error, events } = matches[0];
    const verified = !error && Array.isArray(events) && events.length > 0 && events.length <= 12 &&
      events.every(e => typeof e?.id === 'string' && /^screen-[a-f0-9]{24}$/.test(e.id) &&
        typeof e.title === 'string' && e.title.trim() && !sensitive.test(e.title.normalize('NFKC')));
    steps.push({ game, intent: 'observe', result: verified ? 'confirmed' : 'blocked' });
  }
  return evidence('radar', !steps.length ? 'INCONCLUSIVE' :
    steps.every(s => s.result === 'confirmed') ? 'PASS' : 'FAIL', steps);
}

// Rebuild the allowlist at the file boundary. Never trust a claimed total.
function checkedTrace(trace) {
  check(trace?.schema === schema && ['lab', 'radar'].includes(trace.source) &&
    ['PASS', 'FAIL', 'INCONCLUSIVE'].includes(trace.verdict) &&
    Array.isArray(trace.steps) && trace.steps.length <= 2000);
  const automatic = trace.source === 'lab' && trace.mode === 'autonomous';
  const steps = trace.steps.map(s => {
    if (automatic) {
      check((checks.has(s?.intent) || s?.intent === 'wait') && outcomes.includes(s.result) &&
        outcomes.includes(s.framework) && ['day','orders','board','ui','unproven'].includes(s.effect));
      if (s.result === 'confirmed') check(s.intent === 'orderProgress' &&
        s.framework === 'confirmed' && ['day','orders'].includes(s.effect));
      return { intent: s.intent, result: s.result, framework: s.framework, effect: s.effect };
    }
    check(intents.includes(s?.intent) && outcomes.includes(s.result));
    if (trace.source === 'lab') return { intent: s.intent, result: s.result };
    check(s.intent === 'observe' && games.includes(s.game) && ['confirmed', 'blocked'].includes(s.result));
    return { game: s.game, intent: 'observe', result: s.result };
  });
  if (trace.source === 'radar') check(new Set(steps.map(s => s.game)).size === steps.length);
  const clean = evidence(trace.source, trace.verdict, steps);
  if (Object.hasOwn(trace,'termination')) {
    check(automatic && trace.verdict === 'FAIL' && [...stops.values()].includes(trace.termination));
    clean.termination = trace.termination;
  }
  return automatic ? { ...clean, mode: 'autonomous' } : clean;
}

export function compare(before, after) {
  const a = checkedTrace(before), b = checkedTrace(after);
  check(a.source === b.source && a.mode === b.mode && a.steps.length === b.steps.length &&
    a.steps.some(s => !['other', 'wait'].includes(s.intent)));
  const changes = [];
  for (const [i, step] of a.steps.entries()) {
    const next = b.steps[i];
    check(step.intent === next.intent && step.game === next.game);
    if (step.result !== next.result) changes.push({ step: i + 1, intent: step.intent,
      ...(step.game ? { game: step.game } : {}), before: step.result, after: next.result });
  }
  const regressed = (a.verdict === 'PASS' && b.verdict !== 'PASS') ||
    (a.verdict !== 'FAIL' && b.verdict === 'FAIL') ||
    changes.some(c => c.before === 'confirmed' || c.after === 'failed' || c.after === 'blocked');
  return { source: a.source, regressed, before: a.verdict, after: b.verdict,
    confirmedDelta: b.metrics.confirmed - a.metrics.confirmed, changes };
}

// A cross-environment review queue, never a shared success rate or a list of commands.
export function review(lab, radar) {
  const a = checkedTrace(lab), b = checkedTrace(radar);
  check(a.source === 'lab' && b.source === 'radar');
  const gaps = new Set();
  const cloudReady = b.steps.length > 0 && b.verdict === 'PASS' && b.metrics.confirmed === b.steps.length;
  if (!cloudReady || !a.steps.some(s => s.intent === 'observe' && s.result === 'confirmed')) gaps.add('observe');
  for (const s of a.steps) if (!['other', 'wait'].includes(s.intent) && s.result !== 'confirmed') gaps.add(s.intent);
  return { cloudReady, labVerdict: a.verdict, cloudVerdict: b.verdict, review: [...gaps],
    unclassified: a.steps.filter(s => s.intent === 'other').length };
}

// A review queue is not an action list. Report only comparable semantic
// evidence, never a success rate shared between two different games.
export function triage(lab, queue) {
  const trace = checkedTrace(lab);
  const vocabulary = new Map([['uiSnapshot','observe'],['routeTo','routeTo'],
    ['mergeBestPair','mergeBestPair'],['tapGenerator','tapGenerator']]);
  const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 96;
  check(trace.source === 'lab' && queue?.schema === 'observer-review/v1' &&
    [queue.samples,queue.skipped,queue.repeated].every(count) &&
    Array.isArray(queue.entries) && queue.entries.length <= games.length * vocabulary.size);
  let total = queue.skipped + queue.repeated;
  const seen = new Set();
  const review = queue.entries.map(({game,retest,segments,blocked}) => {
    check(games.includes(game) && vocabulary.has(retest) && count(segments) && segments > 0 &&
      count(blocked) && blocked <= segments && (!blocked || retest === 'uiSnapshot'));
    const key = game + '/' + retest;
    check(!seen.has(key));
    seen.add(key);
    total += segments;
    const results = trace.steps.filter(step => step.intent === vocabulary.get(retest));
    const labEvidence = !results.length ? 'missing' :
      trace.verdict === 'PASS' && results.every(step=>step.result === 'confirmed') ? 'confirmed' : 'review';
    return {game,retest,segments,blocked,labEvidence};
  });
  check(total === queue.samples);
  return {source:'review',labVerdict:trace.verdict,review};
}

// A pilot receipt contributes at most one lab question per installed title.
// Ignore partial ledgers and stale rounds. Never use the proposed action or
// changed-screen count as proof of a merge, consent or progress.
function pilotSamples({pilot,focus,device,coverage}) {
  const utc=s=>typeof s==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) &&
    Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
  if (!record(pilot) || pilot.enabled!==true || pilot.mode!=='autonomous' || pilot.unavailable ||
      pilot.model!=='SmolLM2-135M-Instruct-Q8_0' || pilot.limit!==20 || !utc(pilot.updated) ||
      !Array.isArray(pilot.games) || device.unavailable || focus.unavailable) return [];
  const count=n=>Number.isSafeInteger(n) && n>=0 && n<1e8;
  const actions=['terms','google-login','story','merge','play'];
  const overlays=['consent','login','energy','purchase','verification','account','unsafe','age','settings','tracking','data'];
  const batch=[];
  for (const game of ['gossip','tasty','foodstars']) {
    const app=device.apps.find(x=>x.game===game);
    if (app?.playInstalled!==true || typeof app.version!=='string' || app.version.length>48 ||
        !/^\d+(?:\.\d+)*$/.test(app.version) || (Array.isArray(focus.unsupported) && focus.unsupported.includes(game))) continue;
    const rows=pilot.games.filter(r=>r?.game===game);
    if (rows.length!==1) continue;
    const {at,fact,decision,outcome,reason,rounds,used,submitted,confirmed,calls,ms}=rows[0];
    const prior=coverage.find(c=>c.game===game);
    if (!utc(at) || at>pilot.updated || (prior && at<=prior.at) ||
        ![rounds,used,submitted,confirmed,calls,ms].every(count) || !rounds || !calls ||
        used>pilot.limit || submitted>used+2 || confirmed>submitted ||
        ![...actions,'blocked','unknown','loading'].includes(fact) ||
        ![...actions,'observe','hold','wait'].includes(decision) ||
        !['pending','submitted','changed','unchanged','guard','review','waiting','held','budget','observed','mismatch'].includes(outcome) ||
        ![...overlays,'ambiguous','unknown','loading','same-screen','model','review','none','unstable'].includes(reason)) continue;
    // 'observe' and technical/foreground failures carry no fresh screen.
    // A waiting copy of an earlier submission is not another observation.
    if ((outcome==='waiting' && (fact!=='loading' || reason!=='loading')) ||
        (['submitted','changed','unchanged'].includes(outcome) && !submitted) ||
        (outcome==='changed' && !confirmed) ||
        (outcome==='held' && !['same-screen','unstable'].includes(reason))) continue;
    const noCue=fact==='unknown' && reason==='unknown' && decision==='hold';
    const overlay=(outcome==='guard' && !noCue) || outcome==='review' || ['terms','google-login','blocked'].includes(fact) ||
      overlays.includes(reason);
    // A new tutorial can replace the old hint immediately after the gesture.
    // Keep the postcondition as a lab question even if the next screen is unknown.
    // A change of colour or a counter never attests to the item level or cost.
    const visual=game==='tasty' && app.version==='70.0.0' && used===1 &&
      outcome==='changed' && confirmed>=1 && submitted>=1 && decision==='hold' &&
      rows[0].effect?.stage==='source-clear-target-changed' && validCellChecks(rows[0].effect.samples);
    const merge=!overlay && (fact==='merge' || visual);
    batch.push({game,at,fact,outcome,retest:merge?'mergeBestPair':'uiSnapshot',
      ...(merge && visual?{observedEffect:'sourceClearTargetChanged'}:{}),
      labCheck:overlay?'verifyOverlayBlocksInput':merge?'verifyConsumptionAndUpgrade':'verifyStableFrames',
      blocked:Number(overlay || outcome==='guard')});
  }
  return batch;
}

function focusCases(lab,sample) {
  const q={schema:'observer-review/v1',samples:sample.length,repeated:0,skipped:0,
    entries:sample.map(({game,retest,blocked})=>({game,retest,segments:1,blocked}))};
  const result=triage(lab,q);
  return {labVerdict:result.labVerdict,
    cases:sample.map((s,i)=>({...s,labPrimitiveEvidence:result.review[i].labEvidence,checkStatus:'pending'}))};
}

// The status-only observer exposes a last reading per title. Keep this
// separate from the full history queue. The local lab report can attest to
// an observation primitive, never the cloud prompt or dismissal of a dialog.
export function focusReview(lab,status) {
  const {focus,device,coverage}=status;
  check(JSON.stringify(focus?.selected)===JSON.stringify(selectedIds) &&
    Array.isArray(device?.apps) && Array.isArray(coverage));
  const links={
    'hint-event':['routeTo','verifyEventWindow'],
    'hint-merge':['mergeBestPair','verifyConsumptionAndUpgrade'],
    'hint-order':['uiSnapshot','verifyOrderReadOnly'],
    'hint-feature':['uiSnapshot','verifyStableFrames'],
    'hint-continue':['uiSnapshot','verifyStableFrames'],
    'hint-instruction':['uiSnapshot','verifyStableFrames'],
    'screen-guard':['uiSnapshot','verifyOverlayBlocksInput'],
    'cost-or-guard':['uiSnapshot','verifyOverlayBlocksInput'],
    'energy-hint':['uiSnapshot','verifyOverlayBlocksInput'],
    'unclassified':['uiSnapshot','verifyStableFrames'],
    'disagreement':['uiSnapshot','verifyStableFrames'],
    'loading':['uiSnapshot','verifyStableFrames'],
  };
  const sample=[];
  for (const game of selectedIds) {
    const apps=device.apps.filter(a=>a.game===game);
    const rows=coverage.filter(c=>c.game===game);
    check(apps.length===1 && rows.length<=1);
    const [row]=rows;
    if (!row || apps[0].playInstalled!==true || typeof apps[0].version!=='string' ||
        apps[0].version.length>48 || !/^\d+(?:\.\d+)*$/.test(apps[0].version)) continue;
    const {at,last,checks,withFrame,stable}=row;
    check(typeof at==='string' && new Date(at).toISOString()===at &&
      [stable,withFrame,checks].every(n=>Number.isSafeInteger(n) && n>=0 && n<=96) &&
      stable<=withFrame && withFrame<=checks);
    if (!withFrame || typeof last!=='string' || !Object.hasOwn(links,last)) continue;
    const [retest,labCheck]=links[last];
    const blocked=Number(!last.startsWith('hint-'));
    check(blocked || stable>0);
    sample.push({game,at,last,retest,labCheck,blocked});
  }
  const pilot=pilotSamples(status);
  return {schema:'focus-review/v1',source:'latest-per-game',...focusCases(lab,sample),
    ...(pilot.length?{pilotCases:focusCases(lab,pilot).cases}:{}),executed:0,modelCalls:0};
}

// This manual checklist deliberately has no play-evidence schema, verdict or steps.
const deviceGames = catalog.map(game => game.id);
const nextChecks = new Map([
  ['untested', 'checkLauncher'], ['unavailable', 'checkLauncher'],
  ['loading', 'recheckLoading'], ['resources', 'downloadResources'],
  ['consent', 'manualConsent'], ['login', 'manualSignIn'],
  ['intro', 'checkTutorial'], ['tutorial', 'manualTutorial'], ['home', 'locateEvents'], ['events', 'verifyEvents'],
]);

export function fromDevice(input) {
  check(record(input) && typeof input.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.day));
  const { day, apps } = input;
  const date = new Date(day);
  check(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day);
  check(Array.isArray(apps) && apps.length <= deviceGames.length);
  const observed = new Map();
  for (const row of apps) {
    check(record(row));
    const { game, version, installer, stage } = row;
    check(deviceGames.includes(game) && !observed.has(game) && nextChecks.has(stage));
    check(version === null || (typeof version === 'string' && version.length <= 48 && /^\d+(?:\.\d+)*$/.test(version)));
    check(installer === null || installer === 'com.android.vending');
    const playInstalled = version !== null && installer !== null;
    check(playInstalled || stage === 'untested' || stage === 'unavailable');
    observed.set(game, { version, stage, playInstalled });
  }
  const rows = deviceGames.map(game => {
    const { version, stage, playInstalled } = observed.get(game) ??
      { version: null, stage: 'untested', playInstalled: false };
    const nextCheck = !games.includes(game) ? 'publicOnly' :
      playInstalled ? nextChecks.get(stage) : 'checkInstall';
    return { game, version, stage, playInstalled, nextCheck };
  });
  return { source: 'manualDevice', day, verifiedInstalls: rows.filter(r => r.playInstalled).length, apps: rows };
}

function readTrace(path) {
  const file = statSync(path);
  check(file.isFile() && file.size <= 8 * 1024 * 1024);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readRadar(day = clock().day) {
  check(/^\d{4}-\d{2}-\d{2}$/.test(day));
  const db = new DatabaseSync(join(process.env.RADAR_DATA || './data', 'radar.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare("SELECT game,error,payload FROM observations WHERE source='screen' AND day=? AND market=?")
      .all(day, process.env.RADAR_COUNTRY || 'US');
    return fromRadar({ entries: rows.map(row => ({ source: 'screen', game: { id: row.game },
      error: row.error, events: JSON.parse(row.payload) })) });
  } finally {
    db.close();
  }
}

// Keep raw phone status out of files. Read one bounded pipe and project
// only aggregates, never media, timestamps, model output or board positions.
function pipedStatus(){
  // Reading process.stdin itself switches pipes to non-blocking mode in Node.
  // Check the descriptor directly so slow SSH output cannot raise EAGAIN.
  check(!isatty(0));
  const bytes=Buffer.alloc(2*1024*1024);
  try {
    let n=0;
    while(n<bytes.length){
      const used=readSync(0,bytes,n,bytes.length-n);
      if(!used)break;
      n+=used;
    }
    check(n>0 && n<bytes.length);
    return JSON.parse(bytes.toString('utf8',0,n));
  } finally {bytes.fill(0);}
}

export function visionReview(lab,status){
  const result=scoreVision(status);
  const retest=result.completed.samples?'mergeBestPair':'uiSnapshot';
  const queue={schema:'observer-review/v1',samples:1,repeated:0,skipped:0,
    entries:[{game:'tasty',retest,segments:1,blocked:0}]};
  const checkLab=triage(lab,queue);
  return {...result,lab:{intent:retest,evidence:checkLab.review[0].labEvidence,
    verdict:checkLab.labVerdict,scope:'separate-environment'}};
}

// Bounded, read-only comparison. Retention is by event, not by session.
// Never compute a conversion rate by joining unlinked historical events.
export function feedbackReview(lab,status) {
  check(record(status) && status.pilot?.enabled===true && status.pilot.mode==='autonomous' &&
    status.pilot.limit===20 && !status.pilot.unavailable && !status.device?.unavailable &&
    JSON.stringify(status.focus?.selected)===JSON.stringify(selectedIds) &&
    Array.isArray(status.device?.apps) && Array.isArray(status.pilot.games) &&
    Array.isArray(status.experience) && status.experience.length<=96);
  const game='tasty';
  const installed=status.device.apps.filter(a=>a?.game===game);
  check(installed.length===1 && installed[0].playInstalled===true &&
    installed[0].version==='70.0.0' && status.pilot.games.filter(a=>a?.game===game).length===1 &&
    !status.focus.unavailable && !status.focus.unsupported?.includes(game));
  const retained=deviceRows([...status.experience,...deviceEvidence(status)]).filter(e=>e.game===game);
  const count=(...names)=>retained.filter(e=>names.includes(e.kind)).length;
  const events={boards:count('scene-board'),measurements:count('board-measured'),
    gestures:count('motion-left','motion-right'),held:count('study-held'),proposals:count('proposal-merge'),
    expired:count('preflight-miss'),sent:count('sent-merge'),cells:count('post-cells')};
  const s=timeline(status)?.latest;
  const p=s?.preflight;
  const latest=!s?'no-linked-scene':s.effect?.stage==='source-clear-target-changed'?'cells-changed':
    s.effect?'effect-unconfirmed':s.submittedAt?'sent':s.reservedAt?'reserved':
    p?'frame-mismatch':s.model?.decision==='merge'?'proposed':s.model?'declined':
    s.batch?.stage==='ready'?'batch-ready':s.batch?'batch-held':s.hand?'hand-study':
    s.board?'board-study':'scene';
  const retest=s?.model?.decision==='merge'?'mergeBestPair':'uiSnapshot';
  const labCheck=triage(lab,{schema:'observer-review/v1',samples:1,repeated:0,skipped:0,
    entries:[{game,retest,segments:1,blocked:0}]});
  return {schema:'tutorial-feedback/v1',game,events,latest,
    ...(p?{preflight:{reads:p.reads,fixed:p.fixed,...(p.outside===undefined?{}:
      {itemFrames:p.pair,pointerFrames:p.pointer,counterFrames:p.counter,otherFrames:p.outside})}}:{}),
    lab:{scope:'separate-environment',intent:retest,evidence:labCheck.review[0].labEvidence,verdict:labCheck.labVerdict}};
}

export function skyReview(status, lab = null) {
  check(record(status) && record(status.sky) && status.sky.engine === 'sky-engine/v1');
  const tel = status.sky.telemetry || {};
  const ev = tel.playEvidence || { schema, source: 'cloud-sky', verdict: 'INCONCLUSIVE', steps: [], metrics: countResults([]) };
  const gamesOut = {};
  for (const [id, g] of Object.entries(status.sky.games || {})) {
    gamesOut[id] = {
      stage: g.stage,
      mergesConfirmed: g.mergesConfirmed,
      actionsSent: g.actionsSent,
      actionsConfirmed: g.actionsConfirmed,
      compiledSkills: g.compiledSkills,
      hasGrid: g.hasGrid,
      events: g.events || [],
      milestones: g.milestones || [],
      lastBlocker: g.lastBlocker || null,
    };
  }
  const out = {
    schema: 'sky-play-bridge/v1',
    engine: status.sky.engine,
    playEvidence: ev,
    performance: tel.totals || null,
    latestRun: tel.latestRun || null,
    games: gamesOut,
    hasRealScreenshots: Boolean(status.skyShots?.inline || tel.latestMilestoneShotPair),
  };
  if (lab) {
    out.labReview = review(lab, ev);
  }
  return out;
}

function main([op, ...args]) {
  if (op === 'sky' && (args.length === 1 || args.length === 2)) {
    const status = args[0] === '-' ? pipedStatus() : readTrace(args[0]);
    const lab = args[1] ? readTrace(args[1]) : null;
    return skyReview(status, lab);
  }
  if (op === 'feedback' && args.length === 2 && args[1] === '-') return feedbackReview(readTrace(args[0]),pipedStatus());
  if (op === 'vision' && args.length === 2 && args[1] === '-') return visionReview(readTrace(args[0]),pipedStatus());
  if (op === 'focus' && args.length === 2) return focusReview(...args.map(readTrace));
  if (op === 'triage' && args.length === 2) return triage(...args.map(readTrace));
  if (op === 'device' && args.length === 1) return fromDevice(readTrace(args[0]));
  if (op === 'coach' && args.length === 1) return coach(readTrace(args[0]));
  if (op === 'cadence' && args.length === 1) return cadence(readTrace(args[0]));
  if (op === 'lab' && args.length === 1) return fromPlay(readTrace(args[0]));
  if (op === 'radar' && args.length <= 1) return readRadar(...args);
  if (op === 'compare' && args.length === 2) return compare(...args.map(readTrace));
  if (op === 'review' && args.length === 2) return review(...args.map(readTrace));
  throw Error();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const output = main(process.argv.slice(2));
    console.log(JSON.stringify(output, null, 2));
    if (output.regressed) process.exitCode = 1;
  } catch {
    console.error('无法读取或匹配样本。请核对来源、日期、步骤顺序及 docs/play.md 中的用法。');
    process.exitCode = 2;
  }
}
