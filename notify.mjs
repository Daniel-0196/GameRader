import { createHmac } from 'node:crypto';

const WEBHOOK = /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[\da-fA-F]{8}-(?:[\da-fA-F]{4}-){3}[\da-fA-F]{12}$/;
const STATUS = new Map([
  ['new', '新增'], ['changed', '有变化'], ['back', '再次出现'],
  ['unseen', '本次未见，结束待确认'], ['baseline', '首次记录'],
]);

// Store metadata and screenshots are untrusted. Send plain text only, with
// no remote links, notification tags or additional lines from those fields.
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
      notes.push('采集失败 · ' + heading + '，排期待核实');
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

  const priority = [...STATUS.keys()];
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

// The caller owns scheduling and deduplication. A timeout may mean the bot
// already accepted the message, so never replay a POST here.
export async function sendBrief(text, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const webhook = env.RADAR_FEISHU_WEBHOOK;
  if (!webhook) return false;
  if (typeof webhook !== 'string' || !WEBHOOK.test(webhook)) throw new Error('日报机器人 Webhook 格式错误');
  if (typeof text !== 'string' || !text.trim()) throw new Error('日报文本为空');
  if (/[<>@]|:\/\/|www\./i.test(text.normalize('NFKC'))) throw new Error('日报包含链接或提醒标记');
  const payload = { msg_type: 'text', content: { text } };
  if (env.RADAR_FEISHU_SECRET) {
    payload.timestamp = String(Math.floor(Date.now() / 1000));
    payload.sign = createHmac('sha256', payload.timestamp + '\n' + env.RADAR_FEISHU_SECRET).digest('base64');
  }
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 20_000) throw new Error('日报超过飞书单条消息上限');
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
    throw new Error(e?.name === 'TimeoutError' ? '飞书日报发送超时，结果待确认' : '飞书日报请求异常，结果待确认');
  }
  if (!response.ok) throw new Error('飞书日报发送失败，HTTP ' + response.status);
  const code = result?.code ?? result?.StatusCode;
  if (code !== 0) throw new Error('飞书机器人返回异常' + (Number.isInteger(code) ? '，错误码 ' + code : ''));
  return true;
}
