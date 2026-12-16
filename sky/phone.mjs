// Fast, hardened Private-ADB Cloud Phone driver for SkyEngine.
// Keeps WireGuard route pinning, Android ID SHA-256 verification, sensitive-window
// blocking, and human-takeover detection WITHOUT the legacy 68.5s blind sleep.
import { execFile as exec, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { adbTcpExec, createAdbShell, probeAdbTcp } from './adb-fast.mjs';
import { SKY_GAMES } from './catalog.mjs';
import { decodePng, parseRawScreencap } from './pixels.mjs';

const execute = promisify(exec);
const ADDRESS = '10.97.42.2';
const SERIAL = ADDRESS + ':5555';
const MAX_RAW_BUFFER = 8 * 1024 * 1024;
const LAUNCHER = '-a android.intent.action.MAIN -c android.intent.category.LAUNCHER';

const SENSITIVE_WINDOW = /login|signin|sign_in|auth|credential|register|consent|permission|account|password|verification|passkey|billing|payment|checkout|purchase|wallet|webview|proxybilling/i;
const EXISTING_ACTIVITY = new Set([
  'Warning: Activity not started, its current task has been brought to the front',
  'Warning: Activity not started, intent has been delivered to currently running top-most instance.',
]);

// Single batched read-only state probe (~50ms total instead of 400ms across 4 calls)
const STATE_CMD = [
  "dumpsys window policy | grep -E '^[[:space:]]*(showing|inputRestricted)='",
  "dumpsys power | grep -E '^[[:space:]]*(mWakefulness|(mLast|last)UserActivityTime(NoChangeLights)?)='",
  "dumpsys window | grep '^[[:space:]]*mCurrentFocus='",
].join('\n');

function ensure(ok, code = 'PHONE_GUARD') {
  if (!ok) {
    const err = new Error(code);
    err.code = code;
    throw err;
  }
}

export function parsePhoneState(text) {
  let showing = null, inputRestricted = null, wakefulness = null;
  let activityTs = null, activityAgeMs = null, focusLine = null;
  let pkg = null, activity = null;

  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('showing=')) {
      showing = line.slice(8);
    } else if (line.startsWith('inputRestricted=')) {
      inputRestricted = line.slice(16);
    } else if (line.startsWith('mWakefulness=')) {
      wakefulness = line.slice(13);
    } else if (/^(?:mLast|last)UserActivityTime=/.test(line)) {
      const m = /=(\d+)\s+\((\d{1,15})\s+ms ago\)$/.exec(line);
      if (m && activityTs === null) {
        activityTs = Number(m[1]);
        activityAgeMs = Number(m[2]);
      }
    } else if (line.startsWith('mCurrentFocus=')) {
      focusLine = line;
      const m = /^mCurrentFocus=Window\{[\da-fA-F]+ u0 ([\w.]+)\/([\w.$]+)\}$/.exec(line);
      if (m) {
        pkg = m[1];
        activity = m[2];
      }
    }
  }
  const unlocked = showing === 'false' && inputRestricted === 'false';
  const awake = wakefulness === 'Awake';
  const sensitive = Boolean(activity && SENSITIVE_WINDOW.test(activity));
  return { unlocked, awake, activityTs, activityAgeMs, focusLine, pkg, activity, sensitive };
}

function sanitizeHudText(s, max = 72) {
  return String(s || '')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff .,:;/_()+\-%\[\]→|·!¥]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function buildHudBroadcastCmd({ text = '', tier = '', act = '', x1 = -1, y1 = -1, x2 = -1, y2 = -1, dur = 360 } = {}) {
  const safeTxt = sanitizeHudText(text, 72);
  const safeTier = sanitizeHudText(tier, 16);
  const safeAct = sanitizeHudText(act, 12);
  const parts = [
    'am broadcast -a com.gamerader.hud.EVENT -p com.gamerader.hud',
    `--es txt '${safeTxt}'`,
    `--es tier '${safeTier}'`,
    `--es act '${safeAct}'`,
    `--ei x1 ${Math.round(x1)}`,
    `--ei y1 ${Math.round(y1)}`,
    `--ei x2 ${Math.round(x2)}`,
    `--ei y2 ${Math.round(y2)}`,
    `--ei dur ${Math.round(dur)}`,
  ];
  return `(${parts.join(' ')} >/dev/null 2>&1 &)`;
}

export function createSkyPhone({
  env = process.env,
  execFile = execute,
  active = () => true,
  remaining = () => 95_000,
  sleep = wait,
  captureMode = 'png', // 'png' (fastest & lowest RAM over WireGuard) | 'raw' | 'auto'
  sessionFile = 'observer/sky-session.json',
} = {}) {
  const packages = new Map(SKY_GAMES.map(g => [g.id, g.pkg]));
  const digest = env.RADAR_DEVICE_SHA256;

  const isRealExec = execFile === execute;
  let useTcpAdb = false;
  let persistentShell = null;
  let peakTransportMode = 'cli-adb';
  let sessionVerified = false;
  let lastOwnActivityTs = null;
  let preferredCapture = captureMode === 'auto' ? null : captureMode;
  let routeCheckedAt = 0;
  let lastStateCache = null;
  let lastStateAt = 0;

  function loadSavedActivity() {
    if (!sessionFile) return null;
    try {
      const st = lstatSync(sessionFile, { throwIfNoEntry: false });
      if (!st?.isFile() || st.size > 1024) return null;
      const obj = JSON.parse(readFileSync(sessionFile, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }));
      if (Number.isSafeInteger(obj?.lastOwnActivityTs) && Number.isSafeInteger(obj?.savedAtMs)) {
        return obj;
      }
    } catch { /* ignore */ }
    return null;
  }

  function saveOwnActivity(ts) {
    if (!sessionFile || !Number.isSafeInteger(ts)) return;
    try {
      const dir = dirname(sessionFile);
      if (dir && dir !== '.' && !lstatSync(dir, { throwIfNoEntry: false })) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const tmp = `${sessionFile}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ lastOwnActivityTs: ts, savedAtMs: Date.now() }) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      renameSync(tmp, sessionFile);
    } catch { /* best effort */ }
  }

  function checkAllowed() {
    ensure(active() !== false, 'SESSION_INACTIVE');
    ensure(
      env.RADAR_PRIVATE_WINDOW === 'unattended' &&
      typeof digest === 'string' &&
      /^[a-f0-9]{64}$/.test(digest),
      'DEVICE_POLICY',
    );
  }

  async function runCmd(file, args, maxBuffer = 8192, timeout = 5000, isLaunch = false) {
    checkAllowed();
    const bounded = Math.min(timeout, Math.floor(remaining()));
    ensure(Number.isSafeInteger(bounded) && bounded > 200, 'DEADLINE');
    const { stdout, stderr } = await execFile(file, args, {
      encoding: 'buffer',
      timeout: bounded,
      maxBuffer,
      killSignal: 'SIGKILL',
      shell: false,
      cwd: '/',
      env: { LANG: 'C', PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
    });
    checkAllowed();
    if (stderr?.length) {
      const msg = stderr.toString('utf8').trim();
      ensure(isLaunch && EXISTING_ACTIVITY.has(msg), 'ADB_STDERR');
    }
    return stdout;
  }

  async function checkRoute(force = false) {
    const now = performance.now();
    if (!force && now - routeCheckedAt < 1500) return;
    const out = await runCmd('/usr/sbin/ip', ['route', 'get', ADDRESS], 1024, 2000);
    ensure(
      /^10\.97\.42\.2 dev grphone src 10\.97\.42\.1(?: uid \d+)?(?:\s+cache)?$/.test(
        out.toString('utf8').trim(),
      ),
      'ROUTE_MISMATCH',
    );
    routeCheckedAt = now;
  }

  async function adb(args, { binary = false, timeout = 5000, maxBuffer = 8192, isLaunch = false, forceRoute = false } = {}) {
    await checkRoute(forceRoute);
    // 1. Persistent non-PTY Android /system/bin/sh stream over 127.0.0.1:5037 (0 fork, 0 handshake, 0 sh spawn!)
    if (persistentShell?.alive && !binary && !isLaunch && args[0] === 'shell') {
      const cmd = args.slice(1).join(' ');
      try {
        checkAllowed();
        const bounded = Math.min(timeout, Math.floor(remaining()));
        ensure(Number.isSafeInteger(bounded) && bounded > 200, 'DEADLINE');
        const res = await persistentShell.exec(cmd, { timeoutMs: bounded, maxBuffer: Math.max(maxBuffer, 65536) });
        checkAllowed();
        return res.stdout.trim();
      } catch {
        try { persistentShell.close(); } catch { /* ignore */ }
        persistentShell = null;
      }
    }
    // 2. Direct one-shot local TCP ADB protocol path (zero /usr/bin/adb fork/exec overhead!)
    if (useTcpAdb && !isLaunch && (args[0] === 'shell' || args[0] === 'exec-out')) {
      const cmd = args.slice(1).join(' ');
      const service = args[0] === 'exec-out' ? `exec:${cmd}` : `shell:${cmd}`;
      try {
        checkAllowed();
        const bounded = Math.min(timeout, Math.floor(remaining()));
        ensure(Number.isSafeInteger(bounded) && bounded > 200, 'DEADLINE');
        const out = await adbTcpExec(SERIAL, service, { timeoutMs: bounded, maxBuffer });
        checkAllowed();
        return binary ? out : out.toString('utf8').trim();
      } catch {
        // Transparent fallback to CLI adb on any transient socket issue
        useTcpAdb = false;
      }
    }
    const out = await runCmd('/usr/bin/adb', ['-s', SERIAL, ...args], maxBuffer, timeout, isLaunch);
    return binary ? out : out.toString('utf8').trim();
  }

  /**
   * Execute an input command AND immediately sample post-action phone state inside ONE single
   * shell round-trip (eliminates ~150-250ms extra ADB trip per tap/drag/volley!).
   */
  async function execActionAndRefresh(actionCmd, { timeout = 9000, forceRoute = false, hud = null } = {}) {
    const t0 = performance.now();
    if (useTcpAdb || persistentShell?.alive) {
      const hudLine = hud ? buildHudBroadcastCmd(hud) + '\n' : '';
      const fused = `${hudLine}(${actionCmd}) >/dev/null 2>&1\n__rp_rc=$?\nprintf '__RP_RC=%d__\\n' "$__rp_rc"\n${STATE_CMD}`;
      const raw = await adb(['shell', fused], { timeout, forceRoute, maxBuffer: 32768 });
      const actMs = Math.round(performance.now() - t0);
      const sentAt = new Date().toISOString();
      const m = /__RP_RC=(\d+)__/.exec(raw);
      const ok = m ? m[1] === '0' : false;
      const st = parsePhoneState(raw);
      if (st.activityTs !== null) {
        lastOwnActivityTs = st.activityTs;
        saveOwnActivity(st.activityTs);
      }
      lastStateCache = st;
      lastStateAt = performance.now();
      return { ok, actMs, sentAt, after: st };
    }
    const out = await adb(['shell', actionCmd], { timeout, forceRoute });
    const actMs = Math.round(performance.now() - t0);
    const sentAt = new Date().toISOString();
    const after = await refreshOwnActivityTs();
    return { ok: out.length === 0, actMs, sentAt, after };
  }

  async function verifyIdentity() {
    const id = await adb(['shell', 'settings', 'get', 'secure', 'android_id'], { forceRoute: true });
    ensure(
      /^[a-f0-9]{16}$/i.test(id) &&
      !/^0+$/.test(id) &&
      createHash('sha256').update(id).digest('hex') === digest,
      'IDENTITY_MISMATCH',
    );
  }

  async function readState({ requireInitialIdle = false, checkTakeover = true, maxCacheMs = 0 } = {}) {
    if (!requireInitialIdle && maxCacheMs > 0 && lastStateCache && (performance.now() - lastStateAt) <= maxCacheMs) {
      return lastStateCache;
    }
    const raw = await adb(['shell', STATE_CMD]);
    const st = parsePhoneState(raw);
    ensure(st.unlocked && st.awake, 'PHONE_LOCKED_OR_ASLEEP');
    if (requireInitialIdle) {
      const idleOk = st.activityAgeMs !== null && st.activityAgeMs >= 60_000;
      const prev = !idleOk ? loadSavedActivity() : null;
      const recentOwnOk = Boolean(
        prev &&
        st.activityTs !== null &&
        Date.now() - prev.savedAtMs >= 0 &&
        Date.now() - prev.savedAtMs <= 180_000 &&
        Math.abs(st.activityTs - prev.lastOwnActivityTs) <= 1800,
      );
      ensure(idleOk || recentOwnOk, 'PHONE_NOT_IDLE');
      lastOwnActivityTs = st.activityTs;
    } else if (checkTakeover && lastOwnActivityTs !== null && st.activityTs !== null) {
      // Detect unexpected human touch between our own inputs!
      // Allow small clock jitter (<= 1800ms) from Android power stats latency.
      if (st.activityTs > lastOwnActivityTs + 1800) {
        ensure(false, 'HUMAN_TAKEOVER');
      }
    }
    lastStateCache = st;
    lastStateAt = performance.now();
    return st;
  }

  async function refreshOwnActivityTs() {
    const raw = await adb(['shell', STATE_CMD]);
    const st = parsePhoneState(raw);
    if (st.activityTs !== null) {
      lastOwnActivityTs = st.activityTs;
      saveOwnActivity(st.activityTs);
    }
    lastStateCache = st;
    lastStateAt = performance.now();
    return st;
  }

  function targetPkg(game) {
    const pkg = packages.get(game?.id);
    ensure(pkg && pkg === game.pkg && /^[a-z0-9_.]+$/.test(pkg), 'UNPINNED_GAME');
    return pkg;
  }

  async function captureRawOnce() {
    const t0 = performance.now();
    const buf = await adb(['exec-out', 'screencap'], { binary: true, timeout: 8000, maxBuffer: MAX_RAW_BUFFER });
    try {
      const frame = parseRawScreencap(buf);
      return { ...frame, captureMs: Math.round(performance.now() - t0), mode: 'raw' };
    } finally {
      buf.fill(0);
    }
  }

  async function capturePngOnce() {
    const t0 = performance.now();
    const buf = await adb(['exec-out', 'screencap', '-p'], { binary: true, timeout: 14000, maxBuffer: MAX_RAW_BUFFER });
    try {
      // Decode directly into 360x640 RGB (0.69 MiB vs 2.76 MiB) while preserving origWidth/origHeight (720x1280)
      const frame = decodePng(buf, { halfRes: true });
      return { ...frame, captureMs: Math.round(performance.now() - t0), mode: 'png' };
    } finally {
      buf.fill(0);
    }
  }

  return {
    async beginSession() {
      await checkRoute(true);
      const conn = await runCmd('/usr/bin/adb', ['connect', SERIAL], 1024, 6000);
      const msg = conn.toString('utf8').trim();
      ensure(msg === 'connected to ' + SERIAL || msg === 'already connected to ' + SERIAL, 'ADB_CONNECT_FAIL');
      if (isRealExec) {
        useTcpAdb = await probeAdbTcp(250);
        if (useTcpAdb) {
          peakTransportMode = 'tcp-adb';
          try {
            persistentShell = await createAdbShell(SERIAL, { connectTimeoutMs: 1800 });
            peakTransportMode = 'persistent-shell';
          } catch {
            persistentShell = null;
          }
        }
      }
      await verifyIdentity();
      const st = await readState({ requireInitialIdle: true });
      sessionVerified = true;
      return st;
    },

    async getState() {
      ensure(sessionVerified, 'NO_SESSION');
      return readState({ checkTakeover: true });
    },

    async forceRestart(game) {
      ensure(sessionVerified, 'NO_SESSION');
      const pkg = targetPkg(game);
      await readState({ checkTakeover: true });
      await adb(['shell', 'am', 'force-stop', pkg], { forceRoute: true, timeout: 5000 });
      await sleep(800);
      await refreshOwnActivityTs();
      return this.launch(game);
    },

    async launch(game) {
      ensure(sessionVerified, 'NO_SESSION');
      const pkg = targetPkg(game);
      const st = await readState({ checkTakeover: true });
      if (st.pkg === pkg && !st.sensitive) {
        return { launched: false, alreadyForeground: true, focus: st.focusLine };
      }
      const cmd = [
        'p=' + pkg,
        'a=$(cmd package query-activities --brief --components ' + LAUNCHER + ' -p "$p") || exit 1',
        '[ "${a%%/*}" = "$p" ] && [ "${a#*/}" != "$a" ] || exit 1',
        "case \"${a#*/}\" in ''|*[!A-Za-z0-9_.$]*) exit 1;; esac",
        'am start ' + LAUNCHER + ' -n "$a"',
      ].join('\n');
      const out = await adb(['shell', cmd], { isLaunch: true, forceRoute: true });
      const firstLine = out.split(/\r?\n/)[0] || '';
      ensure(
        firstLine.startsWith('Starting: Intent {') &&
        firstLine.includes(' cmp=' + pkg + '/') &&
        !/error|exception|failure|unable to resolve/i.test(firstLine),
        'LAUNCH_FAILED',
      );
      await sleep(300);
      const after = await refreshOwnActivityTs();
      return { launched: true, alreadyForeground: false, focus: after.focusLine };
    },

    async capture(game) {
      ensure(sessionVerified, 'NO_SESSION');
      const pkg = targetPkg(game);
      // Fast pre-check reuses <650ms state cache; post-capture ALWAYS performs fresh takeover & sensitive check!
      const before = await readState({ checkTakeover: true, maxCacheMs: 650 });
      ensure(before.pkg === pkg && !before.sensitive, 'WRONG_FOREGROUND');

      let frame;
      if (preferredCapture === 'raw') {
        try {
          frame = await captureRawOnce();
        } catch {
          preferredCapture = 'png';
          frame = await capturePngOnce();
        }
      } else if (preferredCapture === 'png') {
        frame = await capturePngOnce();
      } else {
        // Auto-benchmark raw vs png once per session to pick fastest on this link!
        let rawRes = null, pngRes = null;
        try { rawRes = await captureRawOnce(); } catch { rawRes = null; }
        try { pngRes = await capturePngOnce(); } catch { pngRes = null; }
        if (rawRes && pngRes) {
          if (rawRes.captureMs <= pngRes.captureMs) {
            preferredCapture = 'raw';
            pngRes.rgb.fill(0);
            frame = rawRes;
          } else {
            preferredCapture = 'png';
            rawRes.rgb.fill(0);
            frame = pngRes;
          }
          frame.benchmark = { rawMs: rawRes.captureMs, pngMs: pngRes.captureMs, chosen: preferredCapture };
        } else if (rawRes) {
          preferredCapture = 'raw';
          frame = rawRes;
        } else if (pngRes) {
          preferredCapture = 'png';
          frame = pngRes;
        } else {
          ensure(false, 'CAPTURE_FAILED');
        }
      }

      const after = await readState({ checkTakeover: true });
      if (after.pkg !== pkg || after.sensitive) {
        frame.rgb.fill(0);
        ensure(false, 'FOREGROUND_CHANGED');
      }
      return frame;
    },

    async tap(game, x, y, hud = null) {
      ensure(sessionVerified, 'NO_SESSION');
      const pkg = targetPkg(game);
      const ix = Math.round(x), iy = Math.round(y);
      ensure(ix >= 10 && ix <= 710 && iy >= 32 && iy <= 1250, 'COORDS_OUT_OF_BOUNDS');
      const before = await readState({ checkTakeover: true, maxCacheMs: 750 });
      ensure(before.pkg === pkg && !before.sensitive, 'WRONG_FOREGROUND');
      const hudArg = hud ? { ...hud, act: 'tap', x1: ix, y1: iy, x2: ix, y2: iy, dur: 240 } : null;
      const { ok, actMs, sentAt, after } = await execActionAndRefresh(`input tap ${ix} ${iy}`, { timeout: 8000, hud: hudArg });
      return {
        ok,
        kind: 'tap',
        coords: [ix, iy],
        sentAt,
        actMs,
        focusBefore: before.pkg,
        focusAfter: after.pkg,
      };
    },

    async drag(game, x1, y1, x2, y2, durationMs = 340, hud = null) {
      ensure(sessionVerified, 'NO_SESSION');
      const pkg = targetPkg(game);
      const ix1 = Math.round(x1), iy1 = Math.round(y1);
      const ix2 = Math.round(x2), iy2 = Math.round(y2);
      const dur = Math.max(180, Math.min(1200, Math.round(durationMs)));
      ensure(
        ix1 >= 10 && ix1 <= 710 && ix2 >= 10 && ix2 <= 710 &&
        iy1 >= 32 && iy1 <= 1250 && iy2 >= 32 && iy2 <= 1250 &&
        Math.hypot(ix2 - ix1, iy2 - iy1) >= 24,
        'DRAG_OUT_OF_BOUNDS',
      );
      const before = await readState({ checkTakeover: true, maxCacheMs: 750 });
      ensure(before.pkg === pkg && !before.sensitive, 'WRONG_FOREGROUND');
      const hudArg = hud ? { ...hud, act: 'drag', x1: ix1, y1: iy1, x2: ix2, y2: iy2, dur } : null;
      const { ok, actMs, sentAt, after } = await execActionAndRefresh(
        `input swipe ${ix1} ${iy1} ${ix2} ${iy2} ${dur}`,
        { timeout: 9000, hud: hudArg },
      );
      return {
        ok,
        kind: 'drag',
        coords: [ix1, iy1, ix2, iy2],
        durationMs: dur,
        sentAt,
        actMs,
        focusBefore: before.pkg,
        focusAfter: after.pkg,
      };
    },

    /**
     * SkyDive-grade multi-action volley: sends 2..4 validated taps/drags in ONE single ADB shell
     * round-trip (~0.5s/move total!) followed by fresh takeover & foreground verification.
     */
    async volley(game, actions, hud = null) {
      ensure(sessionVerified, 'NO_SESSION');
      const pkg = targetPkg(game);
      ensure(Array.isArray(actions) && actions.length >= 1 && actions.length <= 4, 'VOLLEY_BAD_LEN');
      const cmds = [];
      for (const a of actions) {
        if (a.kind === 'drag') {
          const ix1 = Math.round(a.x1), iy1 = Math.round(a.y1);
          const ix2 = Math.round(a.x2), iy2 = Math.round(a.y2);
          const dur = Math.max(180, Math.min(800, Math.round(a.durationMs || 320)));
          ensure(
            ix1 >= 10 && ix1 <= 710 && ix2 >= 10 && ix2 <= 710 &&
            iy1 >= 32 && iy1 <= 1250 && iy2 >= 32 && iy2 <= 1250 &&
            Math.hypot(ix2 - ix1, iy2 - iy1) >= 24,
            'DRAG_OUT_OF_BOUNDS',
          );
          cmds.push(`input swipe ${ix1} ${iy1} ${ix2} ${iy2} ${dur}`);
        } else if (a.kind === 'tap') {
          const ix = Math.round(a.x), iy = Math.round(a.y);
          ensure(ix >= 10 && ix <= 710 && iy >= 32 && iy <= 1250, 'COORDS_OUT_OF_BOUNDS');
          cmds.push(`input tap ${ix} ${iy}`);
        } else {
          ensure(false, 'VOLLEY_BAD_KIND');
        }
      }
      const before = await readState({ checkTakeover: true, maxCacheMs: 750 });
      ensure(before.pkg === pkg && !before.sensitive, 'WRONG_FOREGROUND');
      const script = cmds.join(' && sleep 0.08 && ');
      const firstAct = actions[0];
      const hudArg = hud ? {
        ...hud,
        act: firstAct.kind === 'drag' ? 'drag' : 'tap',
        x1: firstAct.kind === 'drag' ? firstAct.x1 : firstAct.x,
        y1: firstAct.kind === 'drag' ? firstAct.y1 : firstAct.y,
        x2: firstAct.kind === 'drag' ? firstAct.x2 : firstAct.x,
        y2: firstAct.kind === 'drag' ? firstAct.y2 : firstAct.y,
        dur: firstAct.durationMs || 280,
      } : null;
      const { ok, actMs, sentAt, after } = await execActionAndRefresh(script, { timeout: 10000, hud: hudArg });
      return {
        ok,
        kind: 'volley',
        count: actions.length,
        sentAt,
        actMs,
        focusBefore: before.pkg,
        focusAfter: after.pkg,
      };
    },

    async back(game) {
      ensure(sessionVerified, 'NO_SESSION');
      const pkg = targetPkg(game);
      const before = await readState({ checkTakeover: true });
      ensure(before.pkg === pkg && !before.sensitive, 'WRONG_FOREGROUND');
      const { ok, actMs, sentAt, after } = await execActionAndRefresh('input keyevent 4', { forceRoute: true, timeout: 5000 });
      return {
        ok,
        kind: 'back',
        sentAt,
        actMs,
        focusBefore: before.pkg,
        focusAfter: after.pkg,
      };
    },

    async probeInstalled(games = SKY_GAMES) {
      ensure(sessionVerified, 'NO_SESSION');
      // Single ultra-fast (~45ms) read-only package listing, zero stderr
      const out = await adb(['shell', 'pm list packages 2>/dev/null'], { timeout: 6000, maxBuffer: 65536 });
      const installedPkgs = new Set();
      for (const raw of out.split(/\r?\n/)) {
        const m = /^package:([a-zA-Z0-9_.]+)$/.exec(raw.trim());
        if (m) installedPkgs.add(m[1]);
      }
      return games.map(g => ({
        id: g.id,
        name: g.name,
        pkg: g.pkg,
        genre: g.genre,
        installed: installedPkgs.has(g.pkg),
        version: null,
      }));
    },

    /**
     * Record a real hardware-encoded H.264 gameplay clip directly from the cloud phone
     * (0% CPU on the HK Linux server!). Runs concurrently while gameplay executes; never throws.
     */
    startClip(game, { seconds = 14, bitRate = 280000, size = '368x640', maxBytes = 900 * 1024 } = {}) {
      if (!sessionVerified) return { finish: async () => null };
      let pkg;
      try { pkg = targetPkg(game); checkAllowed(); } catch { return { finish: async () => null }; }
      const sec = Math.max(4, Math.min(20, Math.round(seconds)));
      const bps = Math.max(150000, Math.min(800000, Math.round(bitRate)));
      const child = spawn('/usr/bin/adb', [
        '-s', SERIAL, 'exec-out', 'screenrecord',
        '--output-format=h264', '--size', size, '--time-limit', String(sec), '--bit-rate', String(bps), '-',
      ], {
        stdio: ['ignore', 'pipe', 'ignore'],
        cwd: '/',
        env: { LANG: 'C', PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
      });
      const chunks = [];
      let total = 0;
      let truncated = false;
      child.stdout.on('data', buf => {
        if (total + buf.length <= maxBytes) {
          chunks.push(buf);
          total += buf.length;
        } else {
          truncated = true;
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
      });
      const done = new Promise(resolve => {
        const guard = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, (sec + 5) * 1000);
        child.once('close', () => {
          clearTimeout(guard);
          if (total < 4096) return resolve(null);
          const h264 = Buffer.concat(chunks, total);
          // Validate H.264 Annex-B start code (00 00 00 01 or 00 00 01)
          const validNal = h264.length >= 4 && (h264.readUInt32BE(0) === 1 || h264.readUIntBE(0, 3) === 1);
          if (!validNal) { h264.fill(0); return resolve(null); }
          const [w, h] = size.split('x').map(Number);
          resolve({ h264, game: game.id, pkg, bytes: h264.length, seconds: sec, width: w, height: h, truncated });
        });
        child.once('error', () => { clearTimeout(guard); resolve(null); });
      });
      return {
        stop() { try { child.kill('SIGINT'); } catch { /* ignore */ } },
        finish: () => done,
      };
    },

    /**
     * Probe whether on-device RadarPilot v6.1 (`com.gamerader.pilot/.PilotAgentService`) is running
     * on the cloud phone so HK ECS can hand off high-speed gameplay while managing 7x24 rotation.
     */
    async probeV6Pilot() {
      if (!sessionVerified) return { active: false, ready: false };
      try {
        const out = await adb(
          ['shell', 'dumpsys activity services com.gamerader.pilot 2>/dev/null | grep -E "PilotAgentService|app=ProcessRecord"'],
          { timeout: 3500, maxBuffer: 8192 },
        );
        const hasSvc = /PilotAgentService/.test(out) && /ProcessRecord/.test(out);
        if (!hasSvc) return { active: false, ready: false };
        const st = await this.readV6Session();
        return {
          active: true,
          ready: st ? st.serviceReady !== false : true,
          version: st?.version || 'v6.1.0-native',
          state: st?.state || 'idle',
        };
      } catch {
        return { active: false, ready: false };
      }
    },

    /**
     * Send a strictly sanitized session control broadcast (`start` / `pause` / `status`)
     * to on-device RadarPilot-v6.apk.
     */
    async sendV6Control(cmd, { sessionId = '', gameId = '', gameName = '', genre = 'merge2', maxSteps = 12, budgetSec = 80, hint = '' } = {}) {
      ensure(sessionVerified, 'NO_SESSION');
      const safeCmd = ['start', 'pause', 'status'].includes(cmd) ? cmd : null;
      ensure(Boolean(safeCmd), 'INVALID_V6_CMD');
      const parts = [
        'am broadcast -a com.gamerader.pilot.CONTROL -p com.gamerader.pilot',
        `--es cmd '${safeCmd}'`,
      ];
      if (safeCmd === 'start') {
        const sid = String(sessionId || `ecs-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
        const gid = String(gameId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
        const gname = sanitizeHudText(gameName || gid, 36).replace(/'/g, '');
        const gn = ['merge2', 'match3', 'board_dice'].includes(genre) ? genre : 'merge2';
        const ms = Math.max(1, Math.min(40, Math.round(Number(maxSteps) || 12)));
        const bs = Math.max(20, Math.min(600, Math.round(Number(budgetSec) || 80)));
        const shint = sanitizeHudText(hint, 96).replace(/'/g, '');
        parts.push(
          `--es session_id '${sid}'`,
          `--es game '${gid}'`,
          `--es game_name '${gname}'`,
          `--es genre '${gn}'`,
          `--ei max_steps ${ms}`,
          `--ei budget_sec ${bs}`,
        );
        if (shint) parts.push(`--es hint '${shint}'`);
      }
      await adb(['shell', `${parts.join(' ')} >/dev/null 2>&1`], { timeout: 4500, maxBuffer: 4096 });
      return { ok: true, cmd: safeCmd };
    },

    /**
     * Read atomic `session.json` telemetry written by on-device RadarPilot-v6.apk (~12ms, 0% CPU).
     */
    async readV6Session() {
      if (!sessionVerified) return null;
      try {
        const raw = await adb(
          ['shell', 'cat /sdcard/Android/data/com.gamerader.pilot/files/session.json 2>/dev/null'],
          { timeout: 3500, maxBuffer: 65536 },
        );
        if (!raw || !raw.startsWith('{')) return null;
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },

    /**
     * Pull a verified evidence PNG (`before.png`, `after.png`, or `event.png`) from RadarPilot-v6.apk.
     */
    async pullV6Png(name) {
      if (!sessionVerified) return null;
      if (!['before.png', 'after.png', 'event.png'].includes(name)) return null;
      try {
        const b64 = await adb(
          ['shell', `base64 /sdcard/Android/data/com.gamerader.pilot/files/${name} 2>/dev/null`],
          { timeout: 5500, maxBuffer: 700 * 1024 },
        );
        if (!b64 || b64.length < 120) return null;
        const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
        // Validate PNG magic signature \x89PNG\r\n\x1a\n
        if (buf.length < 64 || buf.length > 512 * 1024 || buf.readUInt32BE(0) !== 0x89504e47) return null;
        return buf;
      } catch {
        return null;
      }
    },

    getCaptureMode() {
      return preferredCapture || 'auto';
    },

    getTransportMode() {
      if (persistentShell?.alive) return 'persistent-shell';
      return peakTransportMode;
    },

    closeSession() {
      if (persistentShell) {
        try { persistentShell.close(); } catch { /* ignore */ }
        persistentShell = null;
      }
    },
  };
}
