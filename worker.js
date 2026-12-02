// Cloudflare Worker: 代理 CMS 采集接口 + 邀请码访问控制 + 共享播放历史。
// 视频流(m3u8)不经过此 Worker —— 播放域名本身已开放 CORS，浏览器直连。
// 支持多个上游源：feifan(非凡) / lianti(360) / hongniu(红牛) / jinying(金鹰)，通过 src 参数选择。
//
// 访问控制：真实邀请码保存在 Worker 的 Secret 变量 INVITE_CODE 中，
// 不写在此文件里（此文件的源码在公开仓库中）。每个请求必须带 ?k=<邀请码>；
// ?verify=1&k=<邀请码> 是纯校验端点，不访问上游，供前端解锁时使用。
//
// 共享播放历史：绑定一个 KV namespace 到 env.HISTORY。
//   GET  ?action=history&k=<邀请码>            -> { ok, items }
//   POST ?action=history&k=<邀请码>  { item }   -> { ok, item }
// 历史为全局共享（所有持邀请码的人都看到同一份），单条含设备昵称 by。

const UPSTREAMS = {
  feifan: 'https://cj.ffzyapi.com/api.php/provide/vod/',
  lianti: 'https://360zyzz.com/api.php/provide/vod/',
  hongniu: 'https://www.hongniuzy2.com/api.php/provide/vod/',
  jinying: 'https://jyzyapi.com/api.php/provide/vod/',
};
// 只允许你自己的站点使用，避免被他人盗用。留空表示放行所有来源。
const ALLOWED_ORIGIN = 'https://madcpt.github.io';

const CORS = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN || '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

const HISTORY_KEY = 'history';
const HISTORY_LIMIT = 100; // 只保留最近 100 条，避免无限增长
// 历史允许所有前端片源；欧乐直连、不经过代理上游，所以不在 UPSTREAMS 里。
const HISTORY_SOURCES = new Set([...Object.keys(UPSTREAMS), 'olevod']);

// 热门榜：豆瓣公开 JSON 接口（免登录），服务端直连规避浏览器 CORS。
// 四类榜单并发拉取：热播剧 / 热门电影 / 电视纪录片 / 电影纪录片。
const DOUBAN_ENDPOINT = 'https://movie.douban.com/j/search_subjects';
const HOT_KEY = 'hot';
const HOT_TTL_MS = 60 * 60 * 1000; // 缓存 1 小时
const HOT_GROUPS = [
  { key: 'tv', label: '热播剧', type: 'tv', tag: '热门', limit: 10 },
  { key: 'movie', label: '热门电影', type: 'movie', tag: '热门', limit: 10 },
  { key: 'docTv', label: '纪录片', type: 'tv', tag: '纪录片', limit: 8 },
  { key: 'docMovie', label: '纪录电影', type: 'movie', tag: '纪录片', limit: 6 },
];

// 只透传这些参数，防止接口被当成任意 URL 转发器。
const PASSTHROUGH = new Set(['wd', 'ac', 'ids', 'pg', 'pagesize', 'h', 't']);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
    },
  });
}

// 清洗一条历史记录：只保留前端需要的字段并限制长度，防止 KV 被塞入任意数据。
function cleanItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const str = (v, max) => String(v ?? '').slice(0, max);
  const item = {
    v: str(raw.v, 64),          // 影片 id
    n: str(raw.n, 100),         // 片名
    src: str(raw.src, 16),      // 片源 key
    e: Number.isInteger(raw.e) ? raw.e : 0, // 集序号
    et: str(raw.et, 60),        // 集标题
    t: Number.isFinite(raw.t) && raw.t > 0 ? Math.floor(raw.t) : 0, // 进度秒
    by: str(raw.by, 24) || '匿名设备', // 设备昵称
    at: Number.isFinite(raw.at) ? Math.floor(raw.at) : Date.now(), // 观看时间戳
  };
  return item.v && HISTORY_SOURCES.has(item.src) && item.e >= 0 ? item : null;
}

async function readHistory(env) {
  try {
    const raw = await env.HISTORY.get(HISTORY_KEY, 'text');
    const items = JSON.parse(raw || '[]');
    return Array.isArray(items) ? items : [];
  } catch { return []; }
}

async function writeHistory(env, items) {
  await env.HISTORY.put(HISTORY_KEY, JSON.stringify(items.slice(0, HISTORY_LIMIT)));
}

// 拉取一组豆瓣榜单，返回精简后的标题列表（只保留片名，前端用于搜索）。
async function fetchHotGroup(group) {
  const url = new URL(DOUBAN_ENDPOINT);
  url.searchParams.set('type', group.type);
  url.searchParams.set('tag', group.tag);
  url.searchParams.set('sort', 'recommend');
  url.searchParams.set('page_limit', String(group.limit));
  url.searchParams.set('page_start', '0');
  const response = await fetch(url.toString(), {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; PiankeHotList/1.0)',
      'Referer': 'https://movie.douban.com/',
    },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!response.ok) throw new Error(`douban ${group.key}: HTTP ${response.status}`);
  const body = await response.json();
  const titles = Array.isArray(body?.subjects)
    ? body.subjects.map(x => String(x?.title || '').trim()).filter(Boolean).slice(0, group.limit)
    : [];
  return { key: group.key, label: group.label, titles };
}

// 读缓存；过期或异常时返回 null，触发重新拉取。
async function readHotCache(env) {
  try {
    const raw = await env.HISTORY.get(HOT_KEY, 'text');
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (!cached || !Number.isFinite(cached.fetchedAt)) return null;
    if (Date.now() - cached.fetchedAt > HOT_TTL_MS) return null;
    return Array.isArray(cached.groups) ? cached.groups : null;
  } catch { return null; }
}

// 并发拉取全部榜单并写入缓存；某组失败不影响其它组。
async function refreshHot(env) {
  const results = await Promise.all(HOT_GROUPS.map(async group => {
    try { return await fetchHotGroup(group); }
    catch { return { key: group.key, label: group.label, titles: [] }; }
  }));
  const payload = { fetchedAt: Date.now(), groups: results };
  try { await env.HISTORY.put(HOT_KEY, JSON.stringify(payload)); }
  catch { /* 缓存写失败不影响本次返回 */ }
  return results;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: CORS });
    }

    const origin = request.headers.get('Origin') || '';
    if (ALLOWED_ORIGIN && origin && origin !== ALLOWED_ORIGIN) {
      return new Response('Forbidden', { status: 403, headers: CORS });
    }

    const incoming = new URL(request.url);

    // 邀请码从 Secret 读取；未配置时不拦截（便于本地开发调试）。
    const expected = String(env?.INVITE_CODE || '').trim();
    const provided = (incoming.searchParams.get('k') || '').trim();
    const authed = !expected || (provided && provided === expected);

    // 纯校验端点：只判断邀请码是否正确，不访问上游、不缓存结果。
    if (incoming.searchParams.get('verify') === '1') {
      return authed ? json({ ok: true }) : json({ ok: false, error: 'invalid invite code' }, 403);
    }

    if (!authed) {
      return json({ error: 'invalid invite code' }, 403);
    }

    // 热门榜：读 KV 缓存，过期则服务端拉取豆瓣后刷新。无 KV 时直连（不缓存）。
    if (incoming.searchParams.get('action') === 'hot') {
      try {
        let groups = env?.HISTORY ? await readHotCache(env) : null;
        if (!groups) groups = await refreshHot(env);
        return json({ ok: true, groups });
      } catch (error) {
        return json({ ok: false, error: 'hot list unavailable', detail: String(error) }, 502);
      }
    }

    // 共享播放历史：读写都走 KV；未绑定 KV 时优雅降级为空列表。
    if (incoming.searchParams.get('action') === 'history') {
      if (!env?.HISTORY) {
        return request.method === 'POST'
          ? json({ ok: false, error: 'history storage not configured' }, 503)
          : json({ ok: true, items: [] });
      }
      if (request.method === 'GET') {
        return json({ ok: true, items: await readHistory(env) });
      }
      let body;
      try { body = await request.json(); }
      catch { return json({ ok: false, error: 'invalid body' }, 400); }
      const item = cleanItem(body?.item ?? body);
      if (!item) return json({ ok: false, error: 'invalid history item' }, 400);
      try {
        const items = await readHistory(env);
        // 同一影片同一集同一设备：只更新最新一条，不重复堆叠。
        const existing = items.findIndex(x => x.v === item.v && x.e === item.e && x.by === item.by);
        if (existing >= 0) items.splice(existing, 1);
        items.unshift(item);
        await writeHistory(env, items);
        return json({ ok: true, item });
      } catch (error) {
        return json({ ok: false, error: 'history write failed', detail: String(error) }, 502);
      }
    }

    const src = incoming.searchParams.get('src');
    const upstreamBase = UPSTREAMS[src] || UPSTREAMS.feifan;
    const upstream = new URL(upstreamBase);
    for (const key of PASSTHROUGH) {
      const value = incoming.searchParams.get(key);
      if (value !== null) upstream.searchParams.set(key, value);
    }

    try {
      const response = await fetch(upstream.toString(), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
          'Referer': new URL(upstreamBase).origin + '/',
        },
        cf: { cacheTtl: 300, cacheEverything: true },
      });
      const body = await response.text();
      return new Response(body, {
        status: response.status,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          ...CORS,
        },
      });
    } catch (error) {
      return json({ error: 'upstream unavailable', detail: String(error) }, 502);
    }
  },
};
