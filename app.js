import * as olevod from './api.js';
import * as feifan from './feifan.js?v=20261202g';
import { searchExact } from './search.js?v=20261202g';
import { firstPlayable, formatMediaInfo, inspectMedia } from './media-info.js?v=20261202g';

// 片源注册表：默认非凡（1080P 高清）；欧乐、360、红牛、金鹰为备选。
// 各源共用同一道门禁；非凡/360/红牛/金鹰经同一 Worker 代理（src 区分上游）。
// 非凡部分播放域名有地域封锁，movieDetails 会自动回退到 360 源同名影片。
const SOURCES = {
  olevod: { label: '欧乐', adapter: olevod, needsProxy: false, note: '欧乐 · 速度快、无需配置' },
  feifan: { label: '非凡', adapter: feifan, needsProxy: true, note: '非凡 · 1080P 高清片源' },
  lianti: { label: '360', adapter: feifan.lianti, needsProxy: true, note: '360 · 备用高清源、直连可播' },
  hongniu: { label: '红牛', adapter: feifan.hongniu, needsProxy: true, note: '红牛 · 720P 高清、直连快' },
  jinying: { label: '金鹰', adapter: feifan.jinying, needsProxy: true, note: '金鹰 · 720P 高清、直连稳' },
};
let currentSource = 'feifan';

const $ = id => document.getElementById(id);
const video = $('video');
const preciseSearch = $('precise-search');
const downloadButton = $('download-video');
const downloadPanel = $('download-panel');
const downloadStatus = $('download-status');
const cancelDownload = $('cancel-download');
const saveDownload = $('save-download');

// ---- 设备昵称：本机可自定义，随历史一起上报 ----
function deviceName() {
  try { return localStorage.getItem(DEVICE_KEY)?.trim() || ''; } catch { return ''; }
}
function saveDeviceName(name) {
  try { localStorage.setItem(DEVICE_KEY, name); } catch { /* storage disabled */ }
}

// 本地历史镜像：上报时同步写入，规避 KV 最终一致导致的"看不到刚播的记录"。
function readLocalHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(LOCAL_HISTORY_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}
function writeLocalHistory(item) {
  try {
    const list = readLocalHistory().filter(x => !(x.v === item.v && x.src === item.src && x.e === item.e && x.by === item.by));
    list.unshift(item);
    localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_LIMIT)));
  } catch { /* storage disabled */ }
}
// ---- 访问码门禁 ----
// 专属链接形如 ?k=访问码；校验通过后把码存本地，之后自动解锁。
// 校验完全交给 Worker（真码只在 Worker 的 Secret 里），前端不存储任何明文对比值。
const INVITE_KEY = 'pianke-invite';
const gate = $('gate');
const gateForm = $('gate-form');
const gateInput = $('gate-code');
const gateError = $('gate-error');
const gateSubmit = $('gate-submit');
let unlocked = false;

function showGateError(text) {
  gateError.textContent = text || '';
  gateError.hidden = !text;
}

function rememberInvite(code) {
  try { localStorage.setItem(INVITE_KEY, code); } catch { /* storage disabled */ }
}
function forgetInvite() {
  try { localStorage.removeItem(INVITE_KEY); } catch { /* storage disabled */ }
}
function storedInvite() {
  try { return localStorage.getItem(INVITE_KEY) || ''; } catch { return ''; }
}

async function unlockWith(code) {
  const value = String(code || '').trim().slice(0, 64);
  if (!value) { showGateError('请输入访问码。'); return; }
  gateSubmit.disabled = true;
  gateSubmit.textContent = '验证中…';
  showGateError('');
  try {
    const ok = await feifan.verifyInvite(value);
    if (!ok) {
      forgetInvite();
      showGateError('访问码不正确，请检查后重试。');
      return;
    }
    feifan.setInviteCode(value);
    rememberInvite(value);
    unlocked = true;
    gate.hidden = true;
    document.body.classList.remove('locked');
    // 从地址栏移除 k，避免访问码留在链接/历史里
    const url = new URL(location.href);
    if (url.searchParams.has('k')) { url.searchParams.delete('k'); history.replaceState(null, '', url); }
    bootstrap();
  } catch (error) {
    showGateError(error.message || '验证失败，请稍后重试。');
  } finally {
    gateSubmit.disabled = false;
    gateSubmit.innerHTML = '进入 <span aria-hidden="true">↗</span>';
  }
}

gateForm.addEventListener('submit', event => {
  event.preventDefault();
  unlockWith(gateInput.value);
});

let searchController, detailController, hls, selectedMovie, selectedEpisode;
let selectedSource, selectedPrecise, downloadController;
let nativeHlsAttempt = false; // 当前集是否走的原生 HLS（失败时可降级到 hls.js）
let finishedDownload;
let query = '', page = 0, total = 0, shown = 0, streamVersion = 0;
let resultsLoading = false, retrying = false, stalls = 0, loadingTimer, progressWriteTimer, historyReportTimer;
const DEVICE_KEY = 'pianke-device-name';
const LOCAL_HISTORY_KEY = 'pianke-history-local';
const HISTORY_LIMIT = 100;
const historyDialog = $('history-dialog');
const historyList = $('history-list');
let historyController, historyLoaded = false;
const help = $('help-dialog');
const airplaySupported = typeof video.webkitShowPlaybackTargetPicker === 'function';
const remoteSupported = !!video.remote && typeof video.remote.prompt === 'function';
$('cast-label').textContent = airplaySupported ? 'AirPlay 投屏' : '投屏';
$('help-button').addEventListener('click', () => help.showModal());
$('close-help').addEventListener('click', () => help.close());
$('help-done').addEventListener('click', () => help.close());
help.addEventListener('click', event => { if (event.target === help) { const r = help.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) help.close(); } });

$('cast-button').addEventListener('click', () => {
  if (!selectedEpisode || !video.currentSrc) { help.showModal(); return; }
  try {
    if (airplaySupported) video.webkitShowPlaybackTargetPicker();
    else if (remoteSupported) video.remote.prompt().catch(error => {
      if (error.name !== 'NotAllowedError' && error.name !== 'AbortError') help.showModal();
    });
    else help.showModal();
  } catch { help.showModal(); }
});
video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
  const connected = !!video.webkitCurrentPlaybackTargetIsWireless;
  $('cast-button').classList.toggle('connected', connected);
  $('cast-label').textContent = connected ? 'AirPlay 已连接' : 'AirPlay 投屏';
});
if (video.remote) {
  for (const event of ['connect', 'disconnect']) video.remote.addEventListener(event, () => {
    const connected = video.remote.state === 'connected';
    $('cast-button').classList.toggle('connected', connected);
    $('cast-label').textContent = connected ? '已连接大屏' : (airplaySupported ? 'AirPlay 投屏' : '投屏');
  });
}

function overlay(text) {
  $('video-overlay-text').textContent = text || '';
  $('video-overlay').hidden = !text;
}
function videoError(text) {
  clearTimeout(loadingTimer);
  $('playback-error').textContent = text;
  $('playback-error').hidden = !text;
  if (text) { overlay(''); $('playback-status').textContent = '片源暂时无法播放'; }
}
function clearStream() {
  streamVersion++;
  clearTimeout(loadingTimer);
  clearTimeout(progressWriteTimer);
  clearTimeout(historyReportTimer); historyReportTimer = null;
  if (hls) { hls.destroy(); hls = null; }
  video.pause();
  video.removeAttribute('src');
  video.load();
}
function closePlayer() {
  detailController?.abort();
  clearTimeout(progressWriteTimer);
  flushHistoryReport(); // 关闭前同步最后一次进度（此时 selectedMovie 仍在）
  selectedMovie = selectedEpisode = null;
  downloadButton.disabled = true;
  clearStream();
  syncUrl({ play: true, time: 0 }); // 关闭播放器时清除 v/e/t
  $('player-section').hidden = true;
  document.body.classList.remove('video-active');
  document.title = '片刻 · 搜索你想看的';
}
$('close-player').addEventListener('click', closePlayer);

// ---- URL 状态同步 ----
// 把搜索条件与播放位置写进 URL：刷新后能原样恢复，回到正在看的那集和进度。
// 参数：q 搜索词 / exact 精准模式 / src 片源 / v 影片 id / e 集序号 / t 播放秒数。
function syncUrl({ search, play, time } = {}) {
  const url = new URL(location.href);
  if (search) {
    url.searchParams.set('q', query);
    url.searchParams.set('exact', preciseSearch.checked ? '1' : '0');
    url.searchParams.set('src', currentSource);
  }
  if (play) {
    if (selectedMovie) url.searchParams.set('v', selectedMovie.id);
    else url.searchParams.delete('v');
    if (selectedEpisode) url.searchParams.set('e', selectedEpisode.index);
    else url.searchParams.delete('e');
    if (selectedSource) url.searchParams.set('src', selectedSource);
  }
  if (time !== undefined) {
    const seconds = Math.floor(time);
    if (seconds > 0) url.searchParams.set('t', seconds);
    else url.searchParams.delete('t');
  }
  history.replaceState(null, '', url);
}

// 播放进度变化频繁，节流写入，避免每帧都改地址栏。
function queueProgressWrite() {
  clearTimeout(progressWriteTimer);
  progressWriteTimer = setTimeout(() => {
    if (selectedMovie && selectedEpisode) syncUrl({ play: true, time: video.currentTime });
  }, 1000);
}

// 用 hls.js 挂载 m3u8（MSE）。原生 HLS 失败时的降级路径。
function attachHls(url, version) {
  if (!globalThis.Hls?.isSupported()) return false;
  // 缓冲调大 + 提前拉取下一段：吸收源站网络抖动，减少播放中卡顿。
  hls = new Hls({
    maxBufferLength: 60, maxMaxBufferLength: 120,
    backBufferLength: 30, maxBufferSize: 60 * 1024 * 1024,
    maxLoadingDelay: 8, // 一次加载批次最多预取未来 8 秒的分片
  });
  const instance = hls;
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (version !== streamVersion || !data.fatal) return;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && stalls++ < 2) {
      $('playback-status').textContent = '网络不稳定，正在重试…';
      instance.startLoad();
    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && stalls++ < 2) instance.recoverMediaError();
    else videoError(`${SOURCES[selectedMovie.playbackSource || selectedSource].label}片源加载失败。请点“重新加载”，或稍后再试。`);
  });
  hls.loadSource(url);
  hls.attachMedia(video);
  return true;
}

function startEpisode(episode, position = 0) {
  clearStream();
  selectedEpisode = episode;
  retrying = false; stalls = 0;
  nativeHlsAttempt = false;
  syncUrl({ play: true, time: position }); // 记录当前影片与集，进度按起播位置写入
  reportHistory(position); // 上报到共享历史
  const version = streamVersion;
  videoError('');
  overlay('正在连接片源…');
  $('playback-status').textContent = '正在加载 · ' + episode.title;
  for (const button of $('episodes').children) button.setAttribute('aria-pressed', String(Number(button.dataset.index) === episode.index));
  const url = SOURCES[selectedSource].adapter.safeMediaUrl(episode.url);
  downloadButton.disabled = !url || !!downloadController;
  if (!url) { videoError('这个片源没有可用的 HTTPS 视频地址，请选择其他剧集。'); return; }
  // Native HLS keeps the actual HTTPS media URL on the video element, enabling AirPlay.
  // Some Chromium builds report "maybe" but can't handle AES-128/key edge cases; fall back to hls.js on error.
  if (/\.(mp4|webm|mov|m4v|ts)$/i.test(new URL(url).pathname)) {
    video.src = url;
    video.load();
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    nativeHlsAttempt = true;
    video.src = url;
    video.load();
  } else if (attachHls(url, version)) {
    /* hls.js attached */
  } else { videoError('当前浏览器不支持此视频格式，请使用 Safari 或新版 Chrome。'); return; }
  loadingTimer = setTimeout(() => {
    if (version === streamVersion && video.readyState < 2) videoError('视频加载较慢或片源不可用。请点击“重新加载”重试。');
  }, 35000);
  if (position > 0) video.addEventListener('loadedmetadata', () => {
    if (version === streamVersion) video.currentTime = Math.min(position, Math.max(0, video.duration - 1));
  }, { once: true });
  video.play().catch(() => {
    if (version !== streamVersion) return;
    overlay('');
    if (!video.error) $('playback-status').textContent = '点击视频中的播放按钮开始';
  });
}

async function openMovie(id, source, exact, trigger, restore) {
  detailController?.abort();
  const controller = new AbortController(); detailController = controller;
  const { adapter } = SOURCES[source];
  clearStream();
  selectedMovie = selectedEpisode = null;
  selectedSource = source;
  selectedPrecise = exact;
  downloadButton.disabled = true;
  $('player-section').hidden = false;
  document.body.classList.add('video-active');
  $('video-title').textContent = trigger?.dataset.name || '正在获取片源…';
  $('video-meta').textContent = '';
  $('episodes').replaceChildren(); $('episode-count').textContent = '';
  $('playback-status').textContent = '正在获取播放地址…';
  videoError(''); overlay('正在获取片源…');
  $('player-section').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  try {
    const movie = await adapter.movieDetails(id, controller.signal, { fallback: !exact });
    if (controller.signal.aborted) return;
    selectedMovie = movie;
    $('video-title').textContent = movie.name;
    document.title = `${movie.name} · 片刻`;
    $('video-meta').textContent = [SOURCES[movie.playbackSource || source].label, movie.year, movie.area, movie.typeIdName, movie.lang].filter(Boolean).join(' / ');
    $('episode-count').textContent = `${movie.urls.length} 集`;
    for (const episode of movie.urls) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'episode';
      button.textContent = episode.title || `第 ${episode.index} 集`;
      button.dataset.index = episode.index; button.setAttribute('aria-pressed', 'false');
      button.disabled = !!episode.vip || !adapter.safeMediaUrl(episode.url);
      if (episode.vip) { button.textContent += ' · VIP'; button.title = '此片源需要会员'; }
      button.addEventListener('click', () => startEpisode(episode));
      $('episodes').append(button);
    }
    const target = restore?.index != null
      ? movie.urls.find(item => item.index === restore.index && !item.vip && adapter.safeMediaUrl(item.url))
      : undefined;
    const first = target || firstPlayable(movie, adapter);
    if (first) startEpisode(first, restore?.position || 0);
    else videoError('这个内容没有可直接播放的公开片源，可能需要会员。');
  } catch (error) {
    if (!controller.signal.aborted) videoError(error.message || '无法获取片源，请重试。');
  }
}

$('retry-video').addEventListener('click', async () => {
  if (!selectedMovie || !selectedEpisode || retrying) return;
  retrying = true;
  const movieId = selectedMovie.id, episodeIndex = selectedEpisode.index, position = video.currentTime || 0;
  const version = streamVersion;
  $('retry-video').disabled = true;
  $('playback-status').textContent = '正在刷新片源…';
  try {
    const fresh = await SOURCES[selectedSource].adapter.movieDetails(movieId, detailController.signal, { fallback: !selectedPrecise });
    if (version !== streamVersion || selectedMovie?.id !== movieId) return;
    selectedMovie = fresh;
    const episode = fresh.urls.find(item => item.index === episodeIndex && !item.vip);
    if (!episode) throw new Error('这个片源已不可用，请重新选择。');
    startEpisode(episode, position);
  } catch (error) { if (version === streamVersion) videoError(error.message); }
  finally { retrying = false; $('retry-video').disabled = false; }
});

cancelDownload.addEventListener('click', () => downloadController?.abort());
downloadButton.addEventListener('click', async () => {
  if (!selectedEpisode || selectedEpisode.vip || downloadController) return;
  const url = SOURCES[selectedSource].adapter.safeMediaUrl(selectedEpisode.url);
  if (!url) return;
  const source = SOURCES[selectedMovie.playbackSource || selectedSource].label;
  const title = [selectedMovie.name, selectedEpisode.title, source].filter(Boolean).join(' - ');
  const controller = new AbortController();
  downloadController = controller;
  downloadButton.disabled = true;
  downloadPanel.hidden = cancelDownload.hidden = false;
  saveDownload.hidden = true;
  if (finishedDownload) {
    const previous = finishedDownload;
    URL.revokeObjectURL(saveDownload.href);
    saveDownload.removeAttribute('href');
    finishedDownload = undefined;
    setTimeout(() => previous.remove?.(), 300000);
  }
  downloadStatus.textContent = `正在准备 ${title}…`;
  let shownProgress = '';
  try {
    const { downloadMedia } = await import('./download.js');
    finishedDownload = await downloadMedia(url, title, {
      signal: controller.signal,
      onProgress(done, total) {
        const progress = total ? `${Math.floor(done * 100 / total)}%` : `${Math.floor(done / 1048576)} MB`;
        if (progress === shownProgress) return;
        shownProgress = progress;
        downloadStatus.textContent = `正在下载 ${title} · ${progress}`;
      },
    });
    saveDownload.href = URL.createObjectURL(finishedDownload.file);
    saveDownload.download = finishedDownload.name;
    saveDownload.hidden = false;
    saveDownload.click();
    downloadStatus.textContent = `${title} 已准备好，可在浏览器下载记录中查看。`;
  } catch (error) {
    downloadStatus.textContent = controller.signal.aborted ? '已取消下载。'
      : error.name === 'AbortError' || error.name === 'TimeoutError' ? '连接片源超时，请重试。'
      : error instanceof TypeError ? '无法读取片源下载数据，请尝试其他片源。'
      : error.name === 'QuotaExceededError' ? '浏览器存储空间不足，无法保存原片。'
      : `下载失败。 ${error.message}`;
  } finally {
    downloadController = undefined;
    cancelDownload.hidden = true;
    downloadButton.disabled = !selectedEpisode || !SOURCES[selectedSource].adapter.safeMediaUrl(selectedEpisode.url);
  }
});
for (const event of ['loadedmetadata', 'canplay']) video.addEventListener(event, () => {
  if (!selectedEpisode) return;
  clearTimeout(loadingTimer); overlay('');
  if (video.paused) $('playback-status').textContent = '已就绪 · 点击视频开始播放';
});
video.addEventListener('timeupdate', () => { if (selectedEpisode) { queueProgressWrite(); queueHistoryReport(); } });
video.addEventListener('playing', () => { if (!selectedEpisode) return; clearTimeout(loadingTimer); overlay(''); videoError(''); $('playback-status').textContent = '正在播放 · ' + selectedEpisode.title; });
video.addEventListener('waiting', () => { if (selectedEpisode) $('playback-status').textContent = '正在缓冲…'; });
video.addEventListener('pause', () => { if (!selectedEpisode) return; if (!video.ended) $('playback-status').textContent = '已暂停'; queueProgressWrite(); flushHistoryReport(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && selectedEpisode) { syncUrl({ play: true, time: video.currentTime }); flushHistoryReport(); } });
window.addEventListener('pagehide', () => { if (selectedEpisode) { syncUrl({ play: true, time: video.currentTime }); flushHistoryReport(); } }); // 刷新/关闭瞬间同步保存，不等节流
video.addEventListener('error', () => {
  if (!selectedEpisode || !video.error) return;
  // 原生 HLS 在部分 Chrome 内核上处理不了 AES-128/相对路径 key 等，降级到 hls.js 重试一次。
  if (nativeHlsAttempt && !hls && globalThis.Hls?.isSupported()) {
    nativeHlsAttempt = false;
    const url = SOURCES[selectedSource].adapter.safeMediaUrl(selectedEpisode.url);
    const position = video.currentTime || 0;
    if (url) {
      clearTimeout(loadingTimer);
      videoError('');
      video.removeAttribute('src');
      video.load();
      attachHls(url, streamVersion);
      overlay('正在切换播放内核…');
      if (position > 0) video.addEventListener('loadedmetadata', () => {
        video.currentTime = Math.min(position, Math.max(0, video.duration - 1));
      }, { once: true });
      video.play().catch(() => {});
      return;
    }
  }
  if (!hls) videoError('视频源暂时无法播放，请点“重新加载”重试。');
});
video.addEventListener('ended', () => {
  $('playback-status').textContent = '本集播放结束';
  if (selectedEpisode) { syncUrl({ play: true, time: 0 }); flushHistoryReport(); } // 播完归零并同步，刷新时从头开始
});

let metadataController;
let metadataInFlight = 0;
const metadataCards = new WeakMap();
const metadataQueue = new Set();
const metadataObserver = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting && metadataCards.has(target)) metadataQueue.add(target);
    else metadataQueue.delete(target);
  }
  loadVisibleMetadata();
});

function loadVisibleMetadata() {
  while (metadataInFlight < 2 && metadataQueue.size) {
    const card = metadataQueue.values().next().value;
    metadataQueue.delete(card);
    metadataObserver.unobserve(card);
    const { item, adapter, output, signal, poster } = metadataCards.get(card);
    metadataCards.delete(card);
    if (signal.aborted) continue;
    metadataInFlight++;
    output.textContent = '正在查询清晰度和时长…';
    (async () => {
      let movie = item;
      let episode = firstPlayable(movie, adapter);
      if (!episode && !item.vip) {
        const detailSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
        movie = await adapter.movieDetails(item.id, detailSignal, { fallback: false });
        episode = firstPlayable(movie, adapter);
      }
      // 搜索接口的列表常不带海报字段，详情里才有；补一张上去，避免一直是占位图。
      if (poster && !poster.querySelector('img')) {
        const posterUrl = adapter.imageUrl(movie);
        if (posterUrl) {
          const img = document.createElement('img');
          img.src = posterUrl; img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
          img.addEventListener('error', () => img.remove(), { once: true });
          poster.append(img);
        }
      }
      if (!episode) return formatMediaInfo({});
      const info = await inspectMedia(adapter.safeMediaUrl(episode.url), signal);
      const episodeTitle = episode.title || '';
      const label = movie.urls.length > 1 || /^第.*[集话期]/.test(episodeTitle)
        ? episodeTitle || `第 ${episode.index} 集` : '';
      return formatMediaInfo(info, label);
    })().then(text => {
      if (!signal.aborted) output.textContent = text;
    }).catch(() => {
      if (!signal.aborted) output.textContent = '暂无清晰度和时长';
    }).finally(() => {
      metadataInFlight--;
      loadVisibleMetadata();
    });
  }
}

function appendResults(items, source, exact = false) {
  const { label, adapter } = SOURCES[source];
  for (const item of items) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'movie'; button.dataset.name = item.name;
    button.setAttribute('aria-label', exact ? `播放 ${item.name} · ${label}` : `播放 ${item.name}`);
    const poster = document.createElement('div'); poster.className = 'poster';
    const placeholder = document.createElement('span'); placeholder.className = 'poster-placeholder'; placeholder.textContent = '片刻'; placeholder.setAttribute('aria-hidden', 'true'); poster.append(placeholder);
    const src = adapter.imageUrl(item);
    if (src) {
      const img = document.createElement('img'); img.src = src; img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => img.remove(), { once: true }); poster.append(img);
    }
    if (Number(item.score) > 0) { const score = document.createElement('span'); score.className = 'score'; score.textContent = Number(item.score).toFixed(1); poster.append(score); }
    if (item.remarks || item.vip) { const remark = document.createElement('span'); remark.className = 'remark'; remark.textContent = [item.remarks, item.vip ? 'VIP' : ''].filter(Boolean).join(' · '); poster.append(remark); }
    const title = document.createElement('h3'); title.textContent = item.name;
    const meta = document.createElement('p'); meta.textContent = [exact && label, item.year, item.area].filter(Boolean).join(' / ');
    const media = document.createElement('p');
    media.className = 'movie-media';
    button.append(poster, title, meta, media);
    button.addEventListener('click', () => openMovie(item.id, source, exact, button));
    $('results').append(button);
    metadataCards.set(button, { item, adapter, output: media, poster, signal: metadataController.signal });
    metadataObserver.observe(button);
  }
}

async function runSearch(nextQuery, append = false) {
  if (append && resultsLoading) return;
  searchController?.abort();
  const controller = new AbortController(); searchController = controller;
  const exact = preciseSearch.checked;
  const source = currentSource;
  if (!append) {
    metadataController?.abort();
    metadataController = new AbortController();
    metadataObserver.disconnect();
    metadataQueue.clear();
    query = nextQuery; page = 0; shown = 0; total = 0;
    $('results').replaceChildren();
    closePlayer();
    syncUrl({ search: true });
  }
  resultsLoading = true;
  $('load-more').disabled = true; $('search-button').setAttribute('aria-busy', 'true');
  $('results-section').hidden = false; $('empty-state').hidden = true;
  document.body.classList.add('has-results');
  $('results-title').textContent = `“${query}”`;
  $('results-count').textContent = '';
  const allSourceLabels = Object.values(SOURCES).map(s => s.label).join('、');
  $('search-status').textContent = exact ? `正在搜索${allSourceLabels}…`
    : append ? '正在加载更多…' : `正在搜索${SOURCES[source].label}片源…`;
  $('load-more').hidden = true;
  try {
    if (exact) {
      const failed = await searchExact(SOURCES, nextQuery, controller.signal, (resultSource, items) => {
        appendResults(items, resultSource, true);
        shown += items.length;
        $('results-count').textContent = `已找到 ${shown} 条`;
      });
      $('results-count').textContent = `共 ${shown} 条`;
      $('search-status').textContent = failed.length
        ? `${failed.map(key => SOURCES[key].label).join('、')}未完成搜索，当前结果可能不完整。`
        : shown ? '' : `${Object.keys(SOURCES).length} 个源均未找到片名完全一致的结果。`;
      $('load-more').hidden = !failed.length;
      $('load-more').textContent = '重试精准搜索';
      return;
    }
    const result = await SOURCES[source].adapter.searchMovies(query, page + 1, controller.signal);
    if (controller.signal.aborted) return;
    page = result.page; total = result.total; shown += result.items.length;
    appendResults(result.items, source);
    $('results-count').textContent = `共 ${total} 部`;
    $('search-status').textContent = shown ? '' : '没有找到相关片源，试试更短的片名或其他关键词。';
    $('load-more').hidden = shown >= total || result.items.length === 0;
    $('load-more').textContent = '加载更多 ↓';
  } catch (error) {
    if (!controller.signal.aborted) {
      $('search-status').textContent = error.message || '搜索失败，请稍后重试。';
      $('load-more').hidden = false;
      $('load-more').textContent = '重试搜索';
    }
  } finally {
    if (!controller.signal.aborted) {
      resultsLoading = false;
      $('load-more').disabled = false;
      $('search-button').removeAttribute('aria-busy');
    }
  }
}
$('search-form').addEventListener('submit', event => {
  event.preventDefault();
  const value = $('query').value.trim();
  if (value) runSearch(value);
  else $('query').focus();
});
$('load-more').addEventListener('click', () => runSearch(query, !preciseSearch.checked));

// ---- 首页热门榜（豆瓣热播剧 / 热门电影 / 纪录片）----
let hotController;
// 去掉豆瓣标题里片源通常不带的前后綴，提升精准模式命中率。
function hotSearchTerm(title) {
  return String(title || '')
    .replace(/[（(].*?[）)]/g, '')        // 去括号补充说明
    .replace(/\s+(年番\d+|第[一二三四五六七八九十\d]+季|第[一二三四五六七八九十\d]+部|重制版|剧版)$/g, '')
    .trim();
}
function renderHot(groups) {
  const root = $('hot-groups');
  root.replaceChildren();
  let total = 0;
  for (const group of groups) {
    const titles = Array.isArray(group.titles) ? group.titles.filter(Boolean) : [];
    if (!titles.length) continue;
    const row = document.createElement('div');
    row.className = 'hot-row';
    const label = document.createElement('span');
    label.className = 'hot-label';
    label.textContent = group.label || '热门';
    row.append(label);
    for (const title of titles) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'hot-chip';
      chip.textContent = title;
      chip.title = `搜索：${title}`;
      chip.addEventListener('click', () => {
        const term = hotSearchTerm(title) || title;
        $('query').value = term;
        $('results-section').scrollIntoView({ behavior: 'auto', block: 'start' });
        runSearch(term);
      });
      row.append(chip);
      total++;
    }
    root.append(row);
  }
  $('hot-section').hidden = total === 0;
}
async function loadHot() {
  hotController?.abort();
  hotController = new AbortController();
  try {
    const groups = await feifan.fetchHot(hotController.signal);
    if (!hotController.signal.aborted) renderHot(groups);
  } catch { /* 热门榜失败不影响搜索主功能 */ }
}

// ---- 片源切换与代理配置 ----
const proxyDialog = $('proxy-dialog');
const proxyInput = $('proxy-url');
const proxyError = $('proxy-error');
const sourceTabs = document.querySelectorAll('[data-source]');
const sourceNote = $('source-note');

function updateSearchMode() {
  const exact = preciseSearch.checked;
  for (const tab of sourceTabs) tab.hidden = exact;
  const input = $('query');
  input.placeholder = exact ? '输入完整片名…' : '搜索电影、剧集、综艺、动漫…';
  const source = SOURCES[currentSource];
  const needsSetup = source.needsProxy && !feifan.isProxyConfigured();
  sourceNote.textContent = exact ? '同时搜索全部片源，只显示片名完全一致的结果。'
    : needsSetup ? `${source.label}源需先配置一个免费代理（见下方说明）。` : source.note;
}
preciseSearch.addEventListener('change', () => {
  updateSearchMode();
  const value = $('query').value.trim() || query;
  if (value) runSearch(value);
});

function showProxyError(text) {
  proxyError.textContent = text || '';
  proxyError.hidden = !text;
}

function savedProxy() {
  try { return localStorage.getItem('pianke-feifan-proxy') || ''; } catch { return ''; }
}
function applySavedProxy() {
  const saved = savedProxy();
  if (saved) { try { feifan.setProxyUrl(saved); } catch { /* ignore stale value */ } }
}
function setActiveSource(name) {
  if (!SOURCES[name]) return;
  currentSource = name;
  for (const tab of sourceTabs) tab.setAttribute('aria-pressed', String(tab.dataset.source === name));
  updateSearchMode();
  if (query) runSearch(query);
}
for (const tab of sourceTabs) {
  tab.addEventListener('click', () => {
    const name = tab.dataset.source;
    setActiveSource(name);
    if (SOURCES[name].needsProxy && !feifan.isProxyConfigured()) { showProxyError(''); proxyDialog.showModal(); }
  });
}
$('proxy-open').addEventListener('click', () => { proxyInput.value = savedProxy(); showProxyError(''); proxyDialog.showModal(); });
$('proxy-close').addEventListener('click', () => proxyDialog.close());
$('proxy-done').addEventListener('click', () => proxyDialog.close());
$('proxy-save').addEventListener('click', () => {
  try {
    const value = proxyInput.value.trim();
    if (!value) throw new Error('请输入代理地址。');
    feifan.setProxyUrl(value);
    try { localStorage.setItem('pianke-feifan-proxy', feifan.getProxyUrl()); } catch { /* storage disabled */ }
    showProxyError('');
    proxyDialog.close();
    setActiveSource('feifan');
  } catch (error) {
    showProxyError(error.message);
  }
});

// ---- 共享播放历史 ----
// 构造当前播放项的快照；position 为当前进度秒数。
function historySnapshot(position) {
  return {
    v: selectedMovie.id,
    n: selectedMovie.name,
    src: selectedSource,
    e: selectedEpisode.index,
    et: selectedEpisode.title || `第 ${selectedEpisode.index} 集`,
    t: Math.max(0, Math.floor(position) || 0),
    by: deviceName() || '匿名设备',
    at: Date.now(),
  };
}
function sendHistory(item) {
  writeLocalHistory(item); // 本地镜像立即可见，不等 KV 同步
  feifan.pushHistory(item).catch(() => { /* 上报失败不影响播放 */ });
}
// 起播 / 切集：立即上报（进度按起播位置）。
function reportHistory(position = 0) {
  if (!unlocked || !selectedMovie || !selectedEpisode) return;
  sendHistory(historySnapshot(position));
}
// 播放中进度：节流上报，避免每秒写 KV（免费额度有限）。
// 同一影片+集+设备在 Worker 端去重更新，因此重复上报只会刷新进度与时间。
function queueHistoryReport() {
  if (historyReportTimer) return;
  historyReportTimer = setTimeout(() => {
    historyReportTimer = null;
    if (!unlocked || !selectedMovie || !selectedEpisode || video.ended) return;
    const t = Math.floor(video.currentTime);
    if (!Number.isFinite(t) || t < 1) return;
    sendHistory(historySnapshot(t));
  }, 15000); // 每 15 秒最多写一次 KV
}
// 暂停 / 切后台 / 关闭 / 播完：立刻同步进度，不等节流。
function flushHistoryReport() {
  clearTimeout(historyReportTimer);
  historyReportTimer = null;
  if (!unlocked || !selectedMovie || !selectedEpisode) return;
  sendHistory(historySnapshot(video.ended ? 0 : video.currentTime));
}

function formatHistoryTime(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const now = Date.now();
  const diff = now - at;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000 && date.getDate() === new Date(now).getDate()) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function renderHistory(items) {
  historyList.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'history-empty';
    empty.textContent = '还没有观看记录。播放任意影片后会出现在这里。';
    historyList.append(empty);
    return;
  }
  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'history-item';
    const title = document.createElement('span');
    title.className = 'history-title';
    title.textContent = item.n || '未命名';
    const meta = document.createElement('span');
    meta.className = 'history-meta';
    const parts = [SOURCES[item.src]?.label, item.et, item.t > 0 ? `看到 ${Math.floor(item.t / 60)} 分钟` : '', item.by].filter(Boolean);
    meta.textContent = parts.join(' · ');
    const time = document.createElement('span');
    time.className = 'history-time';
    time.textContent = formatHistoryTime(item.at);
    button.append(title, meta, time);
    button.addEventListener('click', () => {
      if (!SOURCES[item.src]) return;
      historyDialog.close();
      openMovie(item.v, item.src, true, null, { index: item.e, position: item.t || 0 });
    });
    historyList.append(button);
  }
}

async function loadHistory() {
  historyController?.abort();
  historyController = new AbortController();
  const loading = document.createElement('p');
  loading.className = 'history-empty';
  loading.textContent = '加载中…';
  historyList.replaceChildren(loading);
  try {
    // 历史是共享的：一律以服务端为准，保证所有设备看到同一份列表。
    // 本地镜像不再合并进来（各设备本地内容不同，合并会导致跨设备显示不一致）。
    const remote = await feifan.fetchHistory(historyController.signal);
    if (historyController.signal.aborted) return;
    historyLoaded = true;
    // 再加一道保险：补齐本机刚上报、服务端可能尚未同步的那些记录。
    // 只补最近 60 秒且服务端确实没有的，避免旧本地记录污染共享视图。
    const now = Date.now();
    const remoteKeys = new Set(remote.map(x => `${x.v}|${x.src}|${x.e}|${x.by}`));
    const freshLocal = readLocalHistory().filter(x =>
      now - Number(x.at) < 60000 && !remoteKeys.has(`${x.v}|${x.src}|${x.e}|${x.by}`));
    renderHistory(freshLocal.length ? [...freshLocal, ...remote] : remote);
  } catch (error) {
    if (historyController.signal.aborted) return;
    // 服务端拉取失败时才用本地镜像兜底，并明确标注是离线内容。
    const local = readLocalHistory();
    if (local.length) {
      renderHistory(local);
      const note = document.createElement('p');
      note.className = 'history-empty';
      note.textContent = '当前无法连接共享服务，显示的是本机记录。';
      historyList.prepend(note);
    } else {
      const failed = document.createElement('p');
      failed.className = 'history-empty';
      failed.textContent = error.message || '加载历史失败，请稍后重试。';
      historyList.replaceChildren(failed);
    }
  }
}

$('history-button').addEventListener('click', () => {
  $('device-name').value = deviceName();
  $('device-name-status').hidden = true;
  historyDialog.showModal();
  loadHistory();
});
$('history-close').addEventListener('click', () => historyDialog.close());
historyDialog.addEventListener('click', event => {
  if (event.target === historyDialog) historyDialog.close();
});
$('device-name-save').addEventListener('click', () => {
  const value = $('device-name').value.trim().slice(0, 24) || '匿名设备';
  saveDeviceName(value);
  const status = $('device-name-status');
  status.textContent = '已保存到本机';
  status.hidden = false;
});

function bootstrap() {
  applySavedProxy();
  const params = new URL(location.href).searchParams;
  const initialSource = params.get('src');
  if (initialSource && SOURCES[initialSource]) {
    currentSource = initialSource;
    for (const tab of sourceTabs) tab.setAttribute('aria-pressed', String(tab.dataset.source === currentSource));
  }
  preciseSearch.checked = params.get('exact') !== '0';
  updateSearchMode();
  loadHot(); // 首页热门标签（失败静默，不影响主功能）
  const initialQuery = params.get('q')?.trim().slice(0, 100);
  if (initialQuery) { $('query').value = initialQuery; runSearch(initialQuery); }

  // 恢复正在播放的影片、集与进度。完整播放态 = v + e；缺任一则视为无播放态。
  const videoId = params.get('v')?.trim();
  const episodeIndex = params.get('e');
  if (videoId && episodeIndex != null && SOURCES[initialSource]) {
    const position = Number(params.get('t'));
    openMovie(videoId, initialSource, preciseSearch.checked, null, {
      index: Number(episodeIndex),
      position: Number.isFinite(position) && position > 0 ? position : 0,
    });
  }
}

// 未在门禁文件中直接内联邀请码；校验一律通过 Worker 完成。
document.body.classList.add('locked');
const urlParams = new URL(location.href).searchParams;
const linkCode = urlParams.get('k')?.trim();
const savedCode = storedInvite();
if (linkCode) {
  gateInput.value = linkCode;
  unlockWith(linkCode);
} else if (savedCode) {
  // 本地有码：立即解锁，不让用户对着门禁页等网络往返（那一两秒就是复核请求）。
  // 同时在后台静默复核（真码可能已改）；若码已失效，再锁回去并提示重新输入。
  feifan.setInviteCode(savedCode);
  unlocked = true;
  gate.hidden = true;
  document.body.classList.remove('locked');
  bootstrap();
  (async () => {
    try {
      const ok = await feifan.verifyInvite(savedCode);
      if (!ok) throw new Error('invite expired');
    } catch {
      // 复核期间用户可能已用新码重新解锁，此时不要覆盖其状态。
      if (storedInvite() !== savedCode) return;
      forgetInvite();
      unlocked = false;
      gate.hidden = false;
      document.body.classList.add('locked');
      showGateError('访问码已更新，请重新输入。');
    }
  })();
} else {
  gate.hidden = false;
}
