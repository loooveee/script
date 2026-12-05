// ==UserScript==
// @name         QMHv3 HLS Player & VIP Bypass
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Bypass VIP/limit on qmhv3.lat — intercepts the HLS resolve call and replaces the player
// @match        https://qmhv3.lat/*
// @include      /^https:\/\/qm.*\/.*$/
// @grant        none
// @allFrames    true
// @require      https://cdn.jsdelivr.net/npm/hls.js@1.6.13/dist/hls.min.js
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // ── Constants ───────────────────────────────────────────────────────────────
  const RESOLVE_PATH   = '/api/v1/upload/video-hls/resolve';  // POST {token, hash} → {success, data:{url}}
  const ACCESS_KEY     = 'access_token';                       // localStorage key for JWT
  const MESSAGE_TYPE   = 'QMHV3_RESOLVED_HLS';
  const isTopFrame     = window === window.top;

  let currentPlaylistUrl  = null;
  let playerCleanup       = null;
  let mountTimer          = null;
  let mountGeneration     = 0;
  let playerObserver      = null;
  let playerPortal        = null;
  let portalPositionCleanup = null;

  // ── Boot ─────────────────────────────────────────────────────────────────────
  installFetchInterceptor();
  installXhrInterceptor();
  if (isTopFrame) {
    window.addEventListener('message', handleResolvedPlaylist);
    watchNavigation();
    patchVipGates();
  }

  // ── Fetch interceptor: catch the resolve call ─────────────────────────────
  function installFetchInterceptor() {
    if (window.__qmhv3FetchInstalled) return;
    window.__qmhv3FetchInstalled = true;

    const _fetch = window.fetch.bind(window);
    window.fetch = async function (...args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      const response = await _fetch(...args);

      if (url.includes(RESOLVE_PATH) && response.ok) {
        response.clone().json().then(payload => {
          const playlistUrl = payload?.data?.url;
          if (payload?.success && typeof playlistUrl === 'string') {
            window.top.postMessage({ type: MESSAGE_TYPE, playlistUrl }, '*');
          }
        }).catch(() => {});
      }

      return response;
    };
  }

  // ── XHR interceptor: axios uses XHR internally ───────────────────────────
  function installXhrInterceptor() {
    if (window.__qmhv3XhrInstalled) return;
    window.__qmhv3XhrInstalled = true;

    const _open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this._qmhUrl = url;
      return _open.apply(this, [method, url, ...rest]);
    };

    const _send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (...args) {
      if ((this._qmhUrl || '').includes(RESOLVE_PATH)) {
        this.addEventListener('readystatechange', function () {
          if (this.readyState !== 4 || !this.responseText) return;
          try {
            const payload = JSON.parse(this.responseText);
            const playlistUrl = payload?.data?.url;
            if (payload?.success && typeof playlistUrl === 'string') {
              window.top.postMessage({ type: MESSAGE_TYPE, playlistUrl }, '*');
            }
          } catch (_) {}
        });
      }
      return _send.apply(this, args);
    };
  }

  // ── Receive resolved playlist URL ────────────────────────────────────────
  function handleResolvedPlaylist(event) {
    if (!isTopFrame) return;
    if (event.data?.type !== MESSAGE_TYPE || typeof event.data.playlistUrl !== 'string') return;
    currentPlaylistUrl = event.data.playlistUrl;
    scheduleMount(600);
  }

  // ── VIP/login gate bypass ────────────────────────────────────────────────
  // Removes DOM overlays that ask you to log in or upgrade to VIP,
  // and also auto-triggers the resolve call when it detects a VIP-only video.
  function patchVipGates() {
    const GATE_TEXTS = [
      'đăng nhập', 'đăng ký', 'login', 'sign in',
      'nâng cấp', 'vip', 'mua vip', 'upgrade',
      'mở khóa', 'unlock', 'xem vip',
    ];

    function removeGates() {
      document.querySelectorAll('*').forEach(el => {
        if (el.children.length > 8) return;
        const txt = (el.innerText || '').toLowerCase();
        if (!GATE_TEXTS.some(g => txt.includes(g))) return;
        const s = getComputedStyle(el);
        if (['fixed', 'absolute'].includes(s.position) && parseInt(s.zIndex) > 5)
          el.style.display = 'none';
      });
    }

    document.addEventListener('DOMContentLoaded', () => {
      removeGates();
      new MutationObserver(removeGates)
        .observe(document.body, { childList: true, subtree: true });
    });

    // Also patch localStorage so is_vip checks in React state see true
    const _getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      const val = _getItem.call(this, key);
      // Don't touch access_token — the site needs the real one
      if (key === ACCESS_KEY) return val;
      // Spoof any stored user data to claim VIP
      if (val) {
        try {
          const obj = JSON.parse(val);
          if (obj && typeof obj === 'object' && 'is_vip' in obj)   obj.is_vip   = true;
          if (obj && typeof obj === 'object' && 'watch_type' in obj) obj.watch_type = 'free';
          return JSON.stringify(obj);
        } catch (_) {}
      }
      return val;
    };
  }

  // ── SPA navigation reset ─────────────────────────────────────────────────
  function watchNavigation() {
    let lastUrl = location.href;

    function onUrlChange() {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      clearTimeout(mountTimer);
      currentPlaylistUrl = null;
      playerCleanup?.();       playerCleanup = null;
      portalPositionCleanup?.(); portalPositionCleanup = null;
      playerObserver?.disconnect(); playerObserver = null;
      playerPortal?.remove();   playerPortal = null;
      mountGeneration++;
    }

    const _push    = history.pushState.bind(history);
    const _replace = history.replaceState.bind(history);
    history.pushState    = (...a) => { _push(...a);    onUrlChange(); };
    history.replaceState = (...a) => { _replace(...a); onUrlChange(); };
    window.addEventListener('popstate', onUrlChange);
    setInterval(onUrlChange, 300);
  }

  // ── Mount scheduling ─────────────────────────────────────────────────────
  function scheduleMount(delay) {
    clearTimeout(mountTimer);
    mountTimer = setTimeout(async () => {
      await waitForPageReady();
      if (!currentPlaylistUrl) return;
      mountPlayer(currentPlaylistUrl).catch(e => console.error('[QMHv3]', e));
    }, delay);
  }

  async function waitForPageReady() {
    if (document.readyState !== 'complete')
      await new Promise(r => window.addEventListener('load', r, { once: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  }

  // ── Player mount ─────────────────────────────────────────────────────────
  async function mountPlayer(playlistUrl) {
    const surface = findPlayerSurface();
    if (!surface) return;
    const generation = ++mountGeneration;

    // Reuse existing portal if same URL
    const existing = document.getElementById('qmhv3-hls-player');
    if (existing?.dataset.playlistUrl === playlistUrl) {
      portalPositionCleanup?.();
      portalPositionCleanup = positionPortal(existing, surface);
      watchSurface(surface);
      return;
    }

    // Destroy previous
    playerCleanup?.();         playerCleanup = null;
    portalPositionCleanup?.(); portalPositionCleanup = null;
    playerPortal?.remove();    playerPortal = null;

    // Build player UI
    const wrapper = document.createElement('div');
    wrapper.id = 'qmhv3-hls-player';
    wrapper.dataset.playlistUrl = playlistUrl;
    Object.assign(wrapper.style, {
      position: 'fixed',
      display: 'flex',
      flexDirection: 'column',
      background: '#000',
      zIndex: '2147483647',
      overflow: 'hidden',
    });

    const video = document.createElement('video');
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    Object.assign(video.style, { width: '100%', flex: '1', minHeight: '0', background: '#000', objectFit: 'contain' });

    const toolbar = document.createElement('div');
    Object.assign(toolbar.style, {
      display: 'flex', alignItems: 'center', gap: '10px',
      padding: '7px 10px', background: '#111', color: '#fff', font: '13px sans-serif',
    });

    const dlBtn = document.createElement('button');
    dlBtn.textContent = '⬇ Download';
    Object.assign(dlBtn.style, {
      border: '1px solid #555', background: '#fff', color: '#111',
      padding: '5px 10px', cursor: 'pointer', fontWeight: '600',
    });

    const status = document.createElement('span');
    status.textContent = 'Loading…';
    status.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';

    dlBtn.addEventListener('click', () => downloadVideo(playlistUrl, dlBtn, status));
    toolbar.append(dlBtn, status);
    wrapper.append(video, toolbar);
    document.body.appendChild(wrapper);
    playerPortal = wrapper;
    portalPositionCleanup = positionPortal(wrapper, surface);
    watchSurface(surface);

    const cleanup = await startHls(video, playlistUrl, status);
    if (generation !== mountGeneration || !wrapper.isConnected) { cleanup(); return; }
    playerCleanup = () => { cleanup(); video.pause(); video.removeAttribute('src'); video.load(); };
  }

  function findPlayerSurface() {
    // Look for the video player section
    const section = document.querySelector('section[aria-label="Video player"], [class*="video-player"], [class*="player-container"], [class*="watch-player"]');
    if (section) return section.firstElementChild || section;
    // Fallback: any existing iframe embed
    const frame = document.querySelector('iframe[src*="embed"], iframe[src*="player"]');
    return frame?.parentElement || null;
  }

  function positionPortal(portal, surface) {
    let raf = 0;
    const update = () => {
      raf = 0;
      if (!portal.isConnected || !surface.isConnected) return;
      const r = surface.getBoundingClientRect();
      portal.style.setProperty('left',   `${r.left}px`,   'important');
      portal.style.setProperty('top',    `${r.top}px`,    'important');
      portal.style.setProperty('width',  `${r.width}px`,  'important');
      portal.style.setProperty('height', `${r.height}px`, 'important');
    };
    const req = () => { if (!raf) raf = requestAnimationFrame(update); };
    const ro = new ResizeObserver(req);
    ro.observe(surface);
    window.addEventListener('resize', req);
    window.addEventListener('scroll', req, true);
    update();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('resize', req);
      window.removeEventListener('scroll', req, true);
    };
  }

  function watchSurface(surface) {
    playerObserver?.disconnect();
    playerObserver = new MutationObserver(() => {
      if (!playerPortal?.isConnected) {
        if (currentPlaylistUrl) scheduleMount(100);
        return;
      }
      if (!surface.isConnected) {
        const s = findPlayerSurface();
        if (s) { portalPositionCleanup?.(); portalPositionCleanup = positionPortal(playerPortal, s); watchSurface(s); }
      }
    });
    playerObserver.observe(document.body, { childList: true, subtree: true });
  }

  // ── HLS playback ─────────────────────────────────────────────────────────
  async function startHls(video, playlistUrl, status) {
    if (typeof Hls !== 'undefined' && Hls.isSupported()) {
      const hls = new Hls({ enableWorker: false });
      hls.attachMedia(video);
      hls.on(Hls.Events.MEDIA_ATTACHED,  () => hls.loadSource(playlistUrl));
      hls.on(Hls.Events.MANIFEST_PARSED, () => { status.textContent = '▶ Ready'; video.play().catch(() => {}); });
      hls.on(Hls.Events.ERROR, (_, d) => {
        if (!d.fatal) return;
        status.textContent = `Error: ${d.details}`;
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR)      hls.startLoad();
        else if (d.type === Hls.ErrorTypes.MEDIA_ERROR)   hls.recoverMediaError();
        else                                               hls.destroy();
      });
      return () => hls.destroy();
    }
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = playlistUrl;
      video.play().catch(() => {});
      status.textContent = '▶ Ready (native HLS)';
      return () => { video.removeAttribute('src'); video.load(); };
    }
    status.textContent = 'HLS not supported in this browser';
    return () => {};
  }

  // ── Download ─────────────────────────────────────────────────────────────
  async function downloadVideo(playlistUrl, btn, status) {
    btn.disabled = true;
    btn.style.cursor = 'wait';
    try {
      status.textContent = 'Reading playlist…';
      const text = await fetch(playlistUrl, { credentials: 'include' }).then(r => r.text());
      const { segments, keyUrl, iv, mediaSequence } = parseM3u8(text, playlistUrl);
      if (!segments.length) throw new Error('No segments found');

      let cryptoKey = null;
      if (keyUrl) {
        status.textContent = 'Loading key…';
        const keyBytes = new Uint8Array(await fetch(keyUrl, { credentials: 'include' }).then(r => r.arrayBuffer()));
        cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
      }

      const parts = new Array(segments.length);
      let done = 0, next = 0;
      async function worker() {
        while (next < segments.length) {
          const i = next++;
          let buf = await fetchWithRetry(segments[i]);
          if (cryptoKey) {
            const ivBytes = new Uint8Array(iv || seqIv(mediaSequence + i));
            buf = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, cryptoKey, buf);
          }
          parts[i] = buf;
          status.textContent = `Downloading ${++done}/${segments.length}`;
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, segments.length) }, () => worker()));
      status.textContent = 'Merging…';
      const blob = new Blob(parts, { type: 'video/mp2t' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = (document.querySelector('h1')?.textContent?.trim() || 'qmhv3-video').replace(/[<>:"/\\|?*]/g, '_') + '.ts';
      a.click();
      status.textContent = `Done — ${(blob.size / 1048576).toFixed(1)} MB`;
    } catch (e) {
      status.textContent = `Download failed: ${e.message}`;
    } finally {
      btn.disabled = false;
      btn.style.cursor = 'pointer';
    }
  }

  function parseM3u8(text, base) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const segments = [], iv = null;
    let keyUrl = null, mediaSequence = 0;
    for (const line of lines) {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) mediaSequence = +line.split(':')[1] || 0;
      else if (line.startsWith('#EXT-X-KEY:')) {
        const method = line.match(/METHOD=([^,]+)/)?.[1];
        const uri    = line.match(/URI="([^"]+)"/)?.[1];
        if (method === 'AES-128' && uri) keyUrl = new URL(uri, base).href;
      } else if (!line.startsWith('#')) segments.push(new URL(line, base).href);
    }
    return { segments, keyUrl, iv, mediaSequence };
  }

  async function fetchWithRetry(url, tries = 4) {
    let err;
    for (let i = 1; i <= tries; i++) {
      try { return await fetch(url, { credentials: 'include' }).then(r => r.arrayBuffer()); }
      catch (e) { err = e; if (i < tries) await new Promise(r => setTimeout(r, 500 * 2 ** (i - 1))); }
    }
    throw err;
  }

  function seqIv(n) { const iv = new Uint8Array(16); new DataView(iv.buffer).setUint32(12, n); return iv; }

  console.log('[QMHv3 Bypass] loaded');
})();
