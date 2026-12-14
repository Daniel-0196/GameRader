import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { games, clock, History } from './history.mjs';
import { collectStore } from './store.mjs';
import { formatBrief, sendBrief } from './notify.mjs';
import { renderDashboard } from './dashboard.mjs';
import { initBudget, budgetStatus } from './budget.mjs';
import { checkQwen } from './vision.mjs';
import { fromRadar } from './play.mjs';
import { phoneTransport, inPrivateWindow, inspectGame } from './session.mjs';

const required = ['RADAR_ALI_KEY_ID', 'RADAR_ALI_KEY_SECRET', 'RADAR_PHONE_ID'];

export function settings(env) {
  const country = env.RADAR_COUNTRY || 'US';
  if (!/^[A-Z]{2}$/.test(country)) throw Error('请检查两位商店地区码');
  const screen = new Set((env.RADAR_SCREEN_GAMES || '').split(',').map(s=>s.trim()).filter(Boolean));
  const token = env.RADAR_DASHBOARD_TOKEN || '';
  if (!/^[0-9a-f]{32,128}$/i.test(token)) throw Error('请单独设置至少 32 位随机十六进制看板口令');
  const dir = env.RADAR_DATA || './data';
  const port = Number(env.RADAR_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('服务端口无效');
  const backend = env.RADAR_SCREEN_BACKEND || 'offline';
  const transport = phoneTransport(env);
  if (screen.size && backend === 'qwen-hk') checkQwen(env);
  if (screen.size && (!['offline','qwen-hk'].includes(backend) ||
    (transport === 'openapi' && required.some(key => !env[key]?.trim())) ||
    [...screen].some(id => !['yumtopia','flambe','seaside'].includes(id)))) {
    throw Error('请检查实机巡检游戏及专用凭据配置');
  }
  return {country,screen,transport,token,dir,port,host:env.RADAR_BIND || '127.0.0.1'};
}

async function refreshStore(db, day, get, now) {
  const missing = db.report(day).entries.filter(entry => entry.source === 'store' && entry.error);
  for (const {game} of missing) {
    const at = now();
    if (clock(at).day !== day) break;
    let items;
    try {
      items = await get(game, {country:db.country});
    } catch {
      db.record(game,'store',at,[],'商店访问或页面解析失败，排期待核实');
      continue;
    }
    db.record(game,'store',at,items);
  }
}

export async function tick(db, config, {
  now = () => new Date(), env = process.env, get = collectStore, send = sendBrief,
  inspect = inspectGame,
} = {}) {
  const {day,time} = clock(now());
  // A restart runs only the most recent due pass. No retry storm or replay of old days.
  const slot = ['09:50','09:30','09:10'].find(s => time >= s);
  if (!slot) return;
  if (!db.claimed(day,slot)) {
    await refreshStore(db,day,get,now);
    db.mark(day,slot);
  }
  const isPrivate = config.transport === 'private-adb' || env.RADAR_PHONE_TRANSPORT === 'private-adb';
  const withinWindow = () => isPrivate ? inPrivateWindow(clock(now()), day) : clock(now()).day === day;
  if (config.screen.size && !db.claimed(day,'screen') && withinWindow()) {
    const paused = () => existsSync(join(config.dir,'pause')) || !withinWindow();
    // Reserve before side effects. Do not reopen a game on container restart.
    db.mark(day,'screen');
    for (const game of games.filter(g => config.screen.has(g.id))) {
      if (!withinWindow()) break;
      if (paused()) {
        db.record(game,'screen',now(),[],'已暂停云手机巡检');
        continue;
      }
      let items;
      try {
        const store = db.report(day).entries.find(row => row.source === 'store' && row.game.id === game.id);
        const storeEvents = store?.error ? [] : store?.events.filter(e => e.status !== 'unseen') ?? [];
        items = await inspect(game,{env,paused,storeEvents,now});
        if (paused()) throw Error();
      } catch (error) {
        const message = isPrivate && !paused() && error?.code === 'SCREEN_UNCONFIRMED'
          ? '已检查首屏，未能核实活动排期' : '设备忙、采集暂停或画面无法确认';
        if (clock(now()).day === day) db.record(game,'screen',now(),[],message);
        continue;
      }
      db.record(game,'screen',now(),items);
    }
  }
  const finish = clock(now());
  if (finish.day === day && finish.time >= '10:00' && env.RADAR_FEISHU_WEBHOOK && !db.delivery(day)) {
    await db.deliver(day, report => send(formatBrief(report),{env,report}));
  }
}

export function handler(db, token, now = () => new Date()) {
  const expected = Buffer.from('Basic '+Buffer.from('radar:'+token).toString('base64'));
  return (req,res) => {
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    function end(status,text='',type='text/plain') {
      res.writeHead(status,{'Content-Type':type+'; charset=utf-8'});
      res.end(text);
    }
    if (req.method !== 'GET') return end(405);
    if (req.url === '/healthz') return end(200,'ok');
    const provided = Buffer.from(req.headers.authorization || '');
    if (expected.length !== provided.length || !timingSafeEqual(expected,provided)) {
      res.setHeader('WWW-Authenticate','Basic realm="GameRadar"');
      return end(401);
    }
    const url = URL.parse(req.url, 'http://localhost');
    if (!url || !['/', '/play-evidence.json'].includes(url.pathname)) return end(404);
    try {
      const today = clock(now()).day;
      const days = [...new Set([today,...db.days()])];
      const day = url.searchParams.get('day') || today;
      if (!days.includes(day)) return end(404,'没有这个日期的记录');
      const report = db.report(day);
      if (url.pathname === '/play-evidence.json') {
        res.setHeader('Content-Disposition','attachment; filename="radar-'+day+'.json"');
        return end(200, JSON.stringify(fromRadar(report)), 'application/json');
      }
      return end(200,renderDashboard({days,report,exportEvidence:true}),'text/html');
    } catch {
      return end(500,'无法读取日报');
    }
  };
}

async function main(command) {
  process.umask(0o077);
  const env = process.env;
  if (command === 'preview') {
    // No persistent DB, phone access, model calls or outbound messaging.
    const db = new History(':memory:',env.RADAR_COUNTRY || 'US');
    const at = new Date();
    const {day} = clock(at);
    await refreshStore(db,day,collectStore,()=>at);
    const report = db.report(day);
    console.log(process.argv.includes('--html') ? renderDashboard({days:[day],report}) : formatBrief(report));
    if (report.entries.some(e=>e.error)) process.exitCode = 1;
    db.close();
    return;
  }
  if (command === 'budget-init' || command === 'budget-status') {
    const result = command === 'budget-init' ? initBudget(env.RADAR_DATA) : budgetStatus(env.RADAR_DATA);
    console.log(JSON.stringify(result));
    return;
  }
  const config = settings(env);
  if (command === 'check') {
    console.log({country:config.country,screen:[...config.screen],notify:!!env.RADAR_FEISHU_WEBHOOK});
    return;
  }
  mkdirSync(config.dir,{recursive:true,mode:0o700});
  const marker = join(config.dir,'pause');
  if (command === 'pause' || command === 'resume') {
    if (command === 'pause') writeFileSync(marker,'paused');
    else rmSync(marker,{force:true});
    console.log(command === 'pause' ? '已标记暂停。请等待在途请求完成后再接管。' : '下次定时任务将按配置巡检。');
    return;
  }
  if (command !== 'serve') throw Error('命令为 serve、preview、check、pause、resume、budget-init、budget-status');
  const db = new History(join(config.dir,'radar.sqlite'),config.country);
  const server = createServer(handler(db,config.token));
  let stopping = false;
  let timer;
  async function run() {
    try { await tick(db,config); }
    catch { console.error('本轮执行异常，请核对云服务和日报回执。'); }
    if (!stopping) timer = setTimeout(run,30_000);
  }
  server.listen(config.port, config.host, () => {
    console.log('GameRadar 已启动，商店地区',config.country,'云手机游戏数',config.screen.size,'飞书推送',!!env.RADAR_FEISHU_WEBHOOK);
    run();
  });
  const stop = () => { stopping = true; clearTimeout(timer); server.close(); };
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(() => {console.error('启动失败，请核对配置、数据目录和运行环境。');process.exitCode=1;});
}
