// Fetching a video does not write to the library. The caller owns the browser session.
function pickSubtitle(subs) {
  const rank = (s) => {
    const lan = s.lan || "";
    if (lan === "zh-CN") return 0;
    if (lan === "ai-zh") return 1;
    if (lan.startsWith("zh")) return 2;
    return 3;
  };
  return subs.length ? subs.reduce((a, b) => (rank(b) < rank(a) ? b : a)) : null;
}

function lanLabel(lan) {
  return { "zh-CN": "中文(人工)", "ai-zh": "中文(AI识别)" }[lan] || lan;
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`
           : `${m}:${String(ss).padStart(2, "0")}`;
}

// json3 字幕 body → 带时间戳的逐行文本;跳过空行和连续重复行(AI 字幕常见)
function subtitleToLines(body) {
  const lines = [];
  let last = "";
  for (const seg of body) {
    const t = (seg.content || "").replace(/\s+/g, " ").trim();
    if (!t || t === last) continue;
    last = t;
    lines.push(`[${fmtClock(seg.from)}] ${t}`);
  }
  return lines;
}

function fmtComment(r, idx, isTop) {
  const uname = (r.member && r.member.uname) || "匿名";
  const when = new Date((r.ctime || 0) * 1000).toLocaleString("zh-CN", { hour12: false });
  const out = [
    `${isTop ? "[置顶] " : ""}#${idx} ${uname} · ${when} · 👍${r.like || 0}`,
    ((r.content && r.content.message) || "").trim(),
  ];
  const subs = r.replies || [];
  // 未整楼抓取时只展示接口内嵌的前几条预览
  const shown = r.fullReplies ? subs : subs.slice(0, 3);
  for (const s of shown) {
    out.push(`    ↳ ${((s.member && s.member.uname) || "?")}: ${((s.content && s.content.message) || "").trim()}`);
  }
  if ((r.rcount || 0) > shown.length) out.push(`    (另有 ${r.rcount - shown.length} 条回复)`);
  return out.filter((x) => x.trim()).join("\n");
}


export function createBiliCapture({ getView, biliApi, gmRequest, isGuest }) {
  function biliItemHeader(v, extra) {
    const link = "https://www.bilibili.com/video/" + v.bvid + (v.pages > 1 ? "/?p=" + v.pageIndex : "");
    const L = [`视频: ${v.title}`, `UP主: ${v.owner || "?"}`];
    if (v.pages > 1) L.push(`分P: ${v.pageIndex}/${v.pages} ${v.part}`.trim());
    if (v.duration) L.push(`时长: ${fmtClock(v.duration)}`);
    if (extra) L.push(...extra);
    L.push(`链接: ${link}`);
    return { text: L.join("\n"), link };
  }

  // 返回文本和来源，供面板保存或由调用方直接读取。
  async function subtitle(vp) {
    const v = await getView(vp);
    const data = await biliApi("/x/player/wbi/v2", { aid: v.aid, bvid: v.bvid, cid: v.cid });
    const chosen = pickSubtitle((data.subtitle && data.subtitle.subtitles) || []);
    if (!chosen) {
      // 批量与单条走的是同一个接口:未登录时只有人工 CC 字幕会下发,AI 字幕列表为空
      throw new Error(isGuest()
        ? "B站未登录:该视频没有公开 CC 字幕,AI 字幕要登录后才能获取,请登录 B 站后重试"
        : "该视频没有可用字幕:无 CC 字幕,B站也未生成 AI 字幕(部分视频不会生成;若画面里直接印着字幕,那是硬字幕,无法提取)");
    }
    const r = await gmRequest(String(chosen.subtitle_url).replace(/^\/\//, "https://"));
    let body;
    try { body = JSON.parse(r.responseText).body || []; } catch { throw new Error("字幕文件解析失败"); }
    const lines = subtitleToLines(body);
    if (!lines.length) throw new Error("字幕内容为空");
    const head = biliItemHeader(v, [`字幕: ${lanLabel(chosen.lan)} · ${lines.length} 段`]);
    return {
      url: head.link, baseTitle: v.title, suffix: "字幕", kind: "subtitle",
      stat: `已抓取字幕 ${lines.length} 段(${lanLabel(chosen.lan)})`,
      content: head.text + "\n\n" + lines.join("\n"),
    };
  }

  async function fetchCommentsMain(v, maxMain, signal) {
    const main = [];
    let top = null, allCount = 0, offset = "";
    for (let i = 0; i < 10 && main.length < maxMain; i++) {
      signal?.throwIfAborted?.();
      let data;
      try {
        data = await biliApi("/x/v2/reply/main", {
          oid: v.aid, type: 1, mode: 3, plat: 1,
          pagination_str: JSON.stringify({ offset }),
        });
      } catch (e) {
        if (e.code === -352) break;
        throw e;
      }
      if (data.cursor && data.cursor.all_count) allCount = data.cursor.all_count;
      if (i === 0 && data.top && data.top.upper) top = data.top.upper;
      const replies = data.replies || [];
      if (!replies.length) break;
      main.push(...replies);
      const next = data.cursor && data.cursor.pagination_reply && data.cursor.pagination_reply.next_offset;
      if (!next) break;
      offset = next;
    }
    return { main, top, allCount, legacy: false };
  }

  // 旧版接口兜底:普通分页;未登录时可能只有部分数据,楼中楼同样内嵌在前几条
  async function fetchCommentsLegacy(v, maxMain, signal) {
    const main = [];
    let allCount = 0;
    for (let pn = 1; pn <= 10 && main.length < maxMain; pn++) {
      signal?.throwIfAborted?.();
      const data = await biliApi("/x/v2/reply", { type: 1, oid: v.aid, sort: 2, pn, ps: 20 });
      if (data.page && data.page.count) allCount = data.page.count;
      const replies = data.replies || [];
      if (!replies.length) break;
      main.push(...replies);
    }
    return { main, top: null, allCount, legacy: true };
  }

  // 楼中楼接口:按 root 分页拉取某条主楼下的回复,严格遵守 maxReplies 预算与取消信号
  async function fetchReplies(v, root, onProgress, maxReplies = Infinity, signal) {
    const all = [];
    if (maxReplies <= 0) return all;
    const ps = Number.isFinite(maxReplies) ? Math.min(20, Math.max(1, maxReplies)) : 20;
    for (let pn = 1; pn <= 20 && all.length < maxReplies; pn++) {
      signal?.throwIfAborted?.();
      let data;
      try {
        data = await biliApi("/x/v2/reply/reply", { type: 1, oid: v.aid, root, pn, ps });
      } catch (e) {
        if (e.code === -352) break;
        throw e;
      }
      const replies = data.replies || [];
      if (!replies.length) break;
      all.push(...replies);
      const count = (data.page && data.page.count) || all.length;
      if (all.length >= count || all.length >= maxReplies) break;
    }
    const capped = Number.isFinite(maxReplies) ? all.slice(0, maxReplies) : all;
    onProgress && onProgress(capped.length);
    return capped;
  }

  // 按热度抓主楼评论(含接口附带的楼中楼前几条),最多 100 条
  async function comments(vp, maxMain = 100, onProgress, opts = {}) {
    const includeReplies = opts.includeReplies !== false;
    const maxReplies = Number.isFinite(opts.maxRepliesPerComment) ? Math.max(0, opts.maxRepliesPerComment) : Infinity;
    const signal = opts.signal;
    signal?.throwIfAborted?.();
    const v = await getView(vp);
    let { main, top, allCount, legacy } = await fetchCommentsMain(v, maxMain, signal);
    if (!main.length) ({ main, top, allCount, legacy } = await fetchCommentsLegacy(v, maxMain, signal));
    const seen = new Set();
    const uniq = [];
    for (const r of (top ? [top, ...main] : main)) {
      const id = r.rpid_str || String(r.rpid);
      if (seen.has(id)) continue;
      seen.add(id);
      uniq.push(r);
      if (uniq.length >= maxMain) break;
    }
    if (!uniq.length) throw new Error("没有抓到评论(接口返回为空)");
    // 楼中楼抓取:仅当已有内嵌预览条数不足预算(min(rcount, maxReplies))时才发分页请求
    let replyTotal = 0;
    const needFull = includeReplies && maxReplies > 0
      ? uniq.filter((r) => {
        const embedded = (r.replies || []).length;
        const wanted = Math.min(r.rcount || 0, maxReplies);
        return embedded < wanted;
      })
      : [];
    for (let i = 0; i < needFull.length; i++) {
      signal?.throwIfAborted?.();
      const r = needFull[i];
      const full = await fetchReplies(v, r.rpid_str || String(r.rpid), null, maxReplies, signal);
      if (full.length) {
        // 去掉与内嵌预览重复的,楼中楼按时间正序展示
        const seenSub = new Set(full.map((s) => s.rpid_str || String(s.rpid)));
        const extra = (r.replies || []).filter((s) => !seenSub.has(s.rpid_str || String(s.rpid)));
        const merged = [...full, ...extra].sort((a, b) => (a.ctime || 0) - (b.ctime || 0));
        r.replies = Number.isFinite(maxReplies) ? merged.slice(0, maxReplies) : merged;
        r.fullReplies = true;
        replyTotal += r.replies.length;
      }
      if (onProgress) onProgress(`楼中楼 ${i + 1}/${needFull.length}(已取 ${replyTotal} 条回复)`);
    }
    if (!includeReplies) {
      for (const r of uniq) { r.replies = []; }
    } else if (Number.isFinite(maxReplies)) {
      for (const r of uniq) {
        if (Array.isArray(r.replies) && r.replies.length > maxReplies) {
          r.replies = r.replies.slice(0, maxReplies);
          r.fullReplies = true;
        }
      }
    }
    const blocks = uniq.map((r, i) => fmtComment(r, i + 1, r === top));
    const head = biliItemHeader(v, [
      `评论: 按热度,共 ${allCount || "?"} 条,已保存 ${uniq.length} 条` +
        (needFull.length ? `,含楼中楼 ${replyTotal} 条` : "(含楼中楼)") +
        (legacy ? ",旧接口可能不完整" : ""),
    ]);
    return {
      url: head.link, baseTitle: v.title, suffix: "热门评论", kind: "comments",
      stat: `已抓取评论 ${uniq.length}/${allCount || "?"} 条` +
        (needFull.length ? ` + 楼中楼 ${replyTotal} 条` : ""),
      content: head.text + "\n\n" + blocks.join("\n\n"),
    };
  }


  return {subtitle, comments};
}
