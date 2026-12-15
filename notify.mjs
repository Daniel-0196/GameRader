import { createHmac } from 'node:crypto';

const WEBHOOK = /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[\da-fA-F]{8}-(?:[\da-fA-F]{4}-){3}[\da-fA-F]{12}$/;
const STATUS = new Map([
  ['new', '新增'], ['changed', '有变化'], ['back', '再次出现'],
  ['unseen', '本次未见，结束待确认'], ['baseline', '首次记录'],
]);

const priority = [...STATUS.keys(), 'same'];
const baselineRank = priority.indexOf('baseline');
const inconclusiveScreen = '已检查首屏，未能核实活动排期';

// Codes travel across the reporter/observer boundary. Never retain upstream
// messages, exceptions, response bodies or webhook parameters.
const failurePattern=/^(?:config|oversize|render|timeout|network|invalid-response|unconfirmed|http-[1-5]\d\d|provider--?\d{1,9})$/;
export function deliveryReason(error) {
  const code=error?.deliveryCode;
  return typeof code==='string' && failurePattern.test(code) ? code : 'unconfirmed';
}
function rejected(code,message) {
  return Object.assign(new Error(message),{deliveryCode:code});
}

// Store metadata and screenshots are untrusted. Remove embedded links,
// notification tags and extra lines before rendering any of these fields.
function clean(value, max = 80) {
  const text = String(value ?? '').normalize('NFKC')
    .replace(/[\p{Cf}\p{Cc}]/gu, ' ')
    .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.|\/\/)\S+/gi, '［链接已省略］')
    .replace(/<[^>]*>|[<>@]/g, ' ')
    .replace(/[.。｡]/gu, '·')
    .replace(/\s+/g, ' ').trim();
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text;
}

function localTime(at) {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return '时间待核实';
  const iso = new Date(ms + 8 * 3600_000).toISOString();
  return iso.slice(5, 16).replace('-', '/').replace('T', ' ');
}

function schedule(event) {
  if (event.status === 'unseen') return '';
  return [['start', '开始'], ['end', '结束']].map(([key, action]) => {
    const value = clean(event[key], 36);
    if (!value) return '';
    const time = value.replace(/^(Begins|Starts|Ends) (on|in) /i, '')
      .replace(/(\d+)\s*(?:d|days?)\b/i, '$1天')
      .replace(/(\d+)\s*(?:h|hours?)\b/i, '$1小时')
      .replace(/(\d+)\s*(?:m|minutes?)\b/i, '$1分钟');
    const relative = /^(Begins|Starts|Ends) in /i.test(value);
    return ' · ' + time + (relative ? '后' : '') + action;
  }).join('');
}

export function formatBrief({ day, country, entries }) {
  const notes = [];
  const updates = [];
  for (const { game, source, at, error, events } of entries) {
    const label = clean(game.name, 36) + ' · ' + (source === 'store' ? 'Google Play ' + clean(country, 2) : '云手机');
    const heading = label + ' · ' + localTime(at);
    if (error) {
      // Diagnostic errors may contain private URLs or upstream credentials.
      notes.push(source === 'screen' && error === inconclusiveScreen
        ? heading + ' · ' + inconclusiveScreen : '采集失败 · ' + heading + '，排期待核实');
      continue;
    }
    const changes = events.filter(e => STATUS.has(e.status));
    if (!changes.length) notes.push(heading + (events.length ? ' · 暂无变化' : ' · 没有可核实的活动'));
    for (const e of changes) {
      const line = '【' + STATUS.get(e.status) + '】' + heading + '\n' +
        (clean(e.title) || '活动名称待核实') + schedule(e);
      updates.push({ status: e.status, line });
    }
  }

  updates.sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status));
  const lines = ['竞品活动日报 · ' + clean(day, 10) + '  采集时间为北京时间', ...notes];
  if (!entries.length) lines.push('尚无采集记录');
  let bytes = Buffer.byteLength(lines.join('\n'));
  for (const [i, { line }] of updates.entries()) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > 6000) {
      lines.push('另有 ' + (updates.length - i) + ' 条活动记录，请查看完整日报。');
      break;
    }
    lines.push(line);
  }
  return lines.join('\n');
}

// None of the Markdown syntax or URLs in a card come from remote metadata.
function cardText(value, max) {
  return clean(value, max).replace(/[\[\]\\`*_~|&#]/g, c =>
    String.fromCharCode(c.charCodeAt(0) + 0xfee0));
}

const markdown = content => ({ tag: 'markdown', content });
const plain = content => ({ tag: 'plain_text', content });

export function formatCard({ day, country, entries }) {
  if (!/^[A-Z]{2}$/.test(country) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw Error('日报日期或地区错误');
  const base = 'https://play.google.com/store/apps/';
  const locale = 'hl=en&gl=' + country;
  const groups = [];
  const rows = [];
  let visible = 0, changes = 0, failed = 0;
  for (const { game, source, at, error, events } of entries) {
    const name = cardText(game.name, 40);
    const link = typeof game.pkg === 'string' && /^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+$/.test(game.pkg)
      ? '[' + name + '](' + base + 'details?id=' + game.pkg + '&' + locale + ')' : name;
    const store = source === 'store';
    const heading = [link, store ? 'Google Play' : '云手机', localTime(at)].join('  ·  ');
    const group = { block: markdown(heading), rank: priority.length };
    groups.push(group);
    if (error || !events.length) {
      failed++;
      group.block.content += !store && error === inconclusiveScreen ? '\n' + inconclusiveScreen
        : error ? '\n采集失败，排期待核实' : '\n没有可核实的活动';
      continue;
    }
    for (const event of events) {
      const rank = priority.indexOf(event.status);
      if (rank < 0) continue;
      if (event.status !== 'unseen') visible++;
      if (rank < baselineRank) changes++;
      group.rank = Math.min(group.rank, rank);
      const text = cardText(event.title, 180) || '活动名称待核实';
      const title = store && typeof event.id === 'string' && /^\d{1,24}$/.test(event.id)
        ? '[' + text + '](' + base + 'eventdetails/' + event.id + '?' + locale + ')' : text;
      const label = rank < baselineRank ? '**' + STATUS.get(event.status) + '**  ' : '';
      const time = cardText(schedule(event), 100);
      const line = '• ' + label + title + (time ? ' ' + time : event.status === 'unseen' ? '' : ' · 时间待核实');
      rows.push({ group, rank, line });
    }
  }
  const count = new Set(entries.map(e => e.game.id || e.game.name)).size;
  const summary = ['**' + count + ' 款游戏**', '**' + visible + ' 条可见活动**',
    changes ? changes + ' 条变化' : rows.some(r => r.rank === baselineRank)
      ? '首次记录' : visible ? '暂无变化' : '尚无可核实的活动'];
  if (failed) summary.push(failed + ' 个来源待核实');
  const card = {
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: plain('GameRader · 竞品活动日报　' + day) },
    elements: [markdown(summary.join('　·　'))],
  };
  const footer = plain('商店地区 ' + country + ' · 北京时间采集 · 倒计时以采集时刻为准。点游戏名看商店，点活动标题看详情。');
  for (const group of groups.sort((a, b) => a.rank - b.rank)) {
    card.elements.push({ tag: 'hr' }, group.block);
  }
  card.elements.push({ tag: 'note', elements: [footer] });

  // Reserve room for the envelope, signature and overflow notice. Keep each
  // link intact and prioritize changes across all games if the report is long.
  let remaining = 19_500 - Buffer.byteLength(JSON.stringify(card));
  let omitted = 0;
  for (const { group, line } of rows.sort((a, b) => a.rank - b.rank)) {
    const bytes = Buffer.byteLength(JSON.stringify('\n' + line)) - 2;
    if (bytes > remaining) { omitted++; continue; }
    group.block.content += '\n' + line;
    remaining -= bytes;
  }
  if (omitted) footer.content = '另有 ' + omitted + ' 条记录保留在服务器。' + footer.content;
  return card;
}

// The caller owns scheduling and deduplication. A timeout may mean the bot
// already accepted the message, so never replay a POST here.
export async function sendBrief(text, { report, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const webhook = env.RADAR_FEISHU_WEBHOOK;
  if (!webhook) return false;
  if (typeof webhook !== 'string' || !WEBHOOK.test(webhook)) throw rejected('config','日报机器人 Webhook 格式错误');
  let payload;
  if (report) {
    try { payload = { msg_type: 'interactive', card: formatCard(report) }; }
    catch { throw rejected('render','飞书日报卡片生成失败'); }
  } else {
    if (typeof text !== 'string' || !text.trim()) throw new Error('日报文本为空');
    if (/[<>@]|:\/\/|www\./i.test(text.normalize('NFKC'))) throw new Error('日报包含链接或提醒标记');
    payload = { msg_type: 'text', content: { text } };
  }
  if (env.RADAR_FEISHU_SECRET) {
    payload.timestamp = String(Math.floor(Date.now() / 1000));
    payload.sign = createHmac('sha256', payload.timestamp + '\n' + env.RADAR_FEISHU_SECRET).digest('base64');
  }
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 20_000) throw rejected('oversize','日报超过飞书单条消息上限');
  let response;
  let result;
  try {
    response = await fetchImpl(webhook, {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) result = await response.json();
    else await response.body?.cancel();
  } catch (e) {
    if (e?.name === 'TimeoutError') throw rejected('timeout','飞书日报发送超时，结果待确认');
    throw rejected(response?.ok?'invalid-response':'network','飞书日报请求异常，结果待确认');
  }
  if (!response.ok) throw rejected('http-'+response.status,'飞书日报发送失败，HTTP ' + response.status);
  const code = result?.code ?? result?.StatusCode;
  if (code !== 0) {
    if (Number.isInteger(code) && Math.abs(code)<=999999999)
      throw rejected('provider-'+code,'飞书机器人返回异常，错误码 '+code);
    throw rejected('invalid-response','飞书机器人回执无效');
  }
  return true;
}
