import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBrief, formatCard, sendBrief } from '../notify.mjs';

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

const cardReport = entries => ({ day: '2026-12-14', country: 'US', entries });
const sample = { ...entry, game: { ...game, id: 'flambe', pkg: 'com.cola.game' } };

test('signed Feishu card preserves all twelve events and creates verified store links', async () => {
  const entries = [2, 2, 1, 6, 1].map((n, i) => ({
    ...entry, game: { name: 'Game ' + i, id: 'game' + i, pkg: 'com.game' + i },
    events: Array.from({ length: n }, (_, j) => ({
      status: 'baseline', title: 'Winter ' + i + j, id: '40000000000000000' + i + j,
      end: 'Ends on 12/29', url: 'https://attacker.invalid/',
    })),
  }));
  const report = cardReport(entries);
  let request;
  await sendBrief(formatBrief(report), { report, env: { ...env, RADAR_FEISHU_SECRET: 'test' },
    fetchImpl: async (url, init) => { request = init; return Response.json({code: 0}); } });
  const { msg_type, card, sign } = JSON.parse(request.body);
  assert.equal(msg_type, 'interactive');
  assert.ok(sign);
  assert.match(card.header.title.content, /竞品活动日报.*2026-12-14/);
  assert.match(card.elements[0].content, /5 款游戏.*12 条.*首次记录/);
  assert.equal(request.body.match(/play\.google\.com\/store\/apps\/details\?id=com\.game\d&hl=en&gl=US/g).length, 5);
  assert.equal(request.body.match(/play\.google\.com\/store\/apps\/eventdetails\/\d{19}\?hl=en&gl=US/g).length, 12);
  assert.equal(request.body.match(/12\/29结束/g).length, 12);
  assert.doesNotMatch(request.body, /attacker|另有/);
});

test('card rejects external Markdown, never links screenshots and hides diagnostics', () => {
  const event = { status: 'new', id: '98765', end: 'Ends in 2 days',
    title: 'Run](https://attacker.invalid)\n<at id=all>All</at> **hack** @all [X](javascript:alert(1))' };
  const card = formatCard(cardReport([
    { ...sample, events: [{ ...event, id: '98765?next=evil' }] },
    { ...sample, source: 'screen', events: [event] },
    { ...sample, error: 'private', events: [] },
  ]));
  const text = JSON.stringify(card);
  assert.match(text, /2天后结束/);
  assert.match(text, /采集失败/);
  assert.doesNotMatch(text, /eventdetails|attacker|@|<at|private|\*\*hack\*\*|\]\(javascript/);
  assert.throws(() => formatCard({ ...cardReport([]), country: 'US)[X](bad)' }));
});

test('card truncation preserves priority, valid complete links and signing headroom', () => {
  const events = Array.from({length: 150}, (_, i) => ({
    status: 'same', title: '🎉'.repeat(150), id: String(i + 10),
  }));
  const card = formatCard(cardReport([{ ...sample, events }, { ...sample, events: [
    { status:'unseen', id:'2', title:'Unseen', end:'Ends on 01/01' },
    { status:'changed', id:'3', title:'Changing' },
    { status:'new', id:'1', title:'Important', start:'Begins in 3h' },
  ] }]));
  const text = JSON.stringify(card);
  assert.ok(Buffer.byteLength(text) < 19_800);
  assert.match(text, /新增.*Important.*3小时后开始.*有变化.*Changing.*本次未见.*Unseen.*另有/);
  assert.doesNotMatch(text, /01\/01/);
  assert.equal(text.match(/eventdetails\//g).length, text.match(/eventdetails\/\d+\?hl=en&gl=US\)/g).length);
});
