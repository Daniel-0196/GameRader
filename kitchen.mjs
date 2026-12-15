// Local positive recognition for a single, previously reviewed free navigation prompt.
// Never accept client-provided templates, coordinates or OCR text as a command.
import { inflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { classifyPrompts } from './prompts.mjs';

const w = 720, h = 1280;
function paeth(a, b, c) {
  const x = Math.abs(b - c), y = Math.abs(a - c), z = Math.abs(a + b - 2*c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}

// The private phone transport has already verified the PNG signature, chunks and CRC.
export function decode(png,{opaque=false}={}) {
  if (png.readUInt32BE(16) !== w || png.readUInt32BE(20) !== h ||
      png[24] !== 8 || ![2,6].includes(png[25]) || png[28] !== 0) throw Error();
  const parts = [], channels = png[25] === 6 ? 4 : 3, stride = w * channels + 1;
  for (let at = 8; at + 12 <= png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('ascii', at+4, at+8) === 'IDAT') parts.push(png.subarray(at+8,at+8+length));
    at += length + 12;
  }
  const data = inflateSync(Buffer.concat(parts), { maxOutputLength: stride*h });
  if (data.length !== stride*h) throw Error();
  for (let i = 0; i < data.length; i += stride) {
    const f = data[i];
    if (f > 4) throw Error();
    for (let j = i+1; j < i+stride; j++) {
      const a = j > i+channels ? data[j-channels] : 0;
      const b = i ? data[j-stride] : 0;
      const c = i && j > i+channels ? data[j-channels-stride] : 0;
      data[j] += f === 1 ? a : f === 2 ? b : f === 3 ? (a+b)>>1 : f === 4 ? paeth(a,b,c) : 0;
    }
  }
  if(opaque && channels===4) {
    for(let y=0;y<h;y++)for(let x=0;x<w;x++) {
      if(data[y*stride+4+x*channels]!==255) {
        data.fill(0);
        throw Error('Transparent screen');
      }
    }
  }
  return { clear: () => data.fill(0), rgb(x,y) {
    const i = y*stride+1+x*channels;
    return [data[i],data[i+1],data[i+2]];
  }};
}

function count(frame,x1,y1,x2,y2,match) {
  let n = 0;
  for (let y=y1;y<y2;y++) for (let x=x1;x<x2;x++) if (match(...frame.rgb(x,y))) n++;
  return n;
}

function read(input, mode) {
  return execFileSync('/usr/bin/tesseract', ['stdin','stdout','-l','eng','--psm',mode],
    {input,timeout:5000,maxBuffer:32768,encoding:'utf8',stdio:['pipe','pipe','ignore'],
      cwd:'/',env:{LANG:'C.UTF-8',OMP_THREAD_LIMIT:'1'}});
}

function matchScene(frame, ocr) {
  let patch;
  try {
    const cream = (r,g,b) => r > 220 && g > 210 && b > 185;
    const green = (r,g,b) => g > 122 && g > r+30 && g > b+65;
    const dark = (r,g,b) => Math.max(r,g,b) < 150;
    // A light tutorial bubble with two lines, a dark scene, the lit green
    // kitchen icon at lower right and the character's teal portrait border.
    if (count(frame,302,831,620,854,cream)<6800 ||
        count(frame,302,932,621,955,cream)<6800 ||
        count(frame,38,147,683,703,dark)<325000) return 'layout';
    if (count(frame,544,1056,699,1202,green)<2300 ||
        count(frame,90,818,251,973,(r,g,b)=>g>120&&b>110&&r+48<g&&r+42<b)<380) return 'anchors';
    const width=350, height=76;
    patch = Buffer.alloc(width*height*4);
    for (let y=0;y<height*2;y++) for (let x=0;x<width*2;x++) {
      const [r,g,b] = frame.rgb(287+(x>>1),853+(y>>1));
      patch[y*width*2+x] = r+g+b > 535 ? 255 : 0;
    }
    const block = Buffer.concat([Buffer.from('P5\n700 152\n255\n'),patch]);
    let phrase;
    try { phrase = ocr(block,'6').trim().toLowerCase().replace(/\s+/g,' '); }
    finally { block.fill(0); }
    if (!/^you must be my new partner[!.]? come with me to the kitchen[!.]?$/.test(phrase)) return 'dialog';
    return 'kitchen-intro';
  } finally { patch?.fill(0); }
}

// Keep the stop signal separate from geometry for offline calibration.
export function inspectKitchen(image, ocr = read) {
  let frame;
  try {
    frame = decode(image);
    const text = ['11','6'].map(mode => ocr(image, mode));
    const checks = text.map(t => {
      const risk = classifyPrompts([t,t]);
      if (risk.includes('loading')) return 'loading';
      if (!risk.includes('hold')) return 'clear';
      if (typeof t !== 'string') return 'unreadable';
      const rest = t.normalize('NFKC').replace(/[@$€£¥]/g, ' ');
      return classifyPrompts([rest,rest]).includes('hold') ? 'restricted' : 'symbol';
    });
    const scene = matchScene(frame, ocr);
    return { scene, checks, result: checks.every(s => s === 'clear') ? scene : 'hold' };
  } catch { return { scene:'unavailable', checks:[], result:'unavailable' }; }
  finally { frame?.clear(); }
}

export function kitchenPrompt(image, ocr = read) {
  return inspectKitchen(image, ocr).result;
}
