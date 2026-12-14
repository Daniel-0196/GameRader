import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBrief, sendBrief } from '../notify.mjs';

const webhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-1234-4123-8123-123456789abc';
const env = { RADAR_FEISHU_WEBHOOK: webhook };
const game = { name: 'Flambé' };
const entry = { game, at: '2026-12-13T22:02:03Z', source: 'store' };
const report = entries => formatBrief({ day: '2026-12-14', country: 'US', entries });

test('prioritizes changes, marks unknowns, uses source and observation time for countdowns', () => {
  const text = report([
    { ...entry, events: [
      { status: 'same', title: 'No change' },
      { status: 'baseline', title: 'Baseline' },
      { status: 'unseen', title: 'Unseen', end: 'Ends on 01/01' },
      { status: 'back', title: 'Returned' },
      { status: 'changed', title: 'Changed', end: 'Ends on 01/09' },
      { status: 'new', title: 'Winter', start: 'Begins in 3h' },
    ] },
    { ...entry, source: 'screen', error: 'failed private payload' },
    { ...entry, game: { name: 'Yumtopia' }, events: [{ status: 'same', title: 'No change' }] },
  ]);
  assert.match(text, /Flambé · Google Play US · 12\/14 06:02/);
  assert.match(text, /新增.*Winter · 3小时后开始.*有变化.*01\/09结束.*再次出现.*本次未见，结束待确认.*首次记录/s);
  assert.match(text, /采集失败.*云手机/);
  assert.match(text, /Yumtopia.*暂无变化/);
  assert.doesNotMatch(text, /No change|01\/01|private/);
});

test('formatting keeps external links, mentions and line breaks out of event text', () => {
  const text = report([{ ...entry, events: [{
    status: 'new', title: 'Fun\n<at user_id="all">All</at> @all https://attacker.invalid/test',
    url: 'https://attacker.invalid/other', detail: 'private', end: 'www.example.com',
  }] }]);
  assert.match(text, /Fun/);
  assert.doesNotMatch(text, /@|<|>|https|attacker|example|private/);
  assert.equal(text.split('\n').length, 3);
});

test('large digests keep changes ahead of baselines and leave room for Feishu JSON', () => {
  const events = Array.from({ length: 150 }, () => ({ status: 'baseline', title: '🎉'.repeat(150) }));
  const text = report([{ ...entry, events: [...events, { status: 'new', title: 'Important' }] }]);
  assert.match(text, /Important/);
  assert.match(text, /另有/);
  assert.ok(Buffer.byteLength(text) < 6500);
});

test('missing webhook skips and invalid destinations fail without any request', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; };
  assert.equal(await sendBrief('摘要', { env: {}, fetchImpl }), false);
  for (const url of [webhook + '?x=1', webhook + '/', webhook.replace('https:', 'http:'),
    webhook.replace('.cn', '.cn.attacker.invalid'), webhook.replace('.cn', '.cn@attacker.invalid')]) {
    await assert.rejects(sendBrief('摘要', { env: { RADAR_FEISHU_WEBHOOK: url }, fetchImpl }), /格式/);
  }
  await assert.rejects(sendBrief('摘要'.repeat(5000), { env, fetchImpl }), /上限/);
  await assert.rejects(sendBrief('摘要 <at user_id="all">All</at>', { env, fetchImpl }), /标记/);
  await assert.rejects(sendBrief('摘要 https://attacker.invalid', { env, fetchImpl }), /链接/);
  assert.equal(calls, 0);
});

test('signed POST follows Feishu HMAC convention and forbids redirects', async t => {
  t.mock.method(Date, 'now', () => 1700000000555);
  let request;
  const delivered = await sendBrief('摘要', {
    env: { ...env, RADAR_FEISHU_SECRET: 'test-signature' },
    fetchImpl: async (url, init) => { request = { url, ...init }; return Response.json({ code: 0 }); },
  });
  assert.equal(delivered, true);
  assert.equal(request.url, webhook);
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.ok(request.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(request.body), {
    timestamp: '1700000000', sign: 'd3wx6aMa0YY7DekCP+cbtu3ATFMb6K7mC3faGRLMFC4=',
    msg_type: 'text', content: { text: '摘要' },
  });
});

test('upstream, network and timeout failures stay redacted with no retries', async () => {
  for (const failure of [
    () => Response.json({ code: 19021, msg: webhook }),
    () => new Response(webhook, { status: 429 }),
    () => new Response(webhook),
    () => { throw new Error(webhook); },
    () => { throw new DOMException(webhook, 'TimeoutError'); },
  ]) {
    let calls = 0;
    await assert.rejects(sendBrief('摘要', { env, fetchImpl: () => { calls++; return failure(); } }), error => {
      assert.match(error.message, /飞书/);
      assert.ok(!error.message.includes(webhook));
      return true;
    });
    assert.equal(calls, 1);
  }
});
