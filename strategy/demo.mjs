import {pathToFileURL} from 'node:url';
import {simulate} from './simulate.mjs';

const supply = (chain,energyCost) => ({kind:'generator',chain,level:1,count:1,
  deterministic:true,energyCost,cooldownMs:0});
const tile = (chain,level) => ({kind:'item',chain,level});
const need = (chain,level,count=1) => ({chain,level,count});
const empty = {kind:'empty'}, lock = {kind:'locked'};

// Fictional, deterministic inventory. No game assets or account data.
export function example(energy=16) {
  return {screen:'board',verified:true,stable:true,overlay:false,payment:false,
    energy,reserve:3,mergeCost:0,
    cells:[
      supply(1,1),tile(1,1),empty,tile(1,2),lock,
      tile(2,1),empty,tile(1,1),empty,empty,
      empty,tile(2,2),tile(1,1),empty,tile(2,1),
      lock,empty,empty,tile(2,1),supply(2,2),
    ],
    orders:[
      {id:1,needs:[need(1,3),need(2,1)]},
      {id:2,needs:[need(2,2)]},
      {id:3,needs:[need(2,3),need(1,1)]},
      {id:4,needs:[need(1,3),need(2,2)]},
    ]};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const run = simulate(example());
  console.log(JSON.stringify({schema:run.schema,source:run.source,executed:run.executed,
    steps:run.steps.length,completed:run.completed,stop:run.stop,
    ...run.stats,energy:run.final.energy,reserve:run.final.reserve}));
}
