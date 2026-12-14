import test from 'node:test';
import assert from 'node:assert/strict';
import {recommend} from '../strategy/orders.mjs';

const empty = {kind:'empty'};
const generator = chain => ({kind:'generator',chain,level:1,count:1,deterministic:true,
  energyCost:1,cooldownMs:0});

function verifyInventory(cells, needs) {
  const remaining = cells.filter(c => c.kind === 'item');
  for (const {chain,level,count} of needs) {
    for (let i=0; i<count; i++) {
      const n = remaining.findIndex(c => c.chain===chain && c.level===level);
      assert.ok(n>=0, 'every unit of demand must be met by a distinct item');
      remaining.splice(n,1);
    }
  }
}

// Exercise the same single order across repeated observations, with no
// human edits, nondeterministic drops or changes to the cost of production.
test('25,000 two-chain boards never run out of space after starting production', t => {
  let seed = 491;
  function random(n) {
    seed = (Math.imul(seed,1664525)+1013904223)>>>0;
    return seed%n;
  }
  const randomChain = () => random(100)<50 ? 1 : 2;
  let started = 0, ready = 0, waiting = 0;
  for (let run=0; run<25_000; run++) {
    const cells = [generator(1),generator(2)];
    const space = 1+random(6);
    for (let i=0; i<space; i++) cells.push(empty);
    const initial = random(5);
    for (let i=0; i<initial; i++) cells.push({kind:'item',chain:randomChain(),level:1+random(3)});
    const needs = Array.from({length:1+random(3)}, () => ({
      chain:randomChain(),level:1+random(5),count:1+random(2),
    }));
    const s = {screen:'board',verified:true,stable:true,overlay:false,payment:false,
      mergeCost:0,energy:150,reserve:1,cells,orders:[{id:1,needs}]};
    let producing = false;
    for (let step=0; ; step++) {
      assert.ok(step<250, 'step limit on board '+run);
      const advice = recommend(s);
      assert.equal(advice.executed,0);
      if (advice.status === 'wait') {
        assert.equal(producing,false,'production stalled on board '+run);
        assert.equal(advice.reason,'space');
        waiting++;
        break;
      }
      if (advice.status === 'review') {
        verifyInventory(cells,needs);
        ready++;
        break;
      }
      assert.equal(advice.status,'suggest');
      if (advice.intent === 'mergeBestPair') {
        const [u,v] = advice.pair;
        assert.notEqual(u,v);
        assert.equal(cells[u].kind,'item');
        assert.deepEqual(cells[u],cells[v]);
        cells[v] = {...cells[u],level:cells[u].level+1};
        cells[u] = empty;
      } else {
        assert.equal(advice.intent,'tapGenerator');
        const gen = cells[advice.generator];
        assert.equal(gen.kind,'generator');
        const index = cells.indexOf(empty);
        assert.ok(index>=0);
        if (!producing) started++;
        producing = true;
        cells[index] = {kind:'item',chain:gen.chain,level:1};
        s.energy -= gen.energyCost;
        assert.ok(s.energy>=s.reserve);
      }
    }
  }
  assert.ok(started>0 && ready>=started && waiting>0);
  assert.equal(ready+waiting,25_000);
  t.diagnostic(JSON.stringify({started,ready,waiting}));
});
