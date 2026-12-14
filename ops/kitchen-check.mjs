// One-time read-only calibration, never launches or taps.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { privatePhone } from '../private-phone.mjs';
import { inspectKitchen } from '../kitchen.mjs';
import { kitchenStep } from '../kitchen-step.mjs';

const dir = process.env.RADAR_DATA;
const end = Date.now() + 60_000;
const active = () => Boolean(dir && existsSync(dir) && !existsSync(join(dir,'pause')) && Date.now() < end);
const phone = privatePhone({active});
let index = 0;
const run = kitchenStep({ phone, active, recognize(image) {
  const { result, scene, checks } = inspectKitchen(image);
  if (!active()) throw Error();
  console.log('kitchen', ++index, result, scene, checks.join('/'));
  return result;
}});
const result = await run();
console.log('probe', result);
if (result !== 'observed') process.exitCode = 1;
