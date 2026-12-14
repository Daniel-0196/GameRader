// Explicit, bounded acceptance run. Never launch an app or inject a gesture.
import {existsSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {games} from '../history.mjs';
import {privatePhone} from '../private-phone.mjs';
import {localPrompts} from '../prompts.mjs';
import {privateSource, supervise} from './stream.mjs';

const game = games.find(g => g.id === 'yumtopia');

export async function check({env, active, signal, phone, recognise = localPrompts, run = supervise}) {
  let stage = 'configuration';
  try {
    const enabled = (env.RADAR_SCREEN_GAMES || '').split(',').map(s => s.trim());
    if (!active() || signal?.aborted || env.RADAR_PHONE_TRANSPORT !== 'private-adb' ||
        env.RADAR_PRIVATE_WINDOW !== 'unattended' || env.RADAR_SCREEN_BACKEND !== 'offline' ||
        !enabled.includes(game.id) || !/^[a-f0-9]{64}$/.test(env.RADAR_DEVICE_SHA256 || '') ||
        env.RADAR_VISION_KEY || env.RADAR_ALI_KEY_ID || env.RADAR_ALI_KEY_SECRET ||
        !env.MAA_PYTHON || !env.GR_CLIP_DIR) throw Error();
    stage = 'identity-or-idle';
    if (await phone.checkIdle() !== true) throw Error();
    stage = 'foreground';
    const guard = async () => active() && !signal?.aborted &&
      await phone.foreground(game) === true && active() && !signal?.aborted;
    if (!await guard()) throw Error();
    stage = 'screen';
    const image = await phone.capture(game);
    try {
      if (!active() || signal?.aborted || image.readUInt32BE(16) !== 720 ||
          image.readUInt32BE(20) !== 1280) throw Error();
      const tags = recognise(image);
      if (tags.some(t => ['hold','loading','unknown'].includes(t)) || !tags.includes('merge')) throw Error();
    } finally { image.fill(0); }
    if (!await guard()) throw Error();
    stage = 'stream';
    const summary = await run({python:env.MAA_PYTHON, folder:env.GR_CLIP_DIR,
      source:privateSource, requireTutorial:true, active, guard, signal});
    if (!active() || signal?.aborted) throw Error();
    return {...summary,source:'live-observation'};
  } catch (err) {
    if (stage === 'stream' && ['warmup','transport','foreground','scene','timeout','validation','cancelled'].includes(err?.code)) {
      stage += '-' + err.code;
    }
    // Never log diagnostics, credentials, OCR text, or partial observations.
    return {source:'live-observation', stopped:stage, executed:0};
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const env = process.env;
  const abort = new AbortController();
  const end = performance.now() + 60000;
  for (const sig of ['SIGINT','SIGTERM']) process.once(sig, () => abort.abort());
  const active = () => {
    try {
      return performance.now() < end && !abort.signal.aborted &&
        statSync(env.RADAR_DATA).isDirectory() && !existsSync(join(env.RADAR_DATA,'pause')) &&
        !existsSync(join(env.RADAR_DATA,'recording','pause')) &&
        statSync(env.GR_CLIP_DIR).isDirectory() && !existsSync(join(env.GR_CLIP_DIR,'pause'));
    } catch { return false; }
  };
  const result = await check({env,active,signal:abort.signal,phone:privatePhone({env,active})});
  console.log(JSON.stringify(result));
  if (result.stopped) process.exitCode = 1;
}
