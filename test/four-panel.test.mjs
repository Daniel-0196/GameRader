import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {writeFileSync,readFileSync,rmSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {selectedIds} from '../phone-catalog.mjs';

test('separate selected phone coverage and US store evidence, even after activity names change',t=>{
  const base=mkdtempSync(join(tmpdir(),'gr-four-'));
  t.after(()=>rmSync(base,{force:true,recursive:true}));
  const p=join(base,'phone.json'),s=join(base,'store.json'),h=join(base,'four.html');
  const at='2026-12-15T03:38:00.000Z';
  const apps=selectedIds.map(game=>({game,playInstalled:game==='tasty',version:game==='tasty'?'1.2':null}));
  writeFileSync(p,JSON.stringify({device:{at,apps},raw:'PRIVATE',coverage:[{game:'tasty',at,checks:3,withFrame:2,stable:1,
    last:'hint-feature',features:['album','PRIVATE']}]}));
  const e={id:'4',url:'https://play.google.com/store/apps/eventdetails/4?hl=en&gl=US',title:'Future activity'};
  writeFileSync(s,JSON.stringify([{game:'gossip',events:[e,{...e,title:'<script>PRIVATE</script>'},
    {...e,url:'https://PRIVATE.test/',title:'bad-link'}]}]));
  const run=output=>spawnSync(process.execPath,[fileURLToPath(new URL('../ops/four-panel.mjs',import.meta.url)),p,s,output],{encoding:'utf8'});
  const result=run(h);
  assert.equal(result.status,0);
  assert.deepEqual(JSON.parse(result.stdout),{games:4,publicActivities:1,verifiedInstallations:1,checks:3,frames:2,stable:1,paused:0});
  const html=readFileSync(h,'utf8');
  assert.match(html,/Future activity/);
  assert.match(html,/实机记录曾出现相册提示/);
  assert.equal((html.match(/store\/apps\/details\?id=/g)||[]).length,4);
  assert.doesNotMatch(html,/PRIVATE|bad-link|<script/);
  assert.notEqual(run(s).status,0);
});

import {collectFour} from '../ops/four-store.mjs';
test('only the four selected titles are read, and only an incomplete public page is retried',async()=>{
  const calls=[];
  let pauses=0;
  const items=await collectFour(async({id},{country})=>{
    calls.push(id);
    assert.equal(country,'US');
    if (id==='travel' && calls.length===3) throw Error('transient');
    if (id==='foodstars') return [];
    return [{id:'1',title:'demo',detail:'PRIVATE'}];
  },async()=>pauses++);
  assert.deepEqual(calls,['gossip','tasty','travel','travel','foodstars','foodstars']);
  assert.equal(pauses,2);
  assert.equal(items[3].events,null);
  assert.equal(items[2].events[0].title,'demo');
  assert.doesNotMatch(JSON.stringify(items),/PRIVATE/);
});
