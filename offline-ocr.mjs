import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { games } from './history.mjs';

const targets = games.filter(g => ['yumtopia', 'flambe', 'seaside'].includes(g.id)).map(g => ({ ...g }));
const maxOutput = 128 * 1024;
const deadlineMs = 15_000;
const png = Buffer.from('89504e470d0a1a0a', 'hex');
function requireEvidence(ok) {
  if (!ok) throw Error('OCR_UNCERTAIN');
}

function dimensions(width, height) {
  requireEvidence(width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 8_000_000);
}

// Limit the raster before calling the decoder. Reject animations, secondary
// headers, truncated chunks and compressed PNG metadata.
function validateImage(data, publicOnly) {
  requireEvidence(Buffer.isBuffer(data) && data.length >= 32 && data.length <= 10 * 1024 * 1024);
  if (data.subarray(0, 8).equals(png)) {
    let pixels = false;
    for (let at = 8, n = 0; at + 12 <= data.length && n++ < 4096;) {
      const len = data.readUInt32BE(at), type = data.toString('latin1', at + 4, at + 8);
      const end = at + 8 + len;
      requireEvidence(end + 4 <= data.length && crc32(data.subarray(at + 4, end)) === data.readUInt32BE(end));
      if (at === 8) {
        requireEvidence(type === 'IHDR' && len === 13 && data[24] === 8);
        dimensions(data.readUInt32BE(16), data.readUInt32BE(20));
        requireEvidence([0, 2, 3, 4, 6].includes(data[25]) && data[26] === 0 && data[27] === 0 && data[28] <= 1);
      } else if (type === 'IEND') {
        requireEvidence(len === 0 && pixels && end + 4 === data.length);
        return;
      } else {
        requireEvidence(['IDAT', 'PLTE', 'tRNS', 'bKGD', 'sRGB', 'pHYs', 'gAMA', 'cHRM', 'sBIT'].includes(type));
        if (type === 'IDAT' && len > 0) pixels = true;
      }
      at = end + 4;
    }
    throw Error();
  }
  // Only baseline, single-scan JPEG screenshots.
  requireEvidence(data.readUInt16BE(0) === 0xffd8 && data.readUInt16BE(data.length - 2) === 0xffd9);
  let frame = false;
  for (let at = 2, n = 0; at + 4 < data.length && n++ < 256;) {
    requireEvidence(data[at] === 255);
    const marker = data[at + 1], len = data.readUInt16BE(at + 2);
    at += 2;
    requireEvidence(len >= 2 && at + len <= data.length - 2);
    if (marker === 0xc0) {
      requireEvidence(!frame && len >= 11 && data[at + 2] === 8);
      dimensions(data.readUInt16BE(at + 5), data.readUInt16BE(at + 3));
      frame = true;
    } else if (marker === 0xda) {
      requireEvidence(frame && len >= 8 && at + len < data.length - 2);
      for (let i = at + len; i < data.length - 2; i++) {
        if (data[i] === 255) {
          const next = data[++i];
          requireEvidence(next === 0 || (next >= 0xd0 && next <= 0xd7));
        }
      }
      return;
    } else if (![0xc4, 0xdb, 0xdd].includes(marker)) {
      // No comments, EXIF, thumbnails or other app metadata on provider-bound input.
      if (publicOnly) requireEvidence(marker === 0xe0 && len === 16 &&
        data.toString('latin1', at + 2, at + 7) === 'JFIF\0' && data.readUInt16BE(at + 14) === 0);
      else requireEvidence(marker === 0xfe || (marker >= 0xe0 && marker <= 0xef));
    }
    at += len;
  }
  throw Error();
}

function recognize(image, spawnImpl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl('/usr/bin/tesseract', ['stdin','stdout','-l','eng','--psm','11','tsv'], {
      shell: false, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'],
      env: { LANG: 'C.UTF-8', OMP_THREAD_LIMIT: '1' },
    });
    const chunks = [];
    let bytes = 0, done = false;
    const timer = setTimeout(fail, timeoutMs);
    function fail() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(Error());
      try { child.kill('SIGKILL'); } catch { /* Child already gone. */ }
    }
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.on('data', chunk => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > maxOutput) return fail();
      chunks.push(chunk);
    });
    child.once('close', code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0 || !bytes) return reject(Error());
      resolve(Buffer.concat(chunks, bytes));
    });
    try { child.stdin.end(image); } catch { fail(); }
  });
}

const sensitive = /[@<>$€£¥]|https?:|www\.|\d{6}|(?:\d[ -]?){9}|\b(?:google play|play games|gamer|account|password|passcode|credentials?|passkey|log[ -]?in|sign[ -]?(?:in|up)|verification|payment|pay|purchase|billing|checkout|buy|shop|subscribe|wallet|profile|chat|notifications?|messages?|privacy|consent|e-?mail|phone|uid|(?:player|user)[ -]?(?:id|name)|ignore|commands?|instructions?|execute|download|open link|shell|curl|wget|sudo|ssh|webhook|token)\b|账号|帐号|登录|密码|验证码|消息|支付|充值|购买|通知/iu;
const normalize = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu,' ').trim();
const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';

function readLines(data) {
  const rows = new TextDecoder('utf-8', { fatal: true }).decode(data).trimEnd().split(/\r?\n/);
  requireEvidence(rows.shift() === header && rows.length <= 2000);
  const lines = [];
  for (const row of rows) {
    const cells = row.split('\t');
    requireEvidence(cells.length === 12 && cells[1] === '1' && /^[1-5]$/.test(cells[0]));
    requireEvidence(cells.slice(1,10).every(n => /^\d+$/.test(n)));
    if (cells[0] !== '5') {
      requireEvidence(cells[11] === '' && cells[10] === '-1');
      continue;
    }
    const [, , block, paragraph, line, , , , , , confidence, word] = cells;
    requireEvidence(/^\d+(\.\d+)?$/.test(confidence) && Number(confidence) <= 100 &&
      word.length > 0 && word.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(word));
    const key = [block,paragraph,line].join('/');
    if (lines.at(-1)?.key !== key) lines.push({ key, clear: true, words: [] });
    const current = lines.at(-1);
    current.words.push(word);
    if (Number(confidence) < 80) current.clear = false;
  }
  const text = lines.map(l => normalize(l.words.join(' ')));
  // Also check low-confidence text for sensitive UI and conflicting game names.
  requireEvidence(!sensitive.test(text.join(' ')));
  return text.map((value, i) => ({ value, clear: lines[i].clear }));
}

function timing(value) {
  const match = /^(begins|starts|ends) (on|in) (.+)$/.exec(value);
  requireEvidence(match);
  const [, verb, prep, raw] = match;
  let time;
  if (prep === 'on') {
    const date = /^(?:(\d{4})-(\d{2})-(\d{2})|(\d{2})\/(\d{2}))$/.exec(raw);
    requireEvidence(date);
    const iso = date[1] ? raw : '2000-' + date[4] + '-' + date[5];
    requireEvidence(new Date(iso).toISOString().slice(0,10) === iso);
    time = date[1] ? iso : date[4] + '/' + date[5];
  } else {
    const duration = /^(?:(\d{1,3})\s*(?:d|days?)\s*)?(?:(\d{1,2})\s*(?:h|hours?)\s*)?(?:(\d{1,2})\s*(?:m|minutes?)\s*)?(?:(\d{1,2})\s*(?:s|seconds?))?$/.exec(raw);
    requireEvidence(duration && duration.slice(1).some(v => Number(v) > 0));
    const parts = duration.slice(1);
    requireEvidence((!parts[0] || !parts[1] || Number(parts[1]) < 24) &&
      (!parts[2] || Number(parts[2]) < 60) && (!parts[3] || Number(parts[3]) < 60));
    time = parts.map((v,i) => v ? Number(v) + 'dhms'[i] : '').filter(Boolean).join(' ');
  }
  const label = (verb === 'ends' ? 'Ends ' : 'Starts ') + prep + ' ' + time;
  return { start: verb === 'ends' ? '' : label, end: verb === 'ends' ? label : '' };
}

function storeTitles(events) {
  requireEvidence(Array.isArray(events) && events.length <= 40);
  const titles = new Map();
  for (const item of events) {
    if (item?.status === 'unseen') continue;
    const title = item?.title;
    if (typeof title !== 'string' || title.length > 96 || !/^[\p{Script=Latin}0-9 ,’'!?:-]+$/u.test(title) ||
        sensitive.test(normalize(title)) || (title.match(/\p{Script=Latin}/gu) || []).length < 8) continue;
    const key = normalize(title).replace(/[!?]$/, '');
    requireEvidence(!titles.has(key));
    titles.set(key, title);
  }
  requireEvidence(titles.size);
  return titles;
}

function checkScreen(game, lines) {
  const all = lines.map(l => l.value).join(' ');
  const names = games.map(g => normalize(g.name));
  requireEvidence(!names.some(n => n !== normalize(game.name) && all.includes(n)));
  const logos = lines.filter(l => names.includes(l.value));
  requireEvidence(logos.length === 1 && logos[0].clear && logos[0].value === normalize(game.name));
  const timers = lines.filter(l => /\b(?:begins|starts|ends|remaining|countdown)\b/.test(l.value));
  requireEvidence(timers.length === 1 && timers[0].clear);
  const at = lines.indexOf(timers[0]);
  return { logo: logos[0], at, when: timing(timers[0].value) };
}

function extract(game, titles, lines) {
  const { logo, at, when } = checkScreen(game, lines);
  const candidates = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === logo) continue;
    let joined = '';
    for (let j = i; j < Math.min(i + 3, lines.length); j++) {
      if (!lines[j].clear || lines[j] === logo) break;
      joined += (j > i ? ' ' : '') + lines[j].value;
      const key = joined.replace(/^event:\s*/, '').replace(/[!?]$/, '');
      if (titles.has(key)) candidates.push({ title: titles.get(key), next: j + 1 });
    }
  }
  requireEvidence(candidates.length === 1 && candidates[0].next === at);
  const { title } = candidates[0];
  const identity = [game.id, title.normalize('NFKC').toLowerCase()];
  const id = 'screen-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0,24);
  return [{ id, title, detail: '', ...when, url: '' }];
}

async function scan(game, imageBuffer, { spawnImpl = spawn, timeoutMs = deadlineMs }, publicOnly) {
  const target = targets.find(g => g.id === game?.id && g.name === game.name && g.pkg === game.pkg);
  requireEvidence(target && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= deadlineMs);
  validateImage(imageBuffer, publicOnly);
  const result = await recognize(imageBuffer, spawnImpl, timeoutMs);
  return { target, lines: readLines(result) };
}

/** Only trusted code supplies the same game's current store rows. No provider or API key is used. */
export async function readOfflineScreen(game, imageBuffer, options = {}) {
  try {
    const titles = storeTitles(options.storeEvents);
    const { target, lines } = await scan(game, imageBuffer, options, false);
    return extract(target, titles, lines);
  } catch {
    throw Object.assign(Error('OCR_UNCERTAIN'), { code: 'OCR_UNCERTAIN' });
  }
}

// Provider-bound screenshots have stricter rules than local title matching.
// Only known English event words are allowed, even with an explicit heading.
// An unexpected username, price, prompt or unrelated control blocks the frame.
const publicWords = new Set((
  'a the of for and in on to new year spring summer autumn fall winter holiday festive seasonal daily weekly ' +
  'special grand happy merry magic magical golden lucky snowy frosty icy christmas halloween easter yuletide ' +
  'valentine birthday anniversary holiday cheer snow snowflake flower blossom stars treasure island garden ' +
  'beach sea seaside ocean sunset harvest food cooking kitchen cake candy cookie sweet music dance night ' +
  'team solo friends story mystery secret hidden royal castle puzzle merge card cards sticker album collection ' +
  'rewards prize prizes bonus fun time limited festival carnival celebration party parade hunt quest race ' +
  'challenge adventure journey tournament competition contest championship league rush rally bash marathon ' +
  'season sprint tour trail expedition escape clash frenzy fair wonderland'
).split(' '));

function publicLayout(target, lines) {
  const { logo, at, when } = checkScreen(target, lines);
  requireEvidence(lines.every(l => l.clear) && lines[0] === logo && at === lines.length - 1);
  let title;
  if (lines.length === 4 && /^(?:limited[ -]time )?events?$/.test(lines[1].value)) {
    title = lines[2].value;
  } else if (lines.length === 3) {
    title = /^event: (.+)$/.exec(lines[1].value)?.[1] ?? /^(.+) event$/.exec(lines[1].value)?.[1];
  }
  requireEvidence(title && title.length <= 80 && /^[a-z]+(?: [a-z]+){1,7}!?$/.test(title));
  const words = title.replace(/!$/, '').split(' ');
  requireEvidence(words.every(w => publicWords.has(w)) && words.some(w => w.length >= 4) &&
    words.join('').length >= 8);
  return { title, ...when };
}

/** A local preflight only. The caller owns consent, destination, budget and the exact buffer sent. */
export async function publicScreenEvidence(game, imageBuffer, options = {}) {
  try {
    const { target, lines } = await scan(game, imageBuffer, options, true);
    return publicLayout(target, lines);
  } catch {
    throw Object.assign(Error('OCR_UNCERTAIN'), { code: 'OCR_UNCERTAIN' });
  }
}
