// Aggregate-only audit, independent of the reporter and its delivery credentials.
import {constants, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {deliveryReason} from '../notify.mjs';

const name='radar.sqlite';
const meta=file=>lstatSync(file,{throwIfNoEntry:false,bigint:true});
const valid=ok=>{ if (!ok) throw Error('Daily status unavailable'); };

function query(path,day,check=false) {
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN');
    if (check) valid(db.prepare('PRAGMA quick_check(1)').get().quick_check==='ok');
    const rows=db.prepare("SELECT source,count(*) total,sum(error='') ok FROM observations WHERE day=? AND source IN ('screen','store') GROUP BY source").all(day);
    const states=db.prepare('SELECT state FROM delivery WHERE day=?').all(day);
    const has=table=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
    const info={};
    if(has('delivery_issue')) {
      const issue=db.prepare("SELECT reason FROM delivery_issue WHERE market='US' AND day=?").get(day);
      if (issue) info.originalFailure=deliveryReason({deliveryCode:issue.reason});
    }
    if(has('delivery_recovery')) {
      const retry=db.prepare("SELECT result FROM delivery_recovery WHERE market='US' AND day=?").get(day);
      if (retry) info.recovery=['reserved','sent','guard','accepted-receipt-unknown'].includes(retry.result)
        ? retry.result : deliveryReason({deliveryCode:retry.result});
    }
    db.exec('COMMIT');
    return {day,rows,delivery:states.map(({state})=>['pending','sent','uncertain'].includes(state)?state:'other'),...info};
  } finally { db.close(); }
}

// systemd private StateDirectory can give the worker access to '.' but not
// the absolute name SQLite builds from getcwd(). Only on CANTOPEN, read a
// bounded, stable main+WAL pair via relative paths into private Linux tmpfs.
// Never copy the shared memory index or use immutable mode on a live database.
function version() {
  valid(!meta(name+'-journal'));
  return [name,name+'-wal'].map(file=>{
    const s=meta(file);
    if (!s && file!==name) return null;
    valid(s?.isFile() && s.size<=16n*1024n*1024n && s.uid===BigInt(process.getuid()));
    return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
  });
}

export function snapshot(day,root='/dev/shm') {
  const before=version();
  const dir=mkdtempSync(join(root,'gr-audit-'));
  try {
    for (const file of before[1]?[name,name+'-wal']:[name]) {
      const bytes=readFileSync(file,{flag:constants.O_RDONLY|constants.O_NOFOLLOW});
      try { writeFileSync(join(dir,file),bytes,{flag:'wx',mode:0o600}); }
      finally { bytes.fill(0); }
    }
    valid(version().every((v,i)=>v===before[i]));
    return query(join(dir,name),day,true);
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

export function daily(day) {
  try {
    valid(meta(name)?.isFile());
    for (const suffix of ['-wal','-shm','-journal']) {
      const s=meta(name+suffix);
      valid(!s || s.isFile());
    }
    try { return query(name,day); }
    catch (error) {
      if (process.platform!=='linux' || (error.errcode&255)!==14) throw error;
      return snapshot(day);
    }
  } catch { return {day,unavailable:true}; }
}
