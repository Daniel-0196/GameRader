// A manually confirmed, one-shot recovery in the reporter's own environment.
// No observation, no API to replace the destination, no retries, no raw logs.
import {lstatSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {clock,games,History} from '../history.mjs';
import {deliveryReason,formatCard,sendBrief} from '../notify.mjs';

const market='US';
const need=ok=>{if (!ok) throw Error('unavailable');};
const usable=(now,day)=>{
  const mark=clock(now());
  return mark.day===day && mark.time>='10:00';
};

function publicOnly(db,day) {
  const rows=db.prepare("SELECT game,source,error='' AS ok,payload='[]' AS empty FROM observations WHERE market=? AND day=?").all(market,day);
  need(rows.length===8);
  for (const {id} of games) need(rows.some(r=>r.game===id && r.source==='store' && r.ok===1));
  for (const id of ['yumtopia','flambe','seaside']) need(rows.some(r=>r.game===id &&
    r.source==='screen' && r.ok===0 && r.empty===1));
  // Reuse the existing report reader without constructing a new database.
  const report=History.prototype.report.call({country:market,db},day);
  const entries=report.entries.filter(e=>e.source==='store');
  need(entries.length===5);
  let count=0;
  for (const e of entries) {
    need(!e.error && e.events.some(event=>event.status!=='unseen'));
    for (const event of e.events) {
      need(typeof event.id==='string' && /^\d{1,24}$/.test(event.id) &&
        typeof event.title==='string' && event.title.trim());
      if (event.status!=='unseen') count++;
    }
  }
  const sanitized={day,country:market,entries};
  need(Buffer.byteLength(JSON.stringify(formatCard(sanitized)))<=19700);
  return {report:sanitized,publicEvents:count,screensOmitted:3};
}

function transaction(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result=fn(); db.exec('COMMIT'); return result; }
  catch (err) { db.exec('ROLLBACK'); throw err; }
}

export async function recoverDaily(args,{env=process.env,now=()=>new Date(),fetchImpl=globalThis.fetch}={}) {
  let db, phase='confirmation', claimed=false, accepted=false;
  try {
    need(args.length===2 && args[0]==='--confirmed-missing' && /^\d{4}-\d\d-\d\d$/.test(args[1]));
    const day=args[1];
    need(usable(now,day));
    phase='config';
    const {RADAR_FEISHU_WEBHOOK:hook,RADAR_FEISHU_SECRET:secret,RADAR_DATA:dir}=env;
    need((env.RADAR_COUNTRY || market)===market && isAbsolute(dir) && typeof hook==='string' && hook.startsWith('https://open.feishu.cn/open-apis/bot/v2/hook/') &&
      /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(hook) &&
      typeof secret==='string' && /^[!-~]{1,512}$/.test(secret));
    phase='database';
    const path=join(dir,'radar.sqlite');
    const info=lstatSync(path);
    need(info.isFile() && info.size>0 && info.uid===process.getuid() && info.nlink===1);
    for (const suffix of ['-wal','-shm','-journal']) {
      const stat=lstatSync(path+suffix,{throwIfNoEntry:false});
      need(!stat || (stat.isFile() && stat.uid===info.uid && stat.nlink===1));
    }
    db=new DatabaseSync(path);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL');
    const state=()=>db.prepare('SELECT state FROM delivery WHERE market=? AND day=?').get(market,day)?.state;
    const {report,publicEvents,screensOmitted}=transaction(db,()=>{
      phase='delivery-state';
      need(state()==='uncertain');
      phase='observations';
      const data=publicOnly(db,day);
      phase='reservation';
      db.exec("CREATE TABLE IF NOT EXISTS delivery_recovery(market TEXT,day TEXT,result TEXT NOT NULL,PRIMARY KEY(market,day))");
      need(db.prepare("INSERT OR IGNORE INTO delivery_recovery(market,day,result) VALUES(?,?,'reserved')").run(market,day).changes===1);
      return data;
    });
    // Do not hold a SQLite lock during the network call. Any crash after
    // this point leaves the unique reservation spent, even after a timeout.
    claimed=true;
    phase='guard';
    need(usable(now,day) && state()==='uncertain');
    phase='unconfirmed';
    try {
      accepted=(await sendBrief('',{report,fetchImpl,env:{RADAR_FEISHU_WEBHOOK:hook,RADAR_FEISHU_SECRET:secret}}))===true;
    } catch(error) {phase=deliveryReason(error);}
    need(accepted);
    phase='accepted-receipt-unknown';
    transaction(db,()=>{
      need(db.prepare("UPDATE delivery SET state='sent' WHERE market=? AND day=? AND state='uncertain'").run(market,day).changes===1);
      need(db.prepare("UPDATE delivery_recovery SET result='sent' WHERE market=? AND day=? AND result='reserved'").run(market,day).changes===1);
    });
    return {ok:true,state:'sent',day,publicEvents,screensOmitted};
  } catch {
    if (claimed) {
      try {
        db.prepare("UPDATE delivery_recovery SET result=? WHERE market=? AND day=? AND result='reserved'").run(phase,market,args[1]);
      } catch { /* The permanent reservation still prevents a repeat. */ }
    }
    return {ok:false,state:phase,claimed,accepted};
  } finally { try {db?.close();} catch {} }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const result=process.getuid()===0 ? {ok:false,state:'service-user-required'}
    : await recoverDaily(process.argv.slice(2));
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode=1;
}
