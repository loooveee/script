// ==UserScript==
// @name         QMHv3 HLS Player & VIP Bypass
// @namespace    http://tampermonkey.net/
// @version      1.3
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
  let hlsInstance           = null;

  // ── Boot ─────────────────────────────────────────────────────────────────────
  installFetchInterceptor();
  installXhrInterceptor();
  if (isTopFrame) {
    window.addEventListener('message', handleResolvedPlaylist);
    watchNavigation();
    patchVipGates();
    badge('Script loaded — waiting for video resolve…');
  }

  // ── Status badge (bottom-right corner so you can see what's happening) ───────
  function badge(msg) {
    if (!isTopFrame) return;
    console.log('[QMHv3]', msg);
    let el = document.getElementById('qmhv3-badge');
    if (!el) {
      el = document.createElement('div');
      el.id = 'qmhv3-badge';
      Object.assign(el.style, {
        position: 'fixed', bottom: '12px', right: '12px',
        background: 'rgba(0,0,0,0.88)', color: '#0f0',
        font: 'bold 11px monospace', padding: '6px 10px',
        borderRadius: '5px', zIndex: '2147483646',
        maxWidth: '340px', pointerEvents: 'none',
        lineHeight: '1.5', whiteSpace: 'pre-wrap',
      });
      // Wait until body exists before appending
      const append = () => document.body ? document.body.appendChild(el) : setTimeout(append, 50);
      append();
    }
    el.textContent = '[QMHv3] ' + msg;
  }

  // ── Fetch interceptor — also scans ALL JSON responses for m3u8 URLs ──────────
  function installFetchInterceptor() {
    if (window.__qmhv3FetchInstalled) return;
    window.__qmhv3FetchInstalled = true;
    const _fetch = window.fetch.bind(window);
    window.fetch = async function (...args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      const response = await _fetch(...args);

      // Primary: official resolve endpoint
      if (url.includes(RESOLVE_PATH) && response.ok) {
        response.clone().json().then(payload => {
          console.log('[QMHv3] resolve response:', JSON.stringify(payload).slice(0, 300));
          const playlistUrl = payload?.data?.url;
          if (payload?.success && typeof playlistUrl === 'string') {
            window.top.postMessage({ type: MESSAGE_TYPE, playlistUrl }, '*');
          } else {
            badge('resolve call returned but no HLS URL found — VIP check may be server-side');
          }
        }).catch(() => {});
      }

      // Fallback: scan any JSON API response for an .m3u8 URL in case the endpoint changed
      if (response.ok && !url.includes(RESOLVE_PATH)) {
        const ct = response.headers.get('content-type') || '';
        if (ct.includes('application/json')) {
          response.clone().text().then(text => {
            if (!text.includes('.m3u8')) return;
            // Extract first .m3u8 URL from JSON text
            const m = text.match(/"(https?:\/\/[^"]+\.m3u8[^"]*)"/);
            if (m) {
              console.log('[QMHv3] found m3u8 in JSON response from', url, '→', m[1]);
              window.top.postMessage({ type: MESSAGE_TYPE, playlistUrl: m[1] }, '*');
            }
          }).catch(() => {});
        }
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
      const isResolve = (this._qmhUrl || '').includes(RESOLVE_PATH);
      const isAnyJson = !isResolve; // scan all XHR JSON too
      this.addEventListener('readystatechange', function () {
        if (this.readyState !== 4 || !this.responseText) return;
        try {
          if (isResolve) {
            const payload = JSON.parse(this.responseText);
            const playlistUrl = payload?.data?.url;
            if (payload?.success && typeof playlistUrl === 'string') {
              window.top.postMessage({ type: MESSAGE_TYPE, playlistUrl }, '*');
            }
          } else if (isAnyJson && this.responseText.includes('.m3u8')) {
            const m = this.responseText.match(/"(https?:\/\/[^"]+\.m3u8[^"]*)"/);
            if (m) {
              console.log('[QMHv3] XHR m3u8 found in', this._qmhUrl, '→', m[1]);
              window.top.postMessage({ type: MESSAGE_TYPE, playlistUrl: m[1] }, '*');
            }
          }
        } catch (_) {}
      });
      return _send.apply(this, args);
    };
  }

  // ── Receive resolved playlist URL ─────────────────────────────────────────────
  function handleResolvedPlaylist(event) {
    if (!isTopFrame) return;
    if (event.data?.type !== MESSAGE_TYPE || typeof event.data.playlistUrl !== 'string') return;
    const newUrl = event.data.playlistUrl;

    badge('HLS URL received — mounting player…\n' + newUrl.slice(0, 80) + '…');
    console.log('[QMHv3] HLS URL:', newUrl);

    // Skip remount only if same URL and HLS is actively running
    if (newUrl === currentPlaylistUrl && playerPortal?.isConnected && hlsInstance) {
      badge('Player already running — skipping remount');
      return;
    }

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
      const candidates = document.querySelectorAll(
        'body > div, [class*="modal"], [class*="overlay"], [class*="popup"], [class*="gate"], [class*="lock"], [class*="dialog"]'
      );
      candidates.forEach(el => {
        if (el.children.length > 8) return;
        const txt = (el.innerText || '').toLowerCase();
        if (!GATE_TEXTS.some(g => txt.includes(g))) return;
        const s = getComputedStyle(el);
        if (['fixed', 'absolute'].includes(s.position) && parseInt(s.zIndex) > 5) {
          console.log('[QMHv3] hiding gate overlay:', el.className);
          el.style.display = 'none';
        }
      });
    }

    document.addEventListener('DOMContentLoaded', () => {
      removeGates();
      new MutationObserver(removeGates).observe(document.body, { childList: true, subtree: true });
    });

    // Spoof VIP status in localStorage so React state thinks user is VIP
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
      console.log('[QMHv3] navigation detected, resetting player');
      clearTimeout(mountTimer);
      currentPlaylistUrl = null;
      hlsInstance        = null;
      playerCleanup?.();         playerCleanup = null;
      portalPositionCleanup?.(); portalPositionCleanup = null;
      playerObserver?.disconnect(); playerObserver = null;
      playerPortal?.remove();    playerPortal = null;
      mountGeneration++;
      badge('Navigated — waiting for new video resolve…');
    }
    const _push    = history.pushState.bind(history);
    const _replace = history.replaceState.bind(history);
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
      mountPlayer(currentPlaylistUrl).catch(e => {
        console.error('[QMHv3] mountPlayer error:', e);
        badge('Mount error: ' + e.message);
      });
    }, delay);
  }

  async function waitForPageReady() {
    if (document.readyState !== 'complete')
      await new Promise(r => window.addEventListener('load', r, { once: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  }

  // ── Player mount ──────────────────────────────────────────────────────────────
  async function mountPlayer(playlistUrl) {
    // Retry finding the player surface up to 10 times (500ms each = 5s total)
    // Needed because React/Vue may not have rendered the player container yet.
    let surface = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      surface = findPlayerSurface();
      if (surface) {
        const r = surface.getBoundingClientRect();
        // Make sure the found element has visible size
        if (r.width > 50 && r.height > 30) break;
        surface = null; // zero-size, keep retrying
      }
      badge(`Looking for player container… (attempt ${attempt + 1}/10)`);
      console.log('[QMHv3] surface not ready, retrying…');
      await new Promise(r => setTimeout(r, 500));
    }

    if (!surface) {
      // Hard fallback: position player over the top 56% of the viewport
      console.warn('[QMHv3] No player surface found after retries — using viewport fallback');
      badge('Using viewport fallback (no player container found)');
    }

    const generation = ++mountGeneration;

    const existing = document.getElementById('qmhv3-hls-player');
    if (existing?.dataset.playlistUrl === playlistUrl) {
      if (surface) {
        portalPositionCleanup?.();
        portalPositionCleanup = positionPortal(existing, surface);
      }
      if (!playerObserver && surface) watchSurface(surface);
      return;
    }

    playerCleanup?.();         playerCleanup = null;
    portalPositionCleanup?.(); portalPositionCleanup = null;
    playerPortal?.remove();    playerPortal = null;
    hlsInstance = null;

    // ── Build UI ──────────────────────────────────────────────────────────────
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
    video.muted = true;      // start muted so autoplay is never blocked
    video.playsInline = true;
    Object.assign(video.style, {
      width: '100%', flex: '1', minHeight: '0',
      background: '#000', objectFit: 'contain',
    });

    const toolbar = document.createElement('div');
    Object.assign(toolbar.style, {
      display: 'flex', alignItems: 'center', gap: '10px',
      padding: '7px 10px', background: '#111', color: '#fff',
      font: '13px sans-serif', flexShrink: '0',
    });

    const dlBtn = document.createElement('button');
    dlBtn.textContent = '⬇ Download';
    Object.assign(dlBtn.style, {
      border: '1px solid #555', background: '#fff', color: '#111',
      padding: '5px 10px', cursor: 'pointer', fontWeight: '600', flexShrink: '0',
    });

    const unmuteBtn = document.createElement('button');
    unmuteBtn.textContent = '🔇 Unmute';
    Object.assign(unmuteBtn.style, {
      border: '1px solid #555', background: '#ff0', color: '#111',
      padding: '5px 10px', cursor: 'pointer', fontWeight: '600', flexShrink: '0',
      display: 'none',
    });
    unmuteBtn.addEventListener('click', () => {
      video.muted = false;
      unmuteBtn.style.display = 'none';
    });

    const status = document.createElement('span');
    status.textContent = 'Loading…';
    status.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';

    dlBtn.addEventListener('click', () => downloadVideo(playlistUrl, dlBtn, status));
    toolbar.append(dlBtn, unmuteBtn, status);
    wrapper.append(video, toolbar);
    document.body.appendChild(wrapper);
    playerPortal = wrapper;

    if (surface) {
      portalPositionCleanup = positionPortal(wrapper, surface);
      watchSurface(surface);
    } else {
      // Viewport fallback: cover top 56% of the screen
      Object.assign(wrapper.style, {
        left: '0', top: '0', width: '100vw', height: '56vh',
      });
    }

    const cleanup = await startHls(video, playlistUrl, status, unmuteBtn);
    if (generation !== mountGeneration || !wrapper.isConnected) { cleanup(); return; }
    playerCleanup = () => {
      hlsInstance = null;
      cleanup();
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }

  // ── Surface finding — broad selector list with size check ─────────────────────
  function findPlayerSurface() {
    const selectors = [
      // Specific
      'section[aria-label="Video player"]',
      '#player',
      '#video-player',
      '#videoPlayer',
      // Class fragments
      '[class*="video-player"]',
      '[class*="videoPlayer"]',
      '[class*="video_player"]',
      '[class*="player-container"]',
      '[class*="playerContainer"]',
      '[class*="watch-player"]',
      '[class*="player-wrap"]',
      '[class*="playerWrap"]',
      '[class*="player-box"]',
      '[class*="video-box"]',
      '[class*="video-wrap"]',
      '[class*="media-player"]',
      // Common third-party players
      '.plyr',
      '.jw-player',
      '.jwplayer',
      '.video-js',
      '.flowplayer',
    ];

    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 50 && r.height > 30) {
          console.log('[QMHv3] surface found via selector:', sel, `(${Math.round(r.width)}×${Math.round(r.height)})`);
          return el.firstElementChild || el;
        }
      } catch (_) {}
    }

    // Any iframe that looks like a video embed
    const frames = document.querySelectorAll('iframe');
    for (const frame of frames) {
      const src = frame.src || '';
      if (src.includes('embed') || src.includes('player') || src.includes('video')) {
        const r = frame.getBoundingClientRect();
        if (r.width > 50) {
          console.log('[QMHv3] surface found via iframe:', src.slice(0, 60));
          return frame.parentElement || frame;
        }
      }
    }

    // Any <video> element already on the page — use its parent
    const nativeVideo = document.querySelector('video');
    if (nativeVideo?.parentElement) {
      const r = nativeVideo.getBoundingClientRect();
      if (r.width > 50) {
        console.log('[QMHv3] surface found via native <video>');
        return nativeVideo.parentElement;
      }
    }

    console.warn('[QMHv3] no surface found — DOM classes present:',
      [...document.querySelectorAll('[class]')]
        .map(el => el.className)
        .filter(c => typeof c === 'string' && /player|video|watch|media/i.test(c))
        .slice(0, 10)
        .join(', ')
    );
    return null;
  }

  // ── Portal positioning ────────────────────────────────────────────────────────
  function positionPortal(portal, surface) {
    let raf = 0;
    const update = () => {
      raf = 0;
      if (!portal.isConnected || !surface.isConnected) return;
      const r = surface.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return; // surface not laid out yet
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
  async function startHls(video, playlistUrl, statusEl, unmuteBtn) {
    const setStatus = (msg) => {
      statusEl.textContent = msg;
      badge(msg);
    };

    if (typeof Hls !== 'undefined' && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: false,
        // Send auth cookies with every segment, playlist and key request
        xhrSetup:   (xhr) => { xhr.withCredentials = true; },
        fetchSetup: (ctx, init) => new Request(ctx.url, { ...init, credentials: 'include' }),
        // Give segments more time before declaring fatal error
        fragLoadingMaxRetry:   4,
        manifestLoadingMaxRetry: 3,
      });
      hlsInstance = hls;
      hls.attachMedia(video);
      hls.on(Hls.Events.MEDIA_ATTACHED, () => {
        console.log('[QMHv3] HLS media attached, loading source');
        hls.loadSource(playlistUrl);
      });
      hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
        console.log('[QMHv3] manifest parsed, levels:', data.levels?.length);
        // Video is muted so play() will always succeed — show unmute button
        video.play().then(() => {
          setStatus('▶ Playing (muted — click 🔇 to unmute)');
          unmuteBtn.style.display = '';
        }).catch(err => {
          console.warn('[QMHv3] play() failed even muted:', err.message);
          setStatus('▶ Click the video to play');
          video.addEventListener('click', () => {
            video.play().catch(() => {});
          }, { once: true });
        });
      });
      hls.on(Hls.Events.ERROR, (_, d) => {
        console.warn('[QMHv3] HLS error:', d.type, d.details, 'fatal:', d.fatal);
        if (!d.fatal) return;
        setStatus(`Error: ${d.details}`);
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR) {
          console.log('[QMHv3] fatal network error — retrying load');
          hls.startLoad();
        } else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) {
          console.log('[QMHv3] fatal media error — attempting recovery');
          hls.recoverMediaError();
        } else {
          console.error('[QMHv3] unrecoverable HLS error — destroying');
          hlsInstance = null;
          hls.destroy();
        }
      });
      return () => { hlsInstance = null; hls.destroy(); };
    }

    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = playlistUrl;
      video.play().then(() => {
        setStatus('▶ Playing (muted — click 🔇 to unmute)');
        unmuteBtn.style.display = '';
      }).catch(() => {});
      return () => { video.removeAttribute('src'); video.load(); };
    }

    setStatus('HLS not supported in this browser');
    return () => {};
  }

  // ── Download ──────────────────────────────────────────────────────────────────
  async function downloadVideo(playlistUrl, btn, status) {
    btn.disabled = true;
    btn.style.cursor = 'wait';
    try {
      status.textContent = 'Reading playlist…';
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

  console.log('[QMHv3 Bypass] v1.3 loaded');
})();
