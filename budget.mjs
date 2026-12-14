import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// One fixed grant. SQLite stores whole fen. Public amounts are millionths of CNY.
const FEN = 10_000, LIMIT = 3000, HOLD = 10;
const PERIOD = 30 * 24 * 60 * 60 * 1000;

function failure(code) {
  return Object.assign(new Error('QWEN_BUDGET_' + code), { code: 'QWEN_BUDGET_' + code });
}

function timestamp(now) {
  const time = now instanceof Date ? now.getTime() : NaN;
  if (!Number.isSafeInteger(time) || time < 0 || time > 8.64e15 - PERIOD) throw failure('CLOCK');
  return time;
}

function transaction(dir, mode, run) {
  if (typeof dir !== 'string' || !dir.trim()) throw failure('PATH');
  const path = join(dir, 'qwen-budget.sqlite');
  // Never use CREATE IF NOT EXISTS. An interrupted bootstrap also fails closed.
  if (mode === 'init') closeSync(openSync(path, 'wx', 0o600));
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || (!file.size && mode !== 'init')) throw failure('FILE');
  const readOnly = mode === 'status';
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    const result = run(db);
    db.exec('COMMIT');
    // A deliberate stop must survive the exception and process restarts.
    if (result instanceof Error) throw result;
    return result;
  } finally {
    db.close(); // SQLite rolls back an uncommitted transaction.
  }
}

function ledger(db) {
  if (db.prepare('PRAGMA user_version').get().user_version !== 1 ||
      db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw failure('CORRUPT');
  const row = db.prepare('SELECT * FROM grant_state WHERE singleton=1').get();
  const sums = db.prepare(`SELECT count(*) AS n,
    coalesce(sum(coalesce(fen, ${HOLD})), 0) AS used,
    coalesce(sum(CASE WHEN fen < ${HOLD} THEN fen ELSE 0 END), 0) AS spent
    FROM requests`).get();
  if (!row || row.requests !== sums.n || row.used !== sums.used ||
      row.used > LIMIT || row.used < row.requests || row.expires !== row.started + PERIOD ||
      row.latest < row.started) throw failure('CORRUPT');
  return { ...row, spent: sums.spent };
}

function status(row, now) {
  const halted = !!row.halted || now < row.latest;
  const expired = Math.max(now, row.latest) >= row.expires;
  return {
    limitMicros: LIMIT * FEN, spentMicros: row.spent * FEN,
    reservedMicros: (row.used - row.spent) * FEN, availableMicros: (LIMIT - row.used) * FEN,
    requests: row.requests, startedAt: new Date(row.started).toISOString(),
    expiresAt: new Date(row.expires).toISOString(), halted, expired,
    canReserve: !halted && !expired && row.used + HOLD <= LIMIT,
  };
}

export function initBudget(dir, now = new Date()) {
  const start = timestamp(now);
  return transaction(dir, 'init', db => {
    db.exec(`PRAGMA user_version=1;
      CREATE TABLE grant_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        started INTEGER NOT NULL CHECK(started>=0),
        expires INTEGER NOT NULL CHECK(expires=started+${PERIOD}),
        latest INTEGER NOT NULL CHECK(latest>=started),
        halted INTEGER NOT NULL CHECK(halted IN (0,1)),
        requests INTEGER NOT NULL CHECK(requests>=0),
        used INTEGER NOT NULL CHECK(used BETWEEN 0 AND ${LIMIT})
      ) STRICT;
      CREATE TABLE requests (
        id TEXT PRIMARY KEY CHECK(length(id)=36),
        fen INTEGER CHECK(fen BETWEEN 1 AND ${HOLD})
      ) STRICT;`);
    db.prepare('INSERT INTO grant_state VALUES(1,?,?,?,0,0,0)').run(start, start + PERIOD, start);
    return status(ledger(db), start);
  });
}

export function budgetStatus(dir, now = new Date()) {
  return transaction(dir, 'status', db => status(ledger(db), timestamp(now)));
}

// Commit the hold BEFORE starting a single HTTP request. A crash, timeout or
// lost response leaves the hold in place, with no automatic cleanup or retry.
export function reserveBudget(dir, now = new Date()) {
  return transaction(dir, 'reserve', db => {
    const row = ledger(db);
    const time = timestamp(now);
    if (row.halted) throw failure('HALTED');
    if (time < row.latest) {
      db.exec('UPDATE grant_state SET halted=1');
      return failure('CLOCK');
    }
    db.prepare('UPDATE grant_state SET latest=?').run(time);
    if (time >= row.expires) return failure('EXPIRED');
    if (row.used + HOLD > LIMIT) return failure('LIMIT');
    const id = randomUUID();
    db.prepare('INSERT INTO requests VALUES(?,NULL)').run(id);
    db.prepare('UPDATE grant_state SET used=used+?, requests=requests+1').run(HOLD);
    return id;
  });
}

// Qwen3-VL-Plus HK, 1.458 / 11.667 CNY per million input / output tokens.
// Calculate in integer nano-yuan, then round the entire call UP to a fen.
function charge(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage) ||
      !Object.hasOwn(usage, 'prompt_tokens') || !Object.hasOwn(usage, 'completion_tokens')) return null;
  const { prompt_tokens: input, completion_tokens: output } = usage;
  if (!Number.isSafeInteger(input) || input < 1 || input > 32000 ||
      !Number.isSafeInteger(output) || output < 0 || output > 1024 ||
      (Object.hasOwn(usage, 'total_tokens') && usage.total_tokens !== input + output)) return null;
  return Math.ceil((input * 1458 + output * 11667) / 10_000_000);
}

export function settleBudget(dir, id, usage) {
  return transaction(dir, 'settle', db => {
    ledger(db);
    const fen = usage == null ? HOLD : charge(usage);
    // NULL = outstanding. HOLD = irrevocably reserved, never discounted again.
    if (typeof id !== 'string' || db.prepare(
      'UPDATE requests SET fen=? WHERE id=? AND fen IS NULL'
    ).run(fen ?? HOLD, id).changes !== 1) throw failure('RECEIPT');
    if (fen === null) {
      db.exec('UPDATE grant_state SET halted=1');
      return failure('USAGE');
    }
    db.prepare('UPDATE grant_state SET used=used-?').run(HOLD - fen);
    return fen * FEN;
  });
}
