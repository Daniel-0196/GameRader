import test from 'node:test';
import assert from 'node:assert/strict';
import { readScreen } from '../vision.mjs';

const game = { id: 'flambe', name: 'Flambé', pkg: 'com.cola.game' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+rYdoAAAAASUVORK5CYII=', 'base64');
const env = {
  RADAR_VISION_KEY: 'mock-key-only',
  RADAR_VISION_MODEL: 'mock-image-model',
  RADAR_VISION_URL: 'https://example.invalid/v1/chat/completions',
};
const event = { title: 'Winter Carnival', detail: 'Collect cards', start: '', end: '2d 3h' };
const result = { screen: 'events', game: game.name, events: [event] };

function reply(data, reason = 'stop') {
  return Response.json({ choices: [{
    finish_reason: reason,
    message: { role: 'assistant', content: JSON.stringify(data) },
  }] });
}

function read(data, options = {}) {
  return readScreen(game, png, { env, fetchImpl: async () => reply(data), ...options });
}

test('sends one image, no tools, and accepts only structured fields with locally generated id', async () => {
  let request;
  const [first] = await read(result, { fetchImpl: async (url, options) => {
    request = { url, ...options };
    return reply(result);
  } });
  assert.equal(request.url, env.RADAR_VISION_URL);
  assert.equal(request.headers.Authorization, 'Bearer mock-key-only');
  assert.equal(request.redirect, 'error');
  assert.ok(request.signal instanceof AbortSignal);
  const payload = JSON.parse(request.body);
  assert.equal(payload.model, env.RADAR_VISION_MODEL);
  assert.equal(payload.tools, undefined);
  assert.ok(!request.body.includes(env.RADAR_VISION_KEY));
  assert.equal(payload.messages[1].content[1].image_url.url, 'data:image/png;base64,' + png.toString('base64'));
  assert.match(first.id, /^screen-[a-f0-9]{24}$/);
  assert.deepEqual(first, { ...event, id: first.id, url: '' });

  const next = { ...event, title: 'WINTER  Carnival', detail: '', end: '2026-12-31 12:00' };
  const [second] = await read({ ...result, events: [next] });
  assert.equal(second.id, first.id);
  assert.equal(second.start, '');
  assert.equal(second.end, next.end);
});

test('rejects unconfigured models or unsafe endpoints and non-image payloads before any request', async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; };
  for (const candidate of [
    {}, { ...env, RADAR_VISION_MODEL: '' }, { ...env, RADAR_VISION_KEY: '' },
    { ...env, RADAR_VISION_URL: 'https://example.invalid/v1' },
    { ...env, RADAR_VISION_URL: 'http://example.invalid/chat/completions' },
    { ...env, RADAR_VISION_URL: 'https://user:pw@example.invalid/chat/completions' },
  ]) {
    await assert.rejects(read(result, { env: candidate, fetchImpl }), { code: 'VISION_CONFIG' });
  }
  await assert.rejects(readScreen(game, Buffer.alloc(256), { env, fetchImpl }), { code: 'VISION_INPUT' });
  assert.equal(calls, 0);
});

test('login, payment, uncertain identity, ambiguous duplicates or missing events never mean an empty schedule', async () => {
  for (const data of [
    { ...result, screen: 'unknown' }, { ...result, screen: 'payment' },
    { ...result, screen: 'login' }, { ...result, game: 'Yumtopia' },
    { ...result, events: [] }, { ...result, events: [event, event] },
  ]) {
    await assert.rejects(read(data), { code: 'VISION_UNCERTAIN' });
  }
});

test('discards full response if any field contains identifying text or untrusted links', async () => {
  for (const detail of ['玩家编号 123', 'test＠example.com', '1234567890', 'https://example.invalid/',
    'Login required', '<at user_id="x">', '1234 5678 9012 3456', '验证码 9876']) {
    const events = [event, { ...event, title: 'Event B', detail }];
    await assert.rejects(read({ ...result, events }), { code: 'VISION_UNCERTAIN' });
  }
});

test('rejects malformed, extra, truncated or excessive responses without leaking their contents', async () => {
  const secret = 'never-return-this';
  for (const data of [
    null, secret, { ...result, extra: secret }, { ...result, events: [null] },
    { ...result, events: [{ ...event, url: secret }] },
    { ...result, events: [{ ...event, end: 123 }] },
    { ...result, events: [{ ...event, detail: secret.repeat(100) }] },
  ]) {
    await assert.rejects(read(data), { message: 'VISION_RESPONSE' });
  }
  for (const response of [
    reply(result, 'length'), new Response(secret), new Response(secret.repeat(5000)),
  ]) {
    await assert.rejects(read(null, { fetchImpl: async () => response }), { message: 'VISION_RESPONSE' });
  }
  await assert.rejects(read(null, { fetchImpl: async () => new Response(secret, { status: 403 }) }),
    { message: 'VISION_HTTP' });
  await assert.rejects(read(null, { fetchImpl: async () => { throw new Error(secret); } }),
    { message: 'VISION_NETWORK' });
});
