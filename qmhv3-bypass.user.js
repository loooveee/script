// ==UserScript==
// @name         QMHv3 HLS Player & VIP Bypass
// @namespace    http://tampermonkey.net/
// @version      1.1
// @description  Bypass VIP/limit on qmhv3.lat — intercepts the HLS resolve call and replaces the player
// @match        https://qmhv3.lat/*
// @grant        none
// @run-at       document-start
// @require      https://cdn.jsdelivr.net/npm/hls.js@1.6.13/dist/hls.min.js
// ==/UserScript==

(function () {
  'use strict';

  // ── Constants ───────────────────────────────────────────────────────────────
  const RESOLVE_PATH = '/api/v1/upload/video-hls/resolve';
  const ACCESS_KEY   = 'access_token';
  const MESSAGE_TYPE = 'QMHV3_RESOLVED_HLS';
  const isTopFrame   = window === window.top;

  let currentPlaylistUrl    = null;
  let playerCleanup         = null;
  let mountTimer            = null;
  let mountGeneration       = 0;
  let playerObserver        = null;
  let playerPortal          = null;
  let portalPositionCleanup = null;
  let hlsInstance           = null;   // track active HLS instance to guard against spurious remounts

  // ── Boot ─────────────────────────────────────────────────────────────────────
  installFetchInterceptor();
  installXhrInterceptor();
  if (isTopFrame) {
    window.addEventListener('message', handleResolvedPlaylist);
    watchNavigation();
    patchVipGates();
  }

  // ── Fetch interceptor ────────────────────────────────────────────────────────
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

  // ── XHR interceptor ──────────────────────────────────────────────────────────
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

  // ── Receive resolved playlist URL ─────────────────────────────────────────────
  function handleResolvedPlaylist(event) {
    if (!isTopFrame) return;
    if (event.data?.type !== MESSAGE_TYPE || typeof event.data.playlistUrl !== 'string') return;
    const newUrl = event.data.playlistUrl;

    // FIX: skip remount if same URL and HLS is actively running — the site re-calls
    // resolve for token refresh / quality pings, which was restarting playback every time.
    if (newUrl === currentPlaylistUrl && playerPortal?.isConnected && hlsInstance) return;

    currentPlaylistUrl = newUrl;
    scheduleMount(600);
  }

  // ── VIP/login gate bypass ─────────────────────────────────────────────────────
  function patchVipGates() {
    const GATE_TEXTS = [
      'đăng nhập', 'đăng ký', 'login', 'sign in',
      'nâng cấp', 'vip', 'mua vip', 'upgrade',
      'mở khóa', 'unlock', 'xem vip',
    ];

    function removeGates() {
      // FIX: target only plausible overlay containers instead of querySelectorAll('*'),
      // which ran getComputedStyle on every element on every DOM mutation.
      const candidates = document.querySelectorAll(
        'body > div, [class*="modal"], [class*="overlay"], [class*="popup"], [class*="gate"], [class*="lock"], [class*="dialog"]'
      );
      candidates.forEach(el => {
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

    // Patch localStorage so is_vip checks in React state see true
    const _getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      const val = _getItem.call(this, key);
      if (key === ACCESS_KEY) return val;
      if (val) {
        try {
          const obj = JSON.parse(val);
          if (obj && typeof obj === 'object') {
            let modified = false;
            if ('is_vip' in obj)     { obj.is_vip     = true;   modified = true; }
            if ('watch_type' in obj) { obj.watch_type = 'free'; modified = true; }
            // FIX: only return re-serialized JSON when something actually changed;
            // previously it returned JSON.stringify(obj) for every parseable value,
            // silently altering numbers/formatting for unrelated keys.
            if (modified) return JSON.stringify(obj);
          }
        } catch (_) {}
      }
      return val;
    };
  }

  // ── SPA navigation reset ──────────────────────────────────────────────────────
  function watchNavigation() {
    let lastUrl = location.href;

    function onUrlChange() {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      clearTimeout(mountTimer);
      currentPlaylistUrl = null;
      hlsInstance        = null;
      playerCleanup?.();         playerCleanup = null;
      portalPositionCleanup?.(); portalPositionCleanup = null;
      playerObserver?.disconnect(); playerObserver = null;
      playerPortal?.remove();    playerPortal = null;
      mountGeneration++;
    }

    const _push    = history.pushState.bind(history);
    const _replace = history.replaceState.bind(history);
    // FIX: use setTimeout(0) so the URL is updated before we read location.href.
    // Also removed setInterval(onUrlChange, 300) — the hooks below + popstate
    // cover all SPA navigation without polling.
    history.pushState    = (...a) => { _push(...a);    setTimeout(onUrlChange, 0); };
    history.replaceState = (...a) => { _replace(...a); setTimeout(onUrlChange, 0); };
    window.addEventListener('popstate', onUrlChange);
  }

  // ── Mount scheduling ──────────────────────────────────────────────────────────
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

  // ── Player mount ──────────────────────────────────────────────────────────────
  async function mountPlayer(playlistUrl) {
    const surface = findPlayerSurface();
    if (!surface) return;
    const generation = ++mountGeneration;

    const existing = document.getElementById('qmhv3-hls-player');
    if (existing?.dataset.playlistUrl === playlistUrl) {
      portalPositionCleanup?.();
      portalPositionCleanup = positionPortal(existing, surface);
      // FIX: only set up observer if one isn't already running; previously watchSurface()
      // was called here on every resolve response, disconnecting and recreating the
      // observer repeatedly, leaving windows where portal removal went undetected.
      if (!playerObserver) watchSurface(surface);
      return;
    }

    playerCleanup?.();         playerCleanup = null;
    portalPositionCleanup?.(); portalPositionCleanup = null;
    playerPortal?.remove();    playerPortal = null;
    hlsInstance = null;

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
    playerCleanup = () => {
      hlsInstance = null;
      cleanup();
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }

  function findPlayerSurface() {
    const section = document.querySelector('section[aria-label="Video player"], [class*="video-player"], [class*="player-container"], [class*="watch-player"]');
    if (section) return section.firstElementChild || section;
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
    let debounceTimer = null;
    playerObserver = new MutationObserver(() => {
      // FIX: debounce so rapid-fire DOM mutations (HLS.js internal changes, React re-renders)
      // don't immediately call scheduleMount and restart playback.
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (!playerPortal?.isConnected) {
          if (currentPlaylistUrl) scheduleMount(300);
          return;
        }
        if (!surface.isConnected) {
          const s = findPlayerSurface();
          if (s) {
            portalPositionCleanup?.();
            portalPositionCleanup = positionPortal(playerPortal, s);
            watchSurface(s);
          }
        }
      }, 300);
    });
    playerObserver.observe(document.body, { childList: true, subtree: true });
  }

  // ── HLS playback ──────────────────────────────────────────────────────────────
  async function startHls(video, playlistUrl, status) {
    if (typeof Hls !== 'undefined' && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: false,
        // FIX: HLS.js was not sending cookies/auth with segment and key requests.
        // After the browser's initial buffer (a few seconds) the server rejected
        // unauthenticated segment fetches → fatal network error → hls.startLoad()
        // → playback restarted from the beginning. Both xhrSetup and fetchSetup are
        // set because HLS.js v1.x uses the Fetch API when available.
        xhrSetup: (xhr) => { xhr.withCredentials = true; },
        fetchSetup: (ctx, init) => new Request(ctx.url, { ...init, credentials: 'include' }),
      });
      hlsInstance = hls;
      hls.attachMedia(video);
      hls.on(Hls.Events.MEDIA_ATTACHED,  () => hls.loadSource(playlistUrl));
      hls.on(Hls.Events.MANIFEST_PARSED, () => { status.textContent = '▶ Ready'; video.play().catch(() => {}); });
      hls.on(Hls.Events.ERROR, (_, d) => {
        if (!d.fatal) return;
        status.textContent = `Error: ${d.details}`;
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR)    hls.startLoad();
        else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else { hlsInstance = null; hls.destroy(); }
      });
      return () => { hlsInstance = null; hls.destroy(); };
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

  // ── Download ──────────────────────────────────────────────────────────────────
  async function downloadVideo(playlistUrl, btn, status) {
    btn.disabled = true;
    btn.style.cursor = 'wait';
    try {
      status.textContent = 'Reading playlist…';
      // FIX: check r.ok so a 403/404 error page isn't silently parsed as a playlist
      const pr = await fetch(playlistUrl, { credentials: 'include' });
      if (!pr.ok) throw new Error(`Playlist fetch failed: HTTP ${pr.status}`);
      const text = await pr.text();
      const { segments, keyUrl, iv, mediaSequence } = parseM3u8(text, playlistUrl);
      if (!segments.length) throw new Error('No segments found');

      let cryptoKey = null;
      if (keyUrl) {
        status.textContent = 'Loading key…';
        const kr = await fetch(keyUrl, { credentials: 'include' });
        if (!kr.ok) throw new Error(`Key fetch failed: HTTP ${kr.status}`);
        const keyBytes = new Uint8Array(await kr.arrayBuffer());
        cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
      }

      const parts = new Array(segments.length);
      let done = 0, next = 0;
      async function worker() {
        while (next < segments.length) {
          const i = next++;
          let buf = await fetchWithRetry(segments[i]);
          if (cryptoKey) {
            const ivBytes = iv || seqIv(mediaSequence + i);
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
    const segments = [];
    let keyUrl = null, iv = null, mediaSequence = 0;
    for (const line of lines) {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = +line.split(':')[1] || 0;
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const method = line.match(/METHOD=([^,\s]+)/)?.[1];
        const uri    = line.match(/URI="([^"]+)"/)?.[1];
        const ivHex  = line.match(/IV=0x([0-9a-fA-F]+)/i)?.[1];
        if (method === 'AES-128' && uri) keyUrl = new URL(uri, base).href;
        // FIX: iv was hardcoded to null — the IV= field from #EXT-X-KEY was never read,
        // so AES-128 streams with an explicit IV would decrypt to garbage.
        if (ivHex) {
          const ivBytes = new Uint8Array(16);
          const hex = ivHex.padStart(32, '0');
          for (let i = 0; i < 16; i++) ivBytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
          iv = ivBytes;
        }
      } else if (!line.startsWith('#')) {
        segments.push(new URL(line, base).href);
      }
    }
    return { segments, keyUrl, iv, mediaSequence };
  }

  async function fetchWithRetry(url, tries = 4) {
    let err;
    for (let i = 1; i <= tries; i++) {
      try {
        const r = await fetch(url, { credentials: 'include' });
        // FIX: check r.ok — previously a 403/404 body was returned as segment data
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.arrayBuffer();
      } catch (e) {
        err = e;
        if (i < tries) await new Promise(r => setTimeout(r, 500 * 2 ** (i - 1)));
      }
    }
    throw err;
  }

  function seqIv(n) { const iv = new Uint8Array(16); new DataView(iv.buffer).setUint32(12, n); return iv; }

  console.log('[QMHv3 Bypass] v1.1 loaded');
})();
