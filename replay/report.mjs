// Offline review only. Media URLs are fixed siblings of the HTML file.
export function report(data) {
  const payload = JSON.stringify(data).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'">
<title>Yumtopia · 合成回放</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f5f6fa;color:#19243b;font:15px/1.6 system-ui,"PingFang SC",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1020px;padding:32px 24px;margin:auto}
header,.row,nav,.event{display:flex;align-items:center;justify-content:space-between;gap:12px}
small,p,.sub{font-size:13px;color:#58657c}
h1{font-size:clamp(23px,4vw,32px);margin:4px 0 12px;letter-spacing:-.6px}
h2{font-size:16px;margin:0}p{margin:8px 0}
.brand{color:#4748bc;font-size:12px;font-weight:750;letter-spacing:1.6px}
button{font:inherit;color:inherit;background:none;cursor:pointer;border:1px solid transparent;border-radius:10px;padding:9px}
button:hover{background:#f1f2fc}
:focus-visible{outline:3px solid #2868ec;outline-offset:3px}
nav{background:#e7eaf2;border-radius:14px;padding:5px;gap:3px;margin:4px 0 20px}
nav button{flex:1;font-size:14px;color:#52607a}
nav [aria-pressed=true]{background:white;color:#4646b4;font-weight:650;box-shadow:0 1px 4px #13254b16}
article{display:grid;grid-template-columns:minmax(240px,34%) 1fr;gap:24px;align-items:start}
video{width:100%;aspect-ratio:9/16;background:#172038;border-radius:18px;display:block}
section{background:white;border:1px solid #e2e5ed;border-radius:18px;padding:22px;min-width:0}
strong{font-size:21px}
#status{padding:4px 11px;border-radius:20px;font-weight:650;font-size:13px}
#plot{height:32px;border-radius:7px;margin-top:10px;position:relative}
#plot i{position:absolute;height:42px;top:-5px;width:3px;background:#182433;box-shadow:0 0 0 1px white;pointer-events:none}
#seek{margin:0;position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}
#plot:focus-within{outline:3px solid #2868ec;outline-offset:3px}
#key{display:flex;gap:7px 15px;flex-wrap:wrap;margin-top:15px;font-size:12px;color:#536078}
#key span:before,.event b:before{content:'';display:inline-block;background:var(--tone);width:9px;height:9px;border-radius:50%;margin-right:6px}
hr{border:0;border-top:1px solid #e7eaf1;margin:20px 0}
#events{margin-top:10px;max-height:240px;overflow:auto}
.event{font-size:14px;width:100%;background:#f7f8fc;margin-bottom:6px;padding:12px;gap:8px}
.event b{font-weight:600;flex:1;text-align:left}
.event time{color:#4646b4;font-weight:600}
.event[aria-current=true]{border-color:#999bdf;background:#f2f2ff}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:12px 0}
.stats strong{display:block}
.note{padding:12px 15px;background:#eef1f9;border-radius:12px;margin:16px 0 0}
@media(max-width:740px){
main{padding:18px 12px}article{display:block}video{max-width:min(75vw,32vh);margin:0 auto 16px}
nav button{padding:8px 3px;font-size:12px}section{padding:16px}.event{font-size:13px}
.stats strong{font-size:17px}header small{display:none}
}
</style>
<main>
<header><span class="brand">GAMERADER &nbsp; / &nbsp; 离线分析</span><small id="total"></small></header>
<h1>Yumtopia · 合成回放</h1>
<nav aria-label="选择录像"></nav>
<article>
<video id="movie" controls playsinline preload="auto" aria-label="实机原始录像"></video>
<section>
<div class="row"><h2>逐帧识别</h2><span id="status"></span></div>
<p class="row"><span id="position"></span><span id="length"></span></p>
<div id="plot"><i id="cursor"></i><input type="range" id="seek" min="0" step="1" aria-label="定位录像时间"></div>
<div id="key"></div>
<hr>
<div id="agent" hidden>
<div class="row"><h2>这段录像里的决策</h2><small>仅推演 · 零触控</small></div>
<div class="stats">
<div><small>建议合成</small><strong id="plans"></strong></div>
<div><small>看到升级</small><strong id="upgrades"></strong></div>
<div><small>忽略重复高亮</small><strong id="duplicates"></strong></div>
</div>
<p id="stopReason"></p><hr>
</div>
<div class="row"><h2>关键画面</h2><small>选中一行定位到原片</small></div>
<div id="events"></div>
<p>格子从左上角开始，行、列均从 1 计数。候选只表示识别到一对物品，升级只表示画面中观察到了变化。回放不执行操作。</p>
<hr>
<h2>全部片段的识别耗时</h2>
<div class="stats">
<div><small>识别帧数</small><strong id="count"></strong></div>
<div><small>中位数 P50</small><strong id="median"></strong></div>
<div><small>P95</small><strong id="tail"></strong></div>
</div>
<p>只计算单帧识别，不含视频解码、设备传输和操作等待。</p>
<div id="review" hidden><hr><h2>人工标注区间核对</h2><p id="labels"></p></div>
<div id="study" hidden><hr><h2>采样时机对升级识别的影响</h2><p id="timings"></p></div>
<div id="lab" hidden><hr><h2>GameLab 独立对照</h2><p id="labStats"></p></div>
</section>
</article>
<p class="note">原片保留在本机。遮挡或未知画面会暂停判断。相同候选重复出现不代表多次合成，画面变化也不能证明输入由谁执行。</p>
</main>
<script>
const data = ${payload};
const names = new Map([['sample','新录像'],['pilot','开场'],['kitchen','进厨房'],['guide1','首次引导'],['merge1','首次合成'],['guide2','再次引导']]);
const states = new Map([
  ['skipped',['未采样','#ebeff8']],['outside',['场景外','#d6ddea']],['blocked',['遮挡或未知','#efbc71']],
  ['warming',['等待稳定','#7dbce5']],['transition',['过渡','#b89bda']],
  ['candidate',['合成候选','#787be5']],['upgrade',['观察到升级','#29bb97']]
]);
const $ = id => document.getElementById(id);
const video = $('movie'), slider = $('seek'), nav = document.querySelector('nav');
const seconds = ms => (ms / 1000).toFixed(2) + ' 秒';
const cell = i => (1 + Math.floor(i / 7)) + '行' + (1 + i % 7) + '列';
const clips = data.clips.filter(c => names.has(c.id));
$('total').textContent = clips.length + ' 段实机录像 · 仅回放';
$('count').textContent = data.analysedFrames;
$('median').textContent = data.p50Ms.toFixed(2) + ' ms';
$('tail').textContent = data.p95Ms.toFixed(2) + ' ms';
if (data.review) {
  $('review').hidden = false;
  $('labels').textContent = data.review.negativeFrames + ' 帧非操作画面未报候选，' +
    data.review.candidateFrames + ' 帧清晰画面匹配预期。原片中观察到 ' + data.review.visualUpgrades + ' 次升级。';
}
if (data.sampling) {
  $('study').hidden = false;
  const s = data.sampling;
  $('timings').textContent = '在同一段首次合成录像上模拟 ' + s.offsets + ' 个起点。固定每秒取 10 帧时有 ' +
    s.fixed10 + ' 个起点能看到升级。通常每秒取 8 帧，拖动或结果出现后逐帧检查，有 ' + s.adaptive8 +
    ' 个起点能看到升级。这个对比仅适用于当前片段。';
}
if (data.lab) {
  $('lab').hidden = false;
  const {intent,steps,changed,confirmed} = data.lab;
  $('labStats').textContent = intent === 'cellDrag'
    ? '另一次测试有 ' + steps + ' 步棋盘拖动，其中 ' + changed + ' 步记录到棋盘版本增加。版本变化不能单独证明合成。'
    : '另一次测试有 ' + steps + ' 步合成意图，其中 ' + confirmed + ' 步有完整的执行证据。';
}
for (const [name,color] of states.values()) {
  if (name === '未采样' && data.mode !== 'adaptive') continue;
  const label = document.createElement('span');
  label.style.setProperty('--tone',color);
  label.textContent = name;
  $('key').append(label);
}
const reasons = new Map([
  ['no-candidate','没有看到连续稳定的合成对。'],
  ['awaiting-upgrade','录像结束时仍缺少上次建议对应的升级画面，停止推演。'],
  ['awaiting-next-guide','已观察到升级，录像结束时没有下一对候选。'],
  ['upgrade-timeout','等待升级超过 5 秒，停止推演。'],
  ['next-guide-timeout','升级后 5 秒内没有看清下一步。'],
  ['observation-gap','两次观察间隔超过 500 毫秒。'],
  ['guide-lost','上一步尚未核实，引导已经消失。'],
  ['missing-stability','没有看到足够长的连续稳定画面。'],
  ['unmatched-upgrade','升级出现在未提出建议的位置。'],
  ['changed-without-upgrade','候选已切换，但还没有看到升级。'],
  ['unrelated-pair','后续候选与原来的目标格不相连。']
]);
let clip;
function sync() {
  const ms = Math.round(video.currentTime * 1000);
  const frame = clip.frames.findLast(f => f.ms <= ms);
  const [name,color] = states.get(frame?.state) || ['等待画面','#d6ddea'];
  $('status').textContent = name;
  $('status').style.background = color + '36';
  $('position').textContent = seconds(ms) + ' / ' + seconds(clip.durationMs);
  $('cursor').style.left = Math.min(100,ms / clip.durationMs * 100) + '%';
  slider.value = ms;
  slider.setAttribute('aria-valuetext',seconds(ms));
  clip.events.forEach((ev,i) => $('events').children[i].setAttribute('aria-current',Math.abs(ms - ev.ms) < 50));
}
function seek(ms) {
  video.pause();
  video.currentTime = ms / 1000;
  sync();
}
function select(c) {
  clip = c;
  const analysis = data.shadow?.clips.find(s => s.id === c.id);
  $('agent').hidden = !analysis;
  if (analysis) {
    $('plans').textContent = analysis.suggestions.length;
    $('upgrades').textContent = analysis.visualUpgrades;
    $('duplicates').textContent = analysis.duplicateWindows;
    $('stopReason').textContent = seconds(analysis.stop.ms) + ' · ' +
      (reasons.get(analysis.stop.reason) || '证据不足，停止推演。');
  }
  [...nav.children].forEach((b,i) => b.setAttribute('aria-pressed', clips[i] === c));
  video.pause();
  video.src = c.id + '.mp4';
  slider.max = c.durationMs;
  $('length').textContent = c.frames.length + ' 帧';
  const bands = c.frames.map((f,i) => {
    const end = c.frames[i+1]?.ms ?? c.durationMs;
    return states.get(f.state)[1] + ' ' + (f.ms / c.durationMs * 100) + '% ' + (end / c.durationMs * 100) + '%';
  });
  $('plot').style.background = bands.length ? 'linear-gradient(to right,' + bands.join(',') + ')' : '#d6ddea';
  $('events').replaceChildren();
  if (!c.events.length) $('events').textContent = '本段未记录合成候选或升级。';
  for (const ev of c.events) {
    const button = document.createElement('button');
    button.className = 'event';
    const [name,color] = states.get(ev.kind);
    button.style.setProperty('--tone',color);
    const time = document.createElement('time'), label = document.createElement('b');
    time.textContent = seconds(ev.ms);
    const suggested = analysis?.suggestions.some(s => s.ms === ev.ms);
    label.textContent = suggested ? '建议合成' : name;
    button.append(time,label,ev.pair.map(cell).join(' → '));
    button.onclick = () => seek(ev.ms);
    $('events').append(button);
  }
  sync();
}
for (const c of clips) {
  const b = document.createElement('button');
  b.textContent = names.get(c.id);
  b.onclick = () => select(c);
  nav.append(b);
}
slider.oninput = () => seek(Number(slider.value));
video.ontimeupdate = video.onseeked = video.onloadedmetadata = sync;
video.onplay = function tick() {
  sync();
  if (!video.paused && !video.ended) requestAnimationFrame(tick);
};
select(clips.find(c => c.id === 'merge1') || clips[0]);
</script></html>`;
}
