import test from 'node:test';
import assert from 'node:assert/strict';
import { collectStore } from '../store.mjs';

const game = { pkg: 'com.sample.one' };
const origin = 'https://play.google.com/store/apps/';
const canonical = path => `<link rel="canonical" href="${origin}${path}">`;
const heading = '<header><div><span>Events &amp; offers</span></div></header>';
const card = (id, when) => `<a href="/store/apps/eventdetails/${id}"><div><div>${when}</div></div><div>Offer</div></a>`;
const listing = cards => `${canonical('details?id=com.sample.one&amp;hl=en')}
  <script>${heading}${card('9', 'Ends in 10h')}</script>
  <c-wiz>${heading}${cards}</c-wiz><header>Ratings and reviews</header>${card('7', 'Ends on 09/09')}`;
const event = (id, pkg = game.pkg) => `${canonical('eventdetails/' + id)}
  <meta property="og:title" content="A &amp; B &#x1F380;">
  <meta content="Don&#39;t miss it!" property="og:description">
  <a href="/store/apps/details?id=${pkg}">Game</a>`;
function stub(...pages) {
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    const next = pages.shift();
    assert.notEqual(next, undefined);
    return next instanceof Response ? next : new Response(next, { headers: { 'Content-Type': 'text/html' } });
  };
  return { urls, fetchImpl };
}

test('keeps large IDs exact, decodes metadata, preserves displayed dates and ignores reviews/duplicate cards', async () => {
  const id = '4831508814801938712';
  const source = stub(listing(card(id, 'Ends on 01/03').repeat(2) + card('2', 'Begins in 8h')
    + card('3', 'Update available')), event(id), event('2'), event('3'));
  const result = await collectStore(game, source);
  assert.deepEqual(source.urls, [origin + 'details?id=com.sample.one&hl=en&gl=US',
    ...[id, '2', '3'].map(k => origin + 'eventdetails/' + k + '?hl=en&gl=US')]);
  assert.deepEqual(result[0], { id, title: 'A & B 🎀', detail: "Don't miss it!", start: '', end: 'Ends on 01/03', url: source.urls[1] });
  assert.equal(result[1].start, 'Begins in 8h');
  assert.equal(result[1].end, '');
  assert.equal(result[2].start + result[2].end, '');
});

test('retains market, never follows parameters supplied by the listing', async () => {
  const source = stub(listing(card('5?gl=GB', 'Ends in 3 days')), event('5'));
  const [item] = await collectStore(game, { ...source, country: 'SG' });
  assert.equal(item.url, origin + 'eventdetails/5?hl=en&gl=SG');
  assert.equal(item.end, 'Ends in 3 days');
});

test('rejects mismatched listing, event or owner and never exposes a partial batch', async () => {
  const one = listing(card('1', ''));
  await assert.rejects(collectStore(game, stub(one.replace(game.pkg, 'com.other'))), /归属/);
  await assert.rejects(collectStore(game, stub(one, event('2'))), /归属/);
  await assert.rejects(collectStore(game, stub(listing(card('1', '') + card('2', '')), event('1'), event('2', 'com.other'))), /不属于/);
});

test('unrecognized and empty pages, throttling, and oversized input fail closed', async () => {
  await assert.rejects(collectStore(game, stub(listing(''))), /排期未知/);
  await assert.rejects(collectStore(game, stub(listing(card('5', '')).split('</c-wiz>')[0])), /不完整/);
  await assert.rejects(collectStore(game, stub(canonical('details?id=' + game.pkg))), /排期未知/);
  await assert.rejects(collectStore(game, stub(new Response('', { status: 429 }))), /HTTP 429/);
  await assert.rejects(collectStore(game, stub('x'.repeat(4 * 1024 * 1024 + 1))), /上限/);
});

test('rejects off-site links and malformed package/market before additional requests', async () => {
  const source = stub(listing(card('5', '').replace('href="/', 'href="https://other.invalid/')));
  await assert.rejects(collectStore(game, source), /来源/);
  await assert.rejects(collectStore({ pkg: 'x?gl=FR' }, source), /包名/);
  await assert.rejects(collectStore(game, { ...source, country: 'GB&id=x' }), /地区/);
  assert.equal(source.urls.length, 1);
});
