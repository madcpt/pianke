import test from 'node:test';
import assert from 'node:assert/strict';
import { firstPlayable, formatMediaInfo, inspectMedia } from '../media-info.js';

test('reads the highest HLS resolution and the matching VOD duration without fetching video segments', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === '/master.m3u8') {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000,RESOLUTION=1920x800\nvideo/high.m3u8\n');
    }
    assert.equal(path, '/video/high.m3u8');
    return new Response('#EXTM3U\n#EXTINF:1800.3,\n1.ts\n#EXTINF:942.6,\n2.ts\n#EXT-X-ENDLIST\n');
  });
  const info = await inspectMedia('https://media.example/master.m3u8', new AbortController().signal);
  assert.deepEqual(requests, ['/master.m3u8', '/video/high.m3u8']);
  assert.equal(formatMediaInfo(info, '第01集'), '1920×800 · 45:43 · 第01集');
});

test('keeps a variant resolution even when the best variant url is not https', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000,RESOLUTION=640x360\nhttp://media.example/low.m3u8\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=9000,RESOLUTION=1920x1080\nhttp://media.example/high.m3u8\n'
    + '#EXTINF:1800.3,\nhigh.ts\n#EXT-X-ENDLIST\n'));
  const info = await inspectMedia('https://media.example/master.m3u8', new AbortController().signal);
  assert.equal(formatMediaInfo(info), '1920×1080 · 30:00');
});

test('reports available fields and picks the first public playable episode', () => {
  assert.equal(formatMediaInfo({ duration: 3661.2 }), '1:01:01');
  assert.equal(formatMediaInfo({ width: 1280, height: 720, duration: Infinity }), '1280×720');
  assert.equal(formatMediaInfo({}), '暂无清晰度和时长');
  const episode = { url: 'https://example.org/public.m3u8' };
  assert.equal(firstPlayable({ urls: [{ vip: true, url: 'https://example.org/vip.m3u8' }, episode] },
    { safeMediaUrl: url => url }), episode);
});
