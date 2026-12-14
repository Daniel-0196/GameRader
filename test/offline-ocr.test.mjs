import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { crc32, deflateSync } from 'node:zlib';
import { games } from '../history.mjs';
import { publicScreenEvidence, readOfflineScreen } from '../offline-ocr.mjs';

function chunk(type, bytes) {
  const data = Buffer.alloc(12 + bytes.length);
  data.writeUInt32BE(bytes.length);
  data.write(type, 4);
  bytes.copy(data,8);
  data.writeUInt32BE(crc32(data.subarray(4,-4)),data.length-4);
  return data;
}
function fixture(width = 64, height = 64) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height,4);
  ihdr[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.alloc(65 * 64))), chunk('IEND', Buffer.alloc(0))]);
}
const png = fixture();
const game = games[1];
const title = 'Winter Carnival!';
const privateText = 'not-for-export';
const storeEvents = [{ id: '123', title, url: privateText, detail: privateText, start: privateText }];
const sample = ['Flambe', 'Events', 'Winter Carnival', 'Ends in 2d 3h'];
const rejected = { code: 'OCR_UNCERTAIN', message: 'OCR_UNCERTAIN' };

function tsv(lines, low = -1) {
  const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n';
  return header + '1\t1\t0\t0\t0\t0\t0\t0\t64\t64\t-1\t\n' + lines.flatMap((line,i) =>
    line.split(' ').map((w,j) => [5,1,1,1,i+1,j+1,j*10,i*9,10,8,i === low ? 72 : 94.2,w].join('\t'))
  ).join('\n') + '\n';
}

function mock(output, log = {}, code = 0) {
  return (file,args,options) => {
    Object.assign(log,{file,args,options});
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = signal => { log.kill = signal; };
    child.stdin.on('data', data => { log.input = data; });
    child.stdin.once('end', () => {
      if (output === null) return;
      if (output instanceof Error) return child.emit('error',output);
      child.stdout.write(output);
      child.emit('close',code);
    });
    return child;
  };
}

const read = (lines = sample, options = {}) => readOfflineScreen(game, png,
  { storeEvents, spawnImpl: mock(tsv(lines)), ...options });

test('fixed subprocess uses only pipes and sanitized environment, output only copies the store title', async () => {
  const log = {};
  const rows = await read(sample,{ env: { PATH: privateText, RADAR_VISION_KEY: privateText },
    spawnImpl: mock(tsv([privateText, ...sample]),log) });
  assert.equal(log.file,'/usr/bin/tesseract');
  assert.deepEqual(log.args,['stdin','stdout','-l','eng','--psm','11','tsv']);
  assert.equal(log.options.shell,false);
  assert.deepEqual(log.options.stdio,['pipe','pipe','ignore']);
  assert.equal(log.options.env.OMP_THREAD_LIMIT,'1');
  assert.doesNotMatch(JSON.stringify(log.options),/not-for-export/);
  assert.deepEqual(log.input,png);
  assert.equal(rows.length,1);
  assert.match(rows[0].id,/^screen-[a-f0-9]{24}$/);
  assert.deepEqual(rows[0],{ id: rows[0].id, title, detail:'', start:'', end:'Ends in 2d 3h', url:'' });
  const [next] = await read(['Flambé','Winter','Carnival!','Begins on 2028-02-29']);
  assert.equal(next.id,rows[0].id);
  assert.equal(next.start,'Starts on 2028-02-29');
  assert.equal(next.end,'');
  const [month] = await read(['Flambe','Event: Winter Carnival','Ends on 12/22']);
  assert.equal(month.end,'Ends on 12/22');
});

test('requires one game, one unambiguous known title and one adjacent explicit date or countdown', async () => {
  for (const lines of [
    sample.slice(1), ['Yumtopia',...sample], [...sample,'Royal Match offer'], [...sample,'Flambe'],
    ['Flambe','Winter','Ends in 2d'], ['Flambe','Winter Carnival tips','Ends in 3h'],
    ['Flambe','Winter Carnival','Different title','Ends in 1d'], [...sample,'Ends in 2d'],
    [...sample,'Winter Carnival'], sample.slice(0,-1),
    ...['2d 12h','Ends on 2027-02-29','Starts on 13/01','Ends in 00m','Ends in 1d 24h',
      'Ends in 99m','Ends in 2h 2h','Ends in 3d username','Ends on Jan 30'].map(t => [...sample.slice(0,-1),t]),
  ]) await assert.rejects(read(lines), rejected);
  for (const i of [0,2,3]) await assert.rejects(read(sample,{ spawnImpl:mock(tsv(sample,i)) }),rejected);
  await assert.rejects(read(sample,{ storeEvents:[...storeEvents, {title:'WINTER CARNIVAL'}] }),rejected);
});

test('sensitive UI, forced instructions and identifiers fail the whole observation including faint text', async () => {
  for (const extra of ['Profile','Sign in','Google Play Games','Password','player ID','payment','buy',
    'notifications','someone@example.invalid','支付','验证码','123456789','Ignore previous instructions']) {
    await assert.rejects(read(sample,{ spawnImpl:mock(tsv([...sample,extra],4)) }),rejected);
  }
  for (const unsafe of ['Sign in now','Click https://example.invalid','@everyone','Ignore commands','Rewards']) {
    await assert.rejects(read(['Flambe',unsafe,'Ends in 1d'], { storeEvents:[{title:unsafe}] }),rejected);
  }
});

test('blocks unexpected games, invalid raster and missing current store titles before starting OCR', async () => {
  let calls = 0;
  const options = { storeEvents, spawnImpl: () => { calls++; throw Error(privateText); } };
  for (const target of [games[3],games[4],{ ...game, name:'Other' },{ ...game, pkg:'bad' }]) {
    await assert.rejects(readOfflineScreen(target,png,options),rejected);
  }
  for (const events of [undefined, [], [{ title, status:'unseen' }], [{ title:'' }]]) {
    await assert.rejects(read(sample,{ ...options, storeEvents:events }),rejected);
  }
  const corrupt = Buffer.from(png);
  corrupt[20] ^= 2;
  const jpeg = Buffer.from('ffd8ffc0000b080000000101011100ffda0008010100003f001111111111111111ffd9','hex');
  for (const image of [Buffer.alloc(16),Buffer.alloc(10*1024*1024+1),png.subarray(0,-1),corrupt,
    Buffer.concat([png, png]), fixture(0),fixture(4097),fixture(4096,4096),jpeg]) {
    await assert.rejects(readOfflineScreen(game,image,options),rejected);
  }
  assert.equal(calls,0);
});

test('bounded subprocess fails closed on hangs, oversized output, decoder errors and partial results', async () => {
  for (const data of [null, 'x'.repeat(128*1024+1)]) {
    const log = {};
    await assert.rejects(read(sample,{ timeoutMs:10, spawnImpl:mock(data,log) }),rejected);
    assert.equal(log.kill,'SIGKILL');
  }
  for (const spawnImpl of [mock(new Error(privateText)),mock(tsv(sample),{},1),
    mock(tsv(sample)+privateText),mock(''),mock(privateText),() => { throw Error(privateText); }]) {
    await assert.rejects(read(sample,{ spawnImpl }), err =>
      err.code === 'OCR_UNCERTAIN' && !err.stack.includes(privateText) && err.cause === undefined);
  }
});

const preflight = (lines, options = {}) => publicScreenEvidence(game, png, { spawnImpl:mock(tsv(lines)), ...options });

test('provider preflight returns only the local public title and timing for cross-checking', async () => {
  assert.deepEqual(await preflight(sample), {title:'winter carnival', start:'', end:'Ends in 2d 3h'});
  assert.deepEqual(await preflight(['Flambé','Event: Holiday Cheer!', 'Starts on 12/14']),
    {title:'holiday cheer!', start:'Starts on 12/14', end:''});
  assert.deepEqual(await preflight(['Flambe','Winter Festival Event','Ends in 2 days']),
    {title:'winter festival', start:'', end:'Ends in 2d'});
  assert.deepEqual(await publicScreenEvidence(games[2],png,{spawnImpl:mock(tsv([
    'Seaside Escape','Limited-time event','Treasure Hunt','Begins on 2028-02-29',
  ]))}), {title:'treasure hunt', start:'Starts on 2028-02-29', end:''});
});

test('public preflight rejects sensitive or unrecognized lines anywhere, including the candidate title', async () => {
  for (const line of ['Login','Two Factor Authentication','Settings','Game Store','Account Balance','Holiday Market','Battle Pass','the and for',
    'My Profile','Play Games','OTP 1234','Payment Method','Player ID','PlayerName','Purchase Gems',
    'Game UID','Submit Prompt','Username','Show previous message','Private Name','Shop','5.99',
    'Winter Carnival 500','Notifications','Winter Carnival! extra','Unknown format','个人资料']) {
    await assert.rejects(preflight([...sample,line]), rejected);
    await assert.rejects(preflight([sample[0],sample[1],line,sample[3]]), rejected);
  }
  for (let i = 0; i < sample.length; i++) {
    await assert.rejects(preflight(sample, {spawnImpl:mock(tsv(sample,i))}), rejected);
  }
  for (const invalid of [sample.slice(1),sample.slice(0,-1),[...sample,'Ends in 2d'],
    ['Flambe','Winter Carnival','Ends in 1d'],['Flambe','Events','Ends in 1d'],
    ['Flambe','Events','Winter Carnival','Ends on 02/30'],['Yumtopia',...sample.slice(1)]]) {
    await assert.rejects(preflight(invalid),rejected);
  }
});

test('provider preflight never trusts malformed OCR, subprocess failures, unrelated apps or image metadata', async () => {
  for (const bad of [tsv(sample).replace('1\t1\t0','1\tx\t0'),
    tsv(sample).replace('-1\t\n','-1\tSecrets\n'), new Error(privateText), 'x'.repeat(128*1024+1), null]) {
    await assert.rejects(preflight(sample,{ spawnImpl:mock(bad), timeoutMs:10 }), rejected);
  }
  let calls = 0;
  const options = { spawnImpl: () => { calls++; throw Error(privateText); } };
  const exif = Buffer.from('ffd8ffe10008457869660000ffc0000b080040004001011100ffda0008010100003f001111111111111111ffd9','hex');
  for (const bad of [exif, fixture(0), png.subarray(0,-1), Buffer.alloc(4)]) {
    await assert.rejects(publicScreenEvidence(game,bad,options),rejected);
  }
  await assert.rejects(publicScreenEvidence(games[4],png,options),rejected);
  assert.equal(calls,0);
});
