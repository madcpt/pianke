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
    const best = bestVariant(variants);
    if (!best || !best.url.startsWith('https:')) {
      if (lines.includes('#EXT-X-ENDLIST') && Number.isFinite(duration) && duration > 0) info.duration = duration;
      info.mediaUrl = url;
      return;
    }
    const size = resolution(best);
    if (size.width > 0 && size.height > 0) Object.assign(info, size);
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
    video.preload = 'metadata';
    video.muted = true;
    function finish() {
      if (finished) return;
      finished = true;
      const { videoWidth: width, videoHeight: height, duration } = video;
      signal.removeEventListener('abort', finish);
      video.removeEventListener('loadedmetadata', finish);
      video.removeEventListener('error', finish);
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
      resolve({ width, height, duration });
    }
    if (signal.aborted) { finish(); return; }
    signal.addEventListener('abort', finish, { once: true });
    video.addEventListener('loadedmetadata', finish, { once: true });
    video.addEventListener('error', finish, { once: true });
    if (isHls && !video.canPlayType('application/vnd.apple.mpegurl') && Hls?.isSupported()) {
      hls = new Hls({ maxBufferLength: 2, maxMaxBufferLength: 4, startLevel: 0 });
      hls.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) finish(); });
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
    const native = await readVideo(info.mediaUrl || url, info.hls, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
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
