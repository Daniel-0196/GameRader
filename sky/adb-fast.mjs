// Direct local TCP ADB Server Protocol client (127.0.0.1:5037) for RadarPilot.
// Talks directly to the sanctioned local grphone-adb daemon without spawning /usr/bin/adb
// subprocesses on every command (cuts ~60-120ms fork/exec latency per command & zero zombie procs!).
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
export function adbTcpExec(serial, serviceCmd, { timeoutMs = 8000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: ADB_HOST, port: ADB_PORT });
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
 * Quick probe (<5ms) to detect if local grphone-adb daemon is reachable on 127.0.0.1:5037.
 */
export function probeAdbTcp(timeoutMs = 300) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: ADB_HOST, port: ADB_PORT });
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
