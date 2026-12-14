// Supervised second Yumtopia tutorial step only. No scheduler or general input.
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {games} from '../history.mjs';
import {check} from '../live/check.mjs';
import {supervise} from '../live/stream.mjs';
import {privatePhone} from '../private-phone.mjs';
import {localPrompts} from '../prompts.mjs';
import {decode} from '../kitchen.mjs';
import {movieOK, sendOpenBag} from './clip.mjs';
import {distances, signature} from './guided.mjs';

const gesture = 'pair-2434';
const game = games.find(g => g.id === 'yumtopia');
const clock = () => Number(process.hrtime.bigint()/1000000n);
const need = ok => { if (!ok) throw Error('Not verified'); };
const marker = dir => join(dir,'merge2.reserved');
const free = dir => !existsSync(marker(dir)) && !existsSync(join(dir,'merge2.mp4'));

export function reviewed(dir, name, sha) {
  const file = join(dir,name+'.mp4');
  const stat = lstatSync(file);
  need(stat.isFile() && stat.size <= 12*1024**2 && !existsSync(join(dir,name+'-clear.png')));
  const bytes = readFileSync(file);
  try {
    need(movieOK(bytes) && createHash('sha256').update(bytes).digest('hex') === sha);
  } finally { bytes.fill(0); }
}

// The transport invokes consume synchronously after its route lookup, immediately
// before spawn. Reservation survives a timeout, crash, or unknown delivery.
export async function once({dir, active, read, send, now = clock}, receipt) {
  need(active() && free(dir));
  const result = await read();
  if (result.stopped) { receipt.stopped = result.stopped; return; }
  const w = result.observed;
  need(result.source === 'live-observation' && result.executed === 0 && w &&
    w.pair?.length === 2 && w.pair[0] === 30 && w.pair[1] === 31 &&
    [w.samples,w.checked,w.received].every(Number.isSafeInteger) && w.samples >= 2 &&
    w.checked > 0 && w.checked <= w.received && result.guardChecks >= 2);
  const fresh = () => {
    const t = now();
    need(active() && t >= w.received && t - w.received <= 160 && t - w.checked <= 220);
    return t;
  };
  fresh();
  let claimed = false;
  const delivered = await send(() => {
    need(!claimed && free(dir));
    claimed = true;
    fresh();
    writeFileSync(marker(dir),'one-shot\n',{flag:'wx',mode:0o600,flush:true});
    receipt.reserved = true;
    receipt.ageMs = fresh() - w.received;
    receipt.samples = w.samples;
    receipt.attempted = true;
  });
  need(claimed && receipt.attempted && delivered === true);
  receipt.delivered = true;
}

function inspect(image) {
  need(image.readUInt32BE(16) === 720 && image.readUInt32BE(20) === 1280);
  const tags = localPrompts(image);
  need(tags.length && !tags.some(t => ['hold','loading','unknown'].includes(t)));
  const frame = decode(image);
  try {
    // Only measure how uniform the old source is. Many overlays are also flat.
    const points = [];
    for (let y=727; y<757; y+=2) for (let x=264; x<294; x+=2) {
      points.push(frame.rgb(x,y).reduce((a,b)=>a+b)/3);
    }
    const avg = points.reduce((a,b)=>a+b)/points.length;
    const flat = points.reduce((a,b)=>a+(b-avg)**2,0)/points.length < 49;
    return {tags,flat};
  } finally { frame.clear(); }
}

async function review(phone, before, active, signal) {
  need(active() && await phone.checkIdle() && await phone.foreground(game));
  let previous;
  for (let i=0; i<2; i++) {
    if (i) await sleep(650,null,{signal});
    const image = await phone.capture(game);
    try {
      const {tags,flat} = inspect(image);
      const [board,source,target] = distances(image,{gesture,reference:before});
      const changed = board > 45 && source > 65 && target > 65;
      if (previous) {
        const [all,from,to] = distances(image,{gesture,reference:previous.reference});
        need(active() && await phone.foreground(game) && all <= 45 && from <= 65 && to <= 65 &&
          tags.join() === previous.tags.join() && flat === previous.flat && changed === previous.changed);
        return {status:changed ? 'board-and-both-cells-changed' : 'inconclusive',flatSource:flat,tags};
      }
      previous = {reference:signature(image,gesture),tags,flat,changed};
    } finally { image.fill(0); }
  }
}

async function main([mode, guide, merge, ...extra]) {
  process.umask(0o077);
  const receipt = {attempted:false,delivered:false,confirmed:false};
  let stage = 'calibration';
  const ctrl = new AbortController();
  const {signal} = ctrl;
  for (const sig of ['SIGTERM','SIGINT']) process.once(sig,()=>ctrl.abort());
  const deadline = clock()+128000;
  try {
    const env = process.env;
    need(mode === '--once' && !extra.length && env.RADAR_DATA && env.GR_CLIP_DIR);
    // The service account may inherit its working directory below an
    // untraversable systemd parent. Keep reservations relative to that cwd.
    const dir = join(env.RADAR_DATA,'recording');
    need(free(dir));
    for (const source of new Set([dir,env.GR_CLIP_DIR])) {
      const stat = lstatSync(source);
      need(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077));
      reviewed(source,'guide1',guide);
      reviewed(source,'merge1',merge);
    }
    const active = () => !signal.aborted && clock()<deadline && existsSync(dir) &&
      !existsSync(join(env.RADAR_DATA,'pause')) && !existsSync(join(dir,'pause')) &&
      !existsSync(join(env.GR_CLIP_DIR,'pause'));
    const phone = privatePhone({env,active});
    let before;
    stage = 'observe';
    const read = () => check({env,active,signal,phone,recognise(image) {
      const tags = localPrompts(image);
      if (tags.includes('merge')) before = signature(image,gesture);
      return tags;
    }, run:opts=>supervise({...opts,stopAtOpen:true})});
    await once({dir, active, read, send:sendOpenBag},receipt);
    if (receipt.delivered) {
      stage = 'after-input';
      await sleep(62000,null,{signal});
      receipt.after = await review(phone,before,active,signal);
    }
  } catch {
    receipt.stopped = receipt.attempted && !receipt.delivered ? 'delivery-unknown' : stage;
  }
  // ADB success is not an upgrade. No model, screenshot or raw OCR output.
  console.log(JSON.stringify(receipt));
  if (receipt.stopped) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
