import { kitchenPrompt } from './kitchen.mjs';
import { games } from './history.mjs';
import { setTimeout as wait } from 'node:timers/promises';

const game = Object.freeze({ ...games.find(g => g.id === 'yumtopia') });

// A one-shot orchestration primitive. No coordinate parameters, device command
// implementation or automatic retry. The daily observer never supplies an actuator.
export function kitchenStep({ phone, active, recognize = kitchenPrompt,
    now = () => performance.now(), sleep = wait, enterKitchen, reserve }) {
  let started = false;
  return async function run() {
    if (started) return 'already-checked';
    started = true;
    let issued = false;
    const live = () => {
      if (active() !== true) throw Error();
    };
    async function check(fn) {
      live();
      if (await fn() !== true) throw Error();
      live();
    }
    async function observe() {
      await check(() => phone.checkIdle());
      live();
      const frame = await phone.capture(game);
      const at = now();
      try {
        live();
        if (!Buffer.isBuffer(frame) || frame.length === 0 || !Number.isFinite(at)) throw Error();
        const scene = recognize(frame);
        await check(() => phone.foreground(game));
        return { at, scene };
      } finally { if (Buffer.isBuffer(frame)) frame.fill(0); }
    }
    try {
      const first = await observe();
      if (first.scene !== 'kitchen-intro') return 'no-match';
      await sleep(300);
      const last = await observe();
      if (last.scene !== first.scene || last.at - first.at < 250 ||
          last.at - first.at > 8000) return 'unstable';
      const fresh = () => {
        live();
        const elapsed = now() - last.at;
        if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 3000) throw Error();
      };
      fresh();
      if (typeof enterKitchen !== 'function') return 'observed';
      // The caller must reserve this action durably, before any possible side effect.
      await check(reserve);
      await check(() => phone.foreground(game));
      fresh();
      issued = true;
      await check(() => enterKitchen(fresh));
      await sleep(75_000);
      const after = await observe();
      if (after.scene === last.scene) return 'unchanged';
      if (['layout','anchors','dialog'].includes(after.scene)) return 'changed-unverified';
      return 'uncertain';
    } catch {
      return issued ? 'uncertain' : 'stopped';
    }
  };
}
