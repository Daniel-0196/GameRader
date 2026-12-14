// Explicit one-off acceptance check, separate from the daily schedule.
// Output is restricted to stage names, dimensions, byte counts and fixed OCR tags.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { games } from '../history.mjs';
import { privatePhone } from '../private-phone.mjs';
import { publicScreenEvidence } from '../offline-ocr.mjs';
import { localPrompts } from '../prompts.mjs';

const env = process.env;
const requested = process.argv.slice(2);
const end = Date.now() + 420_000;
const active = () => Boolean(env.RADAR_DATA && existsSync(env.RADAR_DATA) &&
  !existsSync(join(env.RADAR_DATA, 'pause')) && Date.now() < end);
const device = privatePhone({ env, active });
const allowed = ['yumtopia', 'flambe', 'seaside'];
if (!requested.length || requested.length !== new Set(requested).size ||
    requested.some(id => !allowed.includes(id)) || !active() ||
    env.RADAR_PRIVATE_WINDOW !== 'unattended' || !/^[a-f0-9]{64}$/.test(env.RADAR_DEVICE_SHA256 || '')) {
  console.error('Provide the authorized game IDs and a private device test configuration.');
  process.exit(2);
}

for (const id of requested) {
  const game = games.find(g => g.id === id);
  let stage = 'identity/idle';
  try {
    await device.checkIdle();
    stage = 'launcher';
    await device.launch(game);
    console.log(id, 'launcher confirmed');
    stage = 'foreground';
    await wait(75_000);
    await device.foreground(game);
    stage = 'capture';
    const image = await device.capture(game);
    try {
      let recognized = false;
      try { recognized = Boolean(await publicScreenEvidence(game, image)); } catch { /* inconclusive */ }
      const prompts = localPrompts(image);
      if (!active()) throw Error();
      console.log(id, 'PNG', image.readUInt32BE(16), image.readUInt32BE(20), image.length,
        recognized ? 'local-event-candidate' : 'no-confirmed-event', prompts.join(','));
    } finally { image.fill(0); }
  } catch {
    console.error(id, 'stopped at', stage);
    process.exitCode = 1;
    break;
  }
}
