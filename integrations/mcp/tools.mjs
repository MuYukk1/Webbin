export const MCP_TOOLS = [
  {
    name: "webbin_status",
    description: "检查 Webbin 桌面桥接状态：浏览器扩展是否在线、版本号、以及是否开启了关浏览器云端只读兜底。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_groups",
    description: "列出 Webbin 收藏库中的所有分组（含默认分组与自定义分组）。浏览器未开且开启云端兜底时自动读取云端。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "search_saved",
    description: "搜索 Webbin 已保存的收藏条目（返回轻量元数据与摘要，不返回全文，避免撑爆上下文）。读取正文请随后调用 read_saved。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "按标题、域名、网址或摘要关键词过滤（可留空列举最新条目）" },
        group_id: { type: "string", description: "分组 ID，默认 'all' 表示全部分组" },
        kind: { type: "string", enum: ["all", "web", "subtitle", "comments", "link", "other"], description: "条目类型过滤，默认 'all'" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "返回条数，默认 20，上限 100" },
        offset: { type: "integer", minimum: 0, description: "分页偏移量，默认 0" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_saved",
    description: "按条目 ID 分段读取 Webbin 已保存资料的正文与总结。长内容通过 cursor 翻页读取。",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "32 位条目 ID（可从 search_saved 获取）" },
        cursor: { type: "integer", minimum: 0, description: "字符起始偏移量，默认 0" },
        max_chars: { type: "integer", minimum: 500, maximum: 20000, description: "本次最多返回字符数，默认 8000" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "save_item",
    description: "将明确指定的内容保存到 Webbin 收藏库（连接云端时自动同步）。仅在用户明确要求保存时调用。",
    inputSchema: {
      type: "object",
      required: ["url", "title"],
      properties: {
        url: { type: "string", description: "HTTP/HTTPS 来源网址" },
        title: { type: "string", description: "标题" },
        content: { type: "string", description: "正文内容（可选）" },
        kind: { type: "string", enum: ["web", "subtitle", "comments", "link", "other"], description: "内容类型" },
        type: { type: "string", enum: ["web", "bilibili"], description: "来源类型，默认 web" },
        group_id: { type: "string", description: "目标分组 ID，默认 default" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "extract_article",
    description: "借用浏览器扩展（含当前浏览器登录态）抓取网页并用 Readability 提取正文。默认仅返回文本，传 save=true 才写入收藏库。",
    inputSchema: {
      type: "object",
      required: ["url"],
      properties: {
        url: { type: "string", description: "要抓取的 HTTP/HTTPS 网页地址" },
        max_chars: { type: "integer", minimum: 500, maximum: 20000, description: "最多返回字符数，默认 12000" },
        cursor: { type: "integer", minimum: 0, description: "分段读取起始偏移量，默认 0" },
        save: { type: "boolean", description: "是否同时保存到 Webbin 收藏库，默认 false" },
        group_id: { type: "string", description: "保存时的分组 ID，默认 default" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_video_info",
    description: "获取 B 站视频的基础信息（标题、UP 主、时长、分 P 列表与当前浏览器 B 站登录状态）。",
    inputSchema: {
      type: "object",
      required: ["video"],
      properties: {
        video: { type: "string", description: "B 站视频链接、BV 号或 av 号" },
        page: { type: "integer", minimum: 1, description: "分 P 序号，默认 1" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_subtitle",
    description: "提取 B 站视频带时间戳的字幕文本（AI 字幕需要浏览器已登录 B 站）。默认仅返回内容，传 save=true 才入库。",
    inputSchema: {
      type: "object",
      required: ["video"],
      properties: {
        video: { type: "string", description: "B 站视频链接、BV 号或 av 号" },
        page: { type: "integer", minimum: 1, description: "分 P 序号，默认 1" },
        max_chars: { type: "integer", minimum: 500, maximum: 20000, description: "本次最多返回字符数，默认 12000" },
        cursor: { type: "integer", minimum: 0, description: "分段读取偏移量，默认 0" },
        save: { type: "boolean", description: "是否保存到 Webbin 收藏库，默认 false" },
        group_id: { type: "string", description: "保存时的分组 ID，默认 default" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_comments",
    description: "提取 B 站视频热门主评论与楼中楼回复。默认仅返回文本，传 save=true 才入库。",
    inputSchema: {
      type: "object",
      required: ["video"],
      properties: {
        video: { type: "string", description: "B 站视频链接、BV 号或 av 号" },
        max_main: { type: "integer", minimum: 1, maximum: 100, description: "最多抓取主评论数，默认 30，上限 100" },
        include_replies: { type: "boolean", description: "是否展开楼中楼回复，默认 true" },
        max_replies_per_comment: { type: "integer", minimum: 0, maximum: 20, description: "每条主评论最多抓取的楼中楼条数，默认 5" },
        max_chars: { type: "integer", minimum: 500, maximum: 20000, description: "本次最多返回字符数，默认 12000" },
        cursor: { type: "integer", minimum: 0, description: "分段读取偏移量，默认 0" },
        save: { type: "boolean", description: "是否保存到 Webbin 收藏库，默认 false" },
        group_id: { type: "string", description: "保存时的分组 ID，默认 default" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_up_videos",
    description: "按时间范围列出 B 站 UP 主投稿视频（不抓取正文，先预览数量和标题再决定是否启动批量抓取）。",
    inputSchema: {
      type: "object",
      required: ["up"],
      properties: {
        up: { type: "string", description: "UP 主 mid 数字或空间链接（如 https://space.bilibili.com/123456）" },
        preset: { type: "string", enum: ["7d", "30d", "90d", "1y", "all"], description: "快捷时间范围，默认 30d" },
        start_date: { type: "string", description: "自定义起始日期 YYYY-MM-DD（优先于 preset）" },
        end_date: { type: "string", description: "自定义结束日期 YYYY-MM-DD" },
        max: { type: "integer", minimum: 1, maximum: 150, description: "最多返回视频数，默认 30，上限 150" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "start_batch",
    description: "启动异步批量抓取任务（多网址正文 / UP 主批量字幕 / 批量评论），立即返回 job_id。随后用 get_batch_status 查进度、read_batch_results 分页取回结果、cancel_batch 随时取消。",
    inputSchema: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: {
          type: "string",
          enum: ["urls", "up_subtitles", "up_comments", "video_comments"],
          description: "批量类型：urls=多网址抓正文；up_subtitles=UP主投稿抓字幕；up_comments=UP主投稿抓热门评论；video_comments=指定视频列表抓评论",
        },
        urls: { type: "array", items: { type: "string" }, description: "kind=urls 或 video_comments 时的网址/BV 列表（最多 100 条）" },
        up: { type: "string", description: "kind=up_subtitles 或 up_comments 时的 UP 主 mid 或空间链接" },
        preset: { type: "string", enum: ["7d", "30d", "90d", "1y", "all"], description: "UP 主投稿时间范围，默认 30d" },
        start_date: { type: "string", description: "自定义起始日期 YYYY-MM-DD" },
        end_date: { type: "string", description: "自定义结束日期 YYYY-MM-DD" },
        max_videos: { type: "integer", minimum: 1, maximum: 100, description: "UP 主批量最多处理视频数，默认 20，上限 100" },
        max_main_comments: { type: "integer", minimum: 1, maximum: 100, description: "每视频最多抓取主评论数，默认 30" },
        include_replies: { type: "boolean", description: "批量评论是否抓楼中楼，默认 false（控制速度与配额）" },
        save: { type: "boolean", description: "是否将抓到的结果写入 Webbin 收藏库，默认 false" },
        group_id: { type: "string", description: "保存时的分组 ID，默认 default" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_batch_status",
    description: "查询异步批量任务的执行进度、已完成数、失败列表与当前状态。",
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", description: "start_batch 返回的任务 ID" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cancel_batch",
    description: "取消正在运行的批量任务，已完成的条目结果会被保留并可继续通过 read_batch_results 读取。",
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", description: "任务 ID" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_batch_results",
    description: "分页读取批量任务的已完成结果预览。若某条结果 truncated=true，可用该条目的 index 调用 read_batch_item 分段读取剩余完整正文。",
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string", description: "任务 ID" },
        offset: { type: "integer", minimum: 0, description: "结果偏移量，默认 0" },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "本次返回条数，默认 5，上限 20" },
        max_chars_per_item: { type: "integer", minimum: 200, maximum: 12000, description: "每条最多返回预览字符数，默认 3000" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_batch_item",
    description: "按批量任务 ID、条目索引 index 和字符游标 cursor 分段读取单条批量结果的完整正文（即使 save=false 也能无遗漏读完全文）。",
    inputSchema: {
      type: "object",
      required: ["job_id", "index"],
      properties: {
        job_id: { type: "string", description: "任务 ID" },
        index: { type: "integer", minimum: 0, description: "结果数组中的 0 基索引（从 read_batch_results 的 index 字段获得）" },
        cursor: { type: "integer", minimum: 0, description: "字符起始偏移量，默认 0" },
        max_chars: { type: "integer", minimum: 500, maximum: 20000, description: "本次最多返回字符数，默认 8000" },
      },
      additionalProperties: false,
    },
  },
];

export const TOOL_NAMES = new Set(MCP_TOOLS.map((t) => t.name));
