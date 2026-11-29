const FILE_TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ts: 'video/mp2t' };
const MEMORY_LIMIT = 256 * 1024 * 1024;
const STORAGE_PREFIX = 'pianke-download-';

function mediaUrl(value, base) {
  if (!value) throw new Error('片源缺少视频资源地址。');
  const url = new URL(value, base);
  if (url.protocol !== 'https:' && url.origin !== location.origin) throw new Error('片源地址不安全。');
  return url.href;
}

async function fetchMedia(url, signal, range) {
  const headers = range ? { Range: `bytes=${range.start}-${range.end}` } : undefined;
  const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal, headers });
  if (!response.ok) throw new Error(`片源返回 HTTP ${response.status}。`);
  if (range && response.status !== 206) throw new Error('片源没有返回指定的视频数据范围。');
  return response;
}

function attributes(line) {
  const value = line.slice(line.indexOf(':') + 1);
  return Object.fromEntries([...value.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]+)/g)]
    .map(([, key, item]) => [key, item.replace(/^"|"$/g, '')]));
}

function byteRange(value, url, previous) {
  if (!value) return undefined;
  const [length, offset] = value.split('@').map(Number);
  const start = offset ?? (previous?.url === url ? previous.range?.end + 1 : NaN);
  const end = start + length - 1;
  if (length <= 0 || start < 0 || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    throw new Error('片源的视频数据范围无效。');
  }
  return { start, end };
}

function parsePlaylist(text, base) {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('片源没有返回可下载的视频文件或播放清单。');
  const variants = [];
  const segments = [];
  let variant, init, key, nextRange;
  let sequence = 0n;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      variant = attributes(line);
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      sequence = BigInt(line.split(':')[1]);
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const info = attributes(line);
      key = info.METHOD === 'NONE' ? undefined : info;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const info = attributes(line);
      const url = mediaUrl(info.URI, base);
      init = { url, key, range: byteRange(info.BYTERANGE, url, init) };
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      nextRange = line.split(':')[1];
    } else if (!line.startsWith('#')) {
      const url = mediaUrl(line, base);
      if (variant) {
        variants.push({ url, ...variant });
        variant = undefined;
      } else {
        const range = byteRange(nextRange, url, segments.at(-1));
        segments.push({ url, range, init, key, sequence });
        sequence++;
        nextRange = undefined;
      }
    }
  }
  if (variants.length) {
    const pixels = item => {
      const [width = 0, height = 0] = (item.RESOLUTION || '').split('x').map(Number);
      return width * height;
    };
    const best = variants.sort((a, b) => pixels(b) - pixels(a) || Number(b.BANDWIDTH) - Number(a.BANDWIDTH))[0];
    const audio = lines.filter(line => line.startsWith('#EXT-X-MEDIA:')).map(attributes)
      .filter(track => track.TYPE === 'AUDIO' && track['GROUP-ID'] === best.AUDIO);
    if (audio.length && audio.every(track => track.URI)) throw new Error('该线路使用分离音轨，暂不支持合并下载。');
    return { next: best.url };
  }
  if (!lines.includes('#EXT-X-ENDLIST') || !segments.length || lines.includes('#EXT-X-I-FRAMES-ONLY')) {
    throw new Error('片源没有提供完整的点播视频。');
  }
  const firstInit = segments[0].init;
  for (const segment of segments) {
    if (segment.key && (segment.key.METHOD !== 'AES-128' || (segment.key.KEYFORMAT && segment.key.KEYFORMAT !== 'identity'))) {
      throw new Error('该线路使用暂不支持的加密格式。');
    }
    if (segment.init !== firstInit) throw new Error('该线路使用多个视频初始化段，暂不支持合并下载。');
  }
  if (firstInit?.key && !firstInit.key.IV) throw new Error('片源的加密初始化段缺少 IV。');
  return { segments, init: firstInit, base, extension: firstInit ? 'mp4' : 'ts' };
}

async function resolveMedia(url, signal) {
  for (let depth = 0; depth < 5; depth++) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 20000);
    const requestSignal = AbortSignal.any([signal, deadline.signal]);
    let response;
    try { response = await fetchMedia(url, requestSignal); }
    finally { clearTimeout(timer); }
    const base = response.url || url;
    const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    const suffix = new URL(base).pathname.split('.').at(-1).toLowerCase();
    const hls = suffix === 'm3u8' || /mpegurl/.test(type || '');
    if (!hls && !type?.includes('html')) {
      const extension = Object.hasOwn(FILE_TYPES, suffix) ? suffix
        : Object.keys(FILE_TYPES).find(ext => FILE_TYPES[ext] === type);
      if (extension) return { response, extension };
    }
    const bodyTimer = setTimeout(() => deadline.abort(), 20000);
    let text;
    try { text = await response.text(); }
    finally { clearTimeout(bodyTimer); }
    const parsed = parsePlaylist(text, base);
    if (!parsed.next) return parsed;
    url = parsed.next;
  }
  throw new Error('片源的播放清单层级过多。');
}

function ivBytes(key, sequence) {
  const value = key.IV ? key.IV.replace(/^0x/i, '') : sequence.toString(16);
  if (!/^[\da-f]{1,32}$/i.test(value)) throw new Error('片源的视频加密参数无效。');
  return Uint8Array.from(value.padStart(32, '0').match(/../g), part => parseInt(part, 16));
}

async function downloadSegments(media, write, signal, onProgress) {
  const keys = new Map();
  async function load({ url, range, key, sequence }, batchSignal) {
    for (let attempt = 0; ; attempt++) {
      batchSignal.throwIfAborted();
      try {
        const requestSignal = AbortSignal.any([batchSignal, AbortSignal.timeout(20000)]);
        const response = await fetchMedia(url, requestSignal, range);
        let data = await response.arrayBuffer();
        if (!data.byteLength || (range && data.byteLength !== range.end - range.start + 1)) {
          throw new Error('片源返回了不完整的视频分片。');
        }
        if (key) {
          const keyUrl = mediaUrl(key.URI, media.base);
          if (!keys.has(keyUrl)) {
            keys.set(keyUrl, (async () => {
              const reply = await fetchMedia(keyUrl, AbortSignal.any([batchSignal, AbortSignal.timeout(10000)]));
              const bytes = await reply.arrayBuffer();
              if (bytes.byteLength !== 16) throw new Error('片源返回了无效的视频密钥。');
              return crypto.subtle.importKey('raw', bytes, 'AES-CBC', false, ['decrypt']);
            })().catch(error => { keys.delete(keyUrl); throw error; }));
          }
          data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes(key, sequence) }, await keys.get(keyUrl), data);
        }
        if (media.extension === 'ts') {
          const bytes = new Uint8Array(data);
          if (bytes[0] !== 0x47 || bytes[188] !== 0x47) throw new Error('片源返回了无法合并的 TS 分片。');
        }
        return data;
      } catch (error) {
        if (attempt === 2 || batchSignal.aborted) throw error;
      }
    }
  }

  const { segments, init } = media;
  if (init) await write(await load(init, signal));
  onProgress(0, segments.length);
  for (let offset = 0; offset < segments.length; offset += 6) {
    const batch = new AbortController();
    const batchSignal = AbortSignal.any([signal, batch.signal]);
    try {
      const parts = await Promise.all(segments.slice(offset, offset + 6).map(part => load(part, batchSignal)));
      for (const part of parts) {
        signal.throwIfAborted();
        await write(part);
      }
      onProgress(offset + parts.length, segments.length);
    } finally {
      batch.abort();
    }
  }
}

async function createDestination() {
  const store = await navigator.storage?.getDirectory?.().catch(() => undefined);
  if (store && typeof FileSystemFileHandle.prototype.createWritable === 'function') {
    // Entries left by an interrupted page are reclaimed on the next download.
    for await (const entry of store.keys()) {
      if (entry.startsWith(STORAGE_PREFIX) &&
        Number(entry.slice(STORAGE_PREFIX.length).split('-')[0]) < Date.now() - 86400000) {
        await store.removeEntry(entry).catch(() => {});
      }
    }
    const tempName = `${STORAGE_PREFIX}${Date.now()}-${crypto.randomUUID()}`;
    const handle = await store.getFileHandle(tempName, { create: true });
    const remove = () => store.removeEntry(tempName).catch(() => {});
    try {
      const writer = await handle.createWritable();
      return {
        write: data => writer.write(data),
        finish: async () => { await writer.close(); return handle.getFile(); },
        discard: async () => { await writer.abort().catch(() => {}); await remove(); },
        remove,
      };
    } catch (error) {
      await remove();
      throw error;
    }
  }
  const parts = [];
  let size = 0;
  return {
    write(data) {
      size += data.byteLength;
      if (size > MEMORY_LIMIT) throw new Error('当前浏览器无法保存这个大文件，请使用新版 Chrome 或 Safari。');
      parts.push(data);
    },
    finish: type => new Blob(parts, { type }),
    discard: () => { parts.length = 0; },
  };
}

export async function downloadMedia(url, title, { signal, onProgress }) {
  const media = await resolveMedia(mediaUrl(url), signal);
  signal.throwIfAborted();
  const destination = await createDestination();
  try {
    if (media.response) {
      let bytes = 0;
      const total = Number(media.response.headers.get('Content-Length') || 0);
      if (!media.response.body) throw new Error('片源返回了空视频。');
      await media.response.body.pipeTo(new WritableStream({
        async write(data) {
          await destination.write(data);
          bytes += data.byteLength;
          onProgress(bytes, total);
        },
      }), { signal });
      if (!bytes) throw new Error('片源返回了空视频。');
    } else {
      await downloadSegments(media, destination.write, signal, onProgress);
    }
    signal.throwIfAborted();
    const file = await destination.finish(FILE_TYPES[media.extension]);
    signal.throwIfAborted();
    const name = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 140);
    return { file, name: `${name || '视频'}.${media.extension}`, remove: destination.remove };
  } catch (error) {
    await destination.discard();
    throw error;
  }
}
