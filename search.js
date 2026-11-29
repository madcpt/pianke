async function searchSource(source, adapter, title, signal, onMatches) {
  const seen = new Set();
  let received = 0;
  for (let page = 1; ; page++) {
    signal.throwIfAborted();
    const result = await adapter.searchMovies(title, page, signal);
    signal.throwIfAborted();
    const matches = [];
    const previousSize = seen.size;
    for (const item of result.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.name === title) matches.push(item);
    }
    if (matches.length) onMatches(source, matches);
    received += result.items.length;
    const hasMore = result.pageCount > 0 ? page < result.pageCount : received < result.total;
    if (!result.items.length || (page > 1 && seen.size === previousSize)) {
      if (hasMore || (result.items.length && seen.size === previousSize)) {
        throw new Error('片源没有返回下一页结果。');
      }
      break;
    }
    if (!hasMore) break;
  }
}

export async function searchExact(sources, title, signal, onMatches) {
  const entries = Object.entries(sources);
  const outcomes = await Promise.allSettled(entries.map(([source, { adapter }]) =>
    searchSource(source, adapter, title, signal, onMatches)));
  signal.throwIfAborted();
  return entries.filter((_, index) => outcomes[index].status === 'rejected').map(([source]) => source);
}
