// 精准模式的片名归一化：各源常在片名后挂版本/语言说明，去掉后才好比对。
// 续集数字（如“穿普拉达的女王2”）保留，避免把不同电影混进来。
function normalizeTitle(title) {
  return String(title || '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s*(国语版|原声版|普通话|粤语版| HD中字| 高清播放| 超清| 正片)$/gi, '')
    .trim();
}

async function searchSource(source, adapter, title, signal, onMatches) {
  const wanted = normalizeTitle(title);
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
      if (wanted && normalizeTitle(item.name) === wanted) matches.push(item);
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
