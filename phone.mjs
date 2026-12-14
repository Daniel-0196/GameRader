import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import eds from '@alicloud/eds-aic20230930';

// The mainland account's control plane is in Shanghai. The phone and its
// default OSS bucket are in Hong Kong. Never infer the API host from a URL.
const ossHost = /^cloudphone-saved-bucket-cn-hongkong-\d+\.oss-cn-hongkong(?:-internal)?\.aliyuncs\.com$/;
const maxBytes = 10 * 1024 * 1024;
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

class PhoneError extends Error {}

function screenshotLink(result, filename) {
  // DescribeTasks.Result is a string. Accept a direct URL or a JSON wrapper.
  // Regardless of the wrapper, accept only our unique object in the default bucket.
  function find(value, depth = 0) {
    if (depth > 5 || !value) return;
    if (typeof value === 'object') {
      for (const field of Object.values(value)) {
        const link = find(field, depth + 1);
        if (link) return link;
      }
    } else if (typeof value === 'string' && value.startsWith('https://')) {
      const link = URL.parse(value);
      if (link && !link.port && !link.username && !link.password && !link.hash
        && ossHost.test(link.hostname) && link.pathname.endsWith('/' + filename)) return link;
    }
  }
  let value = result;
  if (typeof result === 'string' && !result.startsWith('https://')) {
    try { value = JSON.parse(result); } catch { throw new PhoneError('云手机截图结果格式无法识别'); }
  }
  const link = find(value);
  if (!link) throw new PhoneError('云手机截图对象或下载地址不匹配');
  return link;
}

async function download(link, fetchImpl, signal) {
  const response = await fetchImpl(link, { signal, redirect: 'error', credentials: 'omit' });
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new PhoneError('云手机截图下载失败或文件过大');
  }
  let size = 0;
  const parts = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new PhoneError('云手机截图文件过大');
    parts.push(chunk);
  }
  const image = Buffer.concat(parts, size);
  const isPng = size >= 57 && image.subarray(0, 8).equals(png)
    && image.toString('latin1', 12, 16) === 'IHDR' && image.subarray(-12).equals(pngEnd);
  const isJpeg = size >= 32 && image.readUIntBE(0, 3) === 0xffd8ff && image.readUInt16BE(size - 2) === 0xffd9;
  if (!isPng && !isJpeg) throw new PhoneError('云手机返回的图片格式错误或内容不完整');
  return image;
}

async function capture(client, phone, fetchImpl, signal, pollMs) {
  const screenshotId = 'radar-' + randomUUID();
  const request = new eds.CreateScreenshotRequest({
    androidInstanceIdList: [phone], screenshotId, skipCheckPolicyConfig: 'false',
  });
  const { body } = await client.createScreenshot(request);
  const created = body?.tasks?.find(t => t.androidInstanceId === phone);
  if (!created?.taskId || (created.screenshotId && created.screenshotId !== screenshotId)) {
    throw new PhoneError('云手机未返回匹配的截图任务');
  }
  const query = new eds.DescribeTasksRequest({
    taskIds: [created.taskId], taskType: 'Screenshot', instanceId: phone,
  });
  while (!signal.aborted) {
    const { body: page } = await client.describeTasks(query);
    signal.throwIfAborted();
    const task = page?.data?.find(t => t.taskId === created.taskId);
    if (task) {
      if (task.taskType !== 'Screenshot' || (task.instanceId || task.resourceId) !== phone) {
        throw new PhoneError('云手机截图任务归属不匹配');
      }
      if (task.taskStatus === 'Finished') {
        const link = screenshotLink(task.result, screenshotId + '_' + phone + '.png');
        return download(link, fetchImpl, signal);
      }
      if (!['Waiting', 'Processing'].includes(task.taskStatus)) {
        throw new PhoneError('云手机截图任务失败，请检查设备状态及截屏策略');
      }
    }
    await sleep(pollMs, undefined, { signal });
  }
  signal.throwIfAborted();
}

/** Snapshot only. The caller must pause captures during sign-in and payment. */
export async function takeScreenshot({
  env = process.env, client, fetchImpl = globalThis.fetch, timeoutMs = 35_000, pollMs = 1000,
} = {}) {
  const { RADAR_ALI_KEY_ID: id, RADAR_ALI_KEY_SECRET: secret, RADAR_PHONE_ID: phone } = env;
  if (!id?.trim() || !secret?.trim() || !/^acp-[a-zA-Z0-9-]{1,80}$/.test(phone)) {
    throw new PhoneError('请配置专用 RADAR_ALI_KEY_ID、RADAR_ALI_KEY_SECRET 和 RADAR_PHONE_ID');
  }
  const controller = new AbortController();
  let timer;
  try {
    const api = client ?? new eds.default({
      accessKeyId: id.trim(), accessKeySecret: secret.trim(),
      endpoint: 'eds-aic.cn-shanghai.aliyuncs.com', regionId: 'cn-shanghai',
      connectTimeout: 4000, readTimeout: 8000,
    });
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new PhoneError('云手机截图超时'));
        controller.abort();
      }, timeoutMs);
    });
    return await Promise.race([capture(api, phone, fetchImpl, controller.signal, pollMs), deadline]);
  } catch (error) {
    if (error instanceof PhoneError) throw error;
    // SDK and fetch exceptions may include signed URLs or account details.
    throw new PhoneError('云手机截图调用失败，请检查网络、专用凭据和实例权限');
  } finally {
    clearTimeout(timer);
  }
}
