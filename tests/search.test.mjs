import test from 'node:test';
import assert from 'node:assert/strict';
import { searchExact } from '../search.js';

test('keeps exact matches across pages and sources, including separate releases', async () => {
  const title = '狂飙';
  const hits = [];
  const first = { id: 1, name: title, year: '2023' };
  const second = { id: 2, name: title, year: '2024' };
  const sources = {
    olevod: { adapter: { searchMovies: async () => ({ total: 1, items: [first] }) } },
    feifan: { adapter: { searchMovies: async (_, page) => ({
      pageCount: 2,
      total: 5,
      items: page === 1
        ? [first, { id: 3, name: '狂飙之浴血玫瑰' }, { id: 4, name: '狂 飙' }]
        : [first, second],
    }) } },
    lianti: { adapter: { searchMovies: async (_, page) => {
      if (page === 2) throw new Error('network');
      return { total: 2, items: [second] };
    } } },
  };
  const failed = await searchExact(sources, title, new AbortController().signal,
    (source, items) => hits.push(...items.map(item => [source, item.id])));
  assert.deepEqual(hits.sort(), [['feifan', 1], ['feifan', 2], ['lianti', 2], ['olevod', 1]]);
  assert.deepEqual(failed, ['lianti']);
});

test('exact mode matches names with version suffixes stripped', async () => {
  const sources = {
    feifan: { adapter: { searchMovies: async () => ({ total: 2, items: [
      { id: 1, name: '穿普拉达的女王' },
      { id: 2, name: '穿普拉达的女王2' },
    ] }) } },
    hongniu: { adapter: { searchMovies: async () => ({ total: 2, items: [
      { id: 3, name: '穿普拉达的女王（国语版）' },
      { id: 4, name: '穿普拉达的女王（原声版）' },
    ] }) } },
  };
  const hits = [];
  const failed = await searchExact(sources, '穿普拉达的女王', new AbortController().signal,
    (source, items) => hits.push(...items.map(item => [source, item.id])));
  assert.deepEqual(failed, []);
  assert.deepEqual(hits.sort(), [['feifan', 1], ['hongniu', 3], ['hongniu', 4]]);
});

test('reports an upstream that repeats a page before all matches can be collected', async () => {
  const sources = { lianti: { adapter: { searchMovies: async () => ({
    total: 30, items: [{ id: 1, name: '谷雨' }],
  }) } } };
  const hits = [];
  assert.deepEqual(await searchExact(sources, '谷雨', new AbortController().signal,
    (_, items) => hits.push(...items)), ['lianti']);
  assert.equal(hits.length, 1);
});
