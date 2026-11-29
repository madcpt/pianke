import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadMedia } from '../download.js';

test('downloads the highest-resolution HLS variant and preserves the decrypted TS bytes in order', async t => {
  const keyBytes = new Uint8Array(16).fill(23);
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt']);
  const parts = [42, 93].map(value => {
    const bytes = new Uint8Array(376).fill(value);
    bytes[0] = bytes[188] = 0x47;
    return bytes;
  });
  const encrypted = await Promise.all(parts.map((bytes, index) => {
    const iv = new Uint8Array(16);
    iv[15] = 11 + index;
    return crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, bytes);
  }));
  const fixtures = {
    '/master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1500,RESOLUTION=1920x1080\nhi/list.m3u8',
    '/hi/list.m3u8': '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:11\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts\n#EXT-X-ENDLIST',
    '/hi/key': keyBytes,
    '/hi/a.ts': encrypted[0],
    '/hi/b.ts': encrypted[1],
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname;
    requests.push(path);
    assert.ok(Object.hasOwn(fixtures, path), path);
    return new Response(fixtures[path]);
  });
  const progress = [];
  const { file, name } = await downloadMedia('https://source.example/master.m3u8', '片名 / 01', {
    signal: new AbortController().signal, onProgress: (...entry) => progress.push(entry),
  });
  assert.equal(name, '片名 _ 01.ts');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.concat(parts));
  assert.equal(requests.filter(path => path === '/hi/key').length, 1);
  assert.deepEqual(progress, [[0, 2], [2, 2]]);
});

test('saves a direct video without changing its bytes', async t => {
  const bytes = new Uint8Array([1, 2, 3]);
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, { headers: { 'Content-Type': 'video/mp4' } }));
  const { file, name } = await downloadMedia('https://source.example/media', '短片', {
    signal: new AbortController().signal, onProgress() {},
  });
  assert.equal(name, '短片.mp4');
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
});
