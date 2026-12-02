// 非凡 / 360（苹果 CMS V10）片源适配。
// 搜索/详情走自建的 Cloudflare Worker 代理（CMS 接口无 CORS）；
// 视频 m3u8 由浏览器直连源站（播放域名通常已开放 CORS）。
// 两源共用同一代理、邀请码与解析逻辑，仅上游不同（src=feifan / src=lianti）。
// 若非凡的播放域名被地域封锁/失效（如《谷雨》的 super.ffzy-online6.com），
// movieDetails 会自动回退到备用源（360）的同名影片，保证仍能播放。

const DEFAULT_PROXY = 'https://pianke-proxy.zhxu98.workers.dev'; // 自建 Cloudflare Worker 代理（见 README）
let proxyBase = DEFAULT_PROXY;
let inviteCode = '';
let authFailed = false;

export function setProxyUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error();
    proxyBase = parsed.origin + parsed.pathname.replace(/\/$/, '');
  } catch { throw new Error('代理地址必须是 https:// 开头的有效网址。'); }
}
export function getProxyUrl() { return proxyBase; }
export function isProxyConfigured() { return !!proxyBase; }
export function setInviteCode(code) { inviteCode = String(code || '').trim(); authFailed = false; }

// 校验邀请码是否正确（走 Worker 的 verify 端点，不访问上游）。
export async function verifyInvite(code, signal) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const url = new URL(proxyBase);
    url.searchParams.set('verify', '1');
    url.searchParams.set('k', String(code || '').trim());
    const response = await fetch(url.toString(), {
      mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
    });
    if (response.status === 403) return false;
    if (!response.ok) throw new Error('验证服务暂时不可用，请稍后重试。');
    const body = await response.json();
    return !!body.ok;
  } catch (error) {
    if (signal?.aborted) throw error;
    throw error.name === 'AbortError'
      ? new Error('验证超时，请检查网络后重试。')
      : (error instanceof TypeError
        ? new Error('无法连接验证服务，请检查网络后重试。')
        : error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

async function request(params, signal) {
  if (!proxyBase) throw new Error('请先配置代理地址（见 README 的部署步骤）。');
  if (authFailed) throw new Error('邀请码已失效，请重新验证。');
  const url = new URL(proxyBase);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  if (inviteCode) url.searchParams.set('k', inviteCode);
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), 16000);
  try {
    const response = await fetch(url.toString(), {
      mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
    });
    if (response.status === 403) {
      authFailed = true;
      throw new Error('访问码无效或已失效，请重新进入。');
    }
    if (!response.ok) throw new Error(`片源代理暂时不可用（${response.status}）。`);
    const body = await response.json();
    if (body.error || body.code !== 1) throw new Error('片源接口返回异常，请稍后重试。');
    return body;
  } catch (error) {
    if (signal?.aborted) throw error;
    throw error.name === 'AbortError'
      ? new Error('连接片源代理超时，请检查网络后重试。')
      : error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function parsePlayUrl(item) {
  const fromRaw = item.vod_play_from || '';
  const urlRaw = item.vod_play_url || '';
  const sources = fromRaw.split('$$$');
  const blocks = urlRaw.split('$$$');
  const candidates = [];
  for (let i = 0; i < blocks.length; i++) {
    if (!blocks[i]) continue;
    const episodes = [];
    for (const piece of blocks[i].split('#')) {
      if (!piece) continue;
      const sep = piece.indexOf('$');
      const title = sep === -1 ? '' : decode(piece.slice(0, sep));
      const url = (sep === -1 ? piece : piece.slice(sep + 1)).trim();
      if (/^https:\/\//i.test(url)) episodes.push({ title, url });
    }
    if (episodes.length) {
      const name = (sources[i] || '').toLowerCase();
      candidates.push({ name, episodes });
    }
  }
  // 优先带 m3u8/iFrame 标识的线路，避免落到 share 分享页；其次取第一集为 m3u8 的线路。
  const ranked = candidates.slice().sort((a, b) => scoreLine(b) - scoreLine(a));
  return ranked[0]?.episodes || [];
}
function scoreLine(line) {
  let score = 0;
  if (line.name.includes('m3u8')) score += 100;
  if (line.episodes[0]?.url.includes('.m3u8')) score += 50;
  return score;
}

function toMovie(item) {
  const episodes = parsePlayUrl(item);
  return {
    id: item.vod_id,
    name: item.vod_name || '未命名',
    year: item.vod_year || '',
    area: item.vod_area || '',
    typeIdName: item.type_name || '',
    lang: item.vod_lang || '',
    score: item.vod_score || item.vod_douban_score || '',
    remarks: item.vod_remarks || '',
    pic: item.vod_pic || '',
    urls: episodes.map((episode, index) => ({ index: index + 1, title: episode.title || `第 ${index + 1} 集`, url: episode.url, vip: false })),
  };
}

async function searchFrom(src, query, page, signal) {
  const body = await request({ src, wd: query, pg: page, pagesize: 20 }, signal);
  const list = body.list || [];
  const total = Number(body.total || 0);
  const pageCount = Number(body.pagecount || 0);
  return { items: list.map(toMovie), total, page, pageCount };
}

export async function searchMovies(query, page = 1, signal) {
  return searchFrom('feifan', query, page, signal);
}

// 探测播放地址是否真的可取（非凡部分域名被地域封锁，返回 403 的 HTML 而非 m3u8）。
async function isPlayable(url, signal) {
  try {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), 9000);
    let response;
    try {
      response = await fetch(url, {
        method: 'GET', mode: 'cors',
        credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    if (!response.ok) return false;
    const head = (await response.text()).slice(0, 20);
    return head.includes('#EXTM3U');
  } catch { return false; }
}

// 备用源（360）按片名找同名影片，取可播线路替换播放地址。
async function fallbackUrls(name, year, originalUrls, signal) {
  try {
    const body = await request({ src: 'lianti', wd: name }, signal);
    const list = body.list || [];
    const matches = list.filter(item => item.vod_name === name &&
      (!year || String(item.vod_year || '') === String(year)));
    if (matches.length !== 1) return null;
    const [target] = matches;
    const detail = await request({ src: 'lianti', ac: 'detail', ids: target.vod_id }, signal);
    const movie = toMovie((detail.list || [])[0] || {});
    if (!movie.urls.length) return null;
    if (!(await isPlayable(movie.urls[0].url, signal))) return null;
    // 用备用源播放地址替换，集数标题保留备用源的顺序。
    return movie.urls.map((episode, index) => ({
      ...originalUrls[index],
      ...episode,
      index: originalUrls[index]?.index || index + 1,
    }));
  } catch { return null; }
}

async function detailsFrom(src, id, signal, mayFallback) {
  if (!/^\d+$/.test(String(id))) throw new Error('片源编号无效。');
  const body = await request({ src, ac: 'detail', ids: id }, signal);
  const item = (body.list || [])[0];
  if (!item) throw new Error('没有找到这个片源，请返回重新搜索。');
  const movie = toMovie(item);
  if (!movie.urls.length) throw new Error('这个片源没有可用的 HTTPS 播放地址。');
  // 非凡部分新片的播放域名被地域封锁；探测首集，不可播则自动切到备用源同名影片。
  // 360 源本身就是备用源，不需要再次回退。
  if (mayFallback && !(await isPlayable(movie.urls[0].url, signal))) {
    const backup = await fallbackUrls(movie.name, movie.year, movie.urls, signal);
    if (backup?.length) {
      movie.urls = backup;
      movie.playbackSource = 'lianti';
    }
  }
  return movie;
}

export async function movieDetails(id, signal, { fallback = true } = {}) {
  return detailsFrom('feifan', id, signal, fallback);
}

// 以下源与非凡共用代理、邀请码和解析逻辑，仅上游不同（见 worker.js 的 UPSTREAMS）。
// 视频域名实测可直连播放，无需回退。
function makeAdapter(src) {
  return {
    searchMovies: (query, page = 1, signal) => searchFrom(src, query, page, signal),
    movieDetails: (id, signal) => detailsFrom(src, id, signal, false),
    imageUrl,
    safeMediaUrl,
  };
}
export const lianti = makeAdapter('lianti');   // 360
export const hongniu = makeAdapter('hongniu'); // 红牛（720P，直连快）
export const jinying = makeAdapter('jinying'); // 金鹰（720P，直连稳）

export function imageUrl(item) {
  const value = item.pic;
  if (!value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : '';
  } catch { return ''; }
}

export function safeMediaUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

// ---- Worker 扩展端点（历史 / 热门榜）----
function actionUrl(action) {
  const url = new URL(proxyBase);
  url.searchParams.set('action', action);
  if (inviteCode) url.searchParams.set('k', inviteCode);
  return url.toString();
}
function historyUrl() { return actionUrl('history'); }

// 豆瓣热门榜：{ ok, groups:[{ key, label, titles:[] }] }
export async function fetchHot(signal) {
  const response = await fetch(actionUrl('hot'), {
    mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
  });
  if (response.status === 403) throw new Error('访问码无效或已失效，请重新进入。');
  if (!response.ok) throw new Error('读取热门榜失败。');
  const body = await response.json();
  if (!body.ok || !Array.isArray(body.groups)) throw new Error('热门榜返回异常。');
  return body.groups;
}

export async function fetchHistory(signal) {
  const response = await fetch(historyUrl(), {
    mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
  });
  if (response.status === 403) throw new Error('访问码无效或已失效，请重新进入。');
  if (!response.ok) throw new Error('读取历史失败，请稍后重试。');
  const body = await response.json();
  if (!body.ok) throw new Error('历史服务返回异常。');
  return Array.isArray(body.items) ? body.items : [];
}

export async function pushHistory(item, signal) {
  const response = await fetch(historyUrl(), {
    method: 'POST',
    mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ item }),
  });
  if (response.status === 403) throw new Error('访问码无效或已失效，请重新进入。');
  if (!response.ok) throw new Error('上报历史失败。');
  const body = await response.json();
  if (!body.ok) throw new Error('历史服务返回异常。');
  return body.item;
}
