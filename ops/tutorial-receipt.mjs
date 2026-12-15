// Evidence only. This module never creates, removes or upgrades a budget marker.
import {randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const fail = () => { throw Error('Tutorial receipt unavailable'); };
const check = value => { if (!value) fail(); };
const integer = (v,min,max) => Number.isSafeInteger(v) && v>=min && v<=max;

// Whitelist data properties before serialization. Never invoke a getter/toJSON.
function fields(input, names) {
  check(input && Object.getPrototypeOf(input)===Object.prototype);
  const out = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const d = Object.getOwnPropertyDescriptor(input,key);
    check(names.includes(key) && d.enumerable && Object.hasOwn(d,'value') && d.value!==undefined);
    out[key] = d.value;
  }
  return out;
}

function clean(input) {
  const r = fields(input,['step','reserved','attempted','delivered','samples','guards','ageMs','stopped','after']);
  check(integer(r.step,1,8) && r.reserved===true && typeof r.attempted==='boolean' &&
    typeof r.delivered==='boolean' && (!r.delivered || r.attempted));
  for (const k of ['samples','guards']) if (k in r) check(integer(r[k],2,1000));
  if ('ageMs' in r) check(r.attempted && integer(r.ageMs,0,160));
  if ('stopped' in r) check(['reservation','review','delivery-unknown','sensitive-or-loading',
    'cost-or-guard'].includes(r.stopped));
  if ('after' in r) {
    check(r.delivered);
    if (Object.getOwnPropertyDescriptor(r.after,'status')?.value==='hold') {
      r.after = fields(r.after,['status','reason']);
      check(['energy','premium','sensitive','unknown','free','hud'].includes(r.after.reason));
    } else {
      const a = r.after = fields(r.after,['phase','cost','changed','status']);
      check(['adjacent-boxes','other-merge','generator','order','unknown'].includes(a.phase) &&
        ['unknown','free'].includes(a.cost) && typeof a.changed==='boolean' &&
        ['advanced','unverified'].includes(a.status));
      if (a.status==='advanced') check(a.changed && ['generator','order','other-merge'].includes(a.phase) &&
        'guards' in r && 'samples' in r && 'ageMs' in r);
    }
  }
  return r;
}

function load(file) {
  const stat = lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return null;
  check(stat.isFile() && stat.size<=2048);
  const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    check(current.isFile() && current.ino===stat.ino && current.dev===stat.dev && current.size<=2048);
    return readFileSync(fd,'utf8');
  } finally { closeSync(fd); }
}

function ledger(dir,step) {
  check(integer(step,1,8) && lstatSync(dir).isDirectory());
  const prefix = 'tutorial-'+step;
  const marker = suffix => {
    const name = prefix+suffix;
    const data = load(join(dir,name));
    check(data===null || data===name+'\n');
    return data!==null;
  };
  const reserved = marker('.reserved'), advanced = marker('.advanced');
  check(reserved || !advanced);
  return {reserved,advanced,path:join(dir,prefix+'.receipt.json')};
}

export function writeReceipt(dir,receipt) {
  try {
    const r = clean(receipt);
    const {reserved,path} = ledger(dir,r.step);
    check(reserved);
    // Same-directory link publishes a fully flushed inode without replacing a
    // competing writer's result. Interrupted temporary files are never read.
    const parent = openSync(dir,'r');
    try {
      const temp = path+'.'+randomUUID()+'.tmp';
      const fd = openSync(temp,'wx',0o600);
      try {
        try {
          writeFileSync(fd,JSON.stringify(r)+'\n');
          fsyncSync(fd);
        } finally { closeSync(fd); }
        linkSync(temp,path);
      } finally { unlinkSync(temp); }
      fsyncSync(parent);
    } finally { closeSync(parent); }
    return true;
  } catch { fail(); }
}

export function readReceipt(dir,step) {
  try {
    const ledgerState = ledger(dir,step);
    const raw = load(ledgerState.path);
    if (raw===null) {
      const state = ledgerState.advanced ? 'advanced-unknown' :
        ledgerState.reserved ? 'reserved-unknown' : 'absent';
      return {step,state,advanced:false,receipt:null};
    }
    const receipt = clean(JSON.parse(raw));
    check(ledgerState.reserved && receipt.step===step);
    const advanced = ledgerState.advanced && !receipt.stopped && receipt.after?.status==='advanced';
    return {step,state:'recorded',advanced,receipt:{...receipt,
      ...(receipt.after ? {after:{...receipt.after}} : {})}};
  } catch { fail(); }
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  try {
    check(process.argv.length===4 && /^[1-8]$/.test(process.argv[3]));
    console.log(JSON.stringify(readReceipt(process.argv[2],Number(process.argv[3]))));
  } catch {
    console.log('{"state":"unavailable","advanced":false,"receipt":null}');
    process.exitCode=1;
  }
}
