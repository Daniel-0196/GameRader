import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromPlay, fromRadar, compare, review, coach, fromDevice, cadence, createPaceMonitor } from '../play.mjs';
import { games, History } from '../history.mjs';
import { focusReview } from '../play.mjs';
import { selectedIds } from '../phone-catalog.mjs';

const privateText = 'DO_NOT_EXPORT';
const lab = steps => ({ schemaVersion: 1, verdict: 'PASS', ok: true, steps,
  provenance: { gid: 888888, repo: privateText }, diagnostics: { errors: [] } });
const observed = { ok: true, ui: { ok: true, controls: [privateText] } };
const confirmed = { ok: true, status: 'confirmed', note: privateText, afterImage: privateText };
const merging = { ...confirmed, requested: 2, executed: 2, confirmed: 2,
  merges: [{ confirmed: true }, { confirmed: true }] };
const event = { id: 'screen-' + 'a'.repeat(24), title: privateText, detail: privateText };
const screen = { game: games[0], source: 'screen', events: [event] };

test('focus review links only verified foreground cues and keeps specific lab checks pending',()=>{
  const trace=fromPlay(lab([observed]));
  const at='2026-12-15T03:38:00.000Z';
  const apps=selectedIds.map(game=>({game,playInstalled:game!=='travel',version:game==='travel'?null:'1.2'}));
  const status={device:{apps},focus:{selected:selectedIds},coverage:selectedIds.map((game,i)=>({
    game,at,checks:3,withFrame:1,stable:i===1?1:0,
    last:['screen-guard','hint-merge','hint-event','foreground'][i],text:privateText
  }))};
  const report=focusReview(trace,status);
  assert.deepEqual(report.cases.map(r=>[r.game,r.retest,r.labPrimitiveEvidence,r.checkStatus]),[
    ['gossip','uiSnapshot','confirmed','pending'],['tasty','mergeBestPair','missing','pending']]);
  assert.equal(report.cases[0].labCheck,'verifyOverlayBlocksInput');
  assert.equal(report.executed,0);
  assert.ok(!JSON.stringify(report).includes(privateText));
  status.coverage[1].stable=0;
  assert.throws(()=>focusReview(trace,status));
});

test('v1 steps without action types require effects for each primitive', () => {
  const out = fromPlay(lab([observed,
    { ...confirmed, label: '安全清理弹窗', popupRecovered: true, dismissedPopups: [{ name: privateText }] },
    { ...confirmed, route: { target: privateText, hops: [{ landedWindow: privateText }] } },
    merging,
    { ...confirmed, generator: { spawnedCount: 2 }, requested: 2, executed: 2, confirmed: 2 },
    { ...confirmed, order: { submitted: true, afterReadable: true, orderStillPresent: false } },
  ]));
  assert.deepEqual(out.steps.map(s => s.intent), ['observe', 'dismissPopups', 'routeTo',
    'mergeBestPair', 'tapGenerator', 'submitReadyOrder']);
  assert.equal(out.metrics.confirmed, 6);
  assert.equal(out.verdict, 'PASS');
  assert.doesNotMatch(JSON.stringify(out), /DO_NOT_EXPORT|888888|context|image/);
});

test('partial, empty and unverified runs cannot inflate success counts', () => {
  const out = fromPlay(lab([
    { ...merging, status: 'partial' },
    { ...merging, merges: [{ confirmed: false }, { confirmed: true }] },
    { ...merging, requested: 3 },
    { ...confirmed, generator: { spawnedCount: 1 }, requested: 2, executed: 2, confirmed: 1 },
    { ...confirmed, route: { target: 'goal', hops: [{ landedScreen: 'other' }] } },
    { ...confirmed, order: { submitted: true, afterReadable: false, orderStillPresent: false } },
    { label: 'submitReadyOrder', ok: true, status: 'none' },
    { ...confirmed, label: 'mergeBestPair(2/2次)' },
    { ...confirmed, label: '安全清理弹窗', popupRecovered: false },
    { ...confirmed, action: { type: 'click', x: 10, y: 1 }, inputDelivered: true },
  ]));
  assert.deepEqual(out.metrics, { confirmed: 0, failed: 0, unknown: 6, partial: 3, skipped: 1, blocked: 0 });
});

test('sensitive targets and raw input stay blocked or unknown, even under PASS', () => {
  const out = fromPlay(lab([
    { ...confirmed, route: { target: '购买', hops: [{ landedWindow: '购买' }] } },
    { ...observed, ui: { ok: true, window: 'LoGinForm' } },
    { ...confirmed, label: 'tapGenerator', status: 'blocked' },
    { ...observed, action: { type: 'uiSnapshot', expression: privateText } },
    { ...merging, action: { type: 'click' } },
    { ok: false, label: 'routeTo(missing)', selfHealHint: privateText },
  ]));
  assert.equal(out.verdict, 'FAIL');
  assert.deepEqual(out.steps.map(s => s.result), ['blocked', 'blocked', 'blocked', 'unknown', 'unknown', 'failed']);
  assert.doesNotMatch(JSON.stringify(out), /购买|LoGinForm|DO_NOT_EXPORT|missing/);
  assert.equal(fromPlay({ ...lab([observed]), diagnostics: { errors: [privateText] } }).verdict, 'FAIL');
  assert.throws(() => fromPlay({ ...lab([]), schemaVersion: 999 }));
});

test('store data, unapproved games, pause or invalid recognition never prove play', () => {
  const none = fromRadar({ entries: [{ ...screen, source: 'store' }, { ...screen, game: games[4] }] });
  assert.equal(none.verdict, 'INCONCLUSIVE');
  assert.deepEqual(none.steps, []);
  const out = fromRadar({ entries: [
    { ...screen, game: games[2], error: privateText }, screen,
    { ...screen, game: games[1], events: [{ ...event, id: 'bad' }] },
  ] });
  assert.equal(out.metrics.confirmed, 1);
  assert.equal(out.metrics.blocked, 2);
  assert.equal(out.verdict, 'FAIL');
  assert.ok(out.steps.every(s => s.intent === 'observe'));
  assert.doesNotMatch(JSON.stringify(out), /DO_NOT_EXPORT|screen-/);
  assert.throws(() => fromRadar({ entries: [screen, screen] }));
});

test('same ordered intents only, regressions by position cannot cancel each other', () => {
  const bad = { ...merging, status: 'failed', ok: false };
  const a = fromPlay(lab([merging, bad]));
  const b = fromPlay(lab([bad, merging]));
  a.metrics.confirmed = 99;
  const delta = compare(a,b);
  assert.equal(delta.regressed, true);
  assert.equal(delta.confirmedDelta, 0);
  assert.deepEqual(delta.changes.map(c => c.step), [1, 2]);
  assert.equal(compare(a, fromPlay(lab([merging, merging]))).regressed, false);
  assert.throws(() => compare(a, fromPlay(lab([observed, merging]))));
  const cloud = fromRadar({ entries: [screen] });
  assert.throws(() => compare(cloud, fromPlay(lab([observed]))));
  assert.throws(() => compare(cloud, fromRadar({ entries: [{ ...screen, game: games[1] }] })));
  assert.throws(() => compare({ ...a, steps: [{ intent: privateText }] }, b));
});

test('review keeps lab failures distinct from cloud observation gaps', () => {
  const a = fromPlay(lab([observed, { ...merging, status: 'partial' }]));
  const result = review(a, fromRadar({ entries: [] }));
  assert.equal(result.cloudReady, false);
  assert.deepEqual(result.review, ['observe','mergeBestPair']);
  const complete = review(a, fromRadar({ entries: [screen] }));
  assert.equal(complete.cloudReady, true);
  assert.deepEqual(complete.review, ['mergeBestPair']);
});

test('read-only CLI round-trips the database and acceptance JSON, no credentials or raw paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-play-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (...args) => spawnSync(process.execPath, ['--no-warnings',
    fileURLToPath(new URL('../play.mjs', import.meta.url)), ...args],
    { encoding: 'utf8', env: { RADAR_DATA: dir } });
  const date = '2026-12-14';
  assert.equal(cli('radar',date).status, 2);
  const db = new History(join(dir, 'radar.sqlite'));
  db.record(games[0], 'screen', new Date(date+'T03:00:00Z'), [event]);
  const expected = fromRadar(db.report(date));
  db.close();
  const cloud = cli('radar',date);
  assert.equal(cloud.status, 0);
  assert.deepEqual(JSON.parse(cloud.stdout), expected);
  const before = join(dir, 'a.json'), after = join(dir, 'b.json');
  writeFileSync(before, JSON.stringify(lab([observed])));
  const raw = cli('lab',before);
  assert.equal(raw.status,0);
  assert.doesNotMatch(raw.stdout,/DO_NOT_EXPORT/);
  writeFileSync(before, raw.stdout);
  writeFileSync(after, JSON.stringify(fromPlay(lab([{ ...observed, ok: false }]))));
  assert.equal(cli('compare',before,after).status, 1);
  writeFileSync(after, cloud.stdout);
  assert.equal(cli('compare',before,after).status, 2);
  assert.equal(cli('review',before,after).status, 0);
  writeFileSync(after, privateText);
  const fail = cli('lab',after);
  assert.equal(fail.status, 2);
  assert.ok(!fail.stderr.includes(dir) && !fail.stderr.includes(privateText));
});

function automatic(inputs) {
  return { ok: true, goalReached: true, goal: { type: 'reach_day', targetDay: 2 }, completedDay: 2,
    finalProgress: { completedDay: 2, roleId: privateText }, stepsExecuted: inputs.length,
    trace: inputs.map(([type, status, evidence], i) => ({ step: i + 1, ok: true,
      action: { type, controlId: privateText, cellIndex: 87654 }, reason: privateText, status, evidence })),
    recentSteps: [privateText] };
}

test('autonomous status, actual progress, resource deltas and idle effects stay distinct', () => {
  const board = { boardRevisionDelta: 2, resourceDelta: { energy: -1 } };
  const day = { progressDelta: { ordersDelta: -2, completedDayDelta: 1 } };
  const raw = automatic([
    ['wait','confirmed',day], ['tapCell','confirmed',board], ['dragCell','confirmed',board],
    ['submitOrder','confirmed',day], ['submitOrder','confirmed',board],
    ['advanceGuideOnce','confirmed',{ progressDelta: { ordersDelta: 1 } }],
    ['closeTopWindow','partial'], ['resolveTopOverlay','blocked'], ['tapCell','partial'],
    ['takeFromChannel','confirmed',{ resourceDelta: { diamond: -1 } }],
    [privateText,'confirmed'],
  ]);
  const trace = fromPlay(raw);
  const feedback = coach(raw);
  assert.deepEqual(feedback, coach(trace));
  assert.equal(feedback.verdict, 'PASS');
  assert.equal(feedback.framework.confirmed, 8);
  assert.equal(feedback.framework.blocked, 1);
  assert.equal(feedback.outcomes.blocked, 2);
  assert.equal(feedback.additionalBlocks, 1);
  assert.equal(feedback.outcomes.confirmed, 1);
  assert.equal(feedback.waits, 1);
  assert.equal(feedback.effects.day, 1);
  assert.equal(feedback.active, 10);
  assert.equal(feedback.priorities[0].retest, 'verifyOverlayCleared');
  assert.equal(feedback.priorities.find(p => p.intent === 'cellTap').partial, 1);
  assert.ok(!feedback.priorities.some(p => p.intent === 'wait'));
  assert.doesNotMatch(JSON.stringify([trace, feedback]), /DO_NOT_EXPORT|87654|tapGenerator|mergeBestPair/);
  assert.deepEqual(compare(trace,trace).changes, []);
  assert.ok(!review(trace, fromRadar({ entries: [] })).review.includes('wait'));
});

test('a planner stop is not an attempt, including a proposed input at the end', () => {
  for (const [reason,termination] of [['PLANNER_BLOCKED','plannerBlocked'],
    ['CLEAR_OBSTRUCTION_STUCK','obstruction'], ['AUTONOMOUS_PROGRESS_CYCLE','cycle'],
    ['AUTONOMOUS_NO_PROGRESS','noProgress']]) {
    const raw = automatic([['wait','confirmed']]);
    Object.assign(raw, {ok:false, goalReached:false, stepsExecuted:2, stopReason:reason});
    const last = {step:2, status:'blocked', reason:privateText, stopReason:reason};
    if (termination === 'cycle') last.action = {type:'tapCell',cellIndex:87654};
    raw.trace.push(last);
    const clean = fromPlay(raw);
    assert.deepEqual(coach(raw),coach(clean));
    assert.equal(coach(clean).termination,termination);
    assert.deepEqual(cadence(raw),{verdict:'FAIL',termination,total:1,alerts:[]});
    assert.doesNotMatch(JSON.stringify(clean),/DO_NOT_EXPORT|87654|tapCell/);
    for (const patch of [{status:'confirmed'},{ok:false},{step:1},{durationMs:1},
        {evidence:null},{stopReason:privateText}]) {
      assert.throws(()=>fromPlay({...raw,trace:[raw.trace[0],{...last,...patch}]}));
    }
    for (const patch of [{goalReached:true},{ok:true},{stopReason:'MISMATCH'}])
      assert.throws(()=>coach({...raw,...patch}));
    assert.throws(()=>coach({...clean,verdict:'PASS'}));
    assert.throws(()=>coach({...clean,termination:privateText}));
    assert.throws(()=>coach({...raw,trace:[{...last,step:1},{...raw.trace[0],step:2}]}));
  }
});

const quiet = {boardRevisionBefore:4,boardRevisionAfter:4,boardRevisionDelta:0,
  screenChanged:false,windowChanged:false,resourceDelta:null,progressDelta:{ordersDelta:0,completedDayDelta:0}};
function stationary(n,wait=false) {
  const raw=automatic(Array(n).fill(wait ? ['wait','confirmed',quiet] : ['tapCell','partial',quiet]));
  for (const item of raw.trace) item.durationMs=wait?2000:250;
  return raw;
}

test('pace monitor observes only the prefix, rechecks once and omits cell data',()=>{
  for (const [wait,trigger,count,check,ms] of [
    [true,15,36,'refreshObservation',2000],[false,12,35,'inspectCell',250]]) {
    const report=stationary(count,wait), monitor=createPaceMonitor();
    for (const item of report.trace) {
      const current=monitor(item);
      if (item.step < trigger) assert.equal(current,null);
      else assert.deepEqual(current,{check,first:1,alert:trigger,last:item.step,
        atMs:trigger*ms,durationMs:item.step*ms});
    }
    assert.deepEqual(cadence(report).alerts,[{check,first:1,alert:trigger,last:count,
      atMs:trigger*ms,durationMs:count*ms}]);
    assert.doesNotMatch(JSON.stringify(cadence(report)),/DO_NOT_EXPORT|87654/);
    assert.throws(()=>cadence(fromPlay(report)));
  }
});

test('any evidence change, risk, gap or missing baseline splits an unchanged run',()=>{
  for (const delta of [{boardRevisionAfter:5},{boardRevisionDelta:1},{screenChanged:true},
    {windowChanged:true},{boardRevisionBefore:5,boardRevisionAfter:5},{progressDelta:{}},
    {progressDelta:{ordersDelta:1,completedDayDelta:0}},{resourceDelta:{energy:-1}},
    {resourceDelta:undefined},{resourceDelta:{diamond:-1}}]) {
    const raw=stationary(22);
    raw.trace[10].evidence={...quiet,...delta};
    assert.deepEqual(cadence(raw).alerts,[]);
  }
  for (const change of [{action:{type:'tapCell',cellIndex:1}},{action:{type:'tapCell'}},
    {action:{type:'tapCell',cellIndex:87654,target:'login'}},{ok:false},{durationMs:-1},
    {status:'blocked'},{status:'confirmed'},{evidence:null}]) {
    const raw=stationary(22);
    Object.assign(raw.trace[10],change);
    assert.deepEqual(cadence(raw).alerts,[]);
  }
  const monitor=createPaceMonitor();
  for (const item of stationary(22).trace.filter(t=>t.step!==11)) assert.equal(monitor(item),null);
  const long=stationary(2,true);
  long.trace[0].durationMs=35000;
  assert.deepEqual(cadence(long).alerts,[]);
});

test('incomplete traces, unsupported goals and invented successes cannot be promoted', () => {
  const raw = automatic([['dragCell', 'confirmed', { boardRevisionDelta: 1 }]]);
  assert.throws(() => coach({ ...raw, stepsExecuted: 3 }));
  assert.throws(() => coach({ ...raw, trace: [{ ...raw.trace[0], step: 4 }] }));
  assert.equal(coach({ ...raw, goalReached: false }).verdict, 'FAIL');
  assert.equal(coach({ ...raw, completedDay: 0 }).verdict, 'INCONCLUSIVE');
  assert.equal(coach({ ...raw, goal: {} }).verdict, 'INCONCLUSIVE');
  const trace = fromPlay(raw);
  trace.steps[0].result = 'confirmed';
  assert.throws(() => coach(trace));
  const idle = fromPlay(automatic([['wait','confirmed']]));
  assert.throws(() => compare(idle,idle));
});

const installed = { game: 'yumtopia', version: '1.2.3', installer: 'com.android.vending', stage: 'tutorial' };
const device = apps => ({ day: '2024-02-29', apps });

test('device checklists cover the catalog, redact extras and never become confirmed gameplay', () => {
  const summary = fromDevice({ ...device([
    { ...installed, game: 'monopoly', stage: 'events' },
    { ...installed, account: privateText, screenshot: privateText, steps: [privateText] },
    { ...installed, game: 'seaside', installer: null, stage: 'unavailable' },
  ]), deviceId: privateText, verdict: 'PASS' });
  assert.equal(summary.source, 'manualDevice');
  assert.equal(summary.verifiedInstalls, 2);
  assert.deepEqual(summary.apps.map(a => a.game), games.map(g => g.id));
  assert.deepEqual(summary.apps.map(a => a.nextCheck),
    ['manualTutorial', 'checkInstall', 'checkInstall', 'publicOnly', 'publicOnly']);
  assert.deepEqual(summary.apps[1], { game: 'flambe', version: null, stage: 'untested',
    playInstalled: false, nextCheck: 'checkInstall' });
  assert.equal(summary.apps[2].playInstalled, false);
  assert.doesNotMatch(JSON.stringify(summary), /DO_NOT_EXPORT|com.android.vending|steps|verdict|confirmed/);
  assert.throws(() => compare(summary,summary));
  assert.throws(() => review(summary,fromRadar({ entries: [screen] })));
});

test('manual stage guidance requires verified Play metadata except for unavailable and untested', () => {
  const checks = { loading: 'recheckLoading', resources: 'downloadResources', consent: 'manualConsent', login: 'manualSignIn',
    intro: 'checkTutorial', tutorial: 'manualTutorial', home: 'locateEvents', events: 'verifyEvents' };
  for (const [stage, next] of Object.entries(checks)) {
    const row = { ...installed, stage };
    assert.equal(fromDevice(device([row])).apps[0].nextCheck, next);
    for (const bad of [{ version: null }, { installer: null }]) {
      assert.throws(() => fromDevice(device([{ ...row, ...bad }])));
    }
    assert.equal(fromDevice(device([{ ...row, game: 'royal' }])).apps[3].nextCheck, 'publicOnly');
  }
  for (const stage of ['untested','unavailable']) {
    const row = { ...installed, stage };
    assert.equal(fromDevice(device([row])).apps[0].nextCheck, 'checkLauncher');
    assert.equal(fromDevice(device([{ ...row, version: null, installer: null }])).apps[0].nextCheck, 'checkInstall');
  }
  assert.equal(fromDevice(device([])).verifiedInstalls, 0);
});

test('manual inputs reject duplicate or unknown games, impossible dates and malformed metadata', () => {
  for (const day of ['2025-02-29','2026-04-31','2026-1-01','2026-00-00','2026-01-01T00:00Z',null]) {
    assert.throws(() => fromDevice({ day, apps: [] }));
  }
  for (const apps of [null, {}, [null], [installed, installed]]) assert.throws(() => fromDevice(device(apps)));
  for (const invalid of [{ game: 'unknown' }, { stage: 'done' }, { stage: 'constructor' },
    { installer: 'other' }, { installer: undefined, stage: 'untested' },
    ...['1..2','1.','1a','-1','1.2.3 beta','','2\n','1'.repeat(49),2,undefined].map(version => ({ version }))]) {
    assert.throws(() => fromDevice(device([{ ...installed, ...invalid }])));
  }
});

test('device CLI is offline and returns only a manual summary or a redacted error', t => {
  const dir = mkdtempSync(join(tmpdir(), 'radar-device-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'observations.json');
  const cli = () => spawnSync(process.execPath, ['--no-warnings',
    fileURLToPath(new URL('../play.mjs', import.meta.url)), 'device', path],
    { encoding: 'utf8', env: { RADAR_DATA: dir } });
  writeFileSync(path, JSON.stringify(device([{ ...installed, extra: privateText }])));
  const ok = cli();
  assert.equal(ok.status, 0);
  assert.deepEqual(JSON.parse(ok.stdout), fromDevice(device([installed])));
  writeFileSync(path, JSON.stringify(device([{ ...installed, installer: privateText }])));
  const bad = cli();
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.ok(!bad.stderr.includes(privateText) && !bad.stderr.includes(path));
});

// Synthetic public status rows. No device, ledger files, model or network.
function pilotLabStatus() {
  const before='2026-01-02T00:00:00.000Z',at='2026-01-02T00:02:00.000Z';
  const apps=selectedIds.map(game=>({game,version:'1.0',playInstalled:true}));
  const coverage=selectedIds.map(game=>({game,at:before,checks:1,withFrame:1,stable:0,last:'loading'}));
  const base={at,rounds:1,used:0,submitted:0,confirmed:0,calls:2,ms:18};
  const receipts=[
    {...base,game:'gossip',fact:'blocked',decision:'hold',outcome:'guard',reason:'purchase',
      cues:{both:['purchase'],one:[]}},
    {...base,game:'tasty',fact:'merge',decision:'hold',outcome:'changed',reason:'none',
      cues:{both:['merge'],one:[]},
      rounds:2,used:1,submitted:1,confirmed:1},
    {...base,game:'foodstars',fact:'story',decision:'story',outcome:'submitted',reason:'none',
      cues:{both:['continue'],one:[]},used:1,submitted:1},
  ];
  return {device:{apps},focus:{selected:selectedIds},coverage,pilot:{enabled:true,
    model:'SmolLM2-135M-Instruct-Q8_0',mode:'autonomous',updated:at,limit:20,games:receipts}};
}

test('newer pilot evidence creates independent pending lab questions, never gameplay proofs',()=>{
  const trace=fromPlay(lab([observed]));
  const status=pilotLabStatus();
  const legacy=focusReview(trace,{...status,pilot:null});
  Object.assign(status.pilot.games[1],{box:[76543,76543],proof:privateText,raw:privateText,screenshot:privateText});
  const {pilotCases,...rest}=focusReview(trace,status);
  assert.deepEqual(rest,legacy);
  assert.deepEqual(pilotCases.map(r=>[r.game,r.retest,r.labCheck,r.labPrimitiveEvidence,r.checkStatus]),[
    ['gossip','uiSnapshot','verifyOverlayBlocksInput','confirmed','pending'],
    ['tasty','mergeBestPair','verifyConsumptionAndUpgrade','missing','pending'],
    ['foodstars','uiSnapshot','verifyStableFrames','confirmed','pending']]);
  assert.equal(rest.executed,0);
  assert.equal(rest.modelCalls,0);
  assert.doesNotMatch(JSON.stringify(pilotCases),/DO_NOT_EXPORT|76543|proof|box|screenshot|decision|\"confirmed\":/);
  const verified=focusReview(fromPlay(lab([merging])),status).pilotCases[1];
  assert.equal(verified.labPrimitiveEvidence,'confirmed');
  assert.equal(verified.checkStatus,'pending');
});

test('latest official observations only, with no shadowing by a bad sibling ledger or a stale pilot',()=>{
  const trace=fromPlay(lab([observed]));
  const s=pilotLabStatus();
  const [first,second,third]=s.pilot.games;
  s.pilot.games[0]={game:'gossip',outcome:'review',reason:'ledger'};
  s.pilot.games.push({...first,game:'travel'});
  s.coverage.find(x=>x.game==='tasty').at=second.at;
  assert.deepEqual(focusReview(trace,s).pilotCases.map(r=>r.game),['foodstars']);
  s.coverage.find(x=>x.game==='foodstars').at='2026-01-02T00:03:00.000Z';
  assert.deepEqual(focusReview(trace,s),focusReview(trace,{...s,pilot:undefined}));
  s.coverage=[];
  s.device.apps.find(x=>x.game==='tasty').playInstalled=false;
  assert.deepEqual(focusReview(trace,s).pilotCases.map(r=>r.game),['foodstars']);
  s.pilot.games.push({...third});
  assert.ok(!Object.hasOwn(focusReview(trace,s),'pilotCases'));
});

test('screen review and guard take precedence over a merge and consent prompts never imply success',()=>{
  const trace=fromPlay(lab([observed]));
  const s=pilotLabStatus();
  const initial=s.pilot.games[0];
  for (const [fact,decision,outcome,reason,expected] of [
    ['merge','merge','review','review','verifyOverlayBlocksInput'],
    ['merge','merge','guard','energy','verifyOverlayBlocksInput'],
    ['terms','terms','submitted','none','verifyOverlayBlocksInput'],
    ['google-login','google-login','submitted','none','verifyOverlayBlocksInput'],
    ['loading','wait','waiting','loading','verifyStableFrames'],
    ['unknown','hold','changed','unknown','verifyStableFrames'],
    ['unknown','hold','guard','unknown','verifyStableFrames'],
  ]) {
    const sent=['submitted','changed'].includes(outcome);
    s.pilot.games=[{...initial,fact,decision,outcome,reason,cues:{both:[],one:[]},submitted:Number(sent),
      used:Number(['review','changed'].includes(outcome)),confirmed:Number(outcome==='changed'),
      rounds:outcome==='changed'?2:1}];
    const [question]=focusReview(trace,s).pilotCases;
    assert.deepEqual([question.labCheck,question.checkStatus],[expected,'pending']);
  }
});

test('no pilot questions from technical errors, preflight, invalid counters or untrusted values',()=>{
  const trace=fromPlay(lab([observed]));
  const s=pilotLabStatus();
  const base=s.pilot.games[0];
  const legacy=focusReview(trace,{...s,pilot:null});
  for (const patch of [{fact:'observe',decision:'hold',outcome:'review',reason:'review'},
    {outcome:'technical',reason:'recognition'},{outcome:'unavailable',reason:'unsupported'},
    {outcome:'held',reason:'foreground'},{outcome:'waiting',reason:'none'},
    {at:'2026-01-02T00:03:00.000Z'},{at:'2026-02-30T00:00:00.000Z'},
    {game:'travel'},{fact:privateText},{decision:privateText},{outcome:privateText},{reason:privateText},
    {calls:0},{calls:-1},{rounds:0},{ms:1.5},{confirmed:1},{submitted:3},{used:21},
    {outcome:'changed',confirmed:0},{outcome:'submitted',submitted:0}]) {
    s.pilot.games=[{...base,...patch}];
    assert.deepEqual(focusReview(trace,s),legacy);
  }
  s.pilot.games=[base];
  for (const patch of [{enabled:false},{mode:privateText},{model:privateText},{limit:21},{updated:null}])
    assert.deepEqual(focusReview(trace,{...s,pilot:{...s.pilot,...patch}}),legacy);
});

test('a changed pair remains an open lab question even when the next hint has no label',()=>{
  const trace=fromPlay(lab([observed]));
  const s=pilotLabStatus();
  const t=s.pilot.games.find(r=>r.game==='tasty');
  const effect={stage:'source-clear-target-changed',samples:[[1,1,5,1,35,22,20,35],[1,1,6,1,34,21,23,42]]};
  Object.assign(t,{decision:'hold',fact:'unknown',reason:'unknown',effect,raw:'PRIVATE'});
  const last=()=>focusReview(trace,s).pilotCases.find(a=>a.game==='tasty');
  assert.equal(last().retest,'uiSnapshot');
  s.device.apps.find(a=>a.game==='tasty').version='70.0.0';
  const question=last();
  assert.equal(question.retest,'mergeBestPair');
  assert.equal(question.labCheck,'verifyConsumptionAndUpgrade');
  assert.equal(question.observedEffect,'sourceClearTargetChanged');
  assert.equal(question.checkStatus,'pending');
  assert.doesNotMatch(JSON.stringify(question),/PRIVATE|samples|profile|coordinate/);
  for(const patch of [{stage:'same-pair'},{samples:[]},{samples:[[1,1,5,1,34,20,14,56]]},
    {samples:[effect.samples[0],[1,1,5,1,34,80,14,56]]},{samples:[{},{}]}]){
    t.effect={...effect,...patch};
    assert.equal(last().retest,'uiSnapshot');
  }
  t.effect=effect;t.reason='purchase';
  assert.equal(last().labCheck,'verifyOverlayBlocksInput');
});

import {feedbackReview} from '../play.mjs';
test('tutorial feedback compares lab evidence without turning a suggestion or timestamp into a confirmed device move',()=>{
  const game='tasty',at=i=>new Date(Date.UTC(2026,11,16,1,0,i)).toISOString();
  const hold={game,at:at(42),used:0,submitted:0,confirmed:0,decision:'merge',fact:'merge',
    reason:'foreground',rounds:1,outcome:'technical',
    tutorial:{traceAt:at(19),matchedAt:at(26),decidedAt:at(32),proposal:'merge'}};
  const s={focus:{selected:selectedIds},device:{apps:[{game,playInstalled:true,version:'70.0.0'}]},
    pilot:{enabled:true,mode:'autonomous',limit:20,games:[hold]},
    advisor:{stage:'ready',last:{game,at:at(2),scene:'board'},review:{at:at(2),game,stage:'success'}},
    boardStudy:{game,sourceAt:at(2),stage:'measured',at:at(8)},
    handTrace:{game,studyAt:at(8),stage:'tracked',at:at(19),motion:{frames:67,direction:1,votes:[[1],[1]]}},
    stillBoard:{game,at:at(42),traceAt:at(19),matchedAt:at(26),stage:'ready',
      readback:[12,3,50,1],audit:[0,0,3,0,0],changes:[...Array(9).fill([25,560,0,0,0]),...Array(3).fill([0,0,0,0,0])]},
    privateBoard:{raw:privateText},session:{latest:{effect:{stage:'source-clear-target-changed'}}},
    experience:[{game,at:at(32),kind:'proposal-merge'},{game:'gossip',at:at(5),kind:'sent-terms'}]};
  const trace=fromPlay(lab([observed]));
  const v=feedbackReview(trace,s);
  assert.equal(v.latest,'frame-mismatch');
  assert.deepEqual(v.events,{boards:1,measurements:1,gestures:1,held:0,proposals:1,expired:1,sent:0,cells:0});
  assert.deepEqual(v.preflight,{reads:12,fixed:3,itemFrames:9,pointerFrames:9,counterFrames:0,otherFrames:0});
  assert.equal(v.lab.intent,'mergeBestPair');
  assert.doesNotMatch(JSON.stringify(v),/DO_NOT_EXPORT|2026|traceAt|privateBoard|votes|coordinates/);
  s.advisor.last.at=s.advisor.review.at=at(50);
  assert.equal(feedbackReview(trace,s).latest,'scene');
  assert.equal(feedbackReview(trace,s).preflight,undefined);
  s.pilot.games.push(hold);
  assert.throws(()=>feedbackReview(trace,s));
});
