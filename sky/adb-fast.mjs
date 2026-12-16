// Direct local TCP ADB Server Protocol client (127.0.0.1:5037) for RadarPilot.
// Supports both:
//   1. One-shot binary-safe `adbTcpExec` (`exec:` / `shell:`) for screencap
//   2. Persistent interactive `createAdbShell` (`exec:sh`) keeping ONE open TCP + Android
//      /system/bin/sh stream for the whole turn — zero /usr/bin/adb fork, zero TCP handshake,
//      zero Android sh spawn per command!
import { randomUUID } from 'node:crypto';
import net from 'node:net';

const ADB_HOST = '127.0.0.1';
const ADB_PORT = 5037;

function encodeMsg(payload) {
  const buf = Buffer.from(payload, 'utf8');
  const hex = buf.length.toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(hex, 'ascii'), buf]);
}

function readExact(socket, n, state) {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (state.buf.length >= n) {
        const chunk = state.buf.subarray(0, n);
        state.buf = state.buf.subarray(n);
        cleanup();
        resolve(chunk);
        return true;
      }
      return false;
    };
    const onData = d => {
      state.buf = Buffer.concat([state.buf, d]);
      check();
    };
    const onEnd = () => { cleanup(); reject(new Error('ADB_TCP_EOF')); };
    const onErr = err => { cleanup(); reject(err); };
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onErr);
    };
    if (check()) return;
    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('error', onErr);
  });
}

async function readStatus(socket, state) {
  const status = (await readExact(socket, 4, state)).toString('ascii');
  if (status === 'OKAY') return true;
  if (status === 'FAIL') {
    const lenHex = (await readExact(socket, 4, state)).toString('ascii');
    const len = parseInt(lenHex, 16) || 0;
    const msg = len > 0 ? (await readExact(socket, len, state)).toString('utf8') : 'FAIL';
    throw new Error('ADB_TCP_FAIL:' + msg.slice(0, 64));
  }
  throw new Error('ADB_TCP_BAD_STATUS:' + status);
}

/**
 * Execute one ADB transport service command (`shell:<cmd>` or `exec:<cmd>`) directly over
 * local loopback socket 127.0.0.1:5037 with bounded timeout & maxBuffer.
 */
export function adbTcpExec(serial, serviceCmd, { host = ADB_HOST, port = ADB_PORT, timeoutMs = 8000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    socket.setNoDelay(true);
    const state = { buf: Buffer.alloc(0) };
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('ADB_TCP_TIMEOUT')), timeoutMs);
    socket.on('error', err => finish(err));

    socket.once('connect', async () => {
      try {
        socket.write(encodeMsg(`host:transport:${serial}`));
        await readStatus(socket, state);
        socket.write(encodeMsg(serviceCmd));
        await readStatus(socket, state);

        const chunks = state.buf.length ? [state.buf] : [];
        let total = state.buf.length;
        state.buf = Buffer.alloc(0);
        if (total > maxBuffer) return finish(new Error('ADB_TCP_MAXBUF'));

        socket.on('data', d => {
          total += d.length;
          if (total > maxBuffer) return finish(new Error('ADB_TCP_MAXBUF'));
          chunks.push(d);
        });
        socket.once('end', () => finish(null, Buffer.concat(chunks, total)));
        socket.once('close', () => finish(null, Buffer.concat(chunks, total)));
      } catch (err) {
        finish(err);
      }
    });
  });
}

/**
 * Persistent non-PTY Android `/system/bin/sh` stream over local TCP 127.0.0.1:5037.
 * Runs sequential shell commands with random-UUID sentinel framing (0 fork, 0 handshake, 0 sh spawn!).
 */
export async function createAdbShell(serial, { host = ADB_HOST, port = ADB_PORT, connectTimeoutMs = 2500 } = {}) {
  const socket = net.createConnection({ host, port });
  socket.setNoDelay(true);
  const state = { buf: Buffer.alloc(0) };

  await new Promise((resolve, reject) => {
    let settled = false;
    const fin = err => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      if (err) {
        try { socket.destroy(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve();
      }
    };
    const t = setTimeout(() => fin(new Error('ADB_SHELL_CONNECT_TIMEOUT')), connectTimeoutMs);
    socket.once('error', fin);
    socket.once('connect', async () => {
      try {
        socket.write(encodeMsg(`host:transport:${serial}`));
        await readStatus(socket, state);
        socket.write(encodeMsg('exec:sh'));
        await readStatus(socket, state);
        fin(null);
      } catch (err) {
        fin(err);
      }
    });
  });

  let alive = true;
  let pending = null;
  let queue = Promise.resolve();
  let acc = state.buf.toString('utf8');
  state.buf = Buffer.alloc(0);

  const failPending = err => {
    alive = false;
    if (pending) {
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.reject(err);
    }
  };

  const tryResolve = () => {
    if (!pending) return;
    const idx = acc.indexOf(pending.marker);
    if (idx < 0) return;
    const nl = acc.indexOf('\n', idx + pending.marker.length);
    if (nl < 0) return;
    const tail = acc.slice(idx + pending.marker.length, nl).replace(/\r$/, '');
    const m = /^(\d+)__$/.exec(tail);
    if (!m) return;
    const stdout = acc.slice(0, idx).replace(/\r\n/g, '\n');
    acc = acc.slice(nl + 1);
    const p = pending;
    pending = null;
    clearTimeout(p.timer);
    p.resolve({ stdout, code: Number(m[1]) });
  };

  socket.on('data', chunk => {
    acc += chunk.toString('utf8');
    if (pending && acc.length > pending.maxBuffer) {
      try { socket.destroy(); } catch { /* ignore */ }
      failPending(new Error('ADB_SHELL_MAXBUF'));
      return;
    }
    tryResolve();
  });
  socket.on('error', err => failPending(err));
  socket.on('close', () => failPending(new Error('ADB_SHELL_CLOSED')));

  const execRaw = (cmd, { timeoutMs = 8000, maxBuffer = 256 * 1024 } = {}) => {
    const task = async () => {
      if (!alive) throw new Error('ADB_SHELL_DEAD');
      const marker = `__RPM_${randomUUID().slice(0, 12)}_`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try { socket.destroy(); } catch { /* ignore */ }
          failPending(new Error('ADB_SHELL_TIMEOUT'));
        }, timeoutMs);
        pending = { marker, maxBuffer, resolve, reject, timer };
        const script = `{\n${cmd}\n}\n__rp_s=$?\nprintf '%s%d__\\n' '${marker}' "$__rp_s"\n`;
        socket.write(script, 'utf8');
        tryResolve();
      });
    };
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  // Handshake sanity probe (<10ms) to verify non-PTY exec:sh responds cleanly
  try {
    const ping = await execRaw('echo RP_OK', { timeoutMs: 1500 });
    if (!ping.stdout.includes('RP_OK') || ping.code !== 0) {
      throw new Error('ADB_SHELL_HANDSHAKE_FAIL');
    }
  } catch (err) {
    alive = false;
    try { socket.destroy(); } catch { /* ignore */ }
    throw err;
  }

  return {
    get alive() { return alive; },
    exec: execRaw,
    close() {
      alive = false;
      try { socket.end('exit\n'); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
    },
  };
}

/**
 * Quick probe (<5ms) to detect if local grphone-adb daemon is reachable on 127.0.0.1:5037.
 */
export function probeAdbTcp(timeoutMs = 300, { host = ADB_HOST, port = ADB_PORT } = {}) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const fin = ok => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => fin(false), timeoutMs);
    socket.once('connect', () => fin(true));
    socket.once('error', () => fin(false));
  });
}
