import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import eds from '@alicloud/eds-aic20230930';
import { games } from '../history.mjs';
import { inspectGame } from '../session.mjs';

const game = games.find(g => g.id === 'flambe');
const phone = 'acp-mock';
const image = Buffer.from('mock');
const items = [{ title: 'Winter' }];
const idle = { AndroidInstanceId: phone, RegionId: 'cn-hongkong', AndroidInstanceStatus: 'RUNNING', SessionStatus: 'disConnect' };

function setup({ device = () => idle, focus = () => game.pkg, status = 'Success', stop = '', launch = '' } = {}) {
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
    const starting = query.CommandContent.startsWith('am start ');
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

test('open one verified launcher, recheck the session and package around capture, then analyze', async () => {
  const { calls, commands, opts } = setup();
  assert.equal(await inspectGame(game, opts), items);
  assert.deepEqual(calls, ['session1', 'start', 'settle', 'session2', 'focus1', 'capture', 'session3', 'focus2', 'analyze']);
  assert.equal(commands[0], 'am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p com.cola.game');
  assert.equal(commands[1], commands[2]);
  assert.match(commands[1], /dumpsys window/);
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
    obj[operation] = async () => { throw Error('private'); };
    await assert.rejects(inspectGame(game, opts), error => !error.cause && !error.stack.includes('private'));
  }
});
