const ORIGIN = 'https://play.google.com';
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_EVENTS = 20;

// These are public HTML pages, not an API. A failed or unrecognizable snapshot
// must never replace the last known list with an empty/partial one.
async function getPage(url, fetchImpl) {
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(15_000),
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'text/html', 'Accept-Language': 'en-US,en;q=0.9' },
  });
  if (!response.ok || !response.body || !/^text\/html\b/i.test(response.headers.get('content-type'))) {
    await response.body?.cancel();
    throw new Error(`Google Play 返回异常页面 (HTTP ${response.status})`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error('Google Play 页面超出读取上限');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8')
    .replace(/<!--[^]*?-->|<(script|style)\b[^>]*>[^]*?<\/\1\s*>/gi, '');
}

function decode(value) {
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-fA-F]{1,6});/g, (_, key) => {
    if (!key.startsWith('#')) return entities[key];
    const n = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? '�' : String.fromCodePoint(n);
  }).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
}

function attrs(tag) {
  return Object.fromEntries(Array.from(tag.matchAll(/\s([\w-]+)\s*=\s*(["'])(.*?)\2/gs),
    ([, key, , value]) => [key.toLowerCase(), decode(value)]));
}

function playURL(href) {
  const url = new URL(href, ORIGIN);
  if (url.origin !== ORIGIN || url.username || url.password) throw new Error('Google Play 链接来源异常');
  return url;
}

function checkPage(html, path, pkg) {
  const link = Array.from(html.matchAll(/<link\b[^>]*>/gi), ([tag]) => attrs(tag))
    .find(a => a.rel === 'canonical');
  const url = playURL(link?.href || '/');
  if (url.pathname !== path || (pkg && url.searchParams.get('id') !== pkg)) {
    throw new Error('Google Play 页面归属不符');
  }
}

function eventList(html, pkg) {
  checkPage(html, '/store/apps/details', pkg);
  const heading = />\s*Events\s*(?:&amp;|&)\s*offers\s*<\/span>\s*<\/div>\s*<\/header>/i.exec(html);
  if (!heading) throw new Error('未找到 Google Play 活动栏，排期未知');
  const rest = html.slice(heading.index + heading[0].length);
  const boundary = rest.search(/<header\b|<\/c-wiz>|<\/section>|<\/main>/i);
  if (boundary < 0) throw new Error('Google Play 活动栏不完整');
  const section = rest.slice(0, boundary);
  const events = new Map();
  for (const [, tag, body] of section.matchAll(/(<a\b[^>]*>)([^]*?)<\/a>/gi)) {
    const href = attrs(tag).href;
    if (!href?.includes('/store/apps/eventdetails/')) continue;
    const id = /^\/store\/apps\/eventdetails\/(\d{1,24})$/.exec(playURL(href).pathname)?.[1];
    if (!id) throw new Error('Google Play 活动链接格式异常');
    const label = decode(body.replace(/<[^>]+>/g, '\n').trim().split('\n')[0]);
    const start = /^(?:Begins|Starts) (?:on|in) .{1,50}$/i.test(label) ? label : '';
    const end = /^Ends (?:on|in) .{1,50}$/i.test(label) ? label : '';
    events.set(id, { id, start, end });
    if (events.size > MAX_EVENTS) throw new Error('Google Play 活动数超出预期');
  }
  if (!events.size) throw new Error('未识别到 Google Play 活动，排期未知');
  return [...events.values()];
}

function eventData(html, pkg, id) {
  checkPage(html, '/store/apps/eventdetails/' + id);
  const owner = Array.from(html.matchAll(/<a\b[^>]*>/gi), ([tag]) => attrs(tag).href)
    .find(href => href?.includes('/store/apps/details?'));
  const target = owner && playURL(owner);
  if (!target || target.pathname !== '/store/apps/details' || target.searchParams.get('id') !== pkg) {
    throw new Error('Google Play 活动不属于当前游戏');
  }
  const metadata = Array.from(html.matchAll(/<meta\b[^>]*>/gi), ([tag]) => attrs(tag));
  const title = metadata.find(a => a.property === 'og:title')?.content;
  if (!title) throw new Error('未识别到 Google Play 活动标题');
  const detail = metadata.find(a => a.property === 'og:description')?.content || '';
  return { title: title.slice(0, 300), detail: detail.slice(0, 2000) };
}

export async function collectStore(game, { fetchImpl = globalThis.fetch, country = 'US' } = {}) {
  const { pkg } = game;
  if (!/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(pkg) || !/^[A-Z]{2}$/.test(country)) {
    throw new Error('Google Play 包名或地区代码不正确');
  }
  const locale = 'hl=en&gl=' + country;
  const listing = await getPage(`${ORIGIN}/store/apps/details?id=${pkg}&${locale}`, fetchImpl);
  const events = [];
  // Rebuild links from numeric IDs and the requested market only. Never fetch
  // arbitrary hrefs, images or scripts found in the page.
  for (const item of eventList(listing, pkg)) {
    const url = `${ORIGIN}/store/apps/eventdetails/${item.id}?${locale}`;
    const data = eventData(await getPage(url, fetchImpl), pkg, item.id);
    events.push({ ...item, ...data, url });
  }
  return events;
}
