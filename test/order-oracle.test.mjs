import test from 'node:test';
import assert from 'node:assert/strict';
import {recommend} from '../strategy/orders.mjs';

// Independent forward calculation. Try increasing numbers of new items,
// reserving exact demand before carrying up each complete pair.
function minimum(have, want) {
  for (let added=0; added<=30; added++) {
    let carry=added;
    for (let index=0; index<want.length; index++) {
      const spare=carry+have[index]-want[index];
      if (spare<0) {carry=-1;break;}
      carry=Math.floor(spare/2);
    }
    if (carry>=0) return added;
  }
  throw Error('Expected finite cost');
}
function digits(n, base) {
  return [0,1,2,3].map(i=>Math.floor(n/base**i)%base);
}

test('minimum energy and useful merges agree with bottom-up search on 20,480 inventories and orders', () => {
  const supply = {kind:'generator', chain:1, level:1, count:1, deterministic:true, energyCost:2, cooldownMs:0};
  const free=Array.from({length:32},()=>({kind:'empty'}));
  for (let h=0; h<256; h++) {
    const have=digits(h,4);
    const items=have.flatMap((qty,i)=>Array.from({length:qty},()=>({kind:'item',chain:1,level:i+1})));
    const cells = [...items, supply, ...free];
    for (let w=1; w<81; w++) {
      const want=digits(w,3);
      const needs=want.flatMap((count,i)=>count ? [{chain:1,level:i+1,count}] : []);
      const result = recommend({screen:'board',verified:true,stable:true,overlay:false,payment:false,
        mergeCost:0,energy:100,reserve:5,cells,orders:[{id:1,needs}]});
      const expected = minimum(have,want);
      assert.equal(result.estimatedEnergy,expected*2);
      assert.equal(result.executed,0);
      if (want.every((n,i)=>n<=have[i])) {
        assert.equal(result.status,'review');
      } else if (result.intent==='mergeBestPair') {
        const [a,b]=result.pair;
        assert.notEqual(a,b);
        assert.equal(cells[a].level,cells[b].level);
        const index=cells[a].level-1;
        const after=[...have];
        after[index]-=2;
        after[index+1]++;
        assert.ok(after[index]>=want[index]);
        assert.equal(minimum(after,want),expected);
      } else {
        assert.equal(result.intent,'tapGenerator');
        assert.ok(expected>0);
        assert.equal(result.generator,items.length);
      }
    }
  }
});
