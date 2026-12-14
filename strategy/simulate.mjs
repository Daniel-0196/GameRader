// Offline only. Intent names match play-cli, but a synthetic board cannot issue
// input or attest to a real action. Each step consumes just one recommendation.
import {recommend} from './orders.mjs';

// Preserve the strict input contract when taking a snapshot. structuredClone
// would otherwise erase extra non-enumerable fields or invoke accessors.
function plainData(value, depth=0) {
  if (typeof value !== 'object' || value === null) {
    return ['number','boolean','string'].includes(typeof value);
  }
  if (depth > 4) return false;
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) return false;
  const keys = Reflect.ownKeys(value);
  if (array ? (value.length > 256 || keys.length !== value.length+1) : keys.length > 10) return false;
  return keys.every(key => {
    if (array && key === 'length') return true;
    if (typeof key !== 'string' || (array && !/^(0|[1-9]\d*)$/.test(key))) return false;
    const d = Object.getOwnPropertyDescriptor(value,key);
    return d.enumerable && Object.hasOwn(d,'value') && plainData(d.value,depth+1);
  });
}

function take(cells, needs) {
  const used = new Set();
  for (const {chain,level,count} of needs) {
    for (let i=0; i<count; i++) {
      const index = cells.findIndex((c,j) =>
        !used.has(j) && c.kind === 'item' && c.chain === chain && c.level === level);
      if (index < 0) return null;
      used.add(index);
    }
  }
  return [...used];
}

function transition(board, advice) {
  const {intent,order,estimatedEnergy} = advice;
  const {cells,energy} = board;
  const request = board.orders.find(o => o.id === order);
  if (!request) return null;
  const step = {intent,order,estimatedEnergy,energyBefore:energy,energyAfter:energy,changes:[]};
  const replace = (index,after) => step.changes.push({index,before:cells[index],after});
  if (intent === 'tapGenerator' && advice.status === 'suggest') {
    const g = cells[advice.generator];
    const destination = cells.findIndex(c => c.kind === 'empty');
    if (destination < 0 || g?.kind !== 'generator' || g.cooldownMs ||
        g.energyCost > Math.max(0,energy-board.reserve)) return null;
    step.generator = advice.generator;
    step.destination = destination;
    step.energyAfter -= g.energyCost;
    replace(destination,{kind:'item',chain:g.chain,level:g.level});
  } else if (intent === 'mergeBestPair' && advice.status === 'suggest') {
    const [from,to] = advice.pair;
    const a = cells[from], b = cells[to];
    if (from === to || a?.kind !== 'item' || b?.kind !== 'item' ||
        a.chain !== b.chain || a.level !== b.level || a.level >= 16) return null;
    step.pair = [from,to];
    replace(from,{kind:'empty'});
    replace(to,{...b,level:b.level+1});
  } else if (intent === 'submitReadyOrder' && advice.status === 'review') {
    step.consumed = take(cells,request.needs);
    if (!step.consumed) return null;
    for (const index of step.consumed) replace(index,{kind:'empty'});
  } else return null;
  return step;
}

export function simulate(initial, options={}) {
  const stats = {productions:0,merges:0,deliveries:0,energySpent:0};
  const out = {schema:'order-simulation/v1',source:'simulation',executed:0,
    initial:null, final:null, steps:[], completed:[], stop:'unverified', stats};
  if (!options || Array.isArray(options) || typeof options !== 'object' ||
      !plainData(options) || Object.keys(options).some(k => k !== 'maxSteps')) return out;
  const {maxSteps=512} = options;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 0 || maxSteps > 4096 ||
      !plainData(initial) || recommend(initial).reason === 'unverified') return out;
  out.initial = structuredClone(initial);
  const board = structuredClone(out.initial);
  out.stop = 'limit';
  while (out.steps.length < maxSteps) {
    const advice = recommend(board);
    if (advice.status === 'wait') {
      out.stop = advice.reason;
      if (advice.reason === 'cooldown') out.recheckMs = advice.recheckMs;
      break;
    }
    const step = transition(board,advice);
    if (!step) { out.stop = 'unverified'; break; }
    for (const {index,after} of step.changes) board.cells[index] = after;
    board.energy = step.energyAfter;
    stats.energySpent += step.energyBefore-step.energyAfter;
    if (step.intent === 'submitReadyOrder') {
      stats.deliveries++;
      out.completed.push(step.order);
      board.orders = board.orders.filter(o => o.id !== step.order);
    } else if (step.intent === 'mergeBestPair') stats.merges++;
    else stats.productions++;
    out.steps.push(step);
    if (!board.orders.length) { out.stop = 'complete'; break; }
  }
  out.final = structuredClone(board);
  return out;
}
