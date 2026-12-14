import {writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {example} from './demo.mjs';
import {simulate} from './simulate.mjs';

// This document carries only traces from the three built-in, synthetic boards.
export function report() {
  const runs = [16,8,3].map(energy => simulate(example(energy)));
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>GameRader · 多订单模拟回放</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f5fa;color:#182440;font:15px/1.55 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1000px;margin:auto;padding:30px 20px}header,nav,.line,.order,.stats{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header,.line,.order{justify-content:space-between}h1{font-size:clamp(23px,4vw,31px);margin:2px 0}h2{font-size:17px;margin:0}
small,footer{color:#596886;font-size:13px}header small{font-weight:700;color:#5140ad;letter-spacing:.05em}
button,select{font:inherit;cursor:pointer;padding:9px 14px;border:1px solid #dce0ef;border-radius:10px;background:white;color:inherit}
button:disabled{opacity:.45;cursor:default}button:hover:enabled,select:hover{border-color:#6751dd}#play{color:white;background:#5841c9;border-color:#5841c9}
.stats{background:#182440;color:white;border-radius:17px;margin:17px 0;padding:18px 24px;justify-content:space-between}
.stats span{display:grid;color:#bfcae1;font-size:13px}.stats b{color:white;font-size:23px}.stats span:first-child b{color:#89eed8}
section{display:grid;grid-template-columns:1.15fr 1fr;gap:18px}article,aside{border-radius:18px;background:white;padding:21px;border:1px solid #e2e6f2}
#board{margin:15px 0;background:#e8ecf6;border-radius:17px;display:grid;grid-template-columns:repeat(5,1fr);padding:9px;gap:7px}
.tile{aspect-ratio:1;display:grid;place-content:center;justify-items:center;gap:2px;background:#fff;border-radius:11px;position:relative;font-weight:700;font-size:13px}
.tile.empty{background:#f1f4fb}.tile.locked{background:repeating-linear-gradient(135deg,#d1d9ec 0 6px,#dce3f1 6px 12px);color:#4e5e79}
.tile.hit{box-shadow:inset 0 0 0 3px #6049de;background:#f1edff}.tile.generator{background:#253656;color:white}
i{font-style:normal;display:inline-grid;place-items:center;width:1.5em;height:1.5em;font-size:21px;color:white;background:#08796f;border-radius:50%}
i.b{background:#b74a15;clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%);border-radius:0}
.generator i{border-radius:5px;clip-path:none}.order i{font-size:14px;margin-right:4px}
input{width:100%;margin:16px 0;accent-color:#5841c9;cursor:pointer}nav button{flex:1;white-space:nowrap;padding:9px 4px}
.order{border-bottom:1px solid #e9ecf4;padding:14px 0;gap:7px;font-size:14px}.order div{display:flex;gap:7px;flex:1;flex-wrap:wrap}
.order div span{display:inline-flex;align-items:center}.order strong{font-size:13px;color:#606c88}.done strong{color:#08796f}.target strong{color:#5841c9}
#reason{padding:15px;border-radius:14px;background:#f3f0ff;margin-top:18px;font-size:14px}
#why{margin:7px 0 0}code{display:block;color:#5841c9;font-size:12px;margin-top:5px}footer{margin:15px 0}#state{font-weight:700;color:#08796f}
@media(max-width:760px){main{padding:14px 10px}section{grid-template-columns:1fr;gap:12px}article,aside{padding:14px}
.stats{padding:12px 15px;gap:6px}.stats b{font-size:18px}.stats span{font-size:12px}#board{gap:4px;padding:6px}
.tile{font-size:11px}.tile i{font-size:16px}select{padding:5px 10px}nav{gap:5px}}
</style>
<main>
<header><div><small>GameRader　/　离线模拟</small><h1>多订单策略回放</h1></div>
<label>初始体力　<select id="mode"><option value="0">16 点</option><option value="1">8 点</option><option value="2">3 点</option></select></label></header>
<div class="stats"><span>剩余体力<b id="energy"></b></span><span>生产次数<b id="spawn"></b></span><span>合成次数<b id="merged"></b></span><span>已交订单<b id="total"></b></span></div>
<section><article>
<div class="line"><h2>合成棋盘</h2><small>紫框标出本步涉及的格子</small></div>
<div id="board"></div>
<div class="line"><span id="state"></span><small id="position"></small></div>
<input type="range" id="seek" aria-label="回放步数" min="0" value="0">
<nav><button id="reset">重置</button><button id="prev">上一步</button><button id="play">播放</button><button id="next">下一步</button></nav>
</article><aside>
<div class="line"><h2>订单需求</h2><small>保留 3 点体力</small></div><div id="orders"></div>
<div id="reason" aria-live="polite"><b id="action"></b><code id="intent"></code><p id="why"></p></div>
<footer>圆形和菱形代表两条物品链。数字表示等级，深色格是生产器，斜纹格不可用。</footer>
</aside></section>
<footer>三档体力使用相同的初始库存和订单。固定产出，每步重新规划。仅使用模拟数据，真实设备操作 0 次。</footer>
</main>
<script>
const runs=${JSON.stringify(runs)};
const $=id=>document.getElementById(id), text=(id,v)=>{$(id).textContent=String(v)};
let run=runs[0], k=0, timer;
const title={tapGenerator:'生产',mergeBestPair:'合成',submitReadyOrder:'交单'};
const glyph=c=>'<i class="'+(c.chain===1?'a':'b')+'">'+(c.kind==='generator'?'+':c.level)+'</i>';
const type=c=>c.chain===1?'圆形':'菱形';
function draw(){
  const {initial,steps}=run, cells=initial.cells.slice(), done=new Set();
  let p=0,m=0;
  for(const s of steps.slice(0,k)){
    for(const c of s.changes)cells[c.index]=c.after;
    if(s.consumed)done.add(s.order);
    else if(s.pair)m++;else p++;
  }
  const last=steps[k-1], end=k===steps.length;
  const hits=new Set(last?.changes.map(c=>c.index));
  if(last?.generator!=null)hits.add(last.generator);
  text('energy',last?.energyAfter??initial.energy);text('spawn',p);text('merged',m);text('total',done.size+' / '+initial.orders.length);
  $('board').innerHTML=cells.map((c,i)=>{
    const label=c.kind==='locked'?'锁定':c.kind==='empty'?'':c.kind==='item'?glyph(c)+type(c):glyph(c)+type(c)+' −'+c.energyCost;
    return '<div class="tile '+c.kind+(hits.has(i)?' hit':'')+'">'+label+'</div>';
  }).join('');
  $('orders').innerHTML=initial.orders.map(o=>{
    const delivered=done.has(o.id),target=last?.order===o.id;
    const demands=o.needs.map(n=>'<span>'+glyph(n)+type(n)+'</span>').join('');
    return '<div class="order '+(delivered?'done':target?'target':'')+'"><b>#'+o.id+'</b><div>'+demands+
      '</div><strong>'+(delivered?'✓ 已交付':target?'本步目标':'待处理')+'</strong></div>';
  }).join('');
  text('state',end?(run.stop==='complete'?'全部交付':'体力预算不足'):k?'回放中':'初始棋盘');
  text('position','第 '+k+' / '+steps.length+' 步');
  $('seek').max=steps.length;$('seek').value=k;$('prev').disabled=!k;$('next').disabled=end;
  text('action',last?title[last.intent]+' · 订单 #'+last.order:'优先交付现有物品');
  text('intent',last?.intent||'');
  let why='先找物品齐全的订单，再从可行方案中选择预计消耗体力较少的一单。';
  if(last?.consumed)why='需求已满足，取走 '+last.consumed.length+' 件物品并释放对应格子。';
  else if(last?.pair){
    const upgraded=cells[last.pair[1]];
    why='用两个 '+(upgraded.level-1)+' 级'+type(upgraded)+'合成一个 '+upgraded.level+' 级物品，无需体力。';
  }else if(last){
    why='缺少'+type(cells[last.destination])+'物品，生产一个 1 级物品，本步消耗 '+(last.energyBefore-last.energyAfter)+' 点体力。';
  }
  if(end&&run.stop==='energy')why+='扣除预留的 3 点体力后，剩余预算不足以完成下一单。';
  text('why',why);
}
function pause(){clearInterval(timer);timer=undefined;text('play','播放')}
function move(n){pause();k=Math.max(0,Math.min(run.steps.length,n));draw()}
$('mode').onchange=()=>{run=runs[Number($('mode').value)];move(0)};
$('prev').onclick=()=>move(k-1);$('next').onclick=()=>move(k+1);
$('seek').oninput=()=>move(Number($('seek').value));$('reset').onclick=()=>move(0);
$('play').onclick=()=>{
  if(timer!==undefined)return pause();
  if(k===run.steps.length)move(0);
  text('play','暂停');
  timer=setInterval(()=>{k++;draw();if(k===run.steps.length)pause()},1150);
};
draw();
</script></html>`;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv.length!==3) throw Error('Expected a new HTML file path');
  writeFileSync(process.argv[2],report(),{flag:'wx',mode:0o600});
}
