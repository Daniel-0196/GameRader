import { execFile as exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { games } from './history.mjs';

const execute = promisify(exec);
const address = '10.97.42.2';
const serial = address + ':5555';
const maxImage = 10 * 1024 * 1024;
const packages = new Map(games.filter(g => ['flambe', 'yumtopia', 'seaside'].includes(g.id))
  .map(g => [g.id, g.pkg]));
const safeBeforeLaunch = new Set([...packages.values(), 'com.android.launcher3', 'com.android.launcher']);
const sensitive = /login|signin|sign_in|auth|credential|register|consent|permission|account|password|verification|passkey|billing|payment|checkout|purchase|wallet|webview/i;
const launcher = '-a android.intent.action.MAIN -c android.intent.category.LAUNCHER';
const existingActivity = new Set([
  'Warning: Activity not started, its current task has been brought to the front',
  'Warning: Activity not started, intent has been delivered to currently running top-most instance.',
]);

function ensure(value) {
  if (!value) throw Error();
}

// Only these selected lines leave Android. Never transmit full window or power dumps.
const power = "dumpsys power | grep -E '^[[:space:]]*(mWakefulness|(mLast|last)UserActivityTime(NoChangeLights)?)='";
const lock = "dumpsys window policy | grep -E '^[[:space:]]*(showing|inputRestricted)='";
const focus = "dumpsys window | grep '^[[:space:]]*mCurrentFocus='";

function checkPower(text) {
  const fields = new Set();
  let prefix;
  for (const line of text.split('\n')) {
    const [, key, value] = /^(\w+)=(.+)$/.exec(line.trim()) || [];
    ensure(key && !fields.has(key));
    fields.add(key);
    if (key === 'mWakefulness') {
      ensure(value === 'Awake');
    } else {
      // Android 12 reports these ages per power group. Require one full pair
      // from a single format. Mixed spellings or multiple groups are ambiguous.
      const match = /^(mLast|last)UserActivityTime(NoChangeLights)?$/.exec(key);
      ensure(match && (!prefix || prefix === match[1]));
      prefix = match[1];
      const age = /^\d+ \((\d{1,15}) ms ago\)$/.exec(value);
      ensure(age && Number(age[1]) >= 60_000);
    }
  }
  ensure(fields.size === 3);
}

function checkPng(image) {
  ensure(Buffer.isBuffer(image) && image.length <= maxImage &&
    image.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
  let pixels = false;
  for (let at = 8, n = 0; at + 12 <= image.length && n++ < 4096;) {
    const len = image.readUInt32BE(at);
    const end = at + 8 + len;
    ensure(end + 4 <= image.length && crc32(image.subarray(at + 4, end)) === image.readUInt32BE(end));
    const type = image.toString('latin1', at + 4, at + 8);
    if (at === 8) {
      ensure(type === 'IHDR' && len === 13 && image[24] === 8 && [2, 6].includes(image[25]) &&
        image[26] === 0 && image[27] === 0 && image[28] === 0);
      const w = image.readUInt32BE(16), h = image.readUInt32BE(20);
      ensure(w > 0 && h > 0 && w <= 4096 && h <= 4096 && w * h <= 8_000_000);
    } else if (type === 'IEND') {
      ensure(len === 0 && pixels && end + 4 === image.length);
      return image;
    } else if (type === 'IDAT') {
      pixels ||= len > 0;
    } else {
      ensure(!pixels && ['bKGD','sRGB','gAMA','cHRM','sBIT','pHYs'].includes(type));
    }
    at = end + 4;
  }
  throw Error();
}

/**
 * Requires a dedicated local ADB daemon already paired with the server's
 * private key. checkIdle reconnects only the pinned peer before a scheduled
 * run. No network setup, device selection, taps or key management.
 * Android cannot prove that the human Wuying client is disconnected. Use this
 * only in a manually reserved exclusive window and pause before taking over.
 * execFile is the promisified form of node:child_process.execFile for offline tests.
 */
export function privatePhone({ env = process.env, execFile = execute, active = () => {} } = {}) {
  const digest = env.RADAR_DEVICE_SHA256;
  function allowed() {
    ensure(active() !== false);
    ensure(env.RADAR_PRIVATE_WINDOW === 'unattended' && typeof digest === 'string' &&
      /^[a-f0-9]{64}$/.test(digest) && digest === env.RADAR_DEVICE_SHA256);
  }
  async function run(file, args, maxBuffer, timeout, isLaunch = false) {
    allowed();
    const { stdout, stderr } = await execFile(file, args, {
      encoding: 'buffer', timeout, maxBuffer, killSignal: 'SIGKILL', shell: false, cwd: '/',
      env: { LANG: 'C', PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
    });
    allowed();
    // Android 12 am start emits these exact notices on stderr for an existing
    // task. Still require the component receipt and foreground around capture.
    if (stderr?.length) ensure(isLaunch && existingActivity.has(stderr.toString('utf8').trim()));
    ensure(Buffer.isBuffer(stdout) && stdout.length <= maxBuffer);
    return stdout;
  }
  async function checkRoute() {
    const route = await run('/usr/sbin/ip', ['route', 'get', address], 1024, 2000);
    ensure(/^10\.97\.42\.2 dev grphone src 10\.97\.42\.1(?: uid \d+)?(?:\s+cache)?$/.test(
      route.toString('utf8').trim()));
  }
  async function adb(args, image = false) {
    await checkRoute();
    const output = await run('/usr/bin/adb', ['-s', serial, ...args], image ? maxImage : 4096, image ? 12_000 : 5000);
    return image ? output : output.toString('utf8').trim();
  }
  async function idle() {
    const id = await adb(['shell', 'settings', 'get', 'secure', 'android_id']);
    ensure(/^[a-f0-9]{16}$/i.test(id) && !/^0+$/.test(id) &&
      createHash('sha256').update(id).digest('hex') === digest);
    const state = await adb(['shell', lock]);
    ensure(state.split('\n').map(l => l.trim()).sort().join('\n') === 'inputRestricted=false\nshowing=false');
    checkPower(await adb(['shell', power]));
  }
  async function focused() {
    await idle();
    const line = await adb(['shell', focus]);
    const result = /^mCurrentFocus=Window\{[\da-fA-F]+ u0 ([\w.]+)\/([\w.$]+)\}$/.exec(line);
    ensure(result && !sensitive.test(result[2]));
    return result[1];
  }
  function target(game) {
    const pkg = packages.get(game?.id);
    ensure(pkg && pkg === game.pkg && /^[a-z0-9_.]+$/.test(pkg));
    return pkg;
  }
  // Drop all child diagnostics, raw Android output, command lines and device IDs.
  async function guarded(operation) {
    try {
      return await operation();
    } catch {
      throw Error('私网云手机不可用、非空闲或画面未确认');
    }
  }
  return Object.freeze({
    async checkIdle() {
      return guarded(async () => {
        await checkRoute();
        const connected = await run('/usr/bin/adb', ['connect', serial], 1024, 6000);
        ensure(['connected to ' + serial, 'already connected to ' + serial].includes(connected.toString('utf8').trim()));
        await idle();
        return true;
      });
    },
    async launch(game) {
      return guarded(async () => {
        const pkg = target(game);
        ensure(safeBeforeLaunch.has(await focused()));
        // Resolve the unique launcher on Android. Never interpolate its output in a shell command.
        const cmd = [
          'p=' + pkg,
          'a=$(cmd package query-activities --brief --components ' + launcher + ' -p "$p") || exit 1',
          '[ "${a%%/*}" = "$p" ] && [ "${a#*/}" != "$a" ] || exit 1',
          "case \"${a#*/}\" in ''|*[!A-Za-z0-9_.$]*) exit 1;; esac",
          'am start ' + launcher + ' -n "$a"',
        ].join('\n');
        await checkRoute();
        const response = await run('/usr/bin/adb', ['-s', serial, 'shell', cmd], 4096, 5000, true);
        const [started, ...notices] = response.toString('utf8').trim().split(/\r?\n/);
        ensure(!notices.length || (notices.length === 1 && existingActivity.has(notices[0])));
        ensure(started.startsWith('Starting: Intent {') && started.includes(' cmp=' + pkg + '/') &&
          !/error|exception|failure|unable to resolve/i.test(started));
        return true;
      });
    },
    async foreground(game) {
      return guarded(async () => {
        ensure(target(game) === await focused());
        return true;
      });
    },
    async visibleGame() {
      return guarded(async () => {
        const pkg = await focused();
        const enabled = (env.RADAR_SCREEN_GAMES || '').split(',').map(s=>s.trim());
        for (const [id, name] of packages) if (pkg === name && enabled.includes(id)) return id;
        return null;
      });
    },
    async capture(game) {
      return guarded(async () => {
        const pkg = target(game);
        ensure(await focused() === pkg);
        const image = await adb(['exec-out', 'screencap', '-p'], true);
        try {
          checkPng(image);
          ensure(await focused() === pkg);
          return image;
        } catch (error) {
          image.fill(0);
          throw error;
        }
      });
    },
  });
}
