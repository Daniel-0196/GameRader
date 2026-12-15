import { execFile as exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { games } from './history.mjs';
import {accepts,readbackGap} from './ops/pulse-lock.mjs';
import {decode} from './kitchen.mjs';
import {matchTitle} from './ops/title-screen.mjs';
import { phoneGames, selectedGames } from './phone-catalog.mjs';
import { setTimeout as wait } from 'node:timers/promises';

const execute = promisify(exec);
const address = '10.97.42.2';
const serial = address + ':5555';
const maxImage = 10 * 1024 * 1024;
const originals = new Map(games.filter(g => ['flambe', 'yumtopia', 'seaside'].includes(g.id))
  .map(g => [g.id, g.pkg]));
// Inventory membership alone never grants foreground access.
const play='com.android.vending';
const transparentStore='com.google.android.finsky.transparentmainactivity.TransparentMainActivityPrivate';
const detailsHandler='com.google.android.finsky.activities.MarketDeepLinkHandlerActivity';
const sensitive = /login|signin|sign_in|auth|credential|register|consent|permission|account|password|verification|passkey|billing|payment|checkout|purchase|wallet|webview/i;
const launcher = '-a android.intent.action.MAIN -c android.intent.category.LAUNCHER';
const existingActivity = new Set([
  'Warning: Activity not started, its current task has been brought to the front',
  'Warning: Activity not started, intent has been delivered to currently running top-most instance.',
]);

function ensure(value) {
  if (!value) throw Error();
}

// Only these selected lines leave Android. Never transmit full window or power dumps.
const power = "dumpsys power | grep -E '^[[:space:]]*(mWakefulness|(mLast|last)UserActivityTime(NoChangeLights)?)='";
const lock = "dumpsys window policy | grep -E '^[[:space:]]*(showing|inputRestricted)='";
const focus = "dumpsys window | grep '^[[:space:]]*mCurrentFocus='";
// Fixed read-only observations share one round trip. No caller data in
// this command. Device identity stays in a separate, earlier transaction.
const studyWindow=[lock,power,focus].map(s=>s+' || exit 1').join('\n');

// Pass the non-empty package filter on every call. The Android filter is a
// substring, so require one exact match or reject the whole per-app result.
// -u includes retained data, -e excludes disabled installs. Only two clean
// empty lists can indicate absence. Never treat a failed query as missing.
function inventoryQuery(batch) {
  const inspect = String.raw`inspect_app() {
  echo "@$1"
  [ -n "$1" ] || exit 1
  known=$(cmd package list packages -u --user 0 "$1" 2>&1) || return 0
  if [ -z "$known" ]; then
    current=$(cmd package list packages --user 0 "$1" 2>&1) || return 0
    [ -z "$current" ] || return 0
    echo missing
  else
    [ "$known" = "package:$1" ] || return 0
    enabled=$(cmd package list packages -e --user 0 "$1" 2>&1) || return 0
    [ "$enabled" = "$known" ] || return 0
  fi
  dumpsys package "$1" | sed -nE '
/^  Package \['"$2"'\]/,/^  Package \[|^[^[:space:]]/ {
  s/^  Package \['"$2"'\].*/found/p
  s/^[[:space:]]+versionName=([0-9.]{1,48})$/version=\1/p
  s/^[[:space:]]+installerPackageName=com[.]android[.]vending$/play/p
  s/^[[:space:]]+installerPackageName=[A-Za-z0-9_]+([.][A-Za-z0-9_]+)+$/other/p
  s/^[[:space:]]+User 0:.* installed=(true|false)([[:space:]].*)?$/installed=\1/p
}'
}`;
  const commands = batch.map(({pkg}) =>
    "inspect_app " + pkg + " '" + pkg.replaceAll('.', '[.]') + "' || exit 1");
  return [inspect,...commands].join('\n');
}

function installation({id:game,pkg}, block) {
  const [header,...lines] = block.trim().split(/\r?\n/);
  const unknown = {game,playInstalled:null,version:null};
  ensure(header===pkg);
  if (lines.length===1 && lines[0]==='missing') return {game,playInstalled:false,version:null};
  if (lines.length!==4 || lines[0]!=='found' || !lines.includes('installed=true')) return unknown;
  const version=lines.find(s=>s.startsWith('version='))?.slice(8);
  if (!version || version.length>48 || !/^\d+(?:\.\d+)*$/.test(version) ||
      !(lines.includes('play') || lines.includes('other'))) return unknown;
  return {game,playInstalled:lines.includes('play'),version};
}

function availableMiB(output) {
  const match=/^(\d+)[ \t]+(\d+)$/.exec(output);
  ensure(match);
  const [available,unit]=match.slice(1).map(Number);
  ensure(unit>=512 && unit<=1048576 && (unit & (unit-1))===0 &&
    Number.isSafeInteger(available*unit));
  return Math.floor(available*unit/1048576);
}

function checkPower(text) {
  const fields = new Set();
  let prefix;
  for (const line of text.split('\n')) {
    const [, key, value] = /^(\w+)=(.+)$/.exec(line.trim()) || [];
    ensure(key && !fields.has(key));
    fields.add(key);
    if (key === 'mWakefulness') {
      ensure(value === 'Awake');
    } else {
      // Android 12 reports these ages per power group. Require one full pair
      // from a single format. Mixed spellings or multiple groups are ambiguous.
      const match = /^(mLast|last)UserActivityTime(NoChangeLights)?$/.exec(key);
      ensure(match && (!prefix || prefix === match[1]));
      prefix = match[1];
      const age = /^\d+ \((\d{1,15}) ms ago\)$/.exec(value);
      ensure(age && Number(age[1]) >= 60_000);
    }
  }
  ensure(fields.size === 3);
}

function checkPng(image) {
  ensure(Buffer.isBuffer(image) && image.length <= maxImage &&
    image.subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
  let pixels = false;
  for (let at = 8, n = 0; at + 12 <= image.length && n++ < 4096;) {
    const len = image.readUInt32BE(at);
    const end = at + 8 + len;
    ensure(end + 4 <= image.length && crc32(image.subarray(at + 4, end)) === image.readUInt32BE(end));
    const type = image.toString('latin1', at + 4, at + 8);
    if (at === 8) {
      ensure(type === 'IHDR' && len === 13 && image[24] === 8 && [2, 6].includes(image[25]) &&
        image[26] === 0 && image[27] === 0 && image[28] === 0);
      const w = image.readUInt32BE(16), h = image.readUInt32BE(20);
      ensure(w > 0 && h > 0 && w <= 4096 && h <= 4096 && w * h <= 8_000_000);
    } else if (type === 'IEND') {
      ensure(len === 0 && pixels && end + 4 === image.length);
      return image;
    } else if (type === 'IDAT') {
      pixels ||= len > 0;
    } else {
      ensure(!pixels && ['bKGD','sRGB','gAMA','cHRM','sBIT','pHYs'].includes(type));
    }
    at = end + 4;
  }
  throw Error();
}

/**
 * Requires a dedicated local ADB daemon already paired with the server's
 * private key. checkIdle reconnects only the pinned peer before a scheduled
 * run. No network setup, device selection, taps or key management.
 * Android cannot prove that the human Wuying client is disconnected. Use this
 * only in a manually reserved exclusive window and pause before taking over.
 * execFile is the promisified form of node:child_process.execFile for offline tests.
 */
export function privatePhone(options={}) { return makePhone(options); }
// The operator-authorized observer is separate from the older three-game
// adapter. It accepts no arbitrary target, URL, command or tap coordinates.
export function selectedPhone(options) {
  ensure(typeof options.active==='function' && typeof options.reviewPage==='function');
  return makePhone(options,true);
}
function makePhone({ env = process.env, execFile = execute, active = () => {}, reviewPage, sleep=wait,
    remaining = () => Infinity },selected=false) {
  const packages = selected ? new Map(selectedGames.map(g=>[g.id,g.pkg])) : originals;
  const inventoryApps = selected ? selectedGames : phoneGames;
  const safeBeforeLaunch = new Set([...originals.values(),...packages.values(), 'com.android.launcher3','com.android.launcher']);
  if (selected) safeBeforeLaunch.add(play);
  const digest = env.RADAR_DEVICE_SHA256;
  function allowed() {
    ensure(active() !== false);
    ensure(env.RADAR_PRIVATE_WINDOW === 'unattended' && typeof digest === 'string' &&
      /^[a-f0-9]{64}$/.test(digest) && digest === env.RADAR_DEVICE_SHA256);
  }
  async function run(file, args, maxBuffer, timeout, isLaunch = false) {
    allowed();
    timeout=Math.min(timeout,Math.floor(remaining()));
    ensure(Number.isSafeInteger(timeout) && timeout>0);
    if (isLaunch && selected) ensure(remaining()>75000);
    const { stdout, stderr } = await execFile(file, args, {
      encoding: 'buffer', timeout, maxBuffer, killSignal: 'SIGKILL', shell: false, cwd: '/',
      env: { LANG: 'C', PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
    });
    allowed();
    // Android 12 am start emits these exact notices on stderr for an existing
    // task. Still require the component receipt and foreground around capture.
    if (stderr?.length) ensure(isLaunch && existingActivity.has(stderr.toString('utf8').trim()));
    ensure(Buffer.isBuffer(stdout) && stdout.length <= maxBuffer);
    return stdout;
  }
  async function checkRoute() {
    const route = await run('/usr/sbin/ip', ['route', 'get', address], 1024, 2000);
    ensure(/^10\.97\.42\.2 dev grphone src 10\.97\.42\.1(?: uid \d+)?(?:\s+cache)?$/.test(
      route.toString('utf8').trim()));
  }
  async function adb(args, image = false) {
    await checkRoute();
    const output = await run('/usr/bin/adb', ['-s', serial, ...args], image ? maxImage : 4096, image ? 12_000 : 5000);
    return image ? output : output.toString('utf8').trim();
  }
  async function identity() {
    const id = await adb(['shell', 'settings', 'get', 'secure', 'android_id']);
    ensure(/^[a-f0-9]{16}$/i.test(id) && !/^0+$/.test(id) &&
      createHash('sha256').update(id).digest('hex') === digest);
  }
  function unlocked(state) {
    ensure(state.split('\n').map(l => l.trim()).sort().join('\n') === 'inputRestricted=false\nshowing=false');
  }
  async function idle() {
    await identity();
    unlocked(await adb(['shell', lock]));
    checkPower(await adb(['shell', power]));
  }
  async function studyGuard(pkg){
    await identity();
    const rows=(await adb(['shell',studyWindow])).split('\n').map(s=>s.trim());
    ensure(rows.length===6);
    unlocked(rows.slice(0,2).join('\n'));
    checkPower(rows.slice(2,5).join('\n'));
    const match=/^mCurrentFocus=Window\{[\da-fA-F]+ u0 ([\w.]+)\/([\w.$]+)\}$/.exec(rows[5]);
    ensure(match && match[1]===pkg && !sensitive.test(match[2]));
    return rows[5];
  }
  async function focusClass() {
    await idle();
    const line = await adb(['shell', focus]);
    const result = /^mCurrentFocus=Window\{[\da-fA-F]+ u0 ([\w.]+)\/([\w.$]+)\}$/.exec(line);
    if (!result) return 'focus-invalid';
    if (sensitive.test(result[2])) return 'sensitive';
    if (result[1]===play && selected) {
      const name=expand(result[2]);
      if (/^(?:com\.google\.android\.finsky\.activities\.MainActivity|com\.android\.vending\.AssetBrowserActivity)$/.test(name)) return play;
      // In this build the link resolver forwards to a separate store activity.
      // "Transparent" contains "parent". Match only this exact component and
      // verify the two installed handlers before the usual XML checks.
      if (name===transparentStore) {
        if (resolved.has(name)) return play;
        try {
          if (await playComponent(launcher)!==play+'.AssetBrowserActivity') return 'store-window';
          for (const g of selectedGames) {
            if (await playComponent(detailsIntent(g.pkg))!==detailsHandler) return 'store-window';
          }
        } catch {return 'store-window';}
        resolved.add(name);
        return play;
      }
      // Accept a different build's activity only if Package Manager resolves
      // it as the explicit market details handler for every selected URI.
      if (!/^[a-zA-Z][\w.$]{0,180}$/.test(name) ||
          /dialog|overlay|onboard|review|setup|purchase|parent|challenge|redeem|payment|optin|wallet|verification|pinactivity/i.test(name))
        return 'store-window';
      if (!resolved.has(name)) {
        try {
          for (const app of selectedGames) {
            const cmd='cmd package resolve-activity --brief --components --user 0 -a android.intent.action.VIEW -d market://details?id='+app.pkg+' -p '+play;
            const line=await adb(['shell',cmd]);
            const match=/^com\.android\.vending\/([\w.$]+)$/.exec(line);
            if (!match) return 'store-window';
            if (expand(match[1])!==name) {
              // The resolver can name an activity-alias while the focused
              // window belongs to its target. Keep only the target class.
              const alias=await adb(['shell',cmd.replace(' --brief --components','')+
                " | sed -nE 's/^[[:space:]]*targetActivity=([A-Za-z0-9_.$]+)$/\\1/p'"]);
              if (!/^[\w.$]+$/.test(alias) || expand(alias)!==name) return 'store-window';
            }
          }
          resolved.add(name);
        } catch {return 'store-window';}
      }
    }
    return result[1];
  }
  const resolved=new Set();
  const expand=name=>name.startsWith('.')?play+name:name;
  const detailsIntent=pkg=>'-a android.intent.action.VIEW -d market://details?id='+pkg;
  async function playComponent(intent) {
    const out=await adb(['shell','cmd package resolve-activity --brief --user 0 '+intent+' -p '+play]);
    const m=out.trim().split('\n').at(-1)?.trim().match(/^com\.android\.vending\/([\w.$]+)$/);
    return m?expand(m[1]):null;
  }
  async function focused() {
    const result=await focusClass();
    ensure(!['focus-invalid','sensitive','store-window'].includes(result));
    return result;
  }
  function target(game) {
    const pkg = packages.get(game?.id);
    ensure(pkg && pkg === game.pkg && /^[a-z0-9_.]+$/.test(pkg));
    return pkg;
  }
  // Drop all child diagnostics, raw Android output, command lines and device IDs.
  async function guarded(operation) {
    try {
      return await operation();
    } catch {
      throw Error('私网云手机不可用、非空闲或画面未确认');
    }
  }
  async function connectIdle() {
    await checkRoute();
    const connected = await run('/usr/bin/adb', ['connect', serial], 1024, 6000);
    ensure(['connected to ' + serial, 'already connected to ' + serial].includes(connected.toString('utf8').trim()));
    await idle();
    return true;
  }
  async function page(game) {
    ensure(await focused()===play);
    return readLayout(game);
  }
  async function readLayout(game,explain=false) {
    await checkRoute();
    const bytes=await run('/usr/bin/adb',['-s',serial,'shell','-tt','uiautomator dump /dev/tty'],1024*1024,13000);
    try {
      const start=bytes.indexOf('<?xml'), end=bytes.lastIndexOf('</hierarchy>');
      if (start!==0 || end<=0 || !/^(?:UI (?:hierarchy|hierchary) dumped to: \/dev\/tty)?$/.test(bytes.toString('utf8',end+12).trim()))
        return {status:'invalid-xml'};
      const result=reviewPage(game.id,bytes.subarray(start,end+12),explain);
      if (result?.status==='blocked' && ['account','subscription','payment','safety','overlay','disclosure','other'].includes(result.detail))
        return {status:'blocked-'+result.detail};
      return result;
    } finally { bytes.fill(0); }
  }
  const listing = selected ? {
    // Only for the independent Tasty measurement batch, never an input
    // check. Match the exact same foreground window both sides of the PNG.
    async captureStudy(game) {
      return guarded(async()=>{
        const pkg=target(game);
        ensure(game.id==='tasty' && remaining()>25000);
        const before=await studyGuard(pkg);
        const image=await adb(['exec-out','screencap','-p'],true);
        try {
          checkPng(image);
          ensure(image.readUInt32BE(16)===720 && image.readUInt32BE(20)===1280 && await studyGuard(pkg)===before);
          return image;
        } catch(error) { image.fill(0);throw error; }
      });
    },
    // Compare a third in-memory frame to the two acknowledged white
    // readings. Never log activity names, image digests or window data.
    async inspectBlankReturn(game,expected) {
      return guarded(async()=>{
        const pkg=target(game);
        ensure(game.id==='gossip' && remaining()>8500 && typeof expected==='string' && /^[a-f0-9]{64}$/.test(expected));
        const component=async()=>{
          await idle();
          const line=await adb(['shell',focus]);
          const match=/^mCurrentFocus=Window\{[\da-fA-F]+ u0 ([\w.]+)\/([\w.$]+)\}$/.exec(line);
          ensure(match && match[1]===pkg && !sensitive.test(match[2]));
          return match[2].startsWith('.')?pkg+match[2]:match[2];
        };
        const before=await component();
        const entry=await adb(['shell','cmd package resolve-activity --brief --user 0 '+launcher+' -p '+pkg]);
        const match=/^([\w.]+)\/([\w.$]+)$/.exec(entry.split('\n').at(-1));
        ensure(match && match[1]===pkg && !sensitive.test(match[2]) && await component()===before);
        const main=(match[2].startsWith('.')?pkg+match[2]:match[2])===before;
        const png=await adb(['exec-out','screencap','-p'],true);
        let f;
        try{
          checkPng(png);
          ensure(createHash('sha256').update(png).digest('hex')===expected && await component()===before);
          f=decode(png,{opaque:true});
          let min=255,max=0,dark=0,interior=0,contrast=0;
          for(let y=84;y<1196;y++)for(let x=0;x<720;x++) {
            const [r,g,b]=f.rgb(x,y);
            min=Math.min(min,r,g,b);max=Math.max(max,r,g,b);
            if(Math.min(r,g,b)<240) {
              dark++;
              if(x>=40 && x<680 && y>=145 && y<1135){
                interior++;
                if(Math.min(r,g,b)<165)contrast++;
              }
            }
          }
          if(min===255)return main?'launcher-blank':'secondary-blank';
          // A single antialiased edge or an off-white canvas is enough
          // to fail the pure-white test. Distinguish these from actual
          // contrast in the interior. No image statistics are returned.
          const tone=!dark?(max-min<=3?'plain':'faint'):!interior?'edges':
            !contrast?'muted':interior<=1500?'sparse':'content';
          return {owner:main?'launcher':'secondary',tone};
        } finally {f?.clear();png.fill(0);}
      });
    },
    // A short anonymous, in-memory motion sample solely for the Tasty tutorial.
    // The command has no client-selected duration, file, app or action arguments.
    async tutorialMotion(game) {
      return guarded(async()=>{
        const pkg=target(game);
        ensure(game.id==='tasty' && remaining()>18500 && await focused()===pkg);
        let ended=false, okay=true, stream;
        const pending=adb(['exec-out','screenrecord','--output-format=h264','--size','720x1280',
          '--time-limit','5','--bit-rate','2200000','-'],true).then(b=>{stream=b;},()=>{okay=false;})
          .finally(()=>{ended=true;});
        try {
          while (!ended && okay) {
            await sleep(480);
            if (!ended && await focused()!==pkg) okay=false;
          }
          await pending;
          ensure(okay && stream?.length>=16000 && stream.length<=4*1024*1024 &&
            (stream.readUInt32BE(0)===1 || stream.readUIntBE(0,3)===1) && await focused()===pkg);
          return stream;
        } catch (err) {
          await pending;
          stream?.fill(0);
          throw err;
        }
      });
    },
    async executeProposal(game,{decision,kind,box,first,second,animated=false,lock,ticket},reserve) {
      return guarded(async()=>{
        const pkg=target(game);
        ensure(['foodstars','gossip','tasty'].includes(game.id) && decision===kind &&
          ['terms','google-login','story','merge','play'].includes(kind) && typeof reserve==='function' &&
          typeof first==='string' && /^[a-f0-9]{64}$/.test(first) && first===second &&
          Array.isArray(box) && box.length===4 && box.every(Number.isSafeInteger) && remaining()>8000);
        const [x,y,w,h]=box;
        let gesture;
        const verifiedEntry=ticket!==undefined;
        if(verifiedEntry)ensure(ticket && !animated && lock===undefined &&
          (kind==='play' && game.id==='foodstars' || kind==='terms' && game.id==='gossip'));
        else ensure(kind!=='play');
        if(kind==='merge') {
          ensure([x,w].every(n=>n>=64 && n<=656) && [y,h].every(n=>n>=240 && n<=1170) &&
            (Math.abs(x-w)<=3 || Math.abs(y-h)<=3) && Math.hypot(x-w,y-h)>=72 && Math.hypot(x-w,y-h)<=420);
          gesture=['swipe',String(x),String(y),String(w),String(h),'410'];
        } else {
          ensure(x>=6 && x+w<=714 && y>=480 && y+h<=1220 && w>=80 && w<=620 && h>=12 && h<=184);
          if(kind==='play')ensure(w<=288 && h>=36 && h<=119 && Math.abs(x+w/2-360)<=100);
          else if(kind==='story')ensure(w>=90);
          else ensure(w>=145 && h>=48);
          gesture=['tap',String(x+Math.floor(w/2)),String(y+Math.floor(h/2))];
        }
        ensure(lock===undefined || animated===true);
        ensure(animated===false || (animated===true && game.id==='tasty' && kind==='merge' &&
          y===h && Math.abs(x-w)>=80 && Math.abs(x-w)<=99));
        // A moving hand can occlude either item. Require an exact PNG or a
        // validated tutorial lock. Check the foreground and idle state
        // around every read. Nothing has been reserved or sent in this loop.
        let start,matched=false;
        const expiry=performance.now()+18000;
        for(let i=0;i<(animated?12:1);i++) {
          if(i){
            const now=performance.now();
            await sleep(readbackGap(lock,[43,129,81,204][i%4],now,Math.min(expiry-now,remaining()-6500)));
          }
          const begin=performance.now();
          ensure(remaining()>6500 && performance.now()<expiry && await focused()===pkg);
          const image=await adb(['exec-out','screencap','-p'],true);
          start=performance.now();
          try {
            checkPng(image);
            ensure(image.readUInt32BE(16)===720 && image.readUInt32BE(20)===1280);
            matched=verifiedEntry?matchTitle(ticket,image,second,box,game.id):
              lock===undefined?createHash('sha256').update(image).digest('hex')===second:
              accepts(lock,image,second,box,{at:start,ms:start-begin});
          } finally {image.fill(0);}
          ensure(await focused()===pkg);
          if(matched)break;
        }
        ensure(matched && performance.now()<expiry);
        await checkRoute();
        ensure(performance.now()-start<1200);
        reserve();
        allowed();
        ensure(performance.now()-start<1200);
        const result=await run('/usr/bin/adb',['-s',serial,'shell','input',...gesture],256,5000);
        return result.length===0;
      });
    },
    // Look only at the foreground owner. No layout, image, or application
    // name is returned from system, login or unrecognised windows.
    async launchState(game) {
      const pkg=target(game);
      try {
        await idle();
        const line=await adb(['shell',focus]);
        const m=/^mCurrentFocus=Window\{[\da-fA-F]+ u0 ([\w.]+)\/([\w.$]+)\}$/.exec(line);
        if (!m) return 'focus-invalid';
        if (['com.google.android.gms','com.google.android.play.games'].includes(m[1])) {
          if (/games.*(?:signin|sign_in|profile|onboard|welcome)/i.test(m[2])) return 'games-profile';
          return 'google-service';
        }
        if (['com.android.permissioncontroller','com.google.android.permissioncontroller'].includes(m[1]))
          return 'permissions';
        if (sensitive.test(m[2])) return 'sensitive';
        if (m[1]===pkg) return 'target';
        if (m[1]===play) return 'store-window';
        if (['com.android.launcher3','com.android.launcher'].includes(m[1])) return 'launcher';
        return 'other-window';
      } catch {return 'idle-check';}
    },
    async explainListing(game) {
      target(game);
      ensure(await focused()===play);
      const result=await readLayout(game,true);
      ensure(await focused()===play);
      const {verdict,window,titles,publishers,installs,hasDetails,guards}=result;
      const levels=['payment','subscription','account','safety','overlay','disclosure','other'];
      ensure(['window','layout','title','developer','install','detail','blocked','button','obscured','ready',
        'bounds','size','metadata','identity','ambiguous'].includes(verdict)
        && Array.isArray(window) && window.length===4 && window.every(n=>Number.isInteger(n) && n>=0 && n<=1280)
        && [titles,publishers,installs].every(n=>Number.isInteger(n) && n>=0 && n<=3000)
        && typeof hasDetails==='boolean' && Array.isArray(guards) && guards.every(g=>levels.includes(g)));
      const out={verdict,window,titles,publishers,installs,hasDetails,guards};
      const reasons=['incompatible','region','device','offline','unavailable','age','install-label',
        'storage','more-info','wait','play-games','open'];
      if (Array.isArray(result.reasons) && result.reasons.length<=reasons.length &&
          result.reasons.every(reason=>reasons.includes(reason))) out.reasons=result.reasons;
      if (result.protect===true) out.protect=true;
      if (['installing','waiting','downloading','retry','open'].includes(result.transfer))
        out.transfer=result.transfer;
      if (result.labels) {
        const {labels,groups,owners,flags}=result;
        const types=['downloads','reviews','disclosure','open','play','close','dismiss','update','sponsored',
          'enable','skip','continue','uninstall','cancel','ok','try again','not now','ad-section','other'];
        const sized=(a,k)=>Array.isArray(a) && a.length===k && a.every(n=>Number.isSafeInteger(n) && n>=0 && n<=1280);
        ensure(Array.isArray(labels) && labels.length===2 && labels.every(a=>sized(a,3)) &&
          Array.isArray(groups) && groups.length===installs && groups.length<=3 && groups.every(a=>sized(a,9)) &&
          Number.isInteger(owners) && owners>=0 && owners<=installs && Array.isArray(flags) && flags.every(t=>types.includes(t)));
        Object.assign(out,{labels,groups,owners,flags});
      }
      return out;
    },
    // Diagnostic APK component metadata only. Never return a window title,
    // activity arguments, deep link, or any other app's identity.
    async storeInfo(game) {
      const pkg=target(game);
      await idle();
      const m=/^mCurrentFocus=Window\{[\da-fA-F]+ u0 com\.android\.vending\/([\w.$]+)\}$/.exec(await adb(['shell',focus]));
      if (!m || sensitive.test(m[1])) return null;
      const name=expand(m[1]);
      const publicClass=s=>/^(?:com\.android\.vending|com\.google\.android\.(?:finsky|play))\.(?:[A-Za-z_][\w$]*\.){0,12}[a-zA-Z_][\w$]*$/.test(s) &&
        s.length<=144 && !/\d{3}/.test(s) && !sensitive.test(s) ? s : null;
      const info={activity:publicClass(name),link:null,launcher:null,screen:'unavailable'};
      for (const [key,intent] of [['link',detailsIntent(pkg)],
          ['launcher',launcher]]) {
        try {
          const component=await playComponent(intent);
          if (component) info[key]=publicClass(component);
        } catch {}
      }
      if (!info.activity) {
        // A vendor may obfuscate its class name. Classify it without ever
        // exporting a non-Play namespace. Verify the resumed activity locally.
        if (/\d{3}/.test(name)) return info;
        const top=await adb(['shell',"dumpsys activity activities | sed -nE 's/^[[:space:]]*(mResumedActivity|topResumedActivity): ActivityRecord\\{[^ ]+ u0 com[.]android[.]vending\\/([a-zA-Z0-9_.$]+) .*/\\2/p'"]);
        if (!top || !top.split('\n').every(c=>expand(c)===name)) return info;
        info.activity='play-resumed';
      }
      if (/dialog|onboard|overlay|optin|setup|parent|challenge/i.test(name)) return info;
      // No navigation or input on a window we do not yet recognize. Only
      // report an enum from the local checker, never coordinates or XML.
      try {
        await idle();
        const same=async()=>m[0]===await adb(['shell',focus]);
        if (!await same()) return null;
        const result=await readLayout(game);
        await idle();
        if (!await same()) return null;
        info.screen=({ready:'details',blocked:'blocked','blocked-account':'account','blocked-safety':'safety',
          'blocked-other':'other','blocked-subscription':'subscription','blocked-overlay':'overlay',
          'blocked-payment':'payment','blocked-disclosure':'disclosure','invalid-xml':'invalid-xml',
          title:'title',developer:'developer',install:'install',button:'button',layout:'layout',
          window:'window',package:'package',obscured:'obscured',detail:'detail'})[result.status]||'unknown';
      } catch {info.screen='read-failed';}
      return info;
    },
    // Only classify the page that is already visible. Neither a deep link nor
    // an input can be issued here, even when the button is ready.
    async inspectListing(game) {
      target(game);
      let failure='idle-check';
      try {
        const state=await focusClass();
        if (state!==play) return ['focus-invalid','sensitive','store-window'].includes(state)?state:'not-store';
        failure='page-read';
        const result=await page(game);
        failure='focus-changed';
        ensure(await focused()===play);
        return result.status==='ready'?'page-ready':result.status;
      } catch {return failure;}
    },
    async freeListing(game,reserve,refresh) {
      return guarded(async()=>{
        const pkg=target(game);
        ensure(typeof reserve==='function' && typeof refresh==='function' && safeBeforeLaunch.has(await focused()));
        const uri='market://details?id='+pkg;
        const args=['-s',serial,'shell','am','start','-a','android.intent.action.VIEW','-d',uri,'-p',play];
        await checkRoute();
        const response=await run('/usr/bin/adb',args,4096,5000,true);
        const line=response.toString('utf8').trim();
        ensure(line.startsWith('Starting: Intent {') && line.includes('pkg='+play) &&
          !/error|exception|failure|unable to resolve/i.test(line));
        // am start can update the Android activity clock. Give it a full
        // quiet interval, then obtain fresh independent install/space checks.
        await sleep(63000);
        await refresh();
        const a=await page(game);
        if (a.status!=='ready') return a.status;
        await sleep(500);
        const b=await page(game);
        if (b.status!=='ready') return b.status;
        const {x,y}=b;
        if (a.x!==x || a.y!==y || !Number.isInteger(x) || !Number.isInteger(y) ||
            x<16 || x>704 || y<110 || y>1096) return 'unstable';
        const start=performance.now();
        ensure(await focused()===play);
        await checkRoute();
        ensure(performance.now()-start<1500);
        reserve();
        allowed();
        ensure(performance.now()-start<1500);
        const receipt=await run('/usr/bin/adb',['-s',serial,'shell','input','tap',String(x),String(y)],256,5000);
        ensure(!receipt.length);
        return 'submitted';
      });
    },
  } : {};
  return Object.freeze({
    ...listing,
    async checkIdle() {
      return guarded(connectIdle);
    },
    async inventory(...args) {
      return guarded(async () => {
        ensure(!args.length && inventoryApps.length>0 &&
          new Set(inventoryApps.map(g=>g.id)).size===inventoryApps.length &&
          new Set(inventoryApps.map(g=>g.pkg)).size===inventoryApps.length);
        for (const {id,pkg} of inventoryApps) {
          ensure(typeof id==='string' && /^[a-z][a-z0-9_-]{0,47}$/.test(id) &&
            typeof pkg==='string' && pkg.length<=128 && /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg));
        }
        // Up to five targeted dumps per request. Even a final batch started
        // at 75s is bounded by the 7s command and three 7s identity/idle reads.
        const end=performance.now()+75_000;
        await connectIdle();
        const rows=[];
        for (let i=0;i<inventoryApps.length;i+=5) {
          ensure(performance.now()<end);
          const batch=inventoryApps.slice(i,i+5);
          const output=await adb(['shell',inventoryQuery(batch)]);
          await idle();
          const [prefix,...blocks]=output.split(/^@/m);
          ensure(!prefix && blocks.length===batch.length);
          rows.push(...batch.map((g,j)=>installation(g,blocks[j])));
        }
        return rows;
      });
    },
    async spaceMiB(...args) {
      return guarded(async () => {
        ensure(!args.length);
        await connectIdle();
        const result=availableMiB(await adb(['shell',"stat -f -c '%a %S' /data"]));
        await idle();
        return result;
      });
    },
    async launch(game) {
      return guarded(async () => {
        const pkg = target(game);
        ensure(safeBeforeLaunch.has(await focused()));
        // Resolve the unique launcher on Android. Never interpolate its output in a shell command.
        const cmd = [
          'p=' + pkg,
          'a=$(cmd package query-activities --brief --components ' + launcher + ' -p "$p") || exit 1',
          '[ "${a%%/*}" = "$p" ] && [ "${a#*/}" != "$a" ] || exit 1',
          "case \"${a#*/}\" in ''|*[!A-Za-z0-9_.$]*) exit 1;; esac",
          'am start ' + launcher + ' -n "$a"',
        ].join('\n');
        await checkRoute();
        const response = await run('/usr/bin/adb', ['-s', serial, 'shell', cmd], 4096, 5000, true);
        const [started, ...notices] = response.toString('utf8').trim().split(/\r?\n/);
        ensure(!notices.length || (notices.length === 1 && existingActivity.has(notices[0])));
        ensure(started.startsWith('Starting: Intent {') && started.includes(' cmp=' + pkg + '/') &&
          !/error|exception|failure|unable to resolve/i.test(started));
        return true;
      });
    },
    async foreground(game) {
      return guarded(async () => {
        ensure(target(game) === await focused());
        return true;
      });
    },
    async visibleGame() {
      return guarded(async () => {
        const pkg = await focused();
        const enabled = (env.RADAR_SCREEN_GAMES || '').split(',').map(s=>s.trim());
        for (const [id, name] of packages) if (pkg === name && enabled.includes(id)) return id;
        return null;
      });
    },
    async capture(game) {
      return guarded(async () => {
        const pkg = target(game);
        ensure(await focused() === pkg);
        const image = await adb(['exec-out', 'screencap', '-p'], true);
        try {
          checkPng(image);
          ensure(await focused() === pkg);
          return image;
        } catch (error) {
          image.fill(0);
          throw error;
        }
      });
    },
  });
}
