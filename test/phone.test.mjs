import assert from 'node:assert/strict';
import { test } from 'node:test';
import eds from '@alicloud/eds-aic20230930';
import { takeScreenshot } from '../phone.mjs';

const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2+0AAAAASUVORK5CYII=',
  'base64',
);
const phone = 'acp-dummy';
const env = { RADAR_PHONE_ID: phone, RADAR_ALI_KEY_ID: 'dummy', RADAR_ALI_KEY_SECRET: 'dummy-secret' };
const bucket = 'cloudphone-saved-bucket-cn-hongkong-123.oss-cn-hongkong.aliyuncs.com';

// Exercise the official SDK model serialization without making any cloud calls.
function mock({ statuses = ['Finished'], fields = {}, changeUrl = url => url } = {}) {
  const client = new eds.default({ regionId: 'cn-shanghai', accessKeyId: 'dummy', accessKeySecret: 'dummy' });
  const calls = [];
  let filename;
  client.callApi = async (params, { query }) => {
    calls.push({ action: params.action, query });
    if (params.action === 'CreateScreenshot') {
      filename = query.ScreenshotId + '_' + phone + '.png';
      return { body: { Tasks: [{ AndroidInstanceId: phone, TaskId: 't-test', ScreenshotId: query.ScreenshotId }] } };
    }
    const url = changeUrl('https://' + bucket + '/screens/' + filename + '?Signature=private');
    return { body: { Data: [{
      TaskId: 't-test', TaskType: 'Screenshot', InstanceId: phone, TaskStatus: statuses.shift() ?? 'Finished',
      Result: JSON.stringify({ ScreenshotUrl: url }), ...fields,
    }] } };
  };
  const fetchImpl = async (url, options) => {
    calls.push({ action: 'download', options, url });
    return new Response(image);
  };
  return { opts: { env, client, fetchImpl, pollMs: 1, timeoutMs: 1000 }, calls };
}

test('only the explicit credentials and instance are allowed', async () => {
  const { opts, calls } = mock();
  await assert.rejects(takeScreenshot({ ...opts, env: {
    RADAR_PHONE_ID: phone, ALIBABA_CLOUD_ACCESS_KEY_ID: 'ignored', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'ignored',
  } }), /RADAR_ALI_KEY_ID/);
  await assert.rejects(takeScreenshot({ ...opts, env: { ...env, RADAR_PHONE_ID: 'other' } }), /RADAR_PHONE_ID/);
  assert.equal(calls.length, 0);
});

test('capture and poll only this instance and task, preserving the screenshot policy', async () => {
  const { opts, calls } = mock({ statuses: ['Waiting', 'Processing', 'Finished'] });
  assert.deepEqual(await takeScreenshot(opts), image);
  assert.deepEqual(calls.map(c => c.action), ['CreateScreenshot', 'DescribeTasks', 'DescribeTasks', 'DescribeTasks', 'download']);
  assert.deepEqual(calls[0].query, {
    'AndroidInstanceIdList.1': phone, ScreenshotId: calls[0].query.ScreenshotId, SkipCheckPolicyConfig: 'false',
  });
  assert.match(calls[0].query.ScreenshotId, /^radar-[\da-f-]+$/);
  assert.deepEqual(calls[1].query, { InstanceId: phone, 'TaskIds.1': 't-test', TaskType: 'Screenshot' });
  assert.equal(calls.at(-1).options.redirect, 'error');
  assert.equal(calls.at(-1).options.credentials, 'omit');
  assert.equal(calls.at(-1).url.hostname, bucket);
});

test('reject mismatched instances, failed tasks, and untrusted signed links before download', async () => {
  for (const options of [
    { fields: { InstanceId: 'acp-wrong' } }, { fields: { TaskType: 'RunCommand' } }, { statuses: ['Failed'] },
    { changeUrl: s => s.replace(bucket, '127.0.0.1') },
    { changeUrl: s => s.replace(bucket, bucket + '.example.org') },
    { changeUrl: s => s.replace(bucket, bucket + ':8000') },
    { changeUrl: s => s.replace('https:', 'http:') },
    { changeUrl: s => s.replace('radar-', 'other-') },
    { changeUrl: s => s.replace(bucket, 'password@' + bucket) },
  ]) {
    const { opts, calls } = mock(options);
    await assert.rejects(takeScreenshot(opts), /云手机/);
    assert.ok(!calls.some(c => c.action === 'download'));
  }
});

test('reject HTML, truncated or oversized images, and avoid leaking signed URLs on error', async () => {
  const { opts } = mock();
  for (const payload of [new Response('<html>'), new Response(image.subarray(0, -1)),
    new Response(image, { headers: { 'content-length': '15000000' } })]) {
    await assert.rejects(takeScreenshot({ ...opts, fetchImpl: async () => payload }), /图片格式|文件过大/);
  }
  await assert.rejects(takeScreenshot({ ...opts, fetchImpl: async url => { throw Error(url.href); } }),
    error => !error.message.includes('Signature') && !error.cause && /调用失败/.test(error.message));
});

test('bound the entire operation even with an unresponsive SDK', async () => {
  const { opts } = mock();
  opts.client.callApi = () => new Promise(() => {});
  await assert.rejects(takeScreenshot({ ...opts, timeoutMs: 10 }), /超时/);
});
