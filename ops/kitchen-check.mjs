// One-time read-only calibration, never launches or taps.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { games } from '../history.mjs';
import { privatePhone } from '../private-phone.mjs';
import { inspectKitchen } from '../kitchen.mjs';

const dir = process.env.RADAR_DATA;
const end = Date.now() + 60_000;
const active = () => Boolean(dir && existsSync(dir) && !existsSync(join(dir,'pause')) && Date.now() < end);
const game = games.find(g => g.id === 'yumtopia');
const phone = privatePhone({active});
try {
  await phone.checkIdle();
  for (let i=0;i<2;i++) {
    const image = await phone.capture(game);
    try {
      const { result, scene, checks } = inspectKitchen(image);
      if (!active()) throw Error();
      console.log('kitchen', i+1, result, scene, checks.join('/'));
      if (scene !== 'kitchen-intro') break;
    } finally { image.fill(0); }
  }
} catch { console.error('kitchen paused'); process.exitCode = 1; }
