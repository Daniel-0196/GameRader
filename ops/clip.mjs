// On-demand private recording for the reviewed, free Yumtopia welcome tutorial.
// Kept outside the scheduled collector. No arbitrary input, paths or shell from users.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { privatePhone } from '../private-phone.mjs';
import { kitchenStep } from '../kitchen-step.mjs';
import { kitchenPrompt } from '../kitchen.mjs';
import { games } from '../history.mjs';

const run = promisify(execFile);
const game = games.find(g => g.id === 'yumtopia');
const only = '10.97.42.2';
const size = 12 * 1024 * 1024;
const hash = b => createHash('sha256').update(b).digest('hex');
const need = ok => { if (!ok) throw Error('not confirmed'); };

export function movieOK(data) {
  if (!Buffer.isBuffer(data) || data.length < 16384 || data.length > size) return false;
  const boxes = new Set();
  let n = 0;
  for (let i = 0; i < data.length;) {
    if (i+8 > data.length || ++n > 64) return false;
    let length = data.readUInt32BE(i);
    // Android's MPEG4Writer can reserve a 64-bit largesize even for a short clip.
    if (length === 1) {
      if (i+16 > data.length) return false;
      const large = data.readBigUInt64BE(i+8);
      if (large < 16n || large > BigInt(data.length - i)) return false;
      length = Number(large);
    }
    const name = data.toString('latin1',i+4,i+8);
    if (length < 8 || i+length > data.length || (!i && name !== 'ftyp')) return false;
    if (name !== 'mdat' || length > 8192) boxes.add(name);
    i += length;
  }
  return boxes.has('mdat') && boxes.has('moov') && data.includes(Buffer.from('avc1'));
}

const options = { cwd:'/', shell:false, encoding:'buffer', killSignal:'SIGKILL',
  env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',LANG:'C'} };
async function adb(args, timeout = 4500, maxBuffer = 4096, beforeSend) {
  const route = await run('/usr/sbin/ip',['route','get',only],{...options,timeout:1500});
  need(/^10\.97\.42\.2 dev grphone src 10\.97\.42\.1(?: uid \d+)?(?:\s+cache)?$/.test(route.stdout.toString().trim()));
  if (beforeSend) beforeSend();
  const { stdout, stderr } = await run('/usr/bin/adb',['-s',only+':5555',...args],
    {...options,timeout,maxBuffer});
  need(!stderr.length);
  return stdout;
}

// Single reviewed second tutorial step only. The callback must atomically
// reserve the attempt and check freshness after the last route lookup.
export async function sendOpenBag(beforeSend) {
  need(typeof beforeSend === 'function');
  return !(await adb(['shell','input',...guideInput('pair-2434')],4500,4096,beforeSend)).length;
}

// Only the adjacent-boxes guide, row 5 columns 4 and 5.
export async function sendAdjacent(beforeSend) {
  need(typeof beforeSend === 'function');
  return !(await adb(['shell','input',...guideInput('pair-3444')],4500,4096,beforeSend)).length;
}

async function inGame() {
  const cmd = "dumpsys window | grep '^[[:space:]]*mCurrentFocus='";
  const focus = (await adb(['shell',cmd])).toString().trim();
  const m = /^mCurrentFocus=Window\{[a-fA-F0-9]+ u0 ([\w.]+)\/([\w.$]+)\}$/.exec(focus);
  need(m && m[1] === game.pkg && !/login|pay|purchase|billing|account|auth|webview|verify|consent/i.test(m[2]));
}

async function record(dir, name, active, onReady) {
  const secs = name === 'pilot' ? 4 : name === 'kitchen' ? 13 : 9;
  const file = '/data/local/tmp/gr-' + randomUUID() + '.mp4';
  const out = join(dir,name + '.mp4');
  need(active() && !existsSync(out));
  await inGame();
  const cmd = 'umask 077; screenrecord --size 720x1280 --bit-rate 2400000 --time-limit ' + secs + ' ' + file;
  let ended = false;
  const writer = adb(['shell',cmd], (secs+12)*1000).then(b => !b.length, () => false)
    .finally(() => { ended=true; });
  try {
    await wait(850);
    need(!ended && active());
    await inGame();
    if (onReady) {
      need(!ended && active());
      await onReady(() => !ended && active());
    }
    while (!ended) {
      await wait(650);
      need(active());
      await inGame();
    }
    need(await writer);
    const data = await adb(['exec-out','cat',file], 35_000,size);
    try {
      need(active() && movieOK(data));
      writeFileSync(out,data,{flag:'wx',mode:0o600});
      console.log(name, 'mp4',data.length,hash(data));
    } finally { data.fill(0); }
  } finally {
    await writer;
    await adb(['shell','rm','-f',file]).catch(() => console.log('cleanup-incomplete'));
  }
}

export async function welcome({ phone, active, reserve, capture, tap, recognize = kitchenPrompt, sleep, now }) {
  let half = 0;
  const step = kitchenStep({ phone, active, reserve, sleep, now,
    recognize(frame) {
      const result = recognize(frame);
      console.log('scene', ++half, result);
      return result;
    },
    enterKitchen: async fresh => {
      let sent = false;
      await capture(async () => {
        need(!sent && active() && await phone.foreground(game) === true);
        fresh();
        sent = true;
        need(await tap() === true);
        console.log('kitchen input delivered');
      });
      return sent;
    },
  });
  return step();
}

async function main(action) {
  process.umask(0o077);
  const env = process.env;
  const dir = env.GR_CLIP_DIR;
  const root = env.RADAR_DATA;
  need(dir && root && statSync(dir).isDirectory() && (statSync(dir).mode & 0o077) === 0);
  const end = Date.now()+155_000;
  const active = () => existsSync(root) && !existsSync(join(root,'pause')) &&
    !existsSync(join(dir,'pause')) && Date.now() < end;
  const phone = privatePhone({active});
  need(['pilot','kitchen','observe'].includes(action));
  need(await phone.checkIdle() && await phone.foreground(game));
  if (action === 'kitchen') {
    const pilot = readFileSync(join(dir,'pilot.mp4'));
    need(movieOK(pilot) && env.GR_REVIEWED_PILOT === hash(pilot));
    pilot.fill(0);
    const status = await welcome({phone,active,
      reserve: async () => {
        writeFileSync(join(dir,'enter.reserved'),'one-shot\n',{flag:'wx',mode:0o600});
        return true;
      },
      capture: next => record(dir,'kitchen',active,next),
      tap: async () => {
        need(active());
        const output = await adb(['shell','input','tap','612','1134']);
        return !output.length;
      },
    });
    console.log('result',status);
    return;
  }
  const result = await kitchenStep({phone,active})();
  console.log('probe',result);
  if (action === 'pilot' && result === 'observed') await record(dir,'pilot',active);
}

// A supervised run uses the same pinned phone, recorder and binary-safe transfer.
// The operator can select only a visible dialog or two adjacent interior cells.
export async function waitForMatch(sample, pause = wait) {
  for (let i = 0; i < 4; i++) {
    const { state, at } = await sample();
    if (state === 'match') return at;
    need(state === 'moving' && i < 3);
    await pause(230);
  }
  throw Error();
}

export async function guidedRecording({ phone, dir, active, profile, assess }) {
  const { name, gesture } = profile;
  need(/^(guide|merge)[1-9]$/.test(name));
  need(gesture && typeof assess === 'function');
  const args = guideInput(gesture);
  need(args && name.startsWith(args[0] === 'tap' ? 'guide' : 'merge'));
  const observed = async () => {
    need(active() && await phone.checkIdle() === true);
    const frame = await phone.capture(game);
    const at = performance.now();
    try {
      const state = assess(frame,profile);
      need(active() && await phone.foreground(game) === true);
      return { state, at };
    } finally { frame.fill(0); }
  };
  const start = await waitForMatch(observed);
  await record(dir,name,active,async recording => {
    const last = await waitForMatch(observed);
    need(last - start >= 400 && last - start < 9000 && performance.now() - last < 3000 && recording());
    writeFileSync(join(dir, name + '.reserved'),'one-shot\n',{flag:'wx',mode:0o600});
    need(!((await adb(['shell','input',...args])).length));
    console.log(name, 'input delivered');
  });
}

export function guideInput(gesture) {
  if (gesture === 'continue') return ['tap','551','756'];
  if (!/^pair-[1-5][1-7][1-5][1-7]$/.test(gesture)) return null;
  const [a,b,c,d] = [...gesture.slice(5)].map(Number);
  if (Math.abs(a-c)+Math.abs(b-d) !== 1) return null;
  const cell = (x,y) => [String(117+x*81),String(418+y*81)];
  return ['swipe',...cell(a,b),...cell(c,d),'480'];
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(() => { console.log('clip stopped'); process.exitCode=1; });
}
