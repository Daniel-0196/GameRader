import { setTimeout as sleep } from 'node:timers/promises';
import eds from '@alicloud/eds-aic20230930';
import { clock, games } from './history.mjs';
import { takeScreenshot } from './phone.mjs';
import { readOfflineScreen } from './offline-ocr.mjs';
import { checkQwen, readScreen } from './vision.mjs';
import { budgetStatus } from './budget.mjs';

// Use a private snapshot of the catalog, never caller- or model-supplied text
// in a command. Only the three opt-in titles are eligible.
const targets = new Map(games.filter(g => ['flambe', 'yumtopia', 'seaside'].includes(g.id))
  .map(g => [g.id, Object.freeze({ ...g })]));

// Filter ON THE DEVICE. Only return a package name for a unique, focused
// activity. Unexpected window formats, dialogs and sensitive activities fail closed.
// This cannot classify views drawn within the game's own canvas.
const foreground = String.raw`focus=$(dumpsys window | grep '^[[:space:]]*mCurrentFocus=')
[ "$(printf '%s\n' "$focus" | wc -l)" -eq 1 ] && printf '%s\n' "$focus" |
  sed -nE 's@^[[:space:]]*mCurrentFocus=Window[{][[:xdigit:]]+ u[0-9]+ ([[:alnum:]_.]+/[[:alnum:]_.$]+)[}][[:space:]]*$@\1@p' |
  grep -Eiv 'login|signin|sign_in|auth|credential|register|consent|permission|account|password|verification|passkey|billing|payment|checkout|purchase|wallet|webview' |
  cut -d/ -f1`;

class SessionError extends Error {}

export function phoneTransport(env) {
  const mode = env.RADAR_PHONE_TRANSPORT || 'openapi';
  if (mode === 'openapi') return mode;
  if (mode !== 'private-adb' || env.RADAR_PRIVATE_WINDOW !== 'unattended' ||
      typeof env.RADAR_DEVICE_SHA256 !== 'string' || !/^[a-f0-9]{64}$/.test(env.RADAR_DEVICE_SHA256) ||
      env.RADAR_ALI_KEY_ID || env.RADAR_ALI_KEY_SECRET || (env.RADAR_SCREEN_BACKEND || 'offline') !== 'offline') {
    throw new SessionError('请检查私网云手机巡检配置');
  }
  return mode;
}

export function inPrivateWindow({ day, time }, expectedDay) {
  return day === expectedDay && time >= '09:10' && time < '09:25';
}

// Android launchers need not declare DEFAULT. "am start -p" can fail even
// with a valid desktop icon. Resolve exactly one MAIN/LAUNCHER component on
// the phone and keep its name out of logs, shell source and model inputs.
function launchCommand(pkg) {
  return [
    'p=' + pkg,
    'a=$(cmd package query-activities --brief --components -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p "$p") || exit 1',
    '[ "${a%%/*}" = "$p" ] && [ "${a#*/}" != "$a" ] || exit 1',
    "case \"${a#*/}\" in ''|*[!A-Za-z0-9_.$]*) exit 1;; esac",
    'am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n "$a"',
  ].join('\n');
}

/** Opens the declared launcher once. No taps, screen navigation or purchases. */
export async function inspectGame(game, {
  env = process.env, paused = () => false, client, wait = sleep,
  capture = takeScreenshot, analyze, storeEvents = [], now = () => new Date(),
} = {}) {
  try {
    const target = targets.get(game?.id);
    const backend = env.RADAR_SCREEN_BACKEND || 'offline';
    if (!['offline', 'qwen-hk'].includes(backend)) throw new SessionError('未知的画面识别方式');
    const read = analyze ?? (backend === 'offline' ? readOfflineScreen : readScreen);
    const enabled = (env.RADAR_SCREEN_GAMES || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!target || game.pkg !== target.pkg || !/^[a-z0-9_.]+$/.test(target.pkg) ||
        !enabled.includes(target.id) || enabled.some(id => !targets.has(id))) {
      throw new SessionError('未启用此游戏的云手机巡检');
    }
    const isPrivate = phoneTransport(env) === 'private-adb';
    const day = isPrivate ? clock(now()).day : undefined;
    function active() {
      if (paused() !== false) throw new SessionError('已暂停云手机巡检');
      if (isPrivate && !inPrivateWindow(clock(now()), day)) throw new SessionError('不在私网巡检时段内');
    }
    async function step(run) {
      active();
      const result = await run();
      active();
      return result;
    }
    if (isPrivate) {
      active();
      const device = client ?? (await import('./private-phone.mjs')).privatePhone({ env, active });
      async function confirm(operation) {
        if (await step(operation) !== true) throw new SessionError('私网设备状态无法确认');
      }
      async function checkGame() {
        await confirm(() => device.checkIdle());
        await confirm(() => device.foreground(target));
      }
      await confirm(() => device.checkIdle());
      await confirm(() => device.launch(target));
      // Switching tasks can refresh Android's no-change-lights timer.
      // Leave the 60 s inactivity guard intact and wait for a quiet frame.
      await step(() => wait(75_000));
      await checkGame();
      const image = await step(() => device.capture(target));
      await checkGame();
      if (!Buffer.isBuffer(image) || !image.length) throw new SessionError('未收到云手机画面');
      // Local OCR only. Do not pass credentials or fall back to the external reader.
      try {
        return await step(() => (analyze ?? readOfflineScreen)(target, image, { storeEvents }));
      } catch (error) {
        active();
        if (error?.code !== 'OCR_UNCERTAIN') throw error;
        throw Object.assign(new SessionError('首屏未确认活动'), { code: 'SCREEN_UNCONFIRMED' });
      } finally { image.fill(0); }
    }
    const { RADAR_ALI_KEY_ID: id, RADAR_ALI_KEY_SECRET: secret, RADAR_PHONE_ID: phone } = env;
    if (!id?.trim() || !secret?.trim() || !/^acp-[a-zA-Z0-9-]{1,80}$/.test(phone)) {
      throw new SessionError('云手机凭据或实例配置不完整');
    }
    // No device access when the external reader is unavailable. The actual
    // reservation is a separate atomic check immediately before the HTTP call.
    if (backend === 'qwen-hk') {
      checkQwen(env);
      if (!budgetStatus(env.RADAR_DATA).canReserve) throw new SessionError('视觉模型预算不可用');
    }
    const api = client ?? new eds.default({
      accessKeyId: id.trim(), accessKeySecret: secret.trim(),
      endpoint: 'eds-aic.cn-shanghai.aliyuncs.com', regionId: 'cn-shanghai',
      connectTimeout: 4000, readTimeout: 8000,
    });

    async function requireIdle() {
      const { body } = await step(() => api.describeAndroidInstances(new eds.DescribeAndroidInstancesRequest({
        bizRegionId: 'cn-hongkong', androidInstanceIds: [phone],
      })));
      const items = body?.instanceModel;
      const device = items?.[0];
      if (items?.length !== 1 || device?.androidInstanceId !== phone ||
          (device.regionId && device.regionId !== 'cn-hongkong') ||
          device.androidInstanceStatus !== 'RUNNING' || device.sessionStatus !== 'disConnect') {
        throw new SessionError('设备忙或云手机会话无法确认');
      }
    }
    async function runCommand(commandContent) {
      const { body } = await step(() => api.runSyncCommand(new eds.RunSyncCommandRequest({
        instanceIds: [phone], commandContent, contentEncoding: 'PlainText', waitTime: 3000,
      })));
      const result = body?.data?.[0];
      if (body?.data?.length !== 1 || result?.instanceId !== phone ||
          !/^success$/i.test(result.invocationStatus)) throw new SessionError('设备命令未确认成功');
      return result.output?.trim() || '';
    }
    async function requireGame() {
      await requireIdle();
      if (await runCommand(foreground) !== target.pkg) throw new SessionError('无法确认游戏前台画面');
    }

    await requireIdle();
    const start = await runCommand(launchCommand(target.pkg));
    if (!start.startsWith('Starting: Intent {') || !start.includes(' cmp=' + target.pkg + '/') ||
        /error|exception|failure|unable to resolve/i.test(start)) {
      throw new SessionError('未能确认游戏的唯一桌面启动入口');
    }
    await step(() => wait(30_000));
    await requireGame();
    const screenshotClient = {
      createScreenshot: req => step(() => api.createScreenshot(req)),
      describeTasks: req => step(() => api.describeTasks(req)),
    };
    const image = await step(() => capture({ env, client: screenshotClient }));
    await requireGame();
    return await step(() => read(target, image, { env, paused, storeEvents }));
  } catch (error) {
    if (error instanceof SessionError) throw error;
    // Neither OpenAPI diagnostics, signed URLs, nor model responses leave this module.
    throw new SessionError('云手机巡检失败或画面无法确认');
  }
}
