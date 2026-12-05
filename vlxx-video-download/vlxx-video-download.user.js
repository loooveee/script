// ==UserScript==
// @name         VLXX Video Download
// @namespace    https://github.com/loooveee
// @version      1.2.0
// @description  Tải video trên vlxx.* và viet69.* thành file MP4 đặt tên theo diễn viên và mã phim (hoặc tên bài), kèm file mô tả, ngay trong trình duyệt.
// @author       loooveee
// @homepageURL  https://github.com/loooveee/script/tree/main/vlxx-video-download
// @supportURL   https://github.com/loooveee/script/issues
// @downloadURL  https://raw.githubusercontent.com/loooveee/script/main/vlxx-video-download/vlxx-video-download.user.js
// @updateURL    https://raw.githubusercontent.com/loooveee/script/main/vlxx-video-download/vlxx-video-download.user.js
// @include      /^https?:\/\/(www\.)?vlxx\.[a-z0-9-]+(:\d+)?\//
// @include      /^https?:\/\/(www\.)?viet69\.[a-z0-9-]+(:\d+)?\//
// @noframes
// @run-at       document-idle
// @require      https://cdn.jsdelivr.net/npm/mux.js@7.1.0/dist/mux.min.js#sha256=eb088a07f954554db7c38114487b21df6d1f28c4a84d53003644e962c7567b5b
// @grant        GM_registerMenuCommand
// @grant        GM_webRequest
// @grant        GM_xmlhttpRequest
// @connect      *
// ==/UserScript==

(function () {
  "use strict";

  // ===================== Cấu hình =====================

  const CONCURRENCY = 6; // Số đoạn video tải cùng lúc
  const MAX_AHEAD = 24; // Tải trước tối đa bao nhiêu đoạn so với đoạn đang ghép (giới hạn RAM)
  const RETRIES = 4;
  const SEG_TIMEOUT = 45000;

  // Hai trang đều hay đổi tên miền (vlxx.net, vlxx.phd..., viet69.be...), nên @include khớp mọi tên miền
  // dạng vlxx.<đuôi> / viet69.<đuôi>; script chỉ dùng đường dẫn tương đối và location của trang đang mở,
  // không ghi cứng tên miền nào.
  //
  // Cách hoạt động:
  //  VLXX:
  //   1. Trang /video/<tên>/<id>/ nhúng trình phát trong một iframe (mỗi server một địa chỉ, kết thúc bằng /s1, /s2...).
  //      Server chưa mở thì hỏi /ajax.php để lấy địa chỉ iframe.
  //   2. Trang trình phát chứa sẵn link playlist HLS trong biến window.__SRC.
  //   3. Mỗi đoạn video trong playlist là một file bắt đầu bằng phần đầu của ảnh PNG, theo sau là dữ liệu MPEG-TS:
  //      tìm vị trí bắt đầu của MPEG-TS rồi bỏ phần phía trước.
  //   4. mux.js chuyển các đoạn MPEG-TS thành MP4 (không mã hoá lại), ghi thẳng ra file.
  //  Viet69:
  //   1. Trang bài viết chứa div.movieLoader[data-movie][data-type] và các nút .video2-btn cho từng server.
  //   2. POST /get.video.php (type 10 thì /get.xvideo.php) để lấy iframe trình phát.
  //   3. Trang trình phát thường là emb.cd-vs.com: gọi /api/get-video?id=<uuid> trên chính tên miền đó,
  //      lần lượt từng server (counter + tried_ids) cho tới khi có link dùng được.
  //   4. Link trả về là playlist m3u8 (đoạn .png + MPEG-TS như VLXX) hoặc trang blogger.com chứa link MP4
  //      trực tiếp (itag 18/22) — trường hợp này tải thẳng MP4 theo từng đoạn (Range), không cần ghép.
  // Trang trình phát và playlist nằm ở tên miền khác, không cho đọc trực tiếp từ trang, nên được tải bằng GM_xmlhttpRequest.
  //
  // Vượt Cloudflare: tên miền trình phát đôi khi đưa ra bài kiểm tra Cloudflare khi thấy yêu cầu từ
  // GM_xmlhttpRequest. Script không "phá" bài kiểm tra mà đi đường vòng:
  //   1. Thử GM_xmlhttpRequest như bình thường (thường qua luôn nếu trình phát đã được mở trên trang).
  //   2. Bị chặn thì mở iframe ẩn trỏ tới trang trình phát để chính trình duyệt giải bài kiểm tra
  //      (cookie cf_clearance được lưu vào trình duyệt), rồi thử lại.
  //   3. Vẫn chặn thì dùng GM_webRequest bắt link video (m3u8 / googlevideo) từ chính các yêu cầu mạng
  //      của trình phát đang chạy trên trang — trình duyệt đã qua kiểm tra nên không bao giờ bị chặn.

  const muxjs = (typeof window !== "undefined" && window.muxjs) || globalThis.muxjs;

  // ===================== Đoạn video =====================

  function tsStart(u8) {
    if (u8.length > 376 && u8[0] === 0x47 && u8[188] === 0x47) return 0;
    const lim = Math.min(u8.length - 3 * 188, 65536);
    for (let i = 0; i < lim; i++) if (u8[i] === 0x47 && u8[i + 188] === 0x47 && u8[i + 376] === 0x47) return i;
    return -1;
  }

  // ===================== Playlist =====================

  function parseM3u8(text, base) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const variants = [], segments = [];
    let dur = 0;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith("#EXT-X-STREAM-INF")) {
        const res = /RESOLUTION=(\d+)x(\d+)/.exec(l), bw = /BANDWIDTH=(\d+)/.exec(l);
        const next = lines.slice(i + 1).find((x) => !x.startsWith("#"));
        if (next) variants.push({ url: new URL(next, base).href, w: res ? +res[1] : 0, h: res ? +res[2] : 0, bw: bw ? +bw[1] : 0 });
      } else if (l.startsWith("#EXTINF:")) {
        dur = parseFloat(l.slice(8)) || 0;
      } else if ((l.startsWith("#EXT-X-KEY") && !/METHOD=NONE/.test(l)) || l.startsWith("#EXT-X-MAP") || l.startsWith("#EXT-X-BYTERANGE")) {
        throw new Error("Playlist dạng đặc biệt (mã hoá / byte range), script chưa hỗ trợ");
      } else if (!l.startsWith("#")) {
        segments.push({ url: new URL(l, base).href, dur });
        dur = 0;
      }
    }
    variants.sort((a, b) => b.w * b.h - a.w * a.h || b.bw - a.bw);
    return { variants, segments, duration: segments.reduce((s, x) => s + x.dur, 0) };
  }

  function resLabel(w, h) {
    const long = Math.max(w, h), short = Math.min(w, h);
    const p = [[3800, 2100, 2160], [2500, 1400, 1440], [1900, 1000, 1080], [1260, 700, 720], [840, 470, 480], [630, 350, 360]]
      .find(([lw, sh]) => long >= lw || short >= sh);
    return `${p ? p[2] : short}p (${w}x${h})`;
  }

  // ===================== Mạng =====================

  let useGM = false; // Bật khi trình duyệt chặn CORS (tên miền phụ): chuyển sang GM_xmlhttpRequest

  function gmGet(url, signal, timeout, referer) {
    return new Promise((resolve, reject) => {
      const req = GM_xmlhttpRequest({
        method: "GET", url, responseType: "arraybuffer", timeout,
        // Gửi kèm các header giống trình duyệt thật để tránh bị coi là bot
        // (GM_xmlhttpRequest vẫn tự gửi cookie của trình duyệt, kể cả cf_clearance).
        headers: {
          Referer: referer || location.href,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": navigator.language || "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
          "User-Agent": navigator.userAgent,
        },
        onload: (r) => (r.status >= 200 && r.status < 300 ? resolve({ data: r.response, url: r.finalUrl || url })
          : reject(httpError(r.status))),
        onerror: () => reject(new Error("Lỗi mạng")),
        ontimeout: () => reject(new Error("Quá thời gian chờ")),
      });
      signal?.addEventListener("abort", () => { try { req.abort(); } catch (_) { /* */ } reject(abortError()); });
    });
  }

  function abortError() {
    return new DOMException("Đã huỷ", "AbortError");
  }

  // viaGM: dùng ngay GM_xmlhttpRequest (trang trình phát và playlist không cho đọc qua CORS).
  // referer: trang nguồn gửi kèm; mặc định là trang đang mở.
  async function getBytes(url, signal, timeout = SEG_TIMEOUT, viaGM = false, referer = null) {
    const hasGM = typeof GM_xmlhttpRequest === "function";
    if (!(hasGM && (useGM || viaGM))) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeout);
      const onAbort = () => ctl.abort();
      signal?.addEventListener("abort", onAbort);
      try {
        const r = await fetch(url, { signal: ctl.signal, credentials: "omit" });
        if (!r.ok) throw httpError(r.status);
        return { data: await r.arrayBuffer(), url: r.url };
      } catch (e) {
        if (signal?.aborted) throw abortError();
        // TypeError = bị CORS chặn: thử lại bằng GM_xmlhttpRequest.
        if (e instanceof TypeError && hasGM) useGM = true;
        else throw e.name === "AbortError" ? new Error("Quá thời gian chờ") : e;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }
    return gmGet(url, signal, timeout, referer);
  }

  function httpError(status) {
    const e = new Error(status === 404 ? "Không tìm thấy (HTTP 404), có thể video đã bị gỡ"
      : status === 401 || status === 403 ? `HTTP ${status}: trang yêu cầu đăng nhập hoặc chặn truy cập`
        : `HTTP ${status}`);
    e.status = status;
    return e;
  }

  async function withRetry(fn, signal) {
    let last;
    for (let i = 0; i <= RETRIES; i++) {
      if (signal?.aborted) throw abortError();
      try {
        return await fn();
      } catch (e) {
        if (e.name === "AbortError" || e.status === 404 || e.status === 403 || e.status === 416) throw e;
        last = e;
        await sleep(1000 * (i + 1));
      }
    }
    throw last;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ===================== Đọc dữ liệu trang =====================

  function parseLocation() {
    const m = /^\/video\/[^/]+\/(\d+)\/?$/.exec(location.pathname);
    return m ? m[1] : null;
  }

  // Trả về thông tin trang đang mở, hoặc null nếu không phải trang video được hỗ trợ.
  // servers: mỗi phần tử mô tả một server (vlxx: số thứ tự; viet69: { label, movie, type }); active: chỉ số trong servers.
  function readPage() {
    return readViet69() || readVlxx();
  }

  function readViet69() {
    const holder = document.querySelector(".movieLoader[data-movie]");
    const buttons = [...document.querySelectorAll(".video2-btn[data-video]")];
    if (!holder && !buttons.length) return null;
    const defaultType = parseInt(holder?.dataset.type, 10) || 25;
    let servers = buttons.map((b, i) => ({
      label: b.textContent.trim() || `Server #${i + 1}`,
      movie: b.dataset.video,
      type: parseInt(b.dataset.type, 10) || defaultType,
    }));
    if (!servers.length) servers = [{ label: "Server #1", movie: holder.dataset.movie, type: defaultType }];
    const selected = buttons.findIndex((b) => b.classList.contains("selected"));
    const id = (document.querySelector("div[id^=post-]")?.id.match(/(\d+)$/) || [])[1] || "";
    const title = ((document.querySelector("h2.siteheading a")?.textContent || "").replace(/\s+/g, " ").trim()
      || document.title.replace(/\s+-\s*Viet69.*$/i, "").trim() || "video");
    return {
      site: "viet69", id, title, code: id ? `Post #${id}` : "", cast: [],
      description: "", fileTitle: title, servers, active: selected >= 0 ? selected : 0,
    };
  }

  // Tên, mã phim, diễn viên, mô tả và danh sách server lấy từ trang đang mở.
  function readVlxx() {
    const holder = document.querySelector("#video[data-id]");
    const id = (holder && holder.dataset.id) || parseLocation();
    if (!id) return null;
    const text = (sel) => (document.querySelector(sel)?.textContent || "").trim();
    const title = text("h1") || document.title.replace(/\s+-\s+VLXX.*$/i, "").trim() || id;
    const code = text(".video-code");
    const servers = [...document.querySelectorAll(".video-server[id^=server]")]
      .map((e) => parseInt(e.id.slice(6), 10)).filter(Number.isFinite);
    const activeNum = parseInt(holder && holder.dataset.sv, 10) || servers[0] || 1;
    if (!servers.includes(activeNum)) servers.unshift(activeNum);
    const cast = [...new Set([...document.querySelectorAll(".actress-tag a")].map((a) => a.textContent.trim()).filter(Boolean))];
    const description = text(".video-description");
    // Tên file: "<diễn viên> <mã phim>", ví dụ "Yuna Shiina JUR-914". Thiếu diễn viên hoặc mã thì dùng tên video thay vào.
    const who = cast.slice(0, 3).join(", ");
    const fileTitle = who && code ? `${who} ${code}` : [who || code, title].filter(Boolean).join(" ");
    return {
      site: "vlxx", id, title, code, cast, description, fileTitle,
      servers, active: servers.indexOf(activeNum),
    };
  }

  function serverLabel(info, server) {
    return info.site === "viet69" ? server.label : `Server #${server}`;
  }

  // Địa chỉ iframe trình phát của một server: lấy iframe đang hiện nếu đúng server đó, không thì hỏi /ajax.php.
  async function embedUrl(info, server, signal) {
    const live = document.querySelector("#video iframe[src]");
    if (live && live.src) {
      try {
        if (new RegExp(`/s${server}/?$`).test(new URL(live.src).pathname)) return live.src;
      } catch (_) { /* địa chỉ lạ: hỏi /ajax.php */ }
    }
    const r = await fetch("/ajax.php", {
      method: "POST", credentials: "same-origin", signal,
      headers: { "X-Requested-With": "XMLHttpRequest" },
      body: new URLSearchParams({ vlxx_server: "1", id: info.id, server: String(server) }),
    });
    if (!r.ok) throw httpError(r.status);
    let player = "";
    try { player = JSON.parse(await r.text()).player || ""; } catch (_) { /* không phải JSON */ }
    const src = new DOMParser().parseFromString(player, "text/html").querySelector("iframe[src]")?.getAttribute("src");
    if (!src) throw new Error(`Trang không trả về trình phát cho server #${server}`);
    return new URL(src, location.href).href;
  }

  // Trả về { kind: "hls", url } cho playlist HLS hoặc { kind: "file", url, dur?, quality? } cho MP4 tải thẳng.
  async function resolveSource(info, server, signal) {
    if (info.site === "viet69") return resolveViet69(server, signal);
    return resolveVlxx(info, server, signal);
  }

  // ===================== Vượt Cloudflare =====================

  const CF_MARK = /cf-chl-|challenge-platform|Just a moment\.\.\./;

  function isCfPage(html) {
    return CF_MARK.test(html.slice(0, 20000));
  }

  function cfChallengeError() {
    const e = new Error("Trình phát đang chặn bằng Cloudflare");
    e.cf = true;
    return e;
  }

  // Mở trang trong iframe ẩn để chính trình duyệt giải bài kiểm tra Cloudflare
  // (cookie cf_clearance được lưu vào trình duyệt cho các lần thử tiếp theo).
  function warmUp(url, timeoutMs = 15000) {
    return new Promise((resolve) => {
      const f = document.createElement("iframe");
      f.src = url;
      f.setAttribute("tabindex", "-1");
      f.setAttribute("aria-hidden", "true");
      Object.assign(f.style, {
        position: "fixed", top: "0", left: "0", width: "2px", height: "2px",
        opacity: "0.01", pointerEvents: "none", border: "0",
      });
      const done = () => { clearTimeout(t); f.remove(); resolve(); };
      const t = setTimeout(done, timeoutMs);
      f.addEventListener("load", () => setTimeout(done, 4000)); // chờ challenge chạy xong và tự chuyển trang
      document.documentElement.appendChild(f);
    });
  }

  // Bắt link video từ chính các yêu cầu mạng của trình phát đang chạy trên trang
  // (trình duyệt đã qua Cloudflare nên các yêu cầu này không bị chặn; cần Tampermonkey 5+).
  function sniffMedia(signal, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      if (typeof GM_webRequest !== "function") {
        reject(new Error("Trình quản lý script không hỗ trợ GM_webRequest (cần Tampermonkey 5.0 trở lên)"));
        return;
      }
      let ctl;
      let timer;
      const onAbort = () => { cleanup(); reject(abortError()); };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        try { ctl?.abort(); } catch (_) { /* */ }
      };
      try {
        ctl = GM_webRequest([
          { selector: { url: "*://*/*.m3u8*" }, action: "cancel" },
          { selector: { url: "*://*.googlevideo.com/*videoplayback*" }, action: "cancel" },
        ], (info, message) => {
          if (message !== "request" || !info || !info.url) return;
          const u = info.url;
          if (/\.m3u8([?#]|$)/i.test(u)) {
            cleanup();
            resolve({ kind: "hls", url: u });
          } else if (/googlevideo\.com\/videoplayback/i.test(u)) {
            let itag = 0;
            try { itag = +new URL(u).searchParams.get("itag") || 0; } catch (_) { /* */ }
            cleanup();
            resolve({ kind: "file", url: u, quality: ITAG_QUALITY[itag] || (itag ? `itag ${itag}` : "") });
          }
        });
      } catch (_) {
        cleanup();
        reject(new Error("Không cài được bộ bắt link video (GM_webRequest bị chặn bởi trình duyệt)"));
        return;
      }
      timer = setTimeout(() => {
        cleanup();
        reject(new Error("Không bắt được link video từ trình phát; hãy bấm play cho video chạy trên trang rồi thử lại"));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort);
    });
  }

  // Tải trang trình phát: thử GM_xmlhttpRequest, bị Cloudflare chặn thì hâm nóng bằng iframe ẩn rồi thử lại.
  // Vẫn chặn thì ném lỗi có cờ cf để tầng trên chuyển sang bắt link từ traffic của trình phát.
  async function embedPageSmart(url, signal) {
    const load = async () => {
      const { data } = await withRetry(() => getBytes(url, signal, SEG_TIMEOUT, true), signal);
      return new TextDecoder().decode(data);
    };
    const page = await load();
    if (!isCfPage(page)) return page;
    await warmUp(url);
    if (signal?.aborted) throw abortError();
    const page2 = await load();
    if (!isCfPage(page2)) return page2;
    throw cfChallengeError();
  }

  // VLXX: bắt link video mà trình phát yêu cầu — chuyển đúng server trên trang rồi tải lại iframe trình phát.
  async function sniffVlxx(server, signal) {
    const live = document.querySelector("#video iframe[src]");
    if (live && live.src) {
      try {
        if (!new RegExp(`/s${server}/?$`).test(new URL(live.src).pathname)) {
          document.getElementById(`server${server}`)?.click();
          await sleep(900); // chờ trang đổi iframe sang server này
        }
      } catch (_) { /* */ }
    }
    const f = document.querySelector("#video iframe[src]");
    if (f) { const u = f.src; f.src = "about:blank"; f.src = u; }
    return sniffMedia(signal);
  }

  // Link playlist HLS của một server, đọc từ biến window.__SRC trong trang trình phát.
  async function resolveVlxx(info, server, signal) {
    const embed = await embedUrl(info, server, signal);
    let page;
    try {
      page = await embedPageSmart(embed, signal);
    } catch (e) {
      if (e.cf) return sniffVlxx(server, signal);
      throw e;
    }
    const m = /__SRC\s*=\s*(\[[\s\S]*?\])\s*;?\s*<\/script>/.exec(page);
    let list = [];
    try { list = m ? JSON.parse(m[1]) : []; } catch (_) { /* không đọc được */ }
    if (!Array.isArray(list)) list = [];
    const src = list.find((s) => s && s.file && s.type === "hls") || list.find((s) => s && s.file);
    if (!src) return sniffVlxx(server, signal); // trang không có __SRC: bắt link từ traffic trình phát
    return { kind: "hls", url: new URL(src.file, embed).href };
  }

  function unescapeUrl(u) {
    return u.replace(/\\\//g, "/").replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }

  const ITAG_RANK = { 37: 0, 22: 1, 59: 2, 78: 3, 18: 4, 36: 5, 17: 6 };
  const ITAG_QUALITY = { 37: "1080p", 22: "720p", 59: "480p", 78: "480p", 18: "360p", 36: "360p", 17: "144p" };

  // Trang blogger.com/video.g chứa link MP4 trực tiếp (itag 18/22) trong dữ liệu trình phát,
  // dạng JSON đã được escape (\u003d = "=", \u0026 = "&"). Chọn bản có độ phân giải cao nhất.
  function pickBloggerFormat(html) {
    const re = /https:\/\/[a-z0-9.-]*googlevideo\.com\/videoplayback[^"&\s]*/g;
    const seen = new Map();
    for (const m of html.matchAll(re)) {
      const url = unescapeUrl(m[0]);
      let q;
      try { q = new URL(url).searchParams; } catch (_) { continue; }
      const itag = +q.get("itag");
      if (!itag || seen.has(itag)) continue;
      seen.set(itag, { url, dur: parseFloat(q.get("dur")) || 0 });
    }
    const best = [...seen.entries()].sort((a, b) => (ITAG_RANK[a[0]] ?? 99) - (ITAG_RANK[b[0]] ?? 99))[0];
    if (!best) return null;
    return { url: best[1].url, dur: best[1].dur, quality: ITAG_QUALITY[best[0]] || `itag ${best[0]}` };
  }

  // Thử lấy 1 byte đầu của một link file: xác nhận link sống và thực sự là video
  // (videoplayback bị chặn thì trả HTTP 403, để chuỗi lấy nguồn chuyển sang server khác).
  async function probeMedia(u, signal) {
    await withRetry(() => new Promise((resolve, reject) => {
      const req = GM_xmlhttpRequest({
        method: "GET", url: u, responseType: "arraybuffer", timeout: SEG_TIMEOUT,
        headers: { Referer: location.href, Range: "bytes=0-0" },
        onload: (r) => {
          if (r.status === 206) {
            const h = typeof r.responseHeaders === "string" ? r.responseHeaders : JSON.stringify(r.responseHeaders || {});
            const ct = (h.match(/content-type["':\s]*([^"\r\n,;]+)/i) || [])[1] || "";
            if (/video\//i.test(ct)) resolve();
            else reject(new Error("Link không phải file video"));
          } else if (r.status === 200) {
            resolve(); // máy chủ bỏ qua Range nhưng vẫn trả dữ liệu
          } else {
            reject(httpError(r.status));
          }
        },
        onerror: () => reject(new Error("Lỗi mạng")),
        ontimeout: () => reject(new Error("Quá thời gian chờ")),
      });
      signal?.addEventListener("abort", () => { try { req.abort(); } catch (_) { /* */ } reject(abortError()); });
    }), signal);
  }

  // Phân loại link từ API của trình phát: m3u8 → HLS, blogger → MP4 trực tiếp, .mp4 → file.
  async function classifySource(u, signal) {
    if (/\.m3u8([?#]|$)/i.test(u)) return { kind: "hls", url: u };
    if (/blogger\.com\/video\.g/i.test(u)) {
      const { data } = await withRetry(() => getBytes(u, signal, SEG_TIMEOUT, true), signal);
      const fmt = pickBloggerFormat(new TextDecoder().decode(data));
      if (!fmt) throw new Error("Không đọc được link tải từ trang blogger");
      await probeMedia(fmt.url, signal);
      return { kind: "file", ...fmt };
    }
    await probeMedia(u, signal);
    return { kind: "file", url: u };
  }

  // Trình phát kiểu emb.cd-vs.com: hỏi /api/get-video?id=<uuid> trên chính tên miền đó,
  // lần lượt từng server (counter + tried_ids) cho tới khi có link dùng được.
  async function cdVsSource(embed, uuid, signal) {
    const origin = new URL(embed).origin;
    const tried = [];
    let counter = 0, total = 3, last = null;
    for (let i = 0; i < 8 && counter < total; i++) {
      if (signal.aborted) throw abortError();
      const api = `${origin}/api/get-video?id=${encodeURIComponent(uuid)}&counter=${counter}&tried_ids=${tried.join(",")}`;
      let j;
      try {
        const { data } = await withRetry(() => getBytes(api, signal, SEG_TIMEOUT, true, embed), signal);
        const text = new TextDecoder().decode(data);
        if (isCfPage(text)) throw cfChallengeError();
        j = JSON.parse(text);
      } catch (e) {
        if (e.name === "AbortError" || e.cf) throw e;
        last = e;
        counter++;
        continue;
      }
      total = j.total || total;
      if (j.server && !tried.includes(j.server)) tried.push(j.server);
      const urls = Array.isArray(j.urls) && j.urls.length ? j.urls : (j.url ? [j.url] : []);
      for (const u of urls) {
        try {
          return await classifySource(u, signal);
        } catch (e) {
          if (e.name === "AbortError") throw e;
          last = e;
        }
      }
      counter++;
    }
    throw last || new Error("Không lấy được link video từ máy chủ phát");
  }

  // Trang trình phát của một server: phát hiện kiểu trình phát rồi lấy link video.
  async function probeEmbed(embed, page, signal) {
    // Kiểu VLXX: biến __SRC chứa link playlist HLS.
    const m = /__SRC\s*=\s*(\[[\s\S]*?\])\s*;?\s*<\/script>/.exec(page);
    if (m) {
      let list = [];
      try { list = JSON.parse(m[1]); } catch (_) { /* không đọc được */ }
      if (!Array.isArray(list)) list = [];
      const src = list.find((s) => s && s.file && s.type === "hls") || list.find((s) => s && s.file);
      if (src) return { kind: "hls", url: new URL(src.file, embed).href };
    }
    // Kiểu xvideos: html5player.setVideoHLS('...').
    const xv = /setVideoHLS\(\s*['"]([^'"]+)['"]/.exec(page);
    if (xv) return { kind: "hls", url: unescapeUrl(xv[1]) };
    // Kiểu emb.cd-vs.com: trang nhúng khai báo window.videoId, hỏi /api/get-video trên chính tên miền đó.
    const vm = /window\.videoId\s*=\s*['"]([^'"]+)['"]/.exec(page);
    const hasApi = /api\/get-video/.test(page);
    const pm = /\/(?:embed|video)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(embed);
    if ((vm || (pm && hasApi)) && (vm ? vm[1] : pm[1])) return cdVsSource(embed, vm ? vm[1] : pm[1], signal);
    // Còn lại: tìm link m3u8 lộ ra trong trang.
    const m3 = /https?:\/\/[^"'\s]+\.m3u8[^"'\s]*/i.exec(page);
    if (m3) return { kind: "hls", url: unescapeUrl(m3[0]) };
    throw new Error("Không nhận ra trình phát của server này (kiểu cũ chưa được hỗ trợ)");
  }

  // Viet69: bấm nút server để trang tự mở trình phát (trình duyệt tự qua Cloudflare), rồi bắt link
  // video từ traffic của trình phát đang chạy.
  function sniffViet69(server, signal) {
    const btn = [...document.querySelectorAll(".video2-btn[data-video]")].find((b) => b.dataset.video === server.movie);
    if (btn) btn.click();
    return sniffMedia(signal);
  }

  async function resolveViet69(server, signal) {
    const endpoint = server.type === 10 ? "/get.xvideo.php" : "/get.video.php";
    const r = await fetch(endpoint, {
      method: "POST", credentials: "same-origin", signal,
      headers: { "X-Requested-With": "XMLHttpRequest", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ movie_id: server.movie, type: String(server.type), index: "1" }),
    });
    if (!r.ok) throw httpError(r.status);
    const src = new DOMParser().parseFromString(await r.text(), "text/html").querySelector("iframe[src]")?.getAttribute("src");
    if (!src) throw new Error(`Trang không trả về trình phát cho ${server.label}`);
    const embed = new URL(src, location.href).href;
    let page;
    try {
      page = await embedPageSmart(embed, signal);
    } catch (e) {
      if (e.cf) return sniffViet69(server, signal);
      throw e;
    }
    try {
      return await probeEmbed(embed, page, signal);
    } catch (e) {
      if (e.cf) return sniffViet69(server, signal);
      throw e;
    }
  }

  // ===================== Tên file =====================

  function safeName(name) {
    name = name.replace(/[\\/*?:"<>|\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
    name = name.slice(0, 120).replace(/[. ]+$/, "");
    if (/^(CON|PRN|AUX|NUL|COM\d|LPT\d)$/i.test(name.split(".")[0])) name += "_";
    return name || "video";
  }

  // ===================== MP4 =====================
  //
  // mux.js chỉ xuất MP4 PHÂN MẢNH (moof/mdat lặp lại, dạng dùng cho phát trực tuyến). Nhiều trình phát
  // trên máy (ví dụ ứng dụng phim của Windows) chỉ phát được tiếng của loại file này. Mp4Builder gom các
  // mảnh lại thành MP4 thường như ffmpeg tạo ra: một khối mdat chứa toàn bộ dữ liệu, và moov ở cuối file
  // có bảng mẫu đầy đủ (stts, ctts, stss, stsz, stsc, stco) cùng edit list để hình và tiếng khớp nhau.

  const MP4_EPOCH = 2082844800; // giây từ 1904-01-01 tới 1970-01-01

  const fourcc = (u8, p) => String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);

  // Các box con trực tiếp trong u8[start, end): [{ type, start, size }]
  function childBoxes(u8, start, end) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), out = [];
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      if (size === 1) size = Number(dv.getBigUint64(p + 8));
      else if (size === 0) size = end - p;
      if (size < 8 || p + size > end) break;
      out.push({ type: fourcc(u8, p + 4), start: p, size });
      p += size;
    }
    return out;
  }

  function concatBytes(parts) {
    const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
    let p = 0;
    for (const x of parts) { out.set(x, p); p += x.length; }
    return out;
  }

  function box(type, ...parts) {
    const body = concatBytes(parts);
    const out = new Uint8Array(8 + body.length);
    new DataView(out.buffer).setUint32(0, out.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(body, 8);
    return out;
  }

  // Full box (version + flags). fields: [[bits, value], ...], bits = 64, 32, -32 (có dấu) hoặc 16.
  function fullBox(type, version, flags, fields) {
    const size = fields.reduce((n, [bits]) => n + Math.abs(bits) / 8, 4);
    const body = new Uint8Array(size), dv = new DataView(body.buffer);
    dv.setUint32(0, ((version << 24) | flags) >>> 0);
    let p = 4;
    for (const [bits, v] of fields) {
      if (bits === 64) { dv.setBigUint64(p, BigInt(v)); p += 8; }
      else if (bits === 32) { dv.setUint32(p, v >>> 0); p += 4; }
      else if (bits === -32) { dv.setInt32(p, v); p += 4; }
      else { dv.setUint16(p, v); p += 2; }
    }
    return box(type, body);
  }

  // Mảng số nguyên tự giãn: đỡ tốn RAM hơn Array thường khi có vài trăm nghìn mẫu.
  class IntList {
    constructor(signed = false) { this.a = signed ? new Int32Array(4096) : new Uint32Array(4096); this.n = 0; }
    push(v) {
      if (this.n === this.a.length) { const b = new this.a.constructor(this.a.length * 2); b.set(this.a); this.a = b; }
      this.a[this.n++] = v;
    }
    get values() { return this.a.subarray(0, this.n); }
  }

  // Đọc thời lượng (cùng ctime/mtime) ở đúng vị trí theo version của mvhd / tkhd / mdhd.
  // Các box này có: version(1) flags(3) ctime mtime, rồi (mvhd/mdhd) timescale duration
  // hoặc (tkhd) track_ID reserved duration. ctime/mtime/duration dài 8 byte nếu version 1.
  function setTimes(raw, type, duration, now) {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const v1 = raw[8] === 1, w = v1 ? 8 : 4;
    const put = (p, value) => (v1 ? dv.setBigUint64(p, BigInt(value)) : dv.setUint32(p, Math.min(value, 0xffffffff)));
    put(12, now);
    put(12 + w, now);
    put(12 + 2 * w + 4 + (type === "tkhd" ? 4 : 0), duration); // bỏ qua timescale hoặc track_ID (+ reserved)
    return raw;
  }

  class Mp4Builder {
    constructor(sink) {
      this.sink = sink;
      this.tracks = new Map(); // track_ID -> bảng mẫu đang gom
      this.pos = 0;            // số byte đã ghi ra file
      this.ready = false;
    }

    // initSegment của mux.js = ftyp + moov (chưa có mẫu). Ghi ftyp + đầu mdat, giữ moov làm khuôn.
    async start(init) {
      const u8 = new Uint8Array(init);
      const top = childBoxes(u8, 0, u8.length);
      const ftyp = top.find((b) => b.type === "ftyp"), moov = top.find((b) => b.type === "moov");
      if (!ftyp || !moov) throw new Error("mux.js không tạo được phần đầu MP4");
      this.moov = u8.slice(moov.start, moov.start + moov.size);
      const dv = new DataView(this.moov.buffer);
      for (const trak of childBoxes(this.moov, 8, this.moov.length).filter((b) => b.type === "trak")) {
        const kids = childBoxes(this.moov, trak.start + 8, trak.start + trak.size);
        const tkhd = kids.find((b) => b.type === "tkhd"), mdia = kids.find((b) => b.type === "mdia");
        const mdhd = childBoxes(this.moov, mdia.start + 8, mdia.start + mdia.size).find((b) => b.type === "mdhd");
        const id = dv.getUint32(tkhd.start + (this.moov[tkhd.start + 8] === 1 ? 28 : 20));
        this.tracks.set(id, {
          timescale: dv.getUint32(mdhd.start + (this.moov[mdhd.start + 8] === 1 ? 28 : 20)),
          sizes: new IntList(), durations: new IntList(), ctos: new IntList(true), syncs: new IntList(),
          chunks: [], // [vị trí trong file, số mẫu]
          firstDts: null, nextDts: 0, anyCto: false, allSync: true,
        });
      }
      await this.write(u8.slice(ftyp.start, ftyp.start + ftyp.size));
      // mdat dùng kích thước 64 bit (size = 1) để không giới hạn 4 GB; số thật được điền lúc xong.
      this.mdatPos = this.pos;
      await this.write(this.mdatHeader(0));
      this.ready = true;
    }

    mdatHeader(size) {
      const head = new Uint8Array(16);
      head.set([0, 0, 0, 1, 0x6d, 0x64, 0x61, 0x74]);
      new DataView(head.buffer).setBigUint64(8, BigInt(size));
      return head;
    }

    async write(u8) {
      await this.sink.write(u8);
      this.pos += u8.length;
    }

    // Một lần xuất của mux.js: các cặp moof + mdat (mỗi moof một track).
    async add(data) {
      const u8 = new Uint8Array(data), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      for (const moof of childBoxes(u8, 0, u8.length).filter((b) => b.type === "moof")) {
        for (const traf of childBoxes(u8, moof.start + 8, moof.start + moof.size).filter((b) => b.type === "traf")) {
          const kids = childBoxes(u8, traf.start + 8, traf.start + traf.size);
          const tfhd = kids.find((b) => b.type === "tfhd");
          if (!tfhd) continue;
          const tr = this.tracks.get(dv.getUint32(tfhd.start + 12));
          if (!tr) continue; // track không có trong phần đầu: bỏ qua
          const hf = dv.getUint32(tfhd.start + 8) & 0xffffff;
          let p = tfhd.start + 16, base = moof.start, defDur = 0, defSize = 0, defFlags = 0;
          if (hf & 0x1) { base = Number(dv.getBigUint64(p)); p += 8; }
          if (hf & 0x2) p += 4;
          if (hf & 0x8) { defDur = dv.getUint32(p); p += 4; }
          if (hf & 0x10) { defSize = dv.getUint32(p); p += 4; }
          if (hf & 0x20) { defFlags = dv.getUint32(p); p += 4; }

          const tfdt = kids.find((b) => b.type === "tfdt");
          if (tfdt) {
            const dts = u8[tfdt.start + 8] === 1 ? Number(dv.getBigUint64(tfdt.start + 12)) : dv.getUint32(tfdt.start + 12);
            if (tr.firstDts === null) tr.firstDts = tr.nextDts = dts;
            else if (dts !== tr.nextDts && tr.durations.n) {
              // Khoảng hở / chồng lấn giữa hai mảnh: bù vào thời lượng của mẫu ngay trước.
              const last = tr.durations.n - 1;
              tr.durations.a[last] = Math.max(1, tr.durations.a[last] + dts - tr.nextDts);
              tr.nextDts = dts;
            }
          }
          if (tr.firstDts === null) tr.firstDts = 0;

          for (const trun of kids.filter((b) => b.type === "trun")) {
            const tf = dv.getUint32(trun.start + 8) & 0xffffff;
            const count = dv.getUint32(trun.start + 12);
            let q = trun.start + 16, dataStart = base, firstFlags = null;
            if (tf & 0x1) { dataStart = base + dv.getInt32(q); q += 4; }
            if (tf & 0x4) { firstFlags = dv.getUint32(q); q += 4; }
            const next = () => { const v = dv.getUint32(q); q += 4; return v; };
            let total = 0;
            for (let i = 0; i < count; i++) {
              const dur = tf & 0x100 ? next() : defDur;
              const size = tf & 0x200 ? next() : defSize;
              let flags = tf & 0x400 ? next() : defFlags;
              if (i === 0 && firstFlags !== null) flags = firstFlags;
              const cto = tf & 0x800 ? next() | 0 : 0;
              tr.sizes.push(size);
              tr.durations.push(dur);
              tr.ctos.push(cto);
              if (cto) tr.anyCto = true;
              if (flags & 0x10000) tr.allSync = false; // sample_is_non_sync_sample
              else tr.syncs.push(tr.sizes.n);           // số thứ tự mẫu, tính từ 1
              tr.nextDts += dur;
              total += size;
            }
            if (!count) continue;
            if (dataStart < 0 || dataStart + total > u8.length) throw new Error("Dữ liệu MP4 từ mux.js bị lệch");
            tr.chunks.push([this.pos, count]);
            await this.write(u8.slice(dataStart, dataStart + total));
          }
        }
      }
    }

    // Ghi moov vào cuối file và điền kích thước mdat. Trả về tổng số byte của file.
    async finish() {
      const mdatSize = this.pos - this.mdatPos;
      await this.write(this.buildMoov(this.pos > 0xffffffff));
      await this.sink.writeAt(this.mdatPos, this.mdatHeader(mdatSize));
      return this.pos;
    }

    buildMoov(useCo64) {
      const src = this.moov, dv = new DataView(src.buffer);
      const kids = childBoxes(src, 8, src.length);
      const mvhd = kids.find((b) => b.type === "mvhd");
      const movieScale = dv.getUint32(mvhd.start + (src[mvhd.start + 8] === 1 ? 28 : 20));
      const now = Math.floor(Date.now() / 1000) + MP4_EPOCH;

      // Thời điểm hiện khung / mẫu đầu tiên của mỗi track (giây): căn hình với tiếng bằng edit list.
      const presStart = (tr) => (tr.firstDts + (tr.ctos.n ? tr.ctos.a[0] : 0)) / tr.timescale;
      const live = [...this.tracks.values()].filter((tr) => tr.sizes.n);
      if (!live.length) throw new Error("Không có dữ liệu video");
      const minStart = Math.min(...live.map(presStart));

      let movieDur = 0;
      const traks = [];
      for (const trak of kids.filter((b) => b.type === "trak")) {
        const tk = childBoxes(src, trak.start + 8, trak.start + trak.size);
        const tkhd = tk.find((b) => b.type === "tkhd");
        const tr = this.tracks.get(dv.getUint32(tkhd.start + (src[tkhd.start + 8] === 1 ? 28 : 20)));
        if (!tr || !tr.sizes.n) continue;
        let mediaDur = 0;
        for (const d of tr.durations.values) mediaDur += d;
        const trackDur = Math.round((mediaDur / tr.timescale) * movieScale);
        const delay = Math.round((presStart(tr) - minStart) * movieScale);
        movieDur = Math.max(movieDur, delay + trackDur);

        const edits = [];
        if (delay > 0) edits.push([delay, -1]);                // edit rỗng: lùi track cho khớp track kia
        edits.push([trackDur, tr.ctos.n ? tr.ctos.a[0] : 0]);    // bắt đầu từ khung hiện đầu tiên
        const edts = box("edts", fullBox("elst", 0, 0,
          [[32, edits.length], ...edits.flatMap(([d, t]) => [[32, d], [-32, t], [16, 1], [16, 0]])]));

        const parts = [];
        for (const b of tk) {
          const raw = src.slice(b.start, b.start + b.size);
          if (b.type === "tkhd") parts.push(setTimes(raw, "tkhd", delay + trackDur, now), edts);
          else if (b.type === "edts") continue;
          else if (b.type === "mdia") parts.push(this.buildMdia(raw, tr, mediaDur, now, useCo64));
          else parts.push(raw);
        }
        traks.push(box("trak", ...parts));
      }

      const out = [];
      let traksPlaced = false;
      for (const b of kids) {
        if (b.type === "mvhd") out.push(setTimes(src.slice(b.start, b.start + b.size), "mvhd", movieDur, now));
        else if (b.type === "trak") { if (!traksPlaced) { out.push(...traks); traksPlaced = true; } }
        else if (b.type === "mvex") continue; // chỉ dành cho MP4 phân mảnh
        else out.push(src.slice(b.start, b.start + b.size));
      }
      return box("moov", ...out);
    }

    buildMdia(raw, tr, mediaDur, now, useCo64) {
      const parts = [];
      for (const b of childBoxes(raw, 8, raw.length)) {
        const sub = raw.slice(b.start, b.start + b.size);
        if (b.type === "mdhd") parts.push(setTimes(sub, "mdhd", mediaDur, now));
        else if (b.type === "minf") {
          const mp = [];
          for (const c of childBoxes(sub, 8, sub.length)) {
            const cs = sub.slice(c.start, c.start + c.size);
            if (c.type !== "stbl") { mp.push(cs); continue; }
            const stsd = childBoxes(cs, 8, cs.length).find((x) => x.type === "stsd");
            mp.push(box("stbl", cs.slice(stsd.start, stsd.start + stsd.size), ...this.sampleTables(tr, useCo64)));
          }
          parts.push(box("minf", ...mp));
        } else parts.push(sub);
      }
      return box("mdia", ...parts);
    }

    sampleTables(tr, useCo64) {
      // Gộp các giá trị giống nhau liên tiếp: [[số lần, giá trị], ...]
      const runs = (values) => {
        const out = [];
        for (const v of values) {
          if (out.length && out[out.length - 1][1] === v) out[out.length - 1][0]++;
          else out.push([1, v]);
        }
        return out;
      };
      const tables = [];
      const stts = runs(tr.durations.values);
      tables.push(fullBox("stts", 0, 0, [[32, stts.length], ...stts.flatMap(([c, d]) => [[32, c], [32, d]])]));
      if (tr.anyCto) {
        const negative = tr.ctos.values.some((v) => v < 0);
        const ctts = runs(tr.ctos.values);
        tables.push(fullBox("ctts", negative ? 1 : 0, 0, [[32, ctts.length], ...ctts.flatMap(([c, o]) => [[32, c], [-32, o]])]));
      }
      if (!tr.allSync) {
        tables.push(fullBox("stss", 0, 0, [[32, tr.syncs.n], ...Array.from(tr.syncs.values, (s) => [32, s])]));
      }
      // stsc: mỗi lần mux.js xuất là một chunk; gộp các chunk liên tiếp có cùng số mẫu.
      const stsc = [];
      tr.chunks.forEach(([, count], i) => {
        if (!stsc.length || stsc[stsc.length - 1][1] !== count) stsc.push([i + 1, count]);
      });
      tables.push(fullBox("stsc", 0, 0, [[32, stsc.length], ...stsc.flatMap(([first, count]) => [[32, first], [32, count], [32, 1]])]));
      tables.push(fullBox("stsz", 0, 0, [[32, 0], [32, tr.sizes.n], ...Array.from(tr.sizes.values, (s) => [32, s])]));
      tables.push(useCo64
        ? fullBox("co64", 0, 0, [[32, tr.chunks.length], ...tr.chunks.map(([off]) => [64, off])])
        : fullBox("stco", 0, 0, [[32, tr.chunks.length], ...tr.chunks.map(([off]) => [32, off])]));
      return tables;
    }
  }

  // Nơi ghi file: ghi thẳng ra đĩa (Chrome / Edge) hoặc gom trong RAM rồi tải về (trình duyệt khác).
  // writeAt() ghi đè vài byte đã ghi trước đó (kích thước mdat, điền vào khi tải xong).
  function diskSink(handle) {
    let writable;
    return {
      async open() { writable = await handle.createWritable(); },
      write: (u8) => writable.write(u8),
      writeAt: (position, u8) => writable.write({ type: "write", position, data: u8 }),
      close: () => writable.close(),
      abort: () => writable && writable.abort().catch(() => {}),
    };
  }

  function memorySink(name) {
    let parts = [], offsets = [], size = 0;
    return {
      async open() {},
      async write(u8) { parts.push(u8); offsets.push(size); size += u8.length; },
      async writeAt(position, u8) {
        // Phần cần ghi đè luôn nằm gọn trong một lần ghi trước đó (đầu mdat được ghi riêng).
        const i = offsets.findIndex((o, k) => position >= o && position + u8.length <= o + parts[k].length);
        if (i < 0) throw new Error("Không ghi đè được phần đầu file");
        parts[i] = parts[i].slice();
        parts[i].set(u8, position - offsets[i]);
      },
      async close() {
        const url = URL.createObjectURL(new Blob(parts, { type: "video/mp4" }));
        parts = []; offsets = [];
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 120000);
      },
      async abort() { parts = []; offsets = []; },
    };
  }

  // Tải một video: lấy playlist, tải các đoạn song song, ghép theo thứ tự rồi ghi ra `sink`.
  async function downloadVideo(playlist, sink, signal, onProgress) {
    let { data, url } = await withRetry(() => getBytes(playlist, signal, SEG_TIMEOUT, true), signal);
    let pl = parseM3u8(new TextDecoder().decode(data), url);
    let quality = "";
    if (pl.variants.length) {
      const best = pl.variants[0];
      quality = best.h ? `${resLabel(best.w, best.h)} · cao nhất trong ${pl.variants.length} bản` : "";
      ({ data, url } = await withRetry(() => getBytes(best.url, signal, SEG_TIMEOUT, true), signal));
      pl = parseM3u8(new TextDecoder().decode(data), url);
    }
    const segs = pl.segments;
    if (!segs.length) throw new Error("Playlist không có đoạn video nào");

    const tm = new muxjs.mp4.Transmuxer({ remux: true });
    const mp4 = new Mp4Builder(sink);
    let out = [], init = null;
    tm.on("data", (seg) => {
      if (!init) {
        init = new Uint8Array(seg.initSegment);
        if (!quality && seg.info && seg.info.width) quality = resLabel(seg.info.width, seg.info.height);
      }
      out.push(new Uint8Array(seg.data));
    });

    // Huỷ riêng cho video này: một đoạn lỗi hẳn thì dừng luôn các luồng tải còn lại,
    // không để chúng chạy tiếp sang lúc tải tập sau.
    const inner = new AbortController();
    const onOuterAbort = () => inner.abort();
    signal.addEventListener("abort", onOuterAbort);
    const stop = inner.signal;

    await sink.open();
    const results = new Array(segs.length);
    const sizes = new Array(segs.length);
    const started = performance.now();
    let next = 0, fed = 0, bytes = 0, fedBytes = 0, written = 0, feeding = Promise.resolve();
    const samples = [];

    const report = () => {
      const now = performance.now();
      samples.push([now, bytes]);
      while (samples.length > 1 && now - samples[0][0] > 5000) samples.shift();
      const dt = (now - samples[0][0]) / 1000;
      const speed = dt > 0.5 ? (bytes - samples[0][1]) / dt : 0;
      onProgress({ done: fed, total: segs.length, bytes, fedBytes, written, speed, quality, elapsed: (now - started) / 1000 });
    };

    // Ghép các đoạn đã tải theo đúng thứ tự.
    const feed = () => (feeding = feeding.then(async () => {
      while (fed < segs.length && results[fed]) {
        tm.push(results[fed]);
        tm.flush();
        results[fed] = null;
        fedBytes += sizes[fed];
        fed++;
        const pieces = out;
        out = [];
        if (pieces.length && !mp4.ready) await mp4.start(init);
        for (const p of pieces) await mp4.add(p);
        written = mp4.pos;
        report();
      }
    }));

    const worker = async () => {
      while (true) {
        if (stop.aborted) throw abortError();
        const i = next++;
        if (i >= segs.length) return;
        while (i - fed > MAX_AHEAD) {
          if (stop.aborted) throw abortError();
          await sleep(100);
        }
        const ts = await withRetry(async () => {
          const r = await getBytes(segs[i].url, stop);
          const raw = new Uint8Array(r.data);
          const start = tsStart(raw); // bỏ phần đầu ảnh PNG đứng trước dữ liệu MPEG-TS
          if (start < 0) throw new Error(`Đoạn ${i + 1} không phải video`);
          bytes += r.data.byteLength;
          sizes[i] = r.data.byteLength;
          return start ? raw.subarray(start) : raw;
        }, stop);
        if (stop.aborted) throw abortError();
        results[i] = ts;
        await feed();
      }
    };

    try {
      const runs = Array.from({ length: Math.min(CONCURRENCY, segs.length) },
        () => worker().catch((e) => { inner.abort(); throw e; }));
      // Chờ MỌI luồng dừng hẳn (allSettled) rồi mới báo lỗi, để không còn luồng nào chạy ngầm.
      const settled = await Promise.allSettled(runs);
      if (signal.aborted) throw abortError();
      const failure = settled.find((r) => r.status === "rejected" && r.reason?.name !== "AbortError")
        || settled.find((r) => r.status === "rejected");
      if (failure) throw failure.reason;
      await feed();
      if (fed !== segs.length) throw new Error(`Thiếu ${segs.length - fed} đoạn video`);
      if (!mp4.ready) throw new Error("mux.js không tạo được MP4 từ video này");
      written = await mp4.finish();
      await sink.close();
    } catch (e) {
      inner.abort();
      await feeding.catch(() => {});
      await sink.abort();
      throw e;
    } finally {
      signal.removeEventListener("abort", onOuterAbort);
    }
    return { size: written, quality, duration: pl.duration };
  }

  // Tải thẳng một file MP4 theo từng đoạn bằng header Range, ghi đúng thứ tự ra `sink`.
  // Đoạn đầu tiên quyết định kiểu tải: máy chủ có hỗ trợ Range hay phải tải nguyên file một lượt.
  async function downloadFile(url, sink, signal, onProgress, quality, duration) {
    const CHUNK = 4 * 1024 * 1024;
    const inner = new AbortController();
    const onOuterAbort = () => inner.abort();
    signal.addEventListener("abort", onOuterAbort);
    const stop = inner.signal;
    const started = performance.now();
    let total = 0, chunks = 1, next = 1, fed = 0, bytes = 0, written = 0, feeding = Promise.resolve();
    const results = new Map();
    const samples = [];

    const report = () => {
      const now = performance.now();
      samples.push([now, bytes]);
      while (samples.length > 1 && now - samples[0][0] > 5000) samples.shift();
      const dt = (now - samples[0][0]) / 1000;
      const speed = dt > 0.5 ? (bytes - samples[0][1]) / dt : 0;
      onProgress({ done: fed, total: chunks, bytes, fedBytes: bytes, written, speed, quality, est: total, elapsed: (now - started) / 1000 });
    };

    const feed = () => (feeding = feeding.then(async () => {
      while (results.has(fed)) {
        const data = results.get(fed);
        results.delete(fed);
        await sink.write(data);
        written += data.length;
        fed++;
        report();
      }
    }));

    const request = (headers) => withRetry(() => new Promise((resolve, reject) => {
      const req = GM_xmlhttpRequest({
        method: "GET", url, responseType: "arraybuffer", timeout: SEG_TIMEOUT,
        headers: { Referer: location.href, ...headers },
        onload: (r) => {
          if (r.status >= 200 && r.status < 300) resolve(r);
          else {
            const e = new Error(`HTTP ${r.status}`);
            e.status = r.status;
            reject(e);
          }
        },
        onerror: () => reject(new Error("Lỗi mạng")),
        ontimeout: () => reject(new Error("Quá thời gian chờ")),
      });
      stop.addEventListener("abort", () => { try { req.abort(); } catch (_) { /* */ } reject(abortError()); });
    }), stop);

    const getRange = (i) => request({ Range: `bytes=${i * CHUNK}-${(i + 1) * CHUNK - 1}` });

    const contentHeader = (r, name) => {
      const h = typeof r.responseHeaders === "string" ? r.responseHeaders : JSON.stringify(r.responseHeaders || {});
      return (h.match(new RegExp(`${name}["':\\s]*([^\\r\\n"',;]+)`, "i")) || [])[1] || "";
    };

    try {
      await sink.open();
      // Đoạn đầu tiên: xem máy chủ có hỗ trợ Range và lấy tổng kích thước.
      let probe;
      try {
        probe = await getRange(0);
      } catch (e) {
        if (e.status !== 416) throw e;
        probe = await request({}); // máy chủ không nhận Range: tải nguyên file
      }
      if (probe.status !== 206) {
        // Máy chủ trả cả file cho request Range: chỉ có một đoạn.
        if (/text\/html/i.test(contentHeader(probe, "content-type"))) {
          throw new Error("Máy chủ trả về trang web thay vì file video");
        }
        const data0 = new Uint8Array(probe.response);
        total = data0.length;
        bytes = total;
        results.set(0, data0);
        await feed();
      } else {
        const m = /content-range["':\s]*bytes\s+\d+-\d+\/(\d+)/i.exec(
          typeof probe.responseHeaders === "string" ? probe.responseHeaders : JSON.stringify(probe.responseHeaders || {}));
        const data0 = new Uint8Array(probe.response);
        if (!m) {
          // Thiếu Content-Range: không biết điểm dừng, chuyển sang tải nguyên file.
          probe = await request({});
          const data = new Uint8Array(probe.response);
          total = data.length;
          bytes = total;
          results.set(0, data);
          await feed();
        } else {
          total = +m[1];
          chunks = Math.max(1, Math.ceil(total / CHUNK));
          bytes = data0.length;
          results.set(0, data0);
          await feed();
        }
      }

      const worker = async () => {
        while (true) {
          if (stop.aborted) throw abortError();
          const i = next++;
          if (i >= chunks) return;
          while (i - fed > MAX_AHEAD) {
            if (stop.aborted) throw abortError();
            await sleep(100);
          }
          const r = await getRange(i);
          if (stop.aborted) throw abortError();
          if (r.status !== 206) throw new Error("Máy chủ dừng hỗ trợ tải từng phần giữa chừng");
          const data = new Uint8Array(r.response);
          bytes += data.length;
          results.set(i, data);
          await feed();
        }
      };

      const runs = Array.from({ length: Math.min(CONCURRENCY, Math.max(0, chunks - 1)) },
        () => worker().catch((e) => { inner.abort(); throw e; }));
      const settled = await Promise.allSettled(runs);
      if (signal.aborted) throw abortError();
      const failure = settled.find((r) => r.status === "rejected" && r.reason?.name !== "AbortError")
        || settled.find((r) => r.status === "rejected");
      if (failure) throw failure.reason;
      await feed();
      if (fed !== chunks) throw new Error(`Thiếu ${chunks - fed} đoạn của file`);
      await sink.close();
    } catch (e) {
      inner.abort();
      await feeding.catch(() => {});
      await sink.abort();
      throw e;
    } finally {
      signal.removeEventListener("abort", onOuterAbort);
    }
    return { size: written, quality, duration };
  }

  // ===================== Giao diện =====================

  const CSS = `
    :host { all: initial; }
    .box { position: fixed; top: 16px; right: 16px; z-index: 2147483647; width: 380px; max-width: calc(100vw - 32px);
      max-height: calc(100vh - 32px); display: flex; flex-direction: column; background: #16171c; color: #e8e8ea;
      font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; border: 1px solid #2c2e36;
      border-radius: 12px; box-shadow: 0 12px 40px rgba(0,0,0,.45); overflow: hidden; }
    header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #2c2e36; }
    header b { flex: 1; font-size: 14px; }
    button { font: inherit; color: inherit; background: #2a2c34; border: 1px solid #3a3d47; border-radius: 8px;
      padding: 6px 12px; cursor: pointer; }
    button:hover:not(:disabled) { background: #343743; }
    button:disabled { opacity: .5; cursor: default; }
    button.primary { background: #e0457b; border-color: #e0457b; color: #fff; font-weight: 600; }
    button.primary:hover:not(:disabled) { background: #ea5a8c; }
    button.x { padding: 2px 8px; background: none; border: none; font-size: 18px; line-height: 1; color: #9a9ca5; }
    .body { padding: 12px; overflow: auto; display: grid; gap: 10px; }
    .title { font-weight: 600; font-size: 14px; word-break: break-word; }
    .muted { color: #9a9ca5; }
    select { font: inherit; color: inherit; background: #2a2c34; border: 1px solid #3a3d47; border-radius: 8px; padding: 5px 8px; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .row .grow { flex: 1; }
    .bar { height: 8px; background: #2a2c34; border-radius: 4px; overflow: hidden; }
    .bar i { display: block; height: 100%; width: 0; background: #e0457b; transition: width .2s; }
    .bar.ok i { background: #3fb67a; }
    .log { display: grid; gap: 4px; font-size: 12px; }
    .ok { color: #3fb67a; } .err { color: #ff6b6b; } .warn { color: #f0b54a; }
    .note { font-size: 12px; color: #9a9ca5; }
  `;

  let host = null;

  function fmtBytes(n) {
    if (!n && n !== 0) return "?";
    const u = ["B", "KB", "MB", "GB"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return i ? `${n.toFixed(1)} ${u[i]}` : `${n} B`;
  }

  function fmtTime(s) {
    if (!isFinite(s) || s < 0) return "--:--";
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
    return (h ? `${h}:${String(m).padStart(2, "0")}` : String(m).padStart(2, "0")) + ":" + String(sec).padStart(2, "0");
  }

  function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") e.className = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid != null) e.append(kid);
    return e;
  }

  function closePanel() {
    if (host && host.busy && !confirm("Đang tải. Huỷ tải và đóng?")) return;
    if (host) {
      host.ctl?.abort();
      host.remove();
      host = null;
    }
  }

  function openPanel() {
    if (host) closePanel();
    if (host) return;
    host = el("div");
    const root = host.attachShadow({ mode: "open" });
    root.append(el("style", {}, CSS));
    const body = el("div", { class: "body" });
    root.append(el("div", { class: "box" },
      el("header", {}, el("b", {}, "Video Download"), el("button", { class: "x", title: "Đóng", onclick: closePanel }, "×")),
      body));
    document.documentElement.append(host);

    if (!muxjs || !muxjs.mp4) {
      body.replaceChildren(el("div", { class: "err" }, "Không nạp được thư viện mux.js (@require). Hãy cài lại script."));
      return;
    }
    const info = readPage();
    if (!info) {
      body.replaceChildren(el("div", {}, "Hãy mở trang một video rồi chọn lại lệnh này."));
      return;
    }
    renderChoice(body, info);
  }

  function renderChoice(body, info) {
    const base = safeName(info.fileTitle);
    const head = el("div", {},
      el("div", { class: "title" }, info.title),
      el("div", { class: "muted" }, [info.code, info.cast.join(", ")].filter(Boolean).join(" · ")),
      el("div", { class: "muted" }, `Lưu thành: ${base}.mp4` + (info.description ? ` và ${base}.txt (mô tả)` : "")));

    let pick = null;
    if (info.servers.length > 1) {
      pick = el("select", {}, info.servers.map((s, i) => {
        const o = el("option", { value: String(i) }, serverLabel(info, s));
        o.selected = i === info.active;
        return o;
      }));
    }
    const canDisk = typeof window.showDirectoryPicker === "function";
    const note = el("div", { class: "note" }, canDisk
      ? "Chọn một thư mục: video được ghi thẳng vào đó trong lúc tải, file mô tả được lưu cùng chỗ khi tải xong."
      : "Trình duyệt này không ghi thẳng ra đĩa được: video được giữ trong RAM rồi mới lưu. Phim dài (1–2 GB) có thể không tải nổi; nên dùng Chrome hoặc Edge."
        + (info.description ? " File mô tả là một lượt tải về riêng: nếu trình duyệt hỏi có cho trang tải nhiều file không, hãy chọn Cho phép." : ""));
    const go = el("button", { class: "primary", onclick: () => startDownload(body, info, pick ? +pick.value : info.active, canDisk) }, "Tải MP4");
    body.replaceChildren(...[head, pick ? el("div", { class: "row" }, el("span", { class: "muted" }, "Nguồn:"), pick) : null,
      el("div", { class: "row" }, go), note].filter(Boolean));
  }

  // Gọi ngay trong sự kiện bấm nút: hộp thoại chọn nơi lưu chỉ mở được khi người dùng vừa bấm.
  // serverIdx: chỉ số trong info.servers.
  function startDownload(body, info, serverIdx, canDisk) {
    const base = safeName(info.fileTitle);
    const target = canDisk
      ? window.showDirectoryPicker({ id: "vlxx-video-download", mode: "readwrite" }).then((dir) => ({ dir }))
      : Promise.resolve({});
    target.then((t) => runDownload(body, info, serverIdx, base, t), (e) => {
      if (e && e.name === "AbortError") return; // Người dùng bấm Huỷ ở hộp thoại
      runDownload(body, info, serverIdx, base, {}); // Không mở được hộp thoại: lưu bằng cách tải về thông thường
    });
  }

  // Lưu mô tả video thành "<tên>.txt": vào thư mục đã chọn, hoặc tải về như một file thường.
  async function saveDescription(info, base, target) {
    const text = info.description + "\n";
    if (target.dir) {
      const w = await (await target.dir.getFileHandle(base + ".txt", { create: true })).createWritable();
      await w.write(text);
      await w.close();
      return;
    }
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = el("a", { href: url, download: base + ".txt" });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Đổi tên "<tên>.mp4.part" thành "<tên>.mp4" khi tải xong (move() có từ Chrome 110; không có thì chép lại).
  async function renameEntry(dir, from, to) {
    const h = await dir.getFileHandle(from);
    if (typeof h.move === "function") {
      try { await h.move(to); return; } catch (_) { /* chép lại bên dưới */ }
    }
    const dest = await (await dir.getFileHandle(to, { create: true })).createWritable();
    await (await h.getFile()).stream().pipeTo(dest);
    await dir.removeEntry(from);
  }

  async function runDownload(body, info, serverIdx, base, target) {
    if (!host) return;
    const server = info.servers[serverIdx];
    const name = base + ".mp4";
    if (target.dir) {
      let exists = false;
      try { exists = (await (await target.dir.getFileHandle(name)).getFile()).size > 0; } catch (_) { /* chưa có */ }
      if (exists && !confirm(`"${name}" đã có trong thư mục này. Ghi đè?`)) return;
    }
    const ctl = new AbortController();
    host.ctl = ctl;
    host.busy = true;

    const title = el("div", { class: "title" }, info.title);
    const bar = el("div", { class: "bar" }, el("i"));
    const stat = el("div", { class: "muted" }, `Đang lấy link (${serverLabel(info, server)})...`);
    const log = el("div", { class: "log" });
    const cancel = el("button", { onclick: () => ctl.abort() }, "Huỷ");
    body.replaceChildren(title, bar, stat, el("div", { class: "row" }, cancel), log);

    let failure = null;
    try {
      const source = await resolveSource(info, server, ctl.signal);
      const sink = target.dir ? diskSink(await target.dir.getFileHandle(name + ".part", { create: true })) : memorySink(name);
      const onProgress = (p) => {
        bar.firstChild.style.width = `${(100 * p.done) / p.total}%`;
        // HLS: ước tính theo các đoạn ĐÃ GHÉP (liên tục từ đầu), không theo đoạn tải trước không theo thứ tự.
        // File trực tiếp: downloadFile gửi sẵn tổng kích thước qua p.est.
        const est = p.est ?? (p.done ? Math.max((p.fedBytes / p.done) * p.total, p.bytes) : 0);
        const eta = p.speed && est ? (est - p.bytes) / p.speed : NaN;
        stat.textContent = [p.quality, `${((100 * p.done) / p.total).toFixed(1)}%`,
          `${fmtBytes(p.bytes)}${est ? " / ~" + fmtBytes(est) : ""}`, p.speed ? `${fmtBytes(p.speed)}/s` : null,
          `còn ${fmtTime(eta)}`].filter(Boolean).join(" · ");
      };
      const res = source.kind === "file"
        ? await downloadFile(source.url, sink, ctl.signal, onProgress, source.quality || "", source.dur || NaN)
        : await downloadVideo(source.url, sink, ctl.signal, onProgress);
      if (target.dir) {
        await target.dir.removeEntry(name).catch(() => {}); // bản cũ (đã đồng ý ghi đè)
        await renameEntry(target.dir, name + ".part", name);
      }
      bar.className = "bar ok";
      bar.firstChild.style.width = "100%";
      log.append(el("div", { class: "ok" }, `✓ ${name} · ${fmtBytes(res.size)} · ${fmtTime(res.duration)}` + (res.quality ? ` · ${res.quality}` : "")));
      if (info.description) {
        try {
          await saveDescription(info, base, target);
          log.append(el("div", { class: "ok" }, `✓ ${base}.txt · mô tả video`));
        } catch (e) {
          log.append(el("div", { class: "err" }, `✗ ${base}.txt: ${e.message}`));
        }
      }
    } catch (e) {
      failure = e;
      if (target.dir) target.dir.removeEntry(name + ".part").catch(() => {});
    }

    host && (host.busy = false);
    cancel.remove();
    if (ctl.signal.aborted || (failure && failure.name === "AbortError")) {
      stat.replaceChildren(el("span", { class: "warn" }, "Đã huỷ."));
      return;
    }
    if (failure) {
      title.textContent = "Tải không thành công";
      title.className = "title err";
      stat.textContent = "";
      log.append(el("div", { class: "err" }, `✗ ${failure.message}`));
      const again = (i) => () => runDownload(body, info, i, base, target); // lưu vào đúng thư mục đã chọn
      body.append(el("div", { class: "row" },
        el("button", { class: "primary", onclick: again(serverIdx) }, "Thử lại"),
        ...info.servers.map((s, i) => i === serverIdx ? null : el("button", { onclick: again(i) }, `Thử ${serverLabel(info, s)}`))));
      return;
    }
    title.textContent = "Đã tải xong";
    title.className = "title ok";
    stat.textContent = target.dir ? "Đã lưu vào thư mục bạn chọn." : "Đã lưu vào thư mục tải về của trình duyệt.";
  }

  window.addEventListener("beforeunload", (e) => {
    if (host && host.busy) { e.preventDefault(); e.returnValue = ""; }
  });

  GM_registerMenuCommand("Tải video này (MP4)", openPanel);
})();
