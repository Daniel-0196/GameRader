import {tracker} from '../replay/track.mjs';

// A candidate is a visual hypothesis. There is deliberately no input transport.
// Track the current frame, not the replay tracker's deduplicated history.
const ttl = 220;
const natural = n => Number.isSafeInteger(n) && n >= 0;
export function observer() {
  let track = tracker(), current, start, last = -1, lastNow = -1, closed = false;
  const windows = [], timings = [];
  let gaps = 0, blocked = 0, stale = 0, outside = 0;
  function revoke(ms, reason) {
    if (!current) return;
    windows.push({...current, endMs:ms - start, reason});
    current = undefined;
  }
  function tick(now) {
    if (closed || !natural(now) || now < lastNow) throw Error('Clock or session invalid');
    lastNow = now;
    if (last >= 0 && now - last > ttl) {
      revoke(last + ttl, 'expired');
      track = tracker();
    }
  }
  function push(frame, now) {
    tick(now);
    const {ms, batch, us} = frame;
    if (!natural(ms) || ms > now || ms < last || !natural(batch) || !batch || !natural(us) ||
        timings.length >= 1000) throw Error('Invalid stream sample');
    start ??= ms;
    const lost = batch > 1 || ms === last || now - ms > ttl;
    if (lost) {
      revoke(Math.min(now, last + ttl), 'interrupted');
      track = tracker();
      stale++;
    } else if (last >= 0 && ms - last > ttl) {
      gaps++;
    }
    last = ms;
    timings.push(us);
    if (lost) return;
    const state = track.push(frame);
    if (state.state === 'outside') outside++;
    if (state.state === 'blocked') blocked++;
    if (state.state !== 'candidate') {
      revoke(now, state.state);
      return;
    }
    if (!current) current = {intent:'mergeBestPair', pair:[...state.pair], startMs:now-start, samples:0};
    current.samples++;
  }
  function finish(now) {
    tick(now);
    revoke(now, 'ended');
    closed = true;
    if (timings.length < 3 || last - start < 120) throw Error('Too few observations');
    timings.sort((a,b) => a-b);
    return {schema:'tutorial-stream/v1', game:'yumtopia', executed:0,
      frames:timings.length, spanMs:last-start, p95Ms:timings[Math.ceil(.95*timings.length)-1]/1000,
      gaps, stale, blocked, outside, windows};
  }
  return {tick, push, finish, current(now) {
    tick(now);
    return current ? structuredClone(current) : null;
  }};
}
