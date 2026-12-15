import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import eds from '@alicloud/eds-aic20230930';
import { games } from '../history.mjs';
import { inspectGame } from '../session.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initBudget } from '../budget.mjs';
import { qwenHK } from '../vision.mjs';

const game = games.find(g => g.id === 'flambe');
const phone = 'acp-mock';
const image = Buffer.from('mock');
const items = [{ title: 'Winter' }];
const idle = { AndroidInstanceId: phone, RegionId: 'cn-hongkong', AndroidInstanceStatus: 'RUNNING', SessionStatus: 'disConnect' };

const started = 'Starting: Intent { act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] cmp=com.cola.game/com.unity3d.player.LaunchActivity }';
function setup({ device = () => idle, focus = () => game.pkg, status = 'Success', stop = '', launch = started } = {}) {
  const env = { RADAR_ALI_KEY_ID: 'dummy', RADAR_ALI_KEY_SECRET: 'dummy-key', RADAR_PHONE_ID: phone,
    RADAR_SCREEN_GAMES: 'yumtopia, flambe,seaside' };
  const calls = [];
  const commands = [];
  let n = 0;
  let f = 0;
  const client = new eds.default({ regionId: 'cn-shanghai', accessKeyId: 'dummy', accessKeySecret: 'dummy-key' });
  // Intercept the serialized SDK request before it reaches any transport.
  client.callApi = async (params, { query }) => {
    if (params.action === 'DescribeAndroidInstances') {
      calls.push('session' + ++n);
      assert.deepEqual(query, { BizRegionId: 'cn-hongkong', 'AndroidInstanceIds.1': phone });
      return { body: { InstanceModel: [device(n)] } };
    }
    assert.equal(params.action, 'RunSyncCommand');
    assert.equal(query['InstanceIds.1'], phone);
    assert.equal(query.ContentEncoding, 'PlainText');
    commands.push(query.CommandContent);
    const starting = query.CommandContent.includes('am start ');
    calls.push(starting ? 'start' : 'focus' + ++f);
    return { body: { Data: [{ InstanceId: phone, InvocationStatus: status, Output: starting ? launch : focus(f) }] } };
  };
  return {
    calls, commands, opts: {
      env, client, paused: () => stop === 'initial' || calls.includes(stop),
      wait: async ms => { calls.push('settle'); assert.equal(ms, 30_000); },
      capture: async () => { calls.push('capture'); return image; },
      analyze: async (target, buffer) => {
        calls.push('analyze');
        assert.deepEqual(target, game);
        assert.equal(buffer, image);
        return items;
      },
    },
  };
}

test('without an active grant the HK backend stops before any phone operation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'session-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { opts, calls } = setup();
  Object.assign(opts.env, { RADAR_SCREEN_BACKEND: 'qwen-hk', RADAR_VISION_URL: qwenHK,
    RADAR_VISION_MODEL: 'qwen3-vl-plus', RADAR_DATA: dir, RADAR_VISION_KEY: 'mock' });
  await assert.rejects(inspectGame(game, opts));
  initBudget(dir, new Date(Date.now() - 31 * 86400000));
  await assert.rejects(inspectGame(game, opts), /预算不可用/);
  assert.deepEqual(calls, []);
});

test('open one verified launcher, recheck the session and package around capture, then analyze', async () => {
  const { calls, commands, opts } = setup();
  assert.equal(await inspectGame(game, opts), items);
  assert.deepEqual(calls, ['session1', 'start', 'settle', 'session2', 'focus1', 'capture', 'session3', 'focus2', 'analyze']);
  assert.ok(commands[0].startsWith('p=com.cola.game\n'));
  assert.equal(commands[1], commands[2]);
  assert.match(commands[1], /dumpsys window/);
});

test('use only a unique desktop entry from the target package even without DEFAULT', async () => {
  const { opts, commands } = setup();
  await inspectGame(game, opts);
  const launcher = '-a android.intent.action.MAIN -c android.intent.category.LAUNCHER';
  const script = [
    'cmd() { [ "$*" = "package query-activities --brief --components ' + launcher + ' -p com.cola.game" ] || return 2; printf "%s\\n" "$ACTIVITIES"; }',
    'am() { printf "%s" "$*"; }',
    commands[0],
  ].join('\n');
  const run = activities => spawnSync('/bin/sh', ['-c', script], {
    encoding: 'utf8', env: { PATH: '/bin:/usr/bin', ACTIVITIES: activities },
  });
  const main = 'com.cola.game/com.unity3d.player.LaunchActivity';
  for (const name of [main, 'com.cola.game/.Home', 'com.cola.game/.Outer$Inner']) {
    assert.equal(run(name).stdout, 'start ' + launcher + ' -n ' + name);
  }
  for (const bad of ['', 'No activities found', 'com.cola.game', 'com.cola.game/', 'com.cola.game/.Bad/Other',
    'com.cola.game.alt/.Main', main + '\n' + main, main + ' -p other', main + ';echo wrong']) {
    const result = run(bad);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});

test('no capture or model request with missing, failed or contradictory launcher output', async () => {
  for (const launch of ['', 'Success', started.replace('com.cola.game', 'other.app'),
    started + '\nError: Activity not started, unable to resolve Intent']) {
    const { calls, opts } = setup({ launch });
    await assert.rejects(inspectGame(game, opts), /启动入口/);
    assert.deepEqual(calls, ['session1', 'start']);
  }
});

test('reject disabled games, package substitutions, and unsupported titles before the first request', async () => {
  for (const [target, setting] of [
    [game, ''], [game, 'yumtopia'], [{ ...game, pkg: game.pkg + '; echo invalid' }, 'flambe'],
    [games.find(g => g.id === 'royal'), 'royal'], [games.find(g => g.id === 'monopoly'), 'monopoly'],
  ]) {
    const { calls, opts } = setup();
    opts.env.RADAR_SCREEN_GAMES = setting;
    await assert.rejects(inspectGame(target, opts), /未启用/);
    assert.deepEqual(calls, []);
  }
});

test('unknown or connected devices stop before launch, capture, or transmission', async () => {
  for (const patch of [
    { AndroidInstanceId: 'acp-different' }, { SessionStatus: undefined }, { SessionStatus: 'connect' },
    { RegionId: 'cn-shanghai' }, { AndroidInstanceStatus: 'STOPPED' },
  ]) {
    for (const at of [1, 2, 3]) {
      const { calls, opts } = setup({ device: n => n === at ? { ...idle, ...patch } : idle });
      await assert.rejects(inspectGame(game, opts), /设备忙/);
      assert.equal(calls.at(-1), 'session' + at);
    }
  }
});

test('a foreground change before or after capture blocks analysis', async () => {
  for (const at of [1, 2]) {
    const { calls, opts } = setup({ focus: n => n === at ? 'com.android.vending' : game.pkg });
    await assert.rejects(inspectGame(game, opts), /前台/);
    assert.equal(calls.at(-1), 'focus' + at);
  }
});

test('the on-device filter emits only the package and rejects ambiguous or sensitive focus', async () => {
  const { opts, commands } = setup();
  await inspectGame(game, opts);
  // Simulate Android window records locally. No device or ADB connection.
  function filter(text) {
    const record = 'dumpsys() { printf "%s\\n" "$MOCK_WINDOW"; }\n';
    return execFileSync('/bin/sh', ['-c', record + commands[1] + '\nexit 0'], {
      env: { PATH: '/bin:/usr/bin', MOCK_WINDOW: text }, encoding: 'utf8',
    }).trim();
  }
  const current = '  mCurrentFocus=Window{2e1c47 u0 com.cola.game/com.example.GameActivity}';
  assert.equal(filter('other data\n' + current), game.pkg);
  for (const activity of ['LoginActivity', 'GoogleSignIn', 'OAuth', 'BillingActivity', 'PermissionDialog']) {
    assert.equal(filter(current.replace('GameActivity', activity)), '');
  }
  assert.equal(filter(current + '\n  mCurrentFocus=null'), '');
  assert.equal(filter('unknown'), '');
});

test('pause prevents the next operation at every step and discards in-flight results', async () => {
  for (const stop of ['initial', 'session1', 'start', 'settle', 'session2', 'focus1', 'capture', 'session3', 'focus2', 'analyze']) {
    const { calls, opts } = setup({ stop });
    await assert.rejects(inspectGame(game, opts), /暂停/);
    assert.equal(calls.at(-1), stop === 'initial' ? undefined : stop);
  }
});

test('failed commands and raw SDK or model errors never leave the session', async () => {
  for (const opts of [setup({ status: 'Running' }).opts, setup({ launch: 'Error: failed private' }).opts]) {
    await assert.rejects(inspectGame(game, opts), error => !error.message.includes('private'));
  }
  for (const operation of ['callApi', 'capture', 'analyze']) {
    const { opts } = setup();
    const obj = operation === 'callApi' ? opts.client : opts;
    // The test itself can live under /private/tmp on macOS.
    const marker = 'UNTRUSTED_SDK_DETAIL_437a';
    obj[operation] = async () => { throw Error(marker); };
    await assert.rejects(inspectGame(game, opts), error => !error.cause && !error.stack.includes(marker));
  }
});

const privateSteps = ['idle', 'launch', 'wait', 'idle', 'foreground', 'capture', 'idle', 'foreground', 'read'];
function privateSetup() {
  const env = { RADAR_SCREEN_GAMES: 'flambe', RADAR_PHONE_TRANSPORT: 'private-adb',
    RADAR_PRIVATE_WINDOW: 'unattended', RADAR_DEVICE_SHA256: 'a9'.repeat(32) };
  const calls = [];
  const record = (action, target) => {
    calls.push(action);
    if (target) assert.deepEqual(target, game);
    return true;
  };
  const client = {
    checkIdle: async () => record('idle'),
    launch: async target => record('launch', target),
    foreground: async target => record('foreground', target),
    capture: async target => { record('capture', target); return image; },
  };
  const opts = {
    env, client, storeEvents: items, now: () => new Date('2026-12-14T01:10:00Z'),
    wait: async ms => { assert.equal(ms, 75000); record('wait'); },
    capture: async () => assert.fail('cloud capture is disabled'),
    analyze: async (target, buffer, options) => {
      record('read', target);
      assert.equal(buffer, image);
      assert.deepEqual(options, { storeEvents: items });
      return items;
    },
  };
  return { calls, opts };
}

test('private ADB checks both sides of the capture, then supplies only public reference events to OCR', async () => {
  const { calls, opts } = privateSetup();
  assert.equal(await inspectGame(game, opts), items);
  assert.deepEqual(calls, privateSteps);
});

test('a validated frame without OCR evidence is reported separately and cleared', async () => {
  const { opts } = privateSetup();
  const frame = Buffer.from('sample');
  opts.client.capture = async () => frame;
  opts.analyze = async () => { throw Object.assign(Error('do not print this'), {code:'OCR_UNCERTAIN'}); };
  await assert.rejects(inspectGame(game, opts), {code:'SCREEN_UNCONFIRMED',message:'首屏未确认活动'});
  assert.equal(frame.every(byte=>byte === 0),true);
});

test('private ADB rejects unsafe settings and unapproved games before any device call', async () => {
  for (const patch of [
    { RADAR_DEVICE_SHA256: 'A'.repeat(64) }, { RADAR_DEVICE_SHA256: '0'.repeat(63) },
    { RADAR_PRIVATE_WINDOW: '' }, { RADAR_PHONE_TRANSPORT: 'public-adb' },
    { RADAR_ALI_KEY_ID: 'dummy' }, { RADAR_ALI_KEY_SECRET: 'dummy' },
    { RADAR_SCREEN_BACKEND: 'qwen-hk' }, { RADAR_SCREEN_GAMES: 'flambe,royal' },
  ]) {
    const { calls, opts } = privateSetup();
    Object.assign(opts.env, patch);
    await assert.rejects(inspectGame(game, opts));
    assert.deepEqual(calls, []);
  }
  for (const target of [games[3], games[4], { ...game, pkg: games[0].pkg }]) {
    const { calls, opts } = privateSetup();
    opts.env.RADAR_SCREEN_GAMES = target.id;
    await assert.rejects(inspectGame(target, opts));
    assert.deepEqual(calls, []);
  }
});

test('private ADB stops immediately on pause, at 09:25 Beijing or if the day changes in flight', async () => {
  for (const end of ['pause', '2026-12-14T01:25:00Z', '2026-12-15T01:10:00Z']) {
    for (let stop = 0; stop <= privateSteps.length; stop++) {
      const { calls, opts } = privateSetup();
      if (end !== 'pause' && stop === 0 && end.startsWith('2026-12-15')) continue;
      opts.paused = () => end === 'pause' && calls.length >= stop;
      opts.now = () => new Date(end !== 'pause' && calls.length >= stop ? end : '2026-12-14T01:10:00Z');
      await assert.rejects(inspectGame(game, opts), /暂停|时段/);
      assert.deepEqual(calls, privateSteps.slice(0, stop));
    }
  }
});

test('private ADB discards unconfirmed operations and never exposes diagnostics', async () => {
  for (const key of ['checkIdle','foreground','launch','capture']) {
    for (const value of [undefined, false, 'untrusted', Error('private diagnostics')]) {
      const { calls, opts } = privateSetup();
      opts.client[key] = async () => {
        if (value instanceof Error) throw value;
        return value;
      };
      await assert.rejects(inspectGame(game, opts), err => !err.stack.includes('private diagnostics'));
      assert.ok(!calls.includes('read'));
    }
  }
});
