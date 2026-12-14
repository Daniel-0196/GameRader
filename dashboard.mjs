const states = new Map([
  ['new', '新增'], ['changed', '内容变化'], ['back', '再次出现'],
  ['unseen', '本次未见'], ['baseline', '首次记录'], ['same', '无变化'],
]);
const entities = { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' };
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => entities[c]);
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function timestamp(at) {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return '采集时间未知';
  return `<time datetime="${new Date(time).toISOString()}">${clock.format(time)}</time>`;
}

// Rebuild links from an allowlisted path. Never echo query strings or fragments.
function sourceLink(raw, market) {
  const u = typeof raw === 'string' && URL.parse(raw);
  if (!u || u.protocol !== 'https:' || u.origin !== 'https://play.google.com' ||
      u.username || u.password || !/^\/store\/apps\/eventdetails\/\d{1,24}$/.test(u.pathname)) return '';
  const url = u.origin + u.pathname + (market ? '?hl=en&gl=' + market : '');
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">活动原页 ↗</a>`;
}

function row(event, market, store) {
  const { title, detail, start, end, url } = event;
  const status = states.has(event.status) ? event.status : 'unknown';
  const timing = [
    start && `<span>开始 <bdi>${esc(start)}</bdi></span>`,
    end && `<span>结束 <bdi>${esc(end)}</bdi></span>`,
  ].filter(Boolean).join('') || '<span>未识别到时间</span>';
  const desc = !detail ? '' : detail.length > 150
    ? `<details><summary>查看活动说明</summary><p>${esc(detail)}</p></details>`
    : `<p>${esc(detail)}</p>`;
  return `<li><span class="badge ${status}">${states.get(status) ?? '待核对'}</span>
    <div><h3><bdi>${esc(title)}</bdi></h3>${desc}</div>
    <div class="timing">${status === 'unseen' ? '<small>上次记录</small>' : ''}${timing}</div>
    <div class="link">${store ? sourceLink(url, market) : ''}</div></li>`;
}

function section(entry, index, market) {
  const { game, source, events, at, error } = entry;
  const store = source === 'store';
  let contents;
  if (error) {
    contents = `<p class="error">采集未完成 · ${esc(error)}</p>`;
  } else if (!events.length) {
    contents = '<p class="blank">没有可确认的活动记录</p>';
  } else {
    contents = `<ul>${events.map(event => row(event, market, store)).join('')}</ul>`;
  }
  return `<article class="game-${index}"><header>
    <h2>${esc(game.name)}</h2><span>${store ? 'Google Play' : '云手机画面'}</span>
    ${timestamp(at)}</header>${contents}</article>`;
}

function datePicker(days, day) {
  const dates = [...new Set([day, ...days])].filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse();
  if (dates.length < 2) return '';
  const options = dates.map(d => `<option value="${d}"${d === day ? ' selected' : ''}>${d}</option>`);
  return `<form method="get" action="/"><label for="day">历史日期</label>
    <select name="day" id="day">${options.join('')}</select><button>查看</button></form>`;
}

export function renderDashboard({ days = [], report, exportEvidence = false }) {
  const { day = '', country, entries = [] } = report ?? {};
  const market = typeof country === 'string' && /^[A-Z]{2}$/.test(country) ? country : '';
  const games = new Map(entries.map(e => [e.game.id, e.game.name]));
  const ids = [...games.keys()];
  const events = entries.filter(e => !e.error).flatMap(e => e.events);
  const errors = entries.filter(e => e.error).length;
  const seen = events.filter(e => e.status !== 'unseen').length;
  const metrics = [
    ['本日可见', seen],
    ...['new', 'changed', 'back', 'unseen'].map(k => [states.get(k), events.filter(e => e.status === k).length]),
    ['采集异常', errors],
  ].map(([label, n]) => `<div><dt>${label}</dt><dd>${n}</dd></div>`).join('');
  const filters = ['全部游戏', ...games.values()].map((label, i) =>
    `<input type="radio" name="game" id="filter-${i}"${i === 0 ? ' checked' : ''}><label for="filter-${i}">${esc(label)}</label>`
  ).join('');
  // Selectors contain only local numeric indexes, never remote game IDs.
  const rules = ids.map((_, i) => `#filter-${i + 1}:checked~section article:not(.game-${i}){display:none}`).join('\n');
  const cards = entries.map(e => section(e, ids.indexOf(e.game.id), market)).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">
<title>GameRadar · ${esc(day)} 竞品活动</title><style>${styles}\n${rules}</style></head>
<body><main><div class="mast"><strong>Game<span>Radar</span></strong><span>商店地区 ${market || '未指定'}　·　北京时间</span></div>
<div class="heading"><h1>竞品活动 <span>${esc(day)}</span></h1>${datePicker(days, day)}</div>
${entries.length ? `<dl aria-label="当日全部游戏统计">${metrics}</dl>
<p class="note">上方统计涵盖全部游戏，按来源分别计算，首次记录不计入新增。本次未见仅表示这次未观察到该活动，无法确认是否已结束。</p>
<div class="filters" role="group" aria-label="筛选游戏">${filters}<section>${cards}</section></div>`
    : '<p class="blank">当天暂无采集记录，可切换历史日期查看。</p>'}
<footer>采集时间使用北京时间。活动日期与倒计时保留来源在采集时的显示，实际排期可能随地区、账号或版本变化。
${exportEvidence ? `<a href="/play-evidence.json?day=${encodeURIComponent(day)}" download>下载 play-cli 实机观察摘要</a>` : ''}</footer>
</main></body></html>`;
}

const styles = `
:root{color-scheme:light;--bg:#f4f6f9;--paper:#fff;--ink:#16283e;--soft:#596a7d;--edge:#dde4eb;--action:#006c61;--accent:#085c57}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere}
main{max-width:1150px;margin:auto;padding:0 30px 40px}
h1,h2,h3,p,dl,dd,ul{margin:0}
.mast,.heading,form,header,.filters{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.mast,.heading{justify-content:space-between}
.mast{padding:18px 0;border-bottom:1px solid var(--edge);font-size:13px;color:var(--soft)}
strong{font-weight:800;color:var(--ink);font-size:22px;letter-spacing:-.8px}
strong span,a,summary{color:var(--action)}
.heading{margin:26px 0 18px}
h1{font-size:27px}
h1 span{font-weight:450;font-size:21px;color:var(--soft);margin-left:6px;white-space:nowrap}
form,button,select,.filters>label{font-size:14px}
form,header,.note,footer,.timing,p{color:var(--soft)}
select,button,.filters>label{border:1px solid var(--edge);border-radius:8px;background:var(--paper);padding:7px 12px;color:var(--ink);cursor:pointer;min-height:37px}
button,.filters>input:checked+label{background:var(--accent);color:white;border-color:var(--accent)}
select:hover,button:hover,.filters>label:hover{border-color:var(--action)}
:focus-visible,.filters>input:focus-visible+label{outline:3px solid var(--action);outline-offset:3px}
dl{display:grid;grid-template-columns:repeat(6,1fr);background:#142c42;color:white;padding:22px 8px;border-radius:14px;row-gap:16px}
dl div{border-left:1px solid #395067;text-align:center}
dl div:first-child{border:none}
dt{font-size:13px;color:#cbdae6}
dd{font-size:30px;font-weight:650;line-height:1.3;font-variant-numeric:tabular-nums}
dl div:first-child dd{color:#74eac9}
.note,footer{font-size:13px;margin:12px 0 22px}
.filters{gap:7px}
.filters>input{position:absolute;width:1px;height:1px;opacity:0}
section{flex:1 1 100%;min-width:0}
article,.blank{background:var(--paper);border:1px solid var(--edge);border-radius:14px;margin:10px 0 15px}
header{padding:15px 20px;font-size:13px}
h2{color:var(--ink);font-size:18px}
time{margin-left:auto;font-variant-numeric:tabular-nums}
ul{padding:0;list-style:none}
li{display:grid;align-items:start;grid-template-columns:78px minmax(0,1fr) minmax(158px,21%) 74px;gap:12px;padding:18px 20px;border-top:1px solid var(--edge)}
h3{font-size:15px;font-weight:640}
li p,details{margin-top:5px;font-size:14px}
summary{cursor:pointer}
.badge{font-size:12px;line-height:22px;border-radius:6px;background:#edf1f5;color:#45576b;padding:0 8px;justify-self:start;white-space:nowrap}
.new,.back{background:#d5f6e9;color:#086049}
.changed{background:#e3edff;color:#1e51a0}
.unseen,.error{background:#fff0dd;color:#884809}
.timing,.link{font-size:13px;line-height:1.8}
.timing span,.timing small{display:block}
.timing bdi{color:var(--ink)}
.link{text-align:right}
a{text-decoration:none;white-space:nowrap}
a:hover{text-decoration:underline}
.error,.blank{padding:18px 20px}
article .blank,.error{border-radius:0 0 14px 14px;margin:0;border:0;border-top:1px solid var(--edge)}
@media(max-width:760px){
  main{padding:0 15px 28px}
  .heading{margin:17px 0}
  dl{grid-template-columns:repeat(3,1fr);padding:16px 0}
  dl div:nth-child(4){border:0}
  dd{font-size:25px}
  header,li{padding:13px 15px}
  li{grid-template-columns:minmax(0,1fr) auto;gap:8px}
  li>div:first-of-type{grid-column:1/-1;grid-row:2}
  .link{grid-area:1/2}
  .timing{grid-column:1/-1}
  .timing span{display:inline-block;margin-right:12px}
  .filters>label{padding:7px 9px;font-size:13px}
}
@media(prefers-color-scheme:dark){
  :root{color-scheme:dark;--bg:#10181f;--paper:#19232e;--ink:#e7edf6;--soft:#afbed1;--edge:#324053;--action:#6ce3c6;--accent:#126d60}
}
`;
