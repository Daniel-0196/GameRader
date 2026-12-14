import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {report} from '../strategy/report.mjs';

function page() {
  const html=report();
  assert.doesNotMatch(html,/https?:|\bsrc=|\bfetch\s*\(/i);
  assert.match(html,/真实设备操作 0 次/);
  const dom=Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([,id])=>[id,{}]));
  let tick;
  runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1],{
    document:{getElementById:id=>dom[id]},
    setInterval(fn){tick=fn;return 1;},clearInterval(){tick=undefined;},
  },{timeout:1000});
  return {dom,tick:()=>tick?.(),playing:()=>Boolean(tick)};
}

test('standalone simulation exposes all budgets, final totals and reversible playback',()=>{
  const {dom:d}=page();
  for (const [mode,start,end,total] of [[0,16,4,4],[1,8,5,3],[2,3,3,2]]) {
    d.mode.value=String(mode);
    d.mode.onchange();
    assert.equal(d.energy.textContent,String(start));
    const board=d.board.innerHTML;
    assert.equal(board.match(/class="tile /g).length,20);
    assert.ok(d.prev.disabled);
    d.next.onclick();
    assert.equal(d.intent.textContent,'submitReadyOrder');
    assert.notEqual(d.board.innerHTML,board);
    d.prev.onclick();
    assert.equal(d.board.innerHTML,board);
    d.seek.value=d.seek.max;
    d.seek.oninput();
    assert.equal(d.energy.textContent,String(end));
    assert.equal(d.total.textContent,total+' / 4');
    assert.equal(d.state.textContent,mode?'体力预算不足':'全部交付');
    assert.ok(d.next.disabled);
    d.reset.onclick();
    assert.equal(d.board.innerHTML,board);
    assert.equal(d.total.textContent,'0 / 4');
    assert.equal(d.energy.textContent,String(start));
  }
});

test('timer stops on pause, seek, reset, mode change and final delivery',()=>{
  const {dom:d,tick,playing}=page();
  d.play.onclick();
  tick();
  assert.equal(d.seek.value,1);
  d.play.onclick();
  assert.equal(playing(),false);
  for (const action of [d.seek.oninput,d.reset.onclick,()=>{d.mode.value='0';d.mode.onchange();}]) {
    d.play.onclick();
    assert.ok(playing());
    action();
    assert.equal(playing(),false);
  }
  d.play.onclick();
  for(let k=0;k<d.seek.max;k++)tick();
  assert.equal(playing(),false);
  assert.equal(d.spawn.textContent,'8');
  assert.equal(d.merged.textContent,'9');
  assert.equal(d.total.textContent,'4 / 4');
  d.play.onclick();
  assert.equal(d.seek.value,0);
  assert.ok(playing());
});
