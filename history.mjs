import { DatabaseSync } from 'node:sqlite';
import { deliveryReason } from './notify.mjs';

export const games = [
  { id: 'yumtopia', name: 'Yumtopia', pkg: 'com.merge.foodie.cooking.restaurant' },
  { id: 'flambe', name: 'Flambé', pkg: 'com.cola.game' },
  { id: 'seaside', name: 'Seaside Escape', pkg: 'com.gamedots.seasideescape' },
  { id: 'royal', name: 'Royal Match', pkg: 'com.dreamgames.royalmatch' },
  { id: 'monopoly', name: 'MONOPOLY GO!', pkg: 'com.scopely.monopolygo' },
];

// China standard time has no daylight-saving transitions.
export function clock(date = new Date()) {
  const iso = new Date(date.getTime() + 8 * 3600000).toISOString();
  return {day:iso.slice(0,10), time:iso.slice(11,16)};
}

function samePeriod(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  // Stores switch from absolute dates to countdowns close to a deadline.
  const relative = /^(?:(?:ends|begins|starts) in |(?:剩余|还剩))?\d+\s*(?:d|days?|h|hours?|m|min|s|天|时|分|秒)/i;
  return relative.test(a);
}

function changed(now, prev) {
  return now.title !== prev.title || now.detail !== prev.detail ||
    !samePeriod(now.start, prev.start) || !samePeriod(now.end, prev.end);
}

export class History {
  constructor(path, country = 'US') {
    this.country = country;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS observations(
        market TEXT, day TEXT, game TEXT, source TEXT, at TEXT, error TEXT, payload TEXT,
        PRIMARY KEY (market,day,game,source)
      );
      CREATE INDEX IF NOT EXISTS lookup ON observations(market,game,source,day);
      CREATE TABLE IF NOT EXISTS delivery(
        market TEXT, day TEXT, state TEXT, PRIMARY KEY(market,day)
      );
      CREATE TABLE IF NOT EXISTS delivery_issue(
        market TEXT, day TEXT, reason TEXT NOT NULL, PRIMARY KEY(market,day)
      );
      CREATE TABLE IF NOT EXISTS schedules(
        market TEXT, day TEXT, slot TEXT, PRIMARY KEY(market,day,slot)
      );
    `);
  }
  close() { this.db.close(); }

  record(game, source, date, events, error = '') {
    const { day } = clock(date);
    const ok = Array.isArray(events) && events.length > 0 && !error;
    if (!ok && !error) error = '未取得有效数据';
    // A failed retry cannot remove a successful observation from today.
    this.db.prepare(`INSERT INTO observations VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(market,day,game,source) DO UPDATE SET
      at=excluded.at,error=excluded.error,payload=excluded.payload
      WHERE observations.error<>'' OR excluded.error=''`).run(
      this.country,day,game.id,source,date.toISOString(),error,JSON.stringify(ok ? events : []));
  }

  days() {
    return this.db.prepare('SELECT DISTINCT day FROM observations WHERE market=? ORDER BY day DESC')
      .all(this.country).map(r => r.day);
  }

  report(day) {
    const entries = [];
    for (const game of games) {
      for (const source of ['store', 'screen']) {
        const key = [this.country,game.id,source,day];
        const row = this.db.prepare('SELECT * FROM observations WHERE market=? AND game=? AND source=? AND day=?').get(...key);
        if (!row && source === 'screen') continue;
        const entry = { game, source, at:row?.at || '', error:row?.error ?? '当日尚无采集记录', events:[] };
        entries.push(entry);
        if (entry.error) continue;
        const prev = this.db.prepare(`SELECT payload FROM observations
          WHERE market=? AND game=? AND source=? AND day<? AND error='' ORDER BY day DESC LIMIT 1`).get(...key);
        const before = new Map(JSON.parse(prev?.payload || '[]').map(e => [e.id,e]));
        const seen = this.db.prepare(`SELECT 1 FROM observations o, json_each(o.payload) e
          WHERE o.market=? AND o.game=? AND o.source=? AND o.day<? AND json_extract(e.value,'$.id')=? LIMIT 1`);
        for (const event of JSON.parse(row.payload)) {
          const last = before.get(event.id);
          let status = 'baseline';
          if (last) status = changed(event,last) ? 'changed' : 'same';
          else if (prev) status = seen.get(...key,event.id) ? 'back' : 'new';
          entry.events.push({...event,status});
          before.delete(event.id);
        }
        // A screenshot is a single view. Its omissions are never evidence of removal.
        if (source === 'store') {
          for (const old of before.values()) entry.events.push({...old,start:'',end:'',status:'unseen'});
        }
      }
    }
    return {day,country:this.country,entries};
  }

  claimed(day, slot) {
    return !!this.db.prepare('SELECT 1 FROM schedules WHERE market=? AND day=? AND slot=?')
      .get(this.country,day,slot);
  }
  mark(day, slot) {
    this.db.prepare('INSERT OR IGNORE INTO schedules VALUES(?,?,?)').run(this.country,day,slot);
  }
  delivery(day) {
    return this.db.prepare('SELECT state FROM delivery WHERE market=? AND day=?').get(this.country,day)?.state;
  }
  async deliver(day, send) {
    // A timeout can mean the message already reached the group. Do not retry blindly.
    const result = this.db.prepare("INSERT OR IGNORE INTO delivery VALUES(?,?,'pending')").run(this.country,day);
    if (!result.changes) return false;
    const update = this.db.prepare('UPDATE delivery SET state=? WHERE market=? AND day=?');
    try {
      if (!await send(this.report(day))) throw Error('delivery failed');
      update.run('sent',this.country,day);
      return true;
    } catch (error) {
      update.run('uncertain',this.country,day);
      this.db.prepare('INSERT OR IGNORE INTO delivery_issue VALUES(?,?,?)').run(this.country,day,deliveryReason(error));
      throw Error('日报回执未确认，已停止自动重发');
    }
  }
}
