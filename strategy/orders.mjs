// Offline advisory only. A snapshot is fully observed, with deterministic +1 merges.
// Cells use row-major indices. Unknown cells must never be mapped to empty slots.
const natural = (n, max = 1_000_000) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const positive = (n, max) => natural(n, max) && n > 0;
const fields = (obj, keys) => obj && Object.getPrototypeOf(obj) === Object.prototype &&
  Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const list = (xs, max, check) => Array.isArray(xs) && positive(xs.length, max) && [...xs].every(check);
const item = x => positive(x.chain) && positive(x.level, 16);
function validCell(x) {
  if (fields(x, ['kind'])) return ['empty','locked'].includes(x.kind);
  if (x?.kind === 'item') return fields(x, ['kind','chain','level']) && item(x);
  return fields(x, ['kind','chain','level','count','deterministic','energyCost','cooldownMs']) &&
    x.kind === 'generator' && x.deterministic === true && item(x) && x.level === 1 &&
    x.count === 1 && natural(x.energyCost, 1000) && natural(x.cooldownMs, 86_400_000);
}
function valid(state) {
  return fields(state, ['screen','verified','stable','overlay','payment','mergeCost',
    'energy','reserve','cells','orders']) && state.screen === 'board' && state.verified === true &&
    state.stable === true && state.overlay === false && state.payment === false && state.mergeCost === 0 &&
    natural(state.energy) && natural(state.reserve) && list(state.cells, 256, validCell) &&
    list(state.orders, 32, o => fields(o, ['id','needs']) && positive(o.id) &&
      list(o.needs, 32, n => fields(n, ['chain','level','count']) && item(n) && positive(n.count, 256))) &&
    new Set(state.orders.map(o => o.id)).size === state.orders.length;
}

// Once all currently useful pairs have been merged, simulate crafting the
// missing items. A fresh level L needs L simultaneous slots when folds are
// performed as early as possible. A partial chain can cost less or free space.
function workspace({missing,spare}) {
  let delta = 0, peak = 0;
  function build(level) {
    if (spare[level]) {
      spare[level]--;
    } else if (level === 1 || !spare.slice(1,level).some(Boolean)) {
      peak = Math.max(peak, delta + level);
      delta++;
    } else {
      build(level-1);
      build(level-1);
      delta--;
    }
  }
  // Reserve direct demand at lower levels before using new stock for upgrades.
  for (let level=1; level<=16; level++) {
    for (let i=0; i<missing[level]; i++) build(level);
  }
  return {delta,peak};
}

function bySpace(a,b) {
  if ((a.delta<=0) !== (b.delta<=0)) return a.delta<=0 ? -1 : 1;
  return a.delta<=0 ? a.peak-b.peak : (b.peak-b.delta)-(a.peak-a.delta);
}

function evaluate(order, {cells, energy, reserve}) {
  const demand = new Map();
  for (const n of order.needs) {
    if (!demand.has(n.chain)) demand.set(n.chain, Array(17).fill(0));
    demand.get(n.chain)[n.level] += n.count;
  }
  const generators = [], stock = new Map();
  let free = 0, capacity = 0;
  for (const [index, cell] of cells.entries()) {
    if (cell.kind === 'empty') free++;
    if (cell.kind === 'item' || cell.kind === 'empty') capacity++;
    if (cell.kind === 'generator') generators.push({...cell, index});
    if (cell.kind !== 'item') continue;
    const key = cell.chain + '/' + cell.level;
    if (!stock.has(key)) stock.set(key, []);
    stock.get(key).push(index);
  }
  const out = {order:order.id};
  const wait = reason => ({...out, status:'wait', reason});
  if (order.needs.reduce((sum,n) => sum+n.count, 0) > capacity) return wait('space');
  const supplies = [];
  let pair, estimatedEnergy = 0, spawns = 0;
  for (const [chain, needs] of demand) {
    const missing = Array(17).fill(0), spare = Array(17).fill(0);
    let forUpgrade = 0;
    for (let level = 16; level >= 1; level--) {
      const slots = stock.get(chain + '/' + level) ?? [];
      const exact = needs[level];
      missing[level] = Math.max(0,exact-slots.length);
      spare[level] = Math.min(forUpgrade, Math.max(0,slots.length-exact));
      const shortage = Math.max(0, exact + forUpgrade - slots.length);
      // Protect exact demand first. Higher-level stock can never be split.
      if (!pair && forUpgrade >= 2 && slots.length >= exact+2) pair = slots.slice(exact, exact+2);
      if (level > 1) {
        forUpgrade = 2 * shortage;
      } else if (shortage) {
        const gen = generators.filter(g => g.chain === chain).sort((a,b) =>
          a.energyCost - b.energyCost || a.cooldownMs - b.cooldownMs || a.index - b.index)[0];
        if (!gen) return wait('unknown-supply');
        spawns += shortage;
        estimatedEnergy += shortage * gen.energyCost;
        supplies.push({...gen, missing, spare, makesPair:forUpgrade > 0 && slots.length > exact});
      }
    }
  }
  out.estimatedEnergy = estimatedEnergy;
  if (!pair && !spawns) return {...out, status:'review', intent:'submitReadyOrder'};
  if (estimatedEnergy > Math.max(0, energy-reserve)) return wait('energy');
  if (pair) return {...out, status:'suggest', intent:'mergeBestPair', pair};
  const jobs = supplies.map(g => ({...g,...workspace(g)})).sort(bySpace);
  // Only spend energy if a complete sequence fits, including its intermediates.
  const usable = jobs.filter(g => {
    let slots = free;
    for (const job of [g,...jobs.filter(other => other !== g)]) {
      if (job.peak > slots) return false;
      slots -= job.delta;
    }
    return true;
  });
  if (!usable.length) return wait('space');
  const next = usable.sort((a,b) => a.cooldownMs - b.cooldownMs ||
    Number(b.makesPair) - Number(a.makesPair) || a.index - b.index)[0];
  if (next.cooldownMs) return {...wait('cooldown'), recheckMs:next.cooldownMs};
  return {...out, status:'suggest', intent:'tapGenerator', generator:next.index};
}

export function recommend(state) {
  const base = {source:'order-advice', executed:0};
  if (!valid(state)) return {...base, status:'wait', reason:'unverified'};
  const rank = {review:0, suggest:1, wait:2};
  const proposals = state.orders.map(order => evaluate(order, state));
  proposals.sort((a,b) => rank[a.status] - rank[b.status] ||
    (a.estimatedEnergy ?? Infinity) - (b.estimatedEnergy ?? Infinity) || a.order - b.order);
  return {...base, ...proposals[0]};
}
