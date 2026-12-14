import test from 'node:test';
import assert from 'node:assert/strict';
import { renderDashboard } from '../dashboard.mjs';

const game = { id: 'yumtopia', name: 'Yumtopia', pkg: 'com.merge.foodie.cooking.restaurant' };
const days = ['2026-12-15', '2026-12-14'];
const url = 'https://play.google.com/store/apps/eventdetails/123';
const event = { id: '123', title: 'Winter', detail: 'Get cards', start: '', end: 'Ends in 2d', url, status: 'new' };
const item = { game, source: 'store', at: '2026-12-13T19:07:00Z', error: '', events: [event] };
const render = entries => renderDashboard({ days, report: { country: 'US', day: days[1], entries } });

test('renders a CSP-friendly date query and one CSS filter per game, across sources', () => {
  const entries = Array.from({ length: 5 }, (_, id) => ({
    ...item, game: { ...game, id: String(id), name: 'Game ' + id },
  }));
  const html = render([...entries, { ...entries[2], source: 'screen' }]);
  assert.match(html, /<form method="get" action="\/">/);
  assert.match(html, /<select name="day"[^>]*><option value="2026-12-15">.*<option value="2026-12-14" selected>/);
  assert.equal((html.match(/type="radio"/g) || []).length, 6);
  assert.equal((html.match(/<article class="game-2">/g) || []).length, 2);
  assert.ok(html.includes('#filter-3:checked~section article:not(.game-2){display:none}'));
  assert.match(html, /云手机画面/);
  assert.match(html, /12\/14 03:07/);
  assert.match(html, /Ends in 2d/);
  assert.doesNotMatch(html, /<script|<img|<link|<iframe|@import|url\(/i);
});

test('counts distinct observation states without treating unseen or failed collections as ended', () => {
  const events = ['new', 'baseline', 'same', 'changed', 'back', 'unseen'].map(status => ({ ...event, status }));
  const html = render([{ ...item, events }, { ...item, error: '访问异常' }]);
  assert.match(html, /本日可见<\/dt><dd>5<\/dd>/);
  for (const label of ['新增', '内容变化', '再次出现', '本次未见', '采集异常']) {
    assert.ok(html.includes('<dt>' + label + '</dt><dd>1</dd>'));
  }
  assert.match(html, /首次记录/);
  assert.match(html, /无法确认是否已结束/);
  assert.match(html, /上次记录/);
  assert.match(html, /采集未完成 · 访问异常/);
  assert.match(render([]), /当天暂无采集记录/);
  assert.match(render([{ ...item, events: [] }]), /没有可确认的活动记录/);
});

test('escapes all untrusted fields, including class selectors, date values and long descriptions', () => {
  const bad = '"></style><script>evil()</script>';
  const dirty = {
    ...item, game: { id: bad, name: bad }, at: bad,
    events: [{ ...event, title: bad, detail: bad.repeat(10), start: bad, end: bad, status: bad }],
  };
  const report = { country: bad, day: bad, entries: [dirty, { ...dirty, error: bad }] };
  const html = renderDashboard({ days: [...days, bad], report });
  assert.doesNotMatch(html, /<script|evil\(\)<\/script>/);
  assert.match(html, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);
  assert.match(html, /待核对/);
  assert.match(html, /采集时间未知/);
  assert.match(html, /<details>/);
});

test('only links to canonical Google Play event pages from store observations', () => {
  const urls = [
    url + '?continue=example.invalid#fragment',
    'javascript:bad()', 'http://play.google.com/store/apps/eventdetails/123',
    'https://play.google.com.evil.org/store/apps/eventdetails/123',
    'https://user@play.google.com/store/apps/eventdetails/123',
    'https://play.google.com/redirect', url + '/more',
  ];
  const events = urls.map(url => ({ ...event, url }));
  const html = render([{ ...item, events }, { ...item, source: 'screen' }]);
  assert.deepEqual([...html.matchAll(/href="([^"]+)"/g)].map(m => m[1]), [url + '?hl=en&amp;gl=US']);
  assert.match(html, /rel="noopener noreferrer"/);
});
