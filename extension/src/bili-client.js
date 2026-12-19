import { createBiliCapture } from "../../userscript/src/capture/bilibili.js";

const WBI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

function md5(input) {
  const bytes = new TextEncoder().encode(input);
  const len = bytes.length;
  const words = new Int32Array((((len + 8) >> 6) + 1) << 4);
  for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i & 3) << 3);
  words[len >> 2] |= 0x80 << ((len & 3) << 3);
  words[words.length - 2] = (len << 3) | 0;
  words[words.length - 1] = (len >>> 29) | 0;
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Int32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;
  let a0 = 0x67452301 | 0, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476 | 0;
  for (let off = 0; off < words.length; off += 16) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      const sum = (A + F + K[i] + words[off + g]) | 0;
      A = D; D = C; C = B;
      B = (B + ((sum << S[i]) | (sum >>> (32 - S[i])))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = [];
  for (const w of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i++) out.push(((w >>> (i * 8)) & 0xff).toString(16).padStart(2, "0"));
  }
  return out.join("");
}

export function parseBiliVideoRef(input, fallbackPage = 1) {
  const s = String(input || "").trim();
  const bv = s.match(/BV[0-9A-Za-z]{10}/i);
  const av = s.match(/(?:^|[/?&])av(\d+)/i);
  const pMatch = s.match(/[?&]p=(\d+)/i);
  const p = Math.max(1, Number(pMatch?.[1] || fallbackPage) || 1);
  if (bv) return { bvid: "BV" + bv[0].slice(2), p };
  if (av) return { aid: Number(av[1]), p };
  if (/^https?:\/\/b23\.tv\/[0-9A-Za-z]+/i.test(s)) return { shortUrl: s, p };
  return null;
}

export function parseUpMid(input) {
  const s = String(input || "").trim();
  if (/^\d{1,16}$/.test(s)) return s;
  const m = s.match(/space\.bilibili\.com\/(\d+)/i);
  return m ? m[1] : "";
}

export function computeDateBounds({ preset = "30d", start_date, end_date } = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (start_date || end_date) {
    const startSec = start_date ? Math.floor(Date.parse(start_date + "T00:00:00+08:00") / 1000) : 0;
    const endSec = end_date ? Math.floor(Date.parse(end_date + "T23:59:59+08:00") / 1000) : nowSec + 86400;
    if (Number.isNaN(startSec) || Number.isNaN(endSec)) throw new Error("日期格式应为 YYYY-MM-DD");
    if (startSec > endSec) throw new Error("起始日期不能晚于结束日期");
    return { startSec, endSec };
  }
  if (preset === "all") return { startSec: 0, endSec: nowSec + 86400 };
  const days = { "7d": 7, "30d": 30, "90d": 90, "1y": 365 }[preset] || 30;
  return { startSec: nowSec - days * 86400, endSec: nowSec + 86400 };
}

export function createBiliClient({ webFetch }) {
  let wbiCache = null;

  async function gmRequest(url, signal) {
    return webFetch(url, signal);
  }

  async function getWbiKeys(signal) {
    if (wbiCache && Date.now() - wbiCache.at < 30 * 60 * 1000) return wbiCache;
    const r = await gmRequest("https://api.bilibili.com/x/web-interface/nav", signal);
    const json = JSON.parse(r.responseText || "{}");
    const imgUrl = json.data?.wbi_img?.img_url || "";
    const subUrl = json.data?.wbi_img?.sub_url || "";
    const stem = (u) => u.slice(u.lastIndexOf("/") + 1, u.lastIndexOf("."));
    const raw = stem(imgUrl) + stem(subUrl);
    if (raw.length < 64) throw new Error("获取 B 站 WBI 签名密钥失败");
    const mixin = WBI_MIXIN.map((i) => raw[i]).join("").slice(0, 32);
    wbiCache = { mixin, isLogin: Boolean(json.data?.isLogin), at: Date.now() };
    return wbiCache;
  }

  function signWbi(params, mixin) {
    const clean = { ...params, wts: Math.floor(Date.now() / 1000) };
    const query = Object.keys(clean).sort().map((k) => {
      const val = String(clean[k]).replace(/[!'()*]/g, "");
      return `${encodeURIComponent(k)}=${encodeURIComponent(val)}`;
    }).join("&");
    const w_rid = md5(query + mixin);
    return `${query}&w_rid=${w_rid}`;
  }

  async function biliApi(path, params = {}, signal) {
    const needsWbi = /\/wbi\//.test(path) || path === "/x/v2/reply/main";
    let qs;
    if (needsWbi) {
      const keys = await getWbiKeys(signal);
      qs = signWbi(params, keys.mixin);
    } else {
      qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
    }
    const r = await gmRequest(`https://api.bilibili.com${path}${qs ? "?" + qs : ""}`, signal);
    const json = JSON.parse(r.responseText || "{}");
    if (json.code !== 0) {
      const err = new Error(`B站接口错误(${json.code}): ${json.message || "未知错误"}`);
      err.code = json.code;
      throw err;
    }
    return json.data || {};
  }

  async function resolveVideoRef(input, page = 1, signal) {
    let ref = parseBiliVideoRef(input, page);
    if (!ref) throw new Error("无法识别 B 站视频链接、BV 号或 av 号");
    if (ref.shortUrl) {
      const r = await gmRequest(ref.shortUrl, signal);
      ref = parseBiliVideoRef(r.finalUrl || r.responseText || "", page);
      if (!ref || ref.shortUrl) throw new Error("无法解析 b23.tv 短链对应的视频");
    }
    return ref;
  }

  async function getView(vp, signal) {
    const q = vp.bvid ? { bvid: vp.bvid } : { aid: vp.aid };
    const data = await biliApi("/x/web-interface/view", q, signal);
    const pages = Array.isArray(data.pages) && data.pages.length ? data.pages : [{ cid: data.cid, part: "", duration: data.duration }];
    const idx = Math.min(Math.max(1, vp.p || 1), pages.length);
    const cur = pages[idx - 1];
    return {
      aid: data.aid,
      bvid: data.bvid,
      title: data.title || "",
      owner: data.owner?.name || "",
      ownerMid: data.owner?.mid || 0,
      pubdate: data.pubdate || 0,
      desc: data.desc || "",
      duration: cur.duration || data.duration || 0,
      cid: cur.cid || data.cid,
      pageIndex: idx,
      pages: pages.length,
      part: cur.part || "",
      pageList: pages.map((x, i) => ({ page: i + 1, part: x.part || "", duration: x.duration || 0 })),
    };
  }

  function makeCapture(signal) {
    return createBiliCapture({
      getView: (vp) => getView(vp, signal),
      biliApi: (path, params) => biliApi(path, params, signal),
      gmRequest: (url) => gmRequest(url, signal),
      isGuest: () => Boolean(wbiCache && !wbiCache.isLogin),
    });
  }

  async function getVideoInfo(video, page = 1, signal) {
    const ref = await resolveVideoRef(video, page, signal);
    const keys = await getWbiKeys(signal).catch(() => ({ isLogin: false }));
    const view = await getView(ref, signal);
    return {
      ...view,
      url: `https://www.bilibili.com/video/${view.bvid}${view.pages > 1 ? `/?p=${view.pageIndex}` : ""}`,
      bilibili_logged_in: Boolean(keys.isLogin),
    };
  }

  async function getSubtitle(video, page = 1, signal) {
    const ref = await resolveVideoRef(video, page, signal);
    await getWbiKeys(signal).catch(() => {});
    return makeCapture(signal).subtitle(ref);
  }

  async function getComments(video, { maxMain = 30, includeReplies = true, maxRepliesPerComment = 5 } = {}, signal) {
    const ref = await resolveVideoRef(video, 1, signal);
    await getWbiKeys(signal).catch(() => {});
    const safeMain = Math.min(100, Math.max(1, Number(maxMain) || 30));
    const safeReplies = Math.min(20, Math.max(0, Number(maxRepliesPerComment) || 0));
    const cap = makeCapture(signal);
    return cap.comments(ref, safeMain, null, {
      includeReplies: Boolean(includeReplies),
      maxRepliesPerComment: safeReplies,
      signal,
    });
  }

  async function listUpVideos(up, { preset = "30d", start_date, end_date, max = 30 } = {}, signal) {
    const mid = parseUpMid(up);
    if (!mid) throw new Error("请输入有效的 UP 主 mid 或 space.bilibili.com 空间链接");
    const { startSec, endSec } = computeDateBounds({ preset, start_date, end_date });
    const limit = Math.min(150, Math.max(1, Number(max) || 30));
    const videos = [];
    const seen = new Set();

    for (let pn = 1; pn <= 20 && videos.length < limit; pn++) {
      signal?.throwIfAborted?.();
      const data = await biliApi("/x/space/wbi/arc/search", {
        mid, pn, ps: 30, order: "pubdate",
      }, signal);
      const list = data.list?.vlist || [];
      if (!list.length) break;
      let hitOlder = false;
      for (let i = 0; i < list.length && videos.length < limit; i++) {
        const v = list[i];
        const created = Number(v.created || 0);
        if (created > endSec) continue;
        if (created < startSec) {
          // 跳过首页置顶旧视频
          if (pn === 1 && i < 3) continue;
          hitOlder = true;
          break;
        }
        if (!v.bvid || seen.has(v.bvid)) continue;
        seen.add(v.bvid);
        videos.push({
          bvid: v.bvid,
          aid: v.aid,
          title: v.title || "",
          author: v.author || "",
          created,
          date: created ? new Date(created * 1000).toISOString().slice(0, 10) : "",
          length: v.length || "",
          url: `https://www.bilibili.com/video/${v.bvid}`,
        });
      }
      if (hitOlder || list.length < 30) break;
      if (pn < 20 && videos.length < limit) await new Promise((r) => setTimeout(r, 350));
    }

    return { mid, count: videos.length, videos };
  }

  return { getVideoInfo, getSubtitle, getComments, listUpVideos };
}
