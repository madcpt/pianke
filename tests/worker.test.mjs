import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

function mockKV() {
  const store = new Map();
  return {
    get: async key => store.get(key) ?? null,
    put: async (key, value) => { store.set(key, value); },
    store,
  };
}

function request(url, { method = 'GET', body, origin = 'https://madcpt.github.io' } = {}) {
  return new Request(url, {
    method,
    headers: {
      Origin: origin,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const BASE = 'https://pianke-proxy.example.workers.dev';
const env = code => ({ INVITE_CODE: code, HISTORY: mockKV() });

test('history requires a valid invite code', async () => {
  const e = env('secret');
  const denied = await worker.fetch(request(`${BASE}/?action=history&k=wrong`), e);
  assert.equal(denied.status, 403);
  const ok = await worker.fetch(request(`${BASE}/?action=history&k=secret`), e);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, items: [] });
});

test('history POST writes, dedupes same movie/episode/device, and GET reads back', async () => {
  const e = env('secret');
  const item = { v: '123', n: '庆余年', src: 'feifan', e: 12, et: '第12集', t: 300, by: '客厅 iPad', at: 1000 };
  const first = await worker.fetch(request(`${BASE}/?action=history&k=secret`, {
    method: 'POST', body: { item },
  }), e);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).ok, true);

  // 同片同集同设备再次上报：更新而非新增。
  await worker.fetch(request(`${BASE}/?action=history&k=secret`, {
    method: 'POST', body: { item: { ...item, t: 900, at: 2000 } },
  }), e);
  // 另一设备看同一集：独立一条。
  await worker.fetch(request(`${BASE}/?action=history&k=secret`, {
    method: 'POST', body: { item: { ...item, by: '书房 iPhone', at: 3000 } },
  }), e);

  const list = await (await worker.fetch(request(`${BASE}/?action=history&k=secret`), e)).json();
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].by, '书房 iPhone'); // 最近上报的排最前
  assert.equal(list.items[1].by, '客厅 iPad');
  assert.equal(list.items[1].t, 900); // 同设备同集被更新而非新增
});

test('history accepts all configured sources including direct olevod', async () => {
  const e = env('secret');
  const item = { v: 'olevod-1', n: '欧乐测试', src: 'olevod', e: 1, by: '手机', at: 1000 };
  const res = await worker.fetch(request(`${BASE}/?action=history&k=secret`, {
    method: 'POST', body: { item },
  }), e);
  assert.equal(res.status, 200);
  const list = await (await worker.fetch(request(`${BASE}/?action=history&k=secret`), e)).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].src, 'olevod');
});

test('history POST rejects malformed items and unrelated origins', async () => {
  const e = env('secret');
  const bad = await worker.fetch(request(`${BASE}/?action=history&k=secret`, {
    method: 'POST', body: { item: { v: '1', src: 'evil', e: 1 } },
  }), e);
  assert.equal(bad.status, 400);
  const wrongOrigin = await worker.fetch(request(`${BASE}/?action=history&k=secret`, {
    origin: 'https://evil.example',
  }), e);
  assert.equal(wrongOrigin.status, 403);
});

test('history caps stored items at the configured limit', async () => {
  const e = env('secret');
  const kv = e.HISTORY;
  const bulk = Array.from({ length: 150 }, (_, i) => ({ v: String(i), src: 'feifan', e: 1, by: 'd', at: i }));
  await kv.put('history', JSON.stringify(bulk));
  await worker.fetch(request(`${BASE}/?action=history&k=secret`, {
    method: 'POST', body: { item: { v: 'new', src: 'feifan', e: 1, by: 'd', at: 999 } },
  }), e);
  const list = await (await worker.fetch(request(`${BASE}/?action=history&k=secret`), e)).json();
  assert.equal(list.items.length, 100);
});

function doubanResponse(url) {
  const tag = new URL(url).searchParams.get('tag');
  const titles = tag === '热门' ? ['热播甲', '热播乙'] : ['纪录甲'];
  return new Response(JSON.stringify({ subjects: titles.map(title => ({ title })) }), { status: 200 });
}

test('hot requires a valid invite code', async () => {
  const e = env('secret');
  const denied = await worker.fetch(request(`${BASE}/?action=hot&k=wrong`), e);
  assert.equal(denied.status, 403);
});

test('hot fetches douban groups, caches them, and serves cached data on the next call', async t => {
  const e = env('secret');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push(url);
    return doubanResponse(url);
  });
  const first = await worker.fetch(request(`${BASE}/?action=hot&k=secret`), e);
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.ok, true);
  assert.equal(body.groups.length, 4);
  const tv = body.groups.find(g => g.key === 'tv');
  assert.deepEqual(tv.titles, ['热播甲', '热播乙']);
  assert.equal(calls.length, 4);
  const cached = await e.HISTORY.get('hot', 'text');
  assert.ok(cached && JSON.parse(cached).groups.length === 4);

  const second = await worker.fetch(request(`${BASE}/?action=hot&k=secret`), e);
  assert.equal((await second.json()).ok, true);
  assert.equal(calls.length, 4); // 命中缓存，不再请求豆瓣
});

test('hot refreshes when the cached payload is expired', async t => {
  const e = env('secret');
  await e.HISTORY.put('hot', JSON.stringify({ fetchedAt: Date.now() - 2 * 60 * 60 * 1000, groups: [] }));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async url => { calls++; return doubanResponse(url); });
  const res = await worker.fetch(request(`${BASE}/?action=hot&k=secret`), e);
  assert.equal((await res.json()).ok, true);
  assert.equal(calls, 4);
});
