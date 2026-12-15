import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { crc32, deflateSync } from 'node:zlib';
import { games } from '../history.mjs';
import { phoneGames } from '../phone-catalog.mjs';
import { privatePhone,selectedPhone } from '../private-phone.mjs';

const serial = '10.97.42.2:5555';
const route = '10.97.42.2 dev grphone src 10.97.42.1 uid 1001 \n    cache \n';
const id = '0123456789abcdef';
const game = games[1];
const focus = '  mCurrentFocus=Window{ba33 u0 com.cola.game/com.unity3d.player.GameActivity}\n';
const start = 'Starting: Intent { act=android.intent.action.MAIN cmp=com.cola.game/.GameActivity }';
const lock = '  showing=false\n  inputRestricted=false\n';
const power = ' mWakefulness=Awake\n mLastUserActivityTime=7694906 (60000 ms ago)\n mLastUserActivityTimeNoChangeLights=0 (7754906 ms ago)\n';
const denied = { message:'私网云手机不可用、非空闲或画面未确认' };

function chunk(type, bytes) {
  const data = Buffer.alloc(bytes.length + 12);
  data.writeUInt32BE(bytes.length);
  data.write(type, 4);
  bytes.copy(data, 8);
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4);
  return data;
}
function fixture(width = 1, height = 1) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR',header),
    chunk('IDAT',deflateSync(Buffer.from([0,192,96,48,255]))), chunk('IEND',Buffer.alloc(0))]);
}
const png = fixture();

function setup(data = {}) {
  const calls = [];
  const env = { RADAR_DEVICE_SHA256: createHash('sha256').update(id).digest('hex'),
    RADAR_PRIVATE_WINDOW:'unattended', RADAR_VISION_KEY:'do-not-pass', ANDROID_SERIAL:'do-not-pass',
    ADB_SERVER_SOCKET:'do-not-pass', HOME:'/do-not-pass', ...data.env };
  const values = { route, id: id + '\n', lock, power, focus, start, capture:png, connect:'connected to ' + serial, ...data };
  const adapter = (data.reviewPage ? selectedPhone : privatePhone)({env, active:data.active,remaining:data.remaining,
    reviewPage:data.reviewPage,sleep:data.sleep|| (async()=>{}),execFile:async (file,args,options) => {
    const cmd = args.at(-1);
    const kind = file === '/usr/sbin/ip' ? 'route'
      : args[0] === 'connect' ? 'connect'
      : args[2] === 'exec-out' ? 'capture'
      : cmd === 'android_id' ? 'id'
      : cmd.startsWith('dumpsys window policy') && cmd.includes('dumpsys power') ? 'studyWindow'
      : cmd.startsWith('dumpsys window policy') ? 'lock'
      : cmd.startsWith('dumpsys power') ? 'power'
      : cmd.startsWith('dumpsys window') ? 'focus'
      : cmd.startsWith('inspect_app()') ? 'inventory'
      : cmd==="stat -f -c '%a %S' /data" ? 'space'
      : args[3]==='am' ? 'listing' : args[3]==='input' ? 'tap'
      : cmd.startsWith('uiautomator dump') ? 'page'
      : cmd.startsWith('cmd package resolve-activity') ? 'resolve'
      : cmd.startsWith('p=') ? 'start' : 'unknown';
    calls.push({kind,file,args,options});
    const value = values[kind];
    const stdout = typeof value === 'function' ? value(calls.filter(c=>c.kind === kind).length,env,cmd) : value;
    return {stdout: Buffer.from(stdout), stderr: Buffer.from(data.stderr || (kind === 'start' ? data.launchStderr : '') || '')};
  }});
  return {adapter,calls};
}

test('four-game observer bounds subprocesses and defers long operations near the deadline', async()=>{
  let budget=1512;
  const {adapter,calls}=setup({active:()=>true,reviewPage:()=>{},remaining:()=>budget});
  assert.equal(await adapter.checkIdle(),true);
  assert.ok(calls.every(c=>c.options.timeout===1512));
  await assert.rejects(adapter.launch(phoneGames[0]),denied);
  assert.ok(!calls.some(c=>c.kind==='start'));
  const count=calls.length;
  budget=0;
  await assert.rejects(adapter.checkIdle(),denied);
  assert.equal(calls.length,count);
});

test('private phone reconnects only its routed peer at the start and rechecks the route on every command', async () => {
  const { adapter, calls } = setup({connect:'already connected to ' + serial});
  assert.deepEqual(Object.keys(adapter), ['checkIdle','inventory','spaceMiB','launch','foreground','visibleGame','capture']);
  assert.equal(await adapter.checkIdle(),true);
  assert.equal(await adapter.launch(game),true);
  assert.equal(await adapter.foreground(game),true);
  assert.deepEqual(await adapter.capture(game),png);
  for (const [i,{file,args,options}] of calls.entries()) {
    assert.equal(options.shell,false);
    assert.ok(options.timeout > 0 && options.timeout <= 12_000 && options.maxBuffer <= 10*1024*1024);
    assert.doesNotMatch(JSON.stringify(options),/do-not-pass/);
    if (i % 2 === 0) {
      assert.equal(file,'/usr/sbin/ip');
      assert.deepEqual(args,['route','get','10.97.42.2']);
    } else {
      assert.equal(file,'/usr/bin/adb');
      if (i === 1) assert.deepEqual(args,['connect',serial]);
      else assert.deepEqual(args.slice(0,2),['-s',serial]);
    }
  }
  const adb = calls.filter(c=>c.kind !== 'route');
  assert.deepEqual(adb.map(c=>c.kind), ['connect','id','lock','power',
    'id','lock','power','focus','start','id','lock','power','focus',
    'id','lock','power','focus','capture','id','lock','power','focus']);
  assert.deepEqual(adb[1].args.slice(2),['shell','settings','get','secure','android_id']);
  assert.deepEqual(adb.find(c=>c.kind==='capture').args.slice(2),['exec-out','screencap','-p']);
  assert.doesNotMatch(JSON.stringify(calls),/kill-server|input tap|tcpip|do-not-pass/);
});

test('visibleGame never reports another app or an unconfigured game', async () => {
  const env = { RADAR_SCREEN_GAMES:'yumtopia,flambe' };
  assert.equal(await setup({env}).adapter.visibleGame(),'flambe');
  assert.equal(await setup().adapter.visibleGame(),null);
  assert.equal(await setup({env,focus:focus.replace('com.cola.game','com.other')}).adapter.visibleGame(),null);
  await assert.rejects(setup({env,focus:focus.replace('GameActivity','Login')}).adapter.visibleGame(),denied);
});

test('Android 12 filters unrelated power fields and requires one complete idle pair', async () => {
  const group = '  mWakefulness=Awake\n  lastUserActivityTime=3919810 (1053942 ms ago)\n  lastUserActivityTimeNoChangeLights=3541753 (1431999 ms ago)\n';
  const raw = group.replace('  lastUser', ' mLastUserActivityTime(excludingAttention)=3919810\n  userActivitySummary=0x1\n  lastUser');
  const {adapter,calls} = setup({power:group,focus:'mCurrentFocus=Window{fe10 u0 com.android.launcher/com.android.launcher3.Launcher}'});
  assert.equal(await adapter.launch(game),true);
  const command = calls.find(c=>c.kind==='power').args.at(-1);
  const filter = /^dumpsys power \| grep -E '([^']+)'$/.exec(command)[1];
  for (const [input,expected] of [[raw,group],[power,power]]) {
    assert.equal(execFileSync('/usr/bin/grep',['-E',filter],{input,encoding:'utf8'}),expected);
  }
  for (const bad of [raw,group+group,group+power,group.replace('lastUser','mLastUser'),
    group.replace('1053942','999'),group.replace('1431999','59999'),
    group.replace('lastUserActivityTimeNoChangeLights','lastUserActivityTime')]) {
    await assert.rejects(setup({power:bad}).adapter.checkIdle(),denied);
  }
});

test('only three catalog packages can be opened from approved idle games or the home screen', async () => {
  for (const g of games.slice(0,3)) {
    const { adapter,calls } = setup({focus:focus.replace(game.pkg,'com.android.launcher3'),
      start:start.replace(game.pkg,g.pkg)});
    assert.equal(await adapter.launch(g),true);
    const cmd = calls.at(-1).args.at(-1);
    assert.ok(cmd.startsWith('p=' + g.pkg + '\n'));
    assert.match(cmd,/query-activities/);
    assert.match(cmd,/am start .* -n "\$a"/);
  }
  for (const bad of [undefined, games[3],games[4],{...game,pkg:'other'},{...game,pkg:game.pkg + ';echo invalid'}]) {
    const {adapter,calls} = setup();
    for (const action of ['launch','capture','foreground']) await assert.rejects(adapter[action](bad),denied);
    assert.equal(calls.length,0);
  }
  for (const failed of ['', 'Success', start.replace(game.pkg,'other'), start + '\nError: Activity not started']) {
    await assert.rejects(setup({start:failed}).adapter.launch(game),denied);
  }
});

test('Android task-reuse notices only apply to verified launches, never other commands', async () => {
  for (const notice of [
    'Warning: Activity not started, its current task has been brought to the front',
    'Warning: Activity not started, intent has been delivered to currently running top-most instance.',
  ]) {
    assert.equal(await setup({launchStderr: notice + '\n'}).adapter.launch(game),true);
    assert.equal(await setup({start: start + '\n' + notice}).adapter.launch(game),true);
    for (const data of [{launchStderr:notice+'\nError: unexpected'}, {launchStderr:notice,start:''},
      {stderr:notice}, {launchStderr:notice,start:start.replace(game.pkg,'wrong')}, {start:start+'\nWarning: ambiguous'}]) {
      await assert.rejects(setup(data).adapter.launch(game),denied);
    }
  }
});

test('missing reservations or device digests block every operation before local commands', async () => {
  for (const env of [{RADAR_PRIVATE_WINDOW:''},{RADAR_PRIVATE_WINDOW:'yes'},
    {RADAR_DEVICE_SHA256:undefined},{RADAR_DEVICE_SHA256:'x'.repeat(64)},{RADAR_DEVICE_SHA256:'A'.repeat(64)}]) {
    const {adapter,calls} = setup({env});
    for (const fn of Object.values(adapter)) await assert.rejects(fn(game),denied);
    assert.equal(calls.length,0);
  }
});

test('a pause or expired session can interrupt every internal command',async () => {
  let paused = false;
  const { adapter, calls } = setup({
    active:()=>{ if (paused) throw Error('expired'); },
    id:()=>{ paused = true; return id; },
  });
  await assert.rejects(adapter.launch(game),denied);
  assert.deepEqual(calls.map(c=>c.kind),['route','id']);
});

test('wrong route blocks even connect, a mid-session route change prevents capture', async () => {
  for (const bad of ['',route.replace('grphone','eth0'),route.replace('.1 uid','.10 uid'),
    route.replace('.2 dev','.20 dev'),route.replace('dev','via 10.97.42.3 dev'),route+route]) {
    const {adapter,calls} = setup({route:bad});
    await assert.rejects(adapter.checkIdle(),denied);
    assert.deepEqual(calls.map(c=>c.kind),['route']);
  }
  const {adapter,calls} = setup({route:i=>i===5?'unreachable':route});
  await assert.rejects(adapter.capture(game),denied);
  assert.ok(!calls.some(c=>c.kind==='capture'));
});

test('unexpected connection response, bad ID, uncertain lock or recent activity blocks before launch', async () => {
  for (const connect of ['connected to 10.97.42.3:5555','failed to authenticate to '+serial,'']) {
    const {adapter,calls} = setup({connect});
    await assert.rejects(adapter.checkIdle(),denied);
    assert.equal(calls.length,2);
  }
  for (const data of [{id:'null'}, {id:'fedcba9876543210'}, {id:id+'\n'+id},
    {lock:''},{lock:lock.replace('showing=false','showing=true')},{lock:lock.replace('Restricted=false','Restricted=true')},
    {power:power.replace('Awake','Asleep')},{power:power.replace('60000','59999')},
    {power:power.replace('7754906','500')},{power:power + power},{power:'unknown'}]) {
    const {adapter,calls} = setup(data);
    await assert.rejects(adapter.launch(game),denied);
    assert.ok(!calls.some(c=>c.kind==='start'));
  }
});

test('sensitive or ambiguous foreground, wrong user or another app prevents launch and capture', async () => {
  for (const other of ['',focus+focus,focus.replace('u0','u10'),focus.replace(game.pkg,'com.android.vending'),
    ...['Login','Permission','Billing','GoogleSignIn','Checkout','Wallet','WebView'].map(v=>focus.replace('GameActivity',v))]) {
    const {adapter,calls} = setup({focus:other});
    await assert.rejects(adapter.launch(game),denied);
    await assert.rejects(adapter.capture(game),denied);
    assert.ok(!calls.some(c=>['start','capture'].includes(c.kind)));
  }
});

test('activity, focus, identity and reservation changes while capturing discard the result',async () => {
  for (const data of [{focus:n=>n===1?focus:focus.replace(game.pkg,games[0].pkg)},
    {id:n=>n===1?id:'fedcba9876543210'}, {power:n=>n===1?power:power.replace('60000','250')},
    {capture:(_,env)=>{env.RADAR_PRIVATE_WINDOW='';return png;}}]) {
    const {adapter,calls} = setup(data);
    await assert.rejects(adapter.capture(game),denied);
    assert.equal(calls.filter(c=>c.kind==='capture').length,1);
  }
});

test('reject corrupted, truncated, oversized or non-PNG frames and suppress child diagnostics',async () => {
  const damaged = Buffer.from(png);
  damaged[40] ^= 1;
  for (const capture of [damaged,png.subarray(0,-1),Buffer.concat([png,png]),fixture(4097),fixture(4096,4096),
    Buffer.from('not an image'),Buffer.alloc(10*1024*1024+1)]) {
    await assert.rejects(setup({capture}).adapter.capture(game),denied);
  }
  for (const data of [{stderr:'private'}, {id:()=>{throw Error('private '+id);}}]) {
    await assert.rejects(setup(data).adapter.checkIdle(),e=>
      e.message===denied.message && !e.cause && !e.stack.includes(id) && !e.stack.includes('do-not-pass'));
  }
});

// Run the on-device filter against a shell function, never an actual Android bridge.
function mockPackages(_,env,cmd) {
  const fixture=`cmd() {
  [ "$1 $2 $3" = "package list packages" ] || exit 1
  [ "$4" = -u ] || [ "$4" = -e ] || exit 1
  [ "$5 $6" = "--user 0" ] && [ -n "$7" ] || exit 1
  echo "package:$7"
}
dumpsys() {
  [ "$#" = 2 ] && [ "$1" = package ] || exit 1
  echo "Packages:"
  echo "  Package [private.other] (handle):"
  echo "    versionName=2.0.1"
  echo "  Package [$2] (handle):"
  echo "    userId=private"
  echo "    versionName=1.23.4"
  echo "    installerPackageName=com.android.vending"
  echo "    User 0: ceDataInode=123 installed=true hidden=false"
  echo "    User 1: ceDataInode=456 installed=false hidden=false"
  echo "  Package [different.name] (handle):"
  echo "    versionName=9"
}`;
  const filtered=execFileSync('/bin/sh',['-c',fixture+'\n'+cmd],{
    env:{PATH:'/bin:/usr/bin',LC_ALL:'C'},encoding:'utf8',timeout:3000,
  });
  assert.doesNotMatch(filtered,/private|2\.0\.1|different|123 installed|456 installed/);
  return filtered;
}

test('inventory targets only the static catalog, batches lookups and returns no raw package data',async()=>{
  const {adapter,calls}=setup({inventory:mockPackages});
  const rows=await adapter.inventory();
  assert.deepEqual(rows,phoneGames.map(({id})=>({game:id,playInstalled:true,version:'1.23.4'})));
  const queries=calls.filter(c=>c.kind==='inventory').map(c=>c.args.at(-1));
  assert.equal(queries.length,Math.ceil(phoneGames.length/5));
  assert.deepEqual(queries.flatMap(q=>[...q.matchAll(/^inspect_app (\S+) /gm)].map(m=>m[1])),
    phoneGames.map(g=>g.pkg));
  assert.doesNotMatch(queries.join('\n'),/am start|screencap|com\.dreamgames|com\.scopely|\binput\b/);
  for(const q of queries){
    const lines=q.split('\n').filter(line=>line.includes('list packages'));
    assert.equal(lines.length,3);
    for (const line of lines) assert.match(line,/cmd package list packages (?:-[ue] )?--user 0 "\$1" 2>&1\)/);
  }
  assert.ok(queries.every(q=>q.includes('dumpsys package "$1"') && q.length<4096));
  assert.ok(calls.every(c=>['connect','route','id','lock','power','inventory'].includes(c.kind)));
  assert.equal(calls.filter(c=>c.kind==='id').length,queries.length+1);
  const extra=phoneGames.filter(g=>!['yumtopia','flambe','seaside'].includes(g.id));
  for (const g of extra) {
    const untouched=setup({env:{RADAR_SCREEN_GAMES:g.id}});
    for (const action of ['foreground','launch','capture']) await assert.rejects(untouched.adapter[action](g),denied);
    assert.equal(untouched.calls.length,0);
  }
});

test('only explicit absence or a known non-Play source counts as false, missing evidence remains unknown',async()=>{
  for (const [reply,playInstalled,version] of [
    ['missing',false,null],['found\ninstalled=true\nother\nversion=4.5',false,'4.5'],
    ['found\nplay\nversion=1.0',null,null],['found\nplay\ninstalled=true\nversion=private',null,null],
    ['found\nplay\ninstalled=true\nversion=1.0\nversion=2.0',null,null],
    ['found\nplay\ninstalled=false\nversion=5',null,null],['',null,null],
  ]) {
    const {adapter}=setup({inventory:(_,env,q)=>[...q.matchAll(/^inspect_app (\S+) /gm)]
      .map(m=>'@'+m[1]+'\n'+reply).join('\n')});
    assert.deepEqual(await adapter.inventory(),phoneGames.map(({id})=>({game:id,playInstalled,version})));
  }
});

const dataSpace='1535 4096\n';
test('storage probe reads stat available blocks and unit for /data, rounds down and rejects malformed output',async()=>{
  const {adapter,calls}=setup({space:dataSpace});
  assert.equal(await adapter.spaceMiB(),5);
  assert.deepEqual(calls.filter(c=>c.kind==='space').map(c=>c.args.slice(2)),[['shell',"stat -f -c '%a %S' /data"]]);
  assert.equal(await setup({space:'0 4096'}).adapter.spaceMiB(),0);
  assert.equal(await setup({space:'128 16384'}).adapter.spaceMiB(),2);
  assert.ok(calls.every(c=>['connect','route','id','lock','power','space'].includes(c.kind)));
  for(const space of ['',dataSpace+dataSpace,'100 0','100 -1','1024 1023','0 1','400 %S',
      '1024 4096 /data','-2 4096','12345678912345678 4096','1024\n4096']) {
    await assert.rejects(setup({space}).adapter.spaceMiB(),denied);
  }
});

test('inventory and space reject arguments, wrong peer, recent input, pauses or a changed device',async()=>{
  for (const probe of ['inventory','spaceMiB']) {
    const bad=setup();
    await assert.rejects(bad.adapter[probe]('com.other'),denied);
    assert.deepEqual(bad.calls,[]);
    for (const data of [{active:()=>false},{power:power.replace('60000','222')},{route:'wrong'},
      {id:'different'},{id:i=>i===1?id:'different'},{lock:lock.replace('showing=false','showing=true')}]) {
      const {adapter}=setup({inventory:mockPackages,space:dataSpace,...data});
      await assert.rejects(adapter[probe](),denied);
    }
  }
  for (const inventory of ['@other.private\nfound','@other.app\nmissing','missing','']) {
    await assert.rejects(setup({inventory}).adapter.inventory(),denied);
  }
});

test('absence requires two successful empty targeted checks, never a disabled app or retained package',async()=>{
  for (const [action,dump,expected] of [
    ['return 0',':',false],
    ['return 0','echo "Unable to find package: $2"',false],
    ['return 0','echo "  Package [$2] (retained):"',null],
    ['return 1',':',null],
    ['echo "Error: denied" >&2',':',null],
    ['[ "$4" = "-u" ] && return 0; return 1',':',null],
    ['[ "$4" = "-u" ] && return 0; echo "package:$6"',':',null],
    ['[ "$4" = "-u" ] && echo "package:$7"; return 0',':',null],
    ['echo "package:$7.other"',':',null],
    ['echo "package:$7"; echo "package:$7.other"',':',null],
  ]) {
    const inventory=(_,env,cmd)=>execFileSync('/bin/sh',['-c',
      `cmd() { ${action}; }\ndumpsys() { ${dump}; }\n`+cmd],
      {env:{PATH:'/bin:/usr/bin',LC_ALL:'C'},encoding:'utf8',timeout:3000});
    const rows=await setup({inventory}).adapter.inventory();
    assert.deepEqual(rows,phoneGames.map(({id})=>({game:id,playInstalled:expected,version:null})));
  }
});

const listingPage={
  active:()=>true, reviewPage:()=>({status:'ready',x:350,y:400}),
  listing:'Starting: Intent { act=android.intent.action.VIEW pkg=com.android.vending }',
  focus:n=>n===1?focus:'  mCurrentFocus=Window{ba33 u0 com.android.vending/com.google.android.finsky.activities.MainActivity}',
  page:'<?xml version="1.0"?><hierarchy></hierarchy>UI hierchary dumped to: /dev/tty\r\n',tap:'',
};
test('selected adapter only admits the four pinned packages and verifies two Play layouts before the sole reservation',async()=>{
  for(const g of phoneGames) {
    const app=setup(listingPage);
    if(!['gossip','tasty','travel','foodstars'].includes(g.id)) {
      await assert.rejects(app.adapter.freeListing(g,()=>{}));
      await assert.rejects(app.adapter.launch(g));
      assert.equal(app.calls.length,0);
      continue;
    }
    let n=0;
    assert.equal(await app.adapter.freeListing(g,()=>{n++;},async()=>{}),'submitted');
    assert.equal(n,1);
    assert.equal(app.calls.filter(c=>c.kind==='page').length,2);
    const cmd=app.calls.find(c=>c.kind==='listing');
    assert.deepEqual(cmd.args.slice(-4),['-d','market://details?id='+g.pkg,'-p','com.android.vending']);
    assert.deepEqual(app.calls.filter(c=>c.kind==='tap').map(c=>c.args.slice(-4)),[['input','tap','350','400']]);
  }
});
test('wrong store, unconfirmed page, changed layout, invalid reservation or new focus prevent all taps',async()=>{
  let i=0;
  for(const patch of [{focus},{focus:n=>n===4?focus:listingPage.focus(n)},
    {listing:'Starting: Intent { pkg=com.other }'},{page:'PRIVATE'},
    {reviewPage:()=>({status:'blocked'})},{reviewPage:()=>({status:'ready',x:1000,y:0})},
    {reviewPage:()=>({status:'ready',x:350+i++,y:440})},{}]){
    const app=setup({...listingPage,...patch});
    let attempted=0;
    await app.adapter.freeListing(phoneGames[0],()=>{attempted++;throw Error('stop');},async()=>{}).catch(()=>{});
    assert.equal(app.calls.filter(c=>c.kind==='tap').length,0);
    assert.equal(attempted,Object.keys(patch).length===0?1:0);
  }
});

test('inspect a held Play page without launching, tapping or exporting coordinates',async()=>{
  for(const [patch,expected] of [
    [{},'page-ready'],[{focus},'not-store'],[{focus:listingPage.focus(2).replace('MainActivity','LoginActivity')},'sensitive'],
    [{focus:listingPage.focus(2).replace('MainActivity','Unknown')},'store-window'],
    [{reviewPage:()=>({status:'blocked',detail:'payment'})},'blocked-payment'],
    [{reviewPage:()=>({status:'blocked',detail:'PRIVATE'})},'blocked'],
    [{page:'PRIVATE'},'invalid-xml']]) {
    const f=setup({...listingPage,focus:listingPage.focus(2),...patch});
    assert.equal(await f.adapter.inspectListing(phoneGames[0]),expected);
    assert.equal(f.calls.some(c=>['listing','tap','start'].includes(c.kind)),false);
  }
});
test('launch holds return coarse owner categories without reading a dialog or issuing input',async()=>{
  for (const [component,expected] of [
    ['com.google.android.gms/.games.ProfileActivity','games-profile'],
    ['com.google.android.gms/.Other','google-service'],
    ['com.android.permissioncontroller/.PermissionActivity','permissions'],
    [phoneGames[0].pkg+'/.SignIn','sensitive'],
    [phoneGames[0].pkg+'/.GameActivity','target'],
    ['com.example/.Private','other-window'],
  ]) {
    const f=setup({...listingPage,focus:'mCurrentFocus=Window{ba3 u0 '+component+'}'});
    assert.equal(await f.adapter.launchState(phoneGames[0]),expected);
    assert.ok(f.calls.every(c=>['route','id','lock','power','focus'].includes(c.kind)));
  }
});
test('the four-game adapter reports only a selected foreground under its own scope',async()=>{
  const cohort=['gossip','tasty','travel','foodstars'];
  for(const {id,pkg} of phoneGames){
    const f=setup({...listingPage,focus:focus.replace(game.pkg,pkg),env:{RADAR_SCREEN_GAMES:cohort.join(',')}});
    assert.equal(await f.adapter.visibleGame(),cohort.includes(id)?id:null);
  }
});

test('explicit Android resolution is exact, and a relative alias is normalized only for Play',async()=>{
  const detail=listingPage.focus(2).replace('com.google.android.finsky.activities.MainActivity','.DetailsActivity');
  const handler='com.android.vending/com.android.vending.DetailsActivity';
  for (const [resolve,expected] of [[handler,'page-ready'],['com.android.vending/.DetailsActivity','page-ready'],
    ['com.other/.DetailsActivity','store-window'],[handler+'\n'+handler,'store-window'],
    ['com.android.vending/.PrivateActivity','store-window'],[n=>n===3?'com.other/.DetailsActivity':handler,'store-window']]) {
    const f=setup({...listingPage,focus:detail,resolve});
    assert.equal(await f.adapter.inspectListing(phoneGames[0]),expected);
    if (expected==='page-ready') assert.equal(f.calls.filter(c=>c.kind==='resolve').length,4);
    else assert.equal(f.calls.filter(c=>c.kind==='page').length,0);
    assert.equal(f.calls.some(c=>c.kind==='tap'),false);
  }
  const f=setup({...listingPage,focus:detail.replace('DetailsActivity','AssetBrowserActivity')});
  assert.equal(await f.adapter.inspectListing(phoneGames[0]),'page-ready');
});
test('the device check must be refreshed after the full idle interval, before layout checks',async()=>{
  const delays=[];
  const f=setup({...listingPage,sleep:async ms=>delays.push(ms)});
  await assert.rejects(f.adapter.freeListing(phoneGames[0],()=>{},async()=>{throw Error('stop');}));
  assert.deepEqual(delays,[63000]);
  assert.equal(f.calls.some(c=>['tap','page'].includes(c.kind)),false);
});

test('Play metadata never surfaces unrelated windows, activity arguments or account data',async()=>{
  const safe=listingPage.focus(2).replace('MainActivity','DetailsActivity');
  const p=setup({...listingPage,focus:safe,resolve:'com.android.vending/.AssetBrowserActivity'});
  assert.deepEqual(await p.adapter.storeInfo(phoneGames[0]),{activity:'com.google.android.finsky.activities.DetailsActivity',
    launcher:'com.android.vending.AssetBrowserActivity',link:'com.android.vending.AssetBrowserActivity',screen:'details'});
  assert.ok(!p.calls.some(c=>['listing','start','tap'].includes(c.kind)));
  for (const focus of [safe.replace('DetailsActivity','LoginActivity'),safe.replace('DetailsActivity','DetailsActivity?PRIVATE'),
      safe.replace('com.android.vending','com.other'),safe.replace('DetailsActivity','Screen123456Activity')]) {
    const f=setup({...listingPage,focus});
    const result=await f.adapter.storeInfo(phoneGames[0]);
    assert.doesNotMatch(JSON.stringify(result),/123456|PRIVATE|Login|com.other/);
    assert.ok(!f.calls.some(c=>['page','listing','tap'].includes(c.kind)));
  }
});

test('a nonstandard public store class is diagnostic data only, never a grant to tap',async()=>{
  const f=setup({...listingPage,focus:listingPage.focus(2).replace('MainActivity','MainActivityV2'),
    resolve:'com.android.vending/.AssetBrowserActivity'});
  const info=await f.adapter.storeInfo(phoneGames[0]);
  assert.equal(info.screen,'details');
  assert.equal(info.activity,'com.google.android.finsky.activities.MainActivityV2');
  assert.equal(await f.adapter.inspectListing(phoneGames[0]),'store-window');
  assert.equal(f.calls.some(c=>c.kind==='tap'),false);
});

test('exact transparent Play screen requires both handlers and still stops at parental or payment checks',async()=>{
  const top=listingPage.focus(2).replace('activities.MainActivity','transparentmainactivity.TransparentMainActivityPrivate');
  const resolve=(_,env,cmd)=>cmd.includes('market://')?
    'com.android.vending/com.google.android.finsky.activities.MarketDeepLinkHandlerActivity':
    'com.android.vending/.AssetBrowserActivity';
  for (const [patch,expected] of [
    [{},'page-ready'],[{focus:top.replace('TransparentMain','ParentalCheck')},'store-window'],
    [{resolve:'com.android.vending/.AssetBrowserActivity'},'store-window'],
    [{resolve:'com.android.vending/com.google.android.finsky.activities.MarketDeepLinkHandlerActivity'},'store-window'],
    [{reviewPage:()=>({status:'blocked',detail:'payment'})},'blocked-payment'],
    [{reviewPage:()=>({status:'blocked',detail:'safety'})},'blocked-safety']]) {
    const f=setup({...listingPage,focus:top,resolve,...patch});
    assert.equal(await f.adapter.inspectListing(phoneGames[0]),expected);
    assert.ok(!f.calls.some(c=>['tap','listing','start'].includes(c.kind)));
    if (expected==='page-ready') assert.equal(f.calls.filter(c=>c.kind==='resolve').length,5);
  }
  const f=setup({...listingPage,focus:top,resolve,reviewPage:()=>({status:'blocked',detail:'account'})});
  let reserves=0;
  assert.equal(await f.adapter.freeListing(phoneGames[0],()=>reserves++,async()=>{}),'blocked-account');
  assert.equal(reserves,0);
  assert.ok(!f.calls.some(c=>c.kind==='tap'));
});

test('pilot gates the final frame, decision type, coordinates, and pre-input reservation',async()=>{
  const g=phoneGames.find(g=>g.id==='gossip');
  const pic=fixture(720,1280), first=createHash('sha256').update(pic).digest('hex');
  const opts={...listingPage,focus:focus.replace(game.pkg,g.pkg),capture:pic,tap:''};
  const valid={first,second:first,kind:'story',decision:'story',box:[90,600,360,50]};
  for(const patch of [{kind:'terms'},{box:[0,0,720,1280]},{second:'c'.repeat(64)},{kind:'buy',decision:'buy'},{}]){
    const f=setup(opts);
    await assert.rejects(f.adapter.executeProposal(g,{...valid,...patch},()=>{throw Error();}));
    assert.ok(!f.calls.some(c=>c.kind==='tap'));
  }
  const f=setup(opts);let n=0;
  assert.equal(await f.adapter.executeProposal(g,valid,()=>{n++;}),true);
  assert.equal(n,1);
  assert.deepEqual(f.calls.find(c=>c.kind==='tap').args.slice(-4),['input','tap','270','625']);
});

test('bounded h264 stream requires the pinned selected title throughout and never injects an input',async()=>{
  const g=phoneGames.find(g=>g.id==='tasty');
  const capture=Buffer.alloc(20000);
  capture.writeUInt32BE(1);
  const valid=focus.replace(game.pkg,g.pkg);
  const opts={...listingPage,focus:valid,capture,remaining:()=>100000};
  const {adapter,calls}=setup(opts);
  assert.deepEqual(await adapter.tutorialMotion(g),capture);
  const takes=calls.filter(c=>c.kind==='capture');
  assert.equal(takes.length,1);
  assert.deepEqual(takes[0].args.slice(2),['exec-out','screenrecord','--output-format=h264','--size','720x1280',
    '--time-limit','5','--bit-rate','2200000','-']);
  assert.ok(!calls.some(c=>c.kind==='tap'||c.kind==='start'));
  for (const patch of [{capture:png},{focus:n=>n===1?valid:focus},{remaining:()=>18000},
    {capture:Buffer.alloc(4*1024*1024+1)},{focus},{power:power.replace('60000','5000')}]){
    const f=setup({...opts,...patch});
    await assert.rejects(f.adapter.tutorialMotion(g),denied);
    assert.ok(!f.calls.some(c=>c.kind==='tap'));
  }
  const other=phoneGames.find(g=>g.id==='gossip');
  const f=setup({...opts,focus:focus.replace(game.pkg,other.pkg)});
  await assert.rejects(f.adapter.tutorialMotion(other),denied);
  assert.ok(!f.calls.some(c=>c.kind==='capture'));
});

test('only the animated Tasty merge may wait for an exact returning frame before a single reservation',async()=>{
  const g=phoneGames.find(g=>g.id==='tasty');
  const picture=fixture(720,1280), first=createHash('sha256').update(picture).digest('hex');
  const other=fixture(720,1280);
  other[44]^=2;
  // Create an independently valid but different screenshot.
  const different=Buffer.concat([picture.subarray(0,33),
    chunk('IDAT',deflateSync(Buffer.from([0,88,88,88,255]))),chunk('IEND',Buffer.alloc(0))]);
  const opts={...listingPage,focus:focus.replace(game.pkg,g.pkg),capture:n=>n<4?different:picture,tap:''};
  const valid={first,second:first,kind:'merge',decision:'merge',box:[250,640,340,640],animated:true};
  let reserves=0;
  const f=setup(opts);
  assert.equal(await f.adapter.executeProposal(g,valid,()=>{reserves++;}),true);
  assert.equal(reserves,1);
  assert.equal(f.calls.filter(c=>c.kind==='capture').length,4);
  assert.equal(f.calls.filter(c=>c.kind==='tap').length,1);
  assert.deepEqual(f.calls.find(c=>c.kind==='tap').args.slice(-7),['input','swipe','250','640','340','640','410']);
  for(const [conf,proposal] of [[{capture:different},{}],[{capture:other},{}],
    [{focus:n=>n===3?focus:opts.focus},{}],[{},{animated:false}],[{},{box:[251,640,393,640]}],
    [{},{decision:'story',kind:'story',box:[150,700,230,50]}]]){
    const m=setup({...opts,...conf});
    await assert.rejects(m.adapter.executeProposal(g,{...valid,...proposal},()=>{reserves++;}),denied);
    assert.ok(!m.calls.some(c=>c.kind==='tap'));
    assert.ok(m.calls.filter(c=>c.kind==='capture').length<=12);
  }
  assert.equal(reserves,1);
});

test('a Play proposal cannot use a raw screenshot hash or a caller-created ticket',async()=>{
  const pic=fixture(720,1280),first=createHash('sha256').update(pic).digest('hex');
  for(const title of ['foodstars','gossip','tasty']) {
    const g=phoneGames.find(v=>v.id===title);
    for(const ticket of [undefined,{}]) {
      const f=setup({...listingPage,focus:focus.replace(game.pkg,g.pkg),tap:'',capture:Buffer.from(pic)});
      let n=0;
      await assert.rejects(f.adapter.executeProposal(g,{ticket,first,second:first,decision:'play',
        kind:'play',box:[280,790,160,64]},()=>n++),denied);
      assert.equal(n,0);
      assert.ok(!f.calls.some(c=>c.kind==='tap'));
    }
  }
});

test('blank return check binds an exact third frame and never changes the game or exposes components',async()=>{
  const g=phoneGames.find(g=>g.id==='gossip'),other=phoneGames.find(g=>g.id==='tasty');
  const header=Buffer.alloc(13);
  header.writeUInt32BE(720);header.writeUInt32BE(1280,4);header[8]=8;header[9]=2;
  const picture=(detail=false)=>{
    const bytes=Buffer.alloc(2161*1280,255);
    for(let i=0;i<bytes.length;i+=2161)bytes[i]=0;
    if(detail===true)bytes[2161*470+3]=254;
    if(detail==='edge')bytes[2161*470+3]=0;
    if(detail==='mark')bytes[2161*470+222]=30;
    if(detail==='gray')bytes[2161*470+222]=200;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
      chunk('IDAT',deflateSync(bytes)),chunk('IEND',Buffer.alloc(0))]);
  };
  const image=picture(),second=picture(true),sha=b=>createHash('sha256').update(b).digest('hex');
  const primary=focus.replace(game.pkg,g.pkg);
  const settings={...listingPage,focus:primary,capture:image,resolve:g.pkg+'/com.unity3d.player.GameActivity'};
  for(const [opts,level] of [[{},'launcher-blank'],[{resolve:g.pkg+'/.Main'},'secondary-blank'],
    [{capture:second},{owner:'launcher',tone:'plain'}],
    [{capture:picture('edge')},{owner:'launcher',tone:'edges'}],
    [{capture:picture('gray')},{owner:'launcher',tone:'muted'}],
    [{capture:picture('mark'),resolve:g.pkg+'/.Main'},{owner:'secondary',tone:'sparse'}]]) {
    const {adapter,calls}=setup({...settings,...opts});
    assert.deepEqual(await adapter.inspectBlankReturn(g,sha(opts.capture||image)),level);
    assert.ok(calls.every(c=>['id','lock','power','route','focus','resolve','capture'].includes(c.kind)));
    assert.equal(calls.filter(c=>c.kind==='capture').length,1);
  }
  for(const opts of [{resolve:other.pkg+'/.Main'},{capture:second},{remaining:()=>8000},
    {focus:n=>n===3?focus:primary},{focus:primary.replace('GameActivity','AuthActivity')},
    {power:power.replace('60000 ms','1000 ms')}]) {
    const {adapter}=setup({...settings,...opts});
    await assert.rejects(adapter.inspectBlankReturn(g,sha(image)),denied);
  }
  const a=setup(settings);
  await assert.rejects(a.adapter.inspectBlankReturn(other,sha(image)),denied);
  assert.equal(a.calls.length,0);
});

test('batch measurement keeps every identity, lock, power, and window check around each frame',async()=>{
  const g=phoneGames.find(g=>g.id==='tasty'),other=phoneGames.find(g=>g.id==='gossip');
  const owner=focus.replace(game.pkg,g.pkg);
  const valid=lock+power+owner;
  const sample={...listingPage,capture:fixture(720,1280),studyWindow:valid};
  const {adapter,calls}=setup(sample);
  assert.deepEqual(await adapter.captureStudy(g),sample.capture);
  assert.deepEqual(calls.map(r=>r.kind),['route','id','route','studyWindow','route','capture','route','id','route','studyWindow']);
  const batch=calls.find(r=>r.kind==='studyWindow').args.at(-1);
  assert.doesNotMatch(batch,/settings|start|input tap|input swipe|package|activity |\$\(/);
  const old=setup({focus:focus.replace('com.cola.game',game.pkg),capture:sample.capture});
  await old.adapter.capture(game);
  assert.equal(old.calls.filter(r=>r.kind!=='route').length,9);
  const filters=old.calls.filter(c=>['lock','power','focus'].includes(c.kind)).slice(0,3).map(r=>r.args.at(-1));
  assert.equal(filters.length,3);
  assert.equal(batch,filters.map(f=>f+' || exit 1').join('\n'));
  assert.equal(old.adapter.captureStudy,undefined);
  for(const bad of [valid+'\nPRIVATE',valid.replace('showing=false','showing=true'),
    valid.replace('inputRestricted=false','inputRestricted=true'),valid.replace('60000 ms','59999 ms'),
    valid.replace('Awake','Asleep'),valid.replace('mLastUserActivityTimeNoChangeLights','mLastUserActivityTime'),
    valid.replace(g.pkg,other.pkg),valid.replace('GameActivity','PurchaseActivity'),valid.replace(' u0 ',' u1 '),
    valid.replace('GameActivity','LoginActivity'),lock+owner,power+lock+owner]){
    for(const phase of [1,2]){
      const f=setup({...sample,studyWindow:n=>n===phase?bad:valid});
      await assert.rejects(f.adapter.captureStudy(g),denied);
      assert.equal(f.calls.filter(v=>v.kind==='capture').length,phase-1);
    }
  }
  for(const bad of [valid.replace('ba33','ba32'),valid.replace('GameActivity','SecondActivity')]){
    const f=setup({...sample,studyWindow:n=>n===2?bad:valid});
    await assert.rejects(f.adapter.captureStudy(g),denied);
  }
  const foreign=setup({...sample,id:'1234567890abcdef'});
  await assert.rejects(foreign.adapter.captureStudy(g),denied);
  assert.deepEqual(foreign.calls.map(x=>x.kind),['route','id']);
  for(const opts of [{capture:png},{remaining:()=>24000},{route:'wrong'},{active:()=>false}])
    await assert.rejects(setup({...sample,...opts}).adapter.captureStudy(g),denied);
  await assert.rejects(adapter.captureStudy(other),denied);
});
