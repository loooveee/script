// ==UserScript==
// @name         Netflix Title Info
// @namespace    https://github.com/loooveee
// @version      1.0.0
// @description  Shows the runtime and whether 4K, HDR, Dolby Vision, Dolby Atmos and 5.1 audio are available for the Netflix title you are viewing.
// @author       loooveee
// @homepageURL  https://github.com/loooveee/script/tree/main/netflix-title-info
// @supportURL   https://github.com/loooveee/script/issues
// @downloadURL  https://raw.githubusercontent.com/loooveee/script/main/netflix-title-info/netflix-title-info.user.js
// @updateURL    https://raw.githubusercontent.com/loooveee/script/main/netflix-title-info/netflix-title-info.user.js
// @match        https://www.netflix.com/*
// @noframes
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      web.prod.cloud.netflix.com
// ==/UserScript==

(function () {
  'use strict';

  const GRAPHQL_URL = 'https://web.prod.cloud.netflix.com/graphql';
  // Netflix's own "DetailModal" query. If Netflix changes it, copy the new id/version
  // from a DetailModal request in the browser's network tab.
  const PERSISTED_QUERY_ID = '1260594a-ae9f-4124-90a3-559bbbec0afe';
  const PERSISTED_QUERY_VERSION = 102;
  const FALLBACK_APP_VERSION = 'v859c2d32';

  // ---------- helpers ----------

  function getAppVersion() {
    try {
      const v = unsafeWindow.netflix?.reactContext?.models?.serverDefs?.data?.BUILD_IDENTIFIER;
      if (v) return v;
    } catch (_) { /* page context not available */ }
    return FALLBACK_APP_VERSION;
  }

  // Title id from /title/123, /watch/123 or ?jbv=123 (the pop-up on the browse page)
  function getVideoId() {
    const url = new URL(location.href);
    const jbv = url.searchParams.get('jbv');
    if (jbv && /^\d+$/.test(jbv)) return jbv;
    const m = url.pathname.match(/\/(?:title|watch)\/(\d+)/);
    return m ? m[1] : null;
  }

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  // ---------- fetch ----------

  function fetchDetails(videoId) {
    const payload = {
      operationName: 'DetailModal',
      variables: {
        opaqueImageFormat: 'WEBP',
        transparentImageFormat: 'WEBP',
        videoMerchEnabled: true,
        fetchPromoVideoOverride: false,
        hasPromoVideoOverride: false,
        promoVideoId: 0,
        videoMerchContext: 'BROWSE',
        isLiveEpisodic: false,
        artworkContext: { groupLoc: '' },
        textEvidenceUiContext: 'ODP',
        unifiedEntityId: `Video:${videoId}`,
      },
      extensions: {
        persistedQuery: { id: PERSISTED_QUERY_ID, version: PERSISTED_QUERY_VERSION },
      },
    };

    const headers = {
      'content-type': 'application/json',
      'x-netflix.context.app-version': getAppVersion(),
      'x-netflix.context.ui-flavor': 'akira',
      'x-netflix.context.operation-name': 'DetailModal',
      'x-netflix.request.id': uuid(),
      'x-netflix.request.originating.url': location.href,
    };

    // GM_xmlhttpRequest sends the browser's Netflix cookies, so you only need to be logged in
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: GRAPHQL_URL,
        headers,
        data: JSON.stringify(payload),
        withCredentials: true,
        onload: (r) => {
          try {
            resolve(JSON.parse(r.responseText));
          } catch (_) {
            reject(new Error(`Invalid JSON response (HTTP ${r.status})\n${String(r.responseText).slice(0, 500)}`));
          }
        },
        onerror: () => reject(new Error('Network error')),
        ontimeout: () => reject(new Error('Request timed out')),
        timeout: 20000,
      });
    });
  }

  // ---------- parse ----------

  function parseData(data) {
    if (!data || !data.data) {
      throw new Error(
        'Netflix returned empty data.\nPossible reasons:\n'
        + ' - Not logged in\n - Title not available in your region\n - Request blocked or query id outdated'
      );
    }
    const entities = data.data.unifiedEntities;
    if (!entities || !entities.length || !entities[0]) throw new Error('No entities found');

    const movie = entities[0];
    const runtimeSec = movie.runtimeSec || 0;
    const hours = Math.floor(runtimeSec / 3600);
    const minutes = Math.floor((runtimeSec % 3600) / 60);
    const badges = movie.playbackBadges || [];
    const yn = (b) => (b ? 'Yes' : 'No');

    return {
      Title: movie.title,
      Year: movie.latestYear,
      Type: movie.__typename,
      Runtime: runtimeSec ? `${hours}h ${minutes}m` : '—',
      '4K': yn(badges.includes('VIDEO_ULTRA_HD')),
      HDR: yn(badges.some((x) => x === 'VIDEO_HDR' || x === 'VIDEO_HDR10_PLUS')),
      'Dolby Vision': yn(badges.includes('VIDEO_DOLBY_VISION')),
      Atmos: yn(badges.includes('AUDIO_DOLBY_ATMOS')),
      '5.1 Audio': yn(badges.includes('AUDIO_FIVE_DOT_ONE')),
      Available: yn(movie.isAvailable),
      Playable: yn(movie.isPlayable),
    };
  }

  // ---------- UI ----------

  GM_addStyle(`
    #nfi-btn {
      position: fixed; top: 80px; right: 20px; z-index: 2147483647;
      background: #e50914; color: #fff; border: 0; border-radius: 4px;
      padding: 8px 14px; font: bold 14px Arial, sans-serif; cursor: pointer;
      box-shadow: 0 2px 8px rgba(0,0,0,.5);
    }
    #nfi-btn:hover { background: #f40612; }
    #nfi-panel {
      position: fixed; top: 124px; right: 20px; z-index: 2147483647;
      background: rgba(20,20,20,.97); color: #fff; border: 1px solid #333;
      border-radius: 6px; padding: 12px 14px; min-width: 300px; max-width: 420px;
      font: 13px Arial, sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.6);
    }
    #nfi-panel h3 { margin: 0 0 8px; font-size: 15px; display: flex; justify-content: space-between; }
    #nfi-panel .nfi-close { cursor: pointer; color: #aaa; }
    #nfi-panel table { border-collapse: collapse; width: 100%; }
    #nfi-panel td { padding: 3px 6px; border-bottom: 1px solid #2a2a2a; }
    #nfi-panel td:first-child { color: #aaa; white-space: nowrap; }
    #nfi-panel .yes { color: #46d369; }
    #nfi-panel .no { color: #888; }
    #nfi-panel pre { white-space: pre-wrap; color: #ff7b7b; margin: 0; font-size: 12px; }
  `);

  const btn = document.createElement('button');
  btn.id = 'nfi-btn';
  btn.textContent = 'ℹ Info';
  btn.style.display = 'none';
  document.body.appendChild(btn);

  let panel = null;
  let requestSeq = 0;

  function closePanel() {
    if (panel) panel.remove();
    panel = null;
  }

  function showPanel(html) {
    closePanel();
    panel = document.createElement('div');
    panel.id = 'nfi-panel';
    panel.innerHTML = `<h3><span>🎬 Netflix Info</span><span class="nfi-close" title="Close">✕</span></h3>${html}`;
    panel.querySelector('.nfi-close').onclick = closePanel;
    document.body.appendChild(panel);
  }

  function renderTable(videoId, info) {
    const rows = [['Title ID', videoId], ...Object.entries(info)]
      .map(([k, v]) => {
        const cls = v === 'Yes' ? 'yes' : v === 'No' ? 'no' : '';
        return `<tr><td>${esc(k)}</td><td class="${cls}">${esc(v)}</td></tr>`;
      })
      .join('');
    return `<table>${rows}</table>`;
  }

  btn.addEventListener('click', async () => {
    if (panel) { closePanel(); return; }
    const videoId = getVideoId();
    if (!videoId) return;
    const seq = ++requestSeq;
    showPanel('Loading…');
    try {
      const data = await fetchDetails(videoId);
      if (seq !== requestSeq || !panel) return; // closed or page changed meanwhile
      const info = parseData(data);
      showPanel(renderTable(videoId, info));
      console.log('[Netflix Title Info]', videoId, info, data);
    } catch (e) {
      if (seq !== requestSeq || !panel) return;
      showPanel(`<pre>❌ ${esc(e.message)}</pre>`);
      console.error('[Netflix Title Info]', e);
    }
  });

  // Netflix is a single-page app: watch the URL and show the button only on a title
  let lastUrl = '';
  setInterval(() => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    btn.style.display = getVideoId() ? 'block' : 'none';
    requestSeq++;
    closePanel();
  }, 500);
})();
