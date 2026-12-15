// Public pages only. No device, credentials, scheduled feeds or group messaging.
import {selectedGames} from '../phone-catalog.mjs';
import {collectStore} from '../store.mjs';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

export async function collectFour(get=collectStore,sleep=wait) {
  const rows=[];
  for (const game of selectedGames) {
    let events=null;
    for (let pass=0;pass<2;pass++) {
      if (pass) await sleep(1800);
      try {
        const raw=await get(game,{country:'US'});
        if (!raw.length) continue;
        events=raw.map(({id,title,start,end,url})=>({id,title,start,end,url}));
        break;
      } catch { /* Repeat only a public GET, never an installation or input. */ }
    }
    rows.push({game:game.id,events});
  }
  return rows;
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const rows=await collectFour();
  console.log(JSON.stringify(rows));
  if (rows.some(row=>!row.events)) process.exitCode=1;
}
