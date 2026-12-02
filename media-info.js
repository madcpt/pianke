import { attributes, bestVariant, resolution } from './hls-playlist.js';

export function firstPlayable(movie, adapter) {
  if (!Array.isArray(movie.urls)) return undefined;
  return movie.urls.find(episode => !episode.vip && adapter.safeMediaUrl(episode.url));
}

async function playlistInfo(url, signal, info) {
  for (let depth = 0; depth < 4; depth++) {
    const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const base = response.url || url;
    const type = response.headers.get('Content-Type') || '';
    if (!/\.m3u8$/i.test(new URL(base).pathname) && !/mpegurl/i.test(type)) {
      await response.body?.cancel();
      return;
    }
    info.hls = true;
    const lines = (await response.text()).trim().split(/\r?\n/).map(line => line.trim());
    if (lines[0] !== '#EXTM3U') return;
    const variants = [];
    let pending;
    let duration = 0;
    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) pending = attributes(line);
      else if (line.startsWith('#EXTINF:')) duration += Number.parseFloat(line.slice(8));
      else if (pending && line && !line.startsWith('#')) {
        variants.push({ ...pending, url: new URL(line, base).href });
        pending = undefined;
      }
    }
    // 分辨率可能出现在任意一条 variant 上。先从所有 variant 汇总最高分辨率，
    // 避免最佳线路 URL 非 https 而提前返回时，把已经解析到的分辨率也一起丢掉。
    const sharpest = variants.reduce((acc, variant) => {
      const size = resolution(variant);
      return size.width > 0 && size.height > 0 && size.width * size.height > acc.width * acc.height ? size : acc;
    }, { width: 0, height: 0 });
    if (sharpest.width > 0 && sharpest.height > 0) Object.assign(info, sharpest);
    const best = bestVariant(variants);
    if (!best || !best.url.startsWith('https:')) {
      if (lines.includes('#EXT-X-ENDLIST') && Number.isFinite(duration) && duration > 0) info.duration = duration;
      info.mediaUrl = url;
      return;
    }
    url = best.url;
    info.mediaUrl = url;
  }
}

function readVideo(url, isHls, signal) {
  return new Promise(resolve => {
    const video = document.createElement('video');
    const Hls = globalThis.Hls;
    let hls;
    let finished = false;
    let hint = { width: 0, height: 0 }; // hls.js 的 level 元数据里常带分辨率，无需等解码出帧
    let retries = 0;
    video.preload = 'metadata';
    video.muted = true;
    function finish(force = false) {
      if (finished) return;
      let { videoWidth: width, videoHeight: height, duration } = video;
      // 单码率 HLS 的播放列表不带 RESOLUTION，loadedmetadata 时常常还没有解码帧。
      // 这时等首帧解码（loadeddata）再收尾，才能拿到真实宽高；超时/出错时强制收尾。
      if (!force && !signal.aborted && isHls && !width && !height && !hint.width) return;
      finished = true;
      if (!width && !height && hint.width && hint.height) { width = hint.width; height = hint.height; }
      signal.removeEventListener('abort', forceFinish);
      video.removeEventListener('loadedmetadata', settle);
      video.removeEventListener('loadeddata', settle);
      video.removeEventListener('error', forceFinish);
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
      resolve({ width, height, duration });
    }
    const settle = () => finish();
    const forceFinish = () => finish(true);
    if (signal.aborted) { finish(true); return; }
    signal.addEventListener('abort', forceFinish, { once: true });
    video.addEventListener('loadedmetadata', settle, { once: true });
    video.addEventListener('loadeddata', settle, { once: true });
    video.addEventListener('error', forceFinish, { once: true });
    // 这只是探测用的临时 video，和投屏无关。Chrome 会谎报 HLS 支持（canPlayType 返回 maybe）
    // 但实际解不了码，导致宽高永远为 0；统一交给 hls.js 更可靠。
    if (isHls && Hls?.isSupported()) {
      hls = new Hls({ maxBufferLength: 2, maxMaxBufferLength: 4, startLevel: 0 });
      // MANIFEST_PARSED 阶段就能从 level 拿到分辨率，比等首帧解码快且稳。
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        const level = (hls.levels || []).filter(l => l.width > 0 && l.height > 0)
          .sort((a, b) => b.width * b.height - a.width * a.height)[0];
        if (level) { hint = { width: level.width, height: level.height }; settle(); }
      });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal || finished) return;
        // 探测阶段偶发的网络/媒体错误常见，重试一次再放弃，提升分辨率命中率。
        if (retries++ < 1) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
          else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else finish(true);
        } else finish(true);
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else {
      video.src = url;
      video.load();
    }
  });
}

export async function inspectMedia(url, signal) {
  const info = { hls: /\.m3u8$/i.test(new URL(url).pathname) };
  const direct = /\.(mp4|webm|mov|m4v|ts)$/i.test(new URL(url).pathname);
  if (!direct) {
    try { await playlistInfo(url, AbortSignal.any([signal, AbortSignal.timeout(6500)]), info); }
    catch { /* Keep any resolution reported by the master playlist. */ }
  }
  signal.throwIfAborted();
  if (!info.width || !info.duration) {
    const native = await readVideo(info.mediaUrl || url, info.hls, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    if (!info.width && native.width > 0 && native.height > 0) {
      info.width = native.width;
      info.height = native.height;
    }
    if (!info.duration && Number.isFinite(native.duration) && native.duration > 0) info.duration = native.duration;
  }
  return info;
}

export function formatMediaInfo({ width, height, duration }, episode) {
  const fields = [];
  if (width && height) fields.push(`${width}×${height}`);
  if (duration > 0 && Number.isFinite(duration)) {
    const seconds = Math.round(duration);
    const minutes = Math.floor(seconds / 60);
    const tail = String(seconds % 60).padStart(2, '0');
    const hours = Math.floor(minutes / 60);
    fields.push(hours ? `${hours}:${String(minutes % 60).padStart(2, '0')}:${tail}` : `${minutes}:${tail}`);
  }
  if (fields.length && episode) fields.push(episode);
  return fields.join(' · ') || '暂无清晰度和时长';
}
