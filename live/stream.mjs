import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {observer} from './observe.mjs';

const clock = () => Number(process.hrtime.bigint()/1000000n);
const clean = {HOME:'/nonexistent', PATH:'/usr/bin:/bin', LANG:'C.UTF-8', OPENBLAS_NUM_THREADS:'1'};
const cwd = fileURLToPath(new URL('../',import.meta.url));

export function createWorker(python, folder) {
  return spawn(python, ['-B','-m','live.stream',folder], {
    cwd, env:clean, detached:true, shell:false, stdio:['pipe','pipe','ignore'],
  });
}

// A finite video-only source. The caller verifies the private route and foreground
// immediately before opening and throughout capture. Never write a phone file.
export function privateSource() {
  return spawn('/usr/bin/adb', ['-s','10.97.42.2:5555','exec-out','screenrecord',
    '--output-format=h264','--size','720x1280','--bit-rate','2000000','--time-limit','9','-'],
    {cwd:'/', env:clean, shell:false, stdio:['ignore','pipe','pipe']});
}

function stopGroup(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

export async function supervise({python, folder, source, guard, active, signal, requireTutorial = false, worker = createWorker}) {
  const observation = observer();
  const ready = Promise.withResolvers(), done = Promise.withResolvers();
  // Resolve, rather than reject, to cover failure while still awaiting warmup.
  const failure = Promise.withResolvers();
  let failureCode;
  const fail = () => failure.resolve(false);
  function reject(code) {
    failureCode ??= code;
    fail();
  }
  let input, decoder, timer, lines, captured = 0, complete = false, started, lastFrame;
  let warm = false, checked = clock(), checking, guards = 0, exited = false;
  const confirmed = async promise => {
    const result = await Promise.race([failure.promise, promise]);
    if (result !== true || !active() || signal?.aborted) throw Error('Stopped');
  };
  const deadline = clock() + 35000;
  try {
    if (!active() || signal?.aborted) throw Error();
    signal?.addEventListener('abort', fail, {once:true});
    decoder = worker(python,folder);
    decoder.once('error',fail);
    lines = createInterface({input:decoder.stdout});
    decoder.stdin.once('error',fail);
    decoder.stdout.once('error',fail);
    decoder.once('close',code => {
      if (code === 0 && complete) done.resolve(true);
      else fail();
    });
    lines.on('error',fail);
    lines.on('line', line => {
      try {
        if (line.length > 2048) return fail();
        const sample = JSON.parse(line);
        if (!warm && sample.ready === true) {
          warm = true;
          ready.resolve(true);
          return;
        }
        if (!started || !active() || sample.ms < started) return fail();
        if (requireTutorial && !['open','fold','drag','result'].includes(sample.scene)) return reject('scene');
        lastFrame = clock();
        observation.push(sample,lastFrame);
      } catch { fail(); }
    });
    timer = setInterval(() => {
      try {
        const now = clock();
        if (!active() || now > deadline) return reject('cancelled');
        if (!started) return;
        observation.tick(now);
        if (now - started > 16000 || now - checked > 2200 ||
            (!complete && (lastFrame ? now - lastFrame > 2000 : now - started > 4500))) return reject('timeout');
        if (!checking && now - checked >= 250 && !complete) {
          checking = guard().then(ok => {
            if (!ok || clock() - checked > 2200) reject('foreground');
            checked = clock();
            checking = undefined;
            guards++;
          }, fail);
        }
      } catch { fail(); }
    }, 40);
    await confirmed(ready.promise);
    await confirmed(guard());
    started = checked = clock();
    input = source();
    input.once('error',fail);
    input.stderr?.once('data',fail);
    input.stdout.once('error',fail);
    input.stdout.on('data', chunk => {
      captured += chunk.length;
      if (captured > 12 * 1024**2) fail();
    });
    input.once('close',code => {
      if (code !== 0 || captured < 1024) return reject('transport');
      complete = true;
      decoder.stdin.end();
    });
    input.stdout.pipe(decoder.stdin,{end:false});
    await confirmed(done.promise);
    if (checking) await confirmed(checking.then(() => true));
    if (!guards) throw Error();
    await confirmed(guard());
    const result = observation.finish(clock());
    exited = true;
    return {...result, guardChecks:guards+2};
  } catch {
    throw Object.assign(Error('Stream not verified'), {code:failureCode || (!warm ? 'warmup' : 'validation')});
  } finally {
    clearInterval(timer);
    signal?.removeEventListener('abort', fail);
    lines?.close();
    if (!exited) {
      input?.kill('SIGKILL');
      stopGroup(decoder);
    }
  }
}
