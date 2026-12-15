// Fixed ledger for the authorized eight-step tutorial. No reset or retry path.
// Only the caller can verify an actual transition. A reservation alone never does.
import {closeSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {readReceipt} from './tutorial-receipt.mjs';

const slots = Array.from({length:8}, (_,i) => [
  'tutorial-'+(i+1)+'.reserved', 'tutorial-'+(i+1)+'.advanced',
]).flat();

function append(dir, step, advanced) {
  const requireValid = ok => { if (!ok) throw Error('Tutorial step unavailable'); };
  requireValid(Number.isSafeInteger(step) && step >= 1 && step <= 8);
  requireValid(lstatSync(dir).isDirectory() && lstatSync(join(dir,'merge2.reserved')).isFile());
  const next = 2*(step-1) + Number(advanced);
  // Accept only an intact prefix. Even a partial write permanently blocks replay.
  for (const [index,name] of slots.entries()) {
    const path = join(dir,name);
    const stat = lstatSync(path,{throwIfNoEntry:false});
    if (index >= next) requireValid(!stat);
    else requireValid(stat?.isFile() && stat.size === name.length+1 &&
      readFileSync(path,'utf8') === name+'\n');
  }
  // Earlier versions wrote markers without a receipt. Never infer a
  // verified outcome or authorization to continue from those alone.
  if (advanced) {
    const {receipt} = readReceipt(dir,step);
    requireValid(receipt?.after?.status === 'advanced' && !receipt.stopped);
  } else {
    requireValid(readReceipt(dir,step).state === 'absent');
    for (let n=1;n<step;n++) requireValid(readReceipt(dir,n).advanced);
  }
  const parent = openSync(dir,'r');
  try {
    const name = slots[next];
    writeFileSync(join(dir,name),name+'\n',{flag:'wx',mode:0o600,flush:true});
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
  return true;
}

export const reserveStep = (dir,step) => append(dir,step,false);
export const markAdvanced = (dir,step) => append(dir,step,true);
