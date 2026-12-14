import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { inspectKitchen, kitchenPrompt } from '../kitchen.mjs';
import { signature, verify } from '../ops/guided.mjs';

function chunk(type, payload) {
  const bytes = Buffer.alloc(payload.length + 12);
  bytes.writeUInt32BE(payload.length);
  bytes.write(type, 4);
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// Synthetic color blocks only. OCR is injected, with no Tesseract or device access.
function fixture(omit = '', channels = 3) {
  const header = Buffer.alloc(13), stride = 720 * channels + 1;
  header.writeUInt32BE(720);
  header.writeUInt32BE(1280, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  const pixels = Buffer.alloc(stride * 1280);
  function rect(name, x, y, w, h, rgb) {
    if (name === omit) return;
    const color = Buffer.from([...rgb, 255].slice(0, channels));
    for (let row = y; row < y + h; row++) {
      const start = stride * row + x * channels + 1;
      pixels.fill(color, start, start + w * channels);
    }
  }
  rect('bubble', 300, 830, 325, 130, [250, 240, 230]);
  rect('icon', 560, 1080, 80, 60, [30, 200, 40]);
  rect('portrait', 100, 840, 30, 40, [30, 170, 180]);
  if (omit === 'dark') rect('bright', 50, 170, 450, 300, [255, 255, 255]);
  if (omit === 'filter') pixels[0] = 5;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

const png = fixture();
test('matching the reviewed scene and both target regions does not bypass a stop signal',()=>{
  const profile={gesture:'continue',reference:signature(png,'continue')};
  assert.equal(verify(png,profile,()=>['continue']),true);
  assert.equal(verify(png,profile,()=>['hold']),false);
  assert.equal(verify(fixture('dark'),profile,()=>['continue']),false);
  assert.throws(()=>verify(png,{...profile,reference:'x'}));
});
const dialog = 'You must be my new partner!\nCome with me to the kitchen.';
const read = (input) => input[0] === 0x89 ? 'Tap to continue' : dialog;

test('requires both full-frame reads and exact cropped dialog, then clears the crop', () => {
  for (const frame of [png, fixture('', 4)]) {
    const modes = [];
    let crop;
    const result = kitchenPrompt(frame, (input, mode) => {
      modes.push(mode);
      if (input !== frame) crop = input;
      return read(input);
    });
    assert.equal(result, 'kitchen-intro');
    assert.deepEqual(modes, ['11', '6', '6']);
    assert.ok(crop.length > 700 * 152 && crop.every(b => b === 0));
  }
});

test('a risk in either full-frame read or a loading screen blocks matching artwork', () => {
  for (const [left, right] of [['Purchase', 'Tap'], ['Tap', '支付'], ['Login', 'Tap'],
    ['Tap', 'account suspended'], ['Tap', 'Loading...'], ['loading', 'Loading...']]) {
    const reads = [left, right, dialog];
    assert.equal(kitchenPrompt(png, () => reads.shift()), 'hold');
  }
});

test('a visually matching dialog cannot override even a single uncertain symbol', () => {
  for (const symbol of ['@', '$', '€', '¥']) {
    const readings = ['tap', symbol, dialog];
    assert.deepEqual(inspectKitchen(png, () => readings.shift()), {
      scene:'kitchen-intro', checks:['clear','symbol'], result:'hold',
    });
  }
});

test('layout and both independent anchors must match even with perfect OCR', () => {
  for (const omit of ['bubble', 'dark']) assert.equal(kitchenPrompt(fixture(omit), read), 'layout');
  for (const omit of ['icon', 'portrait']) assert.equal(kitchenPrompt(fixture(omit), read), 'anchors');
});

test('a partial, altered or extended dialog is insufficient', () => {
  for (const text of ['', 'Come with me to the kitchen.', dialog + ' Continue', dialog.replace('new', 'old')]) {
    assert.equal(kitchenPrompt(png, input => input === png ? dialog : text), 'dialog');
  }
});

test('bad input, invalid filter and failed OCR return no prompt and leak no diagnostics', () => {
  for (const image of [null, Buffer.alloc(0), png.subarray(0, 48), fixture('filter')]) {
    assert.equal(kitchenPrompt(image, read), 'unavailable');
  }
  let crop;
  assert.equal(kitchenPrompt(png, input => {
    if (input === png) return 'Tap';
    crop = input;
    throw Error('private');
  }), 'unavailable');
  assert.ok(crop.every(b => b === 0));
});
