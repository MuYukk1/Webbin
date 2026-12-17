import { kinds } from "./collection.js";

export const MAX_BYTES = 40 * 1024 * 1024;
const encoder = new TextEncoder();
export const jsonSize = value => encoder.encode(JSON.stringify(value)).length;

const ID = /^[0-9a-f]{32}$/i;

function isWebUrl(value) {
  try { return ["http:", "https:"].includes(new URL(value).protocol); }
  catch { return false; }
}

export function validateBackup(backup) {
  if (backup?.format !== "webbin-local" || backup.version !== 1 ||
      !Array.isArray(backup.items) || !Array.isArray(backup.groups) || backup.groups.length > 50) {
    throw new Error("无法识别此备份，请选择 Webbin 本地版导出的 JSON 文件。");
  }
  if (jsonSize(backup) > MAX_BYTES) throw new Error("单卷备份超过 40 MiB，请拆分导入。");
  for (const group of backup.groups) {
    if (typeof group?.id !== "string" || !ID.test(group.id) || typeof group.name !== "string" ||
        !group.name.trim() || group.name.length > 50 || group.name === "默认") {
      throw new Error("备份中的分组格式无效。");
    }
  }
  for (const item of backup.items) {
    if (typeof item?.id !== "string" || !ID.test(item.id) || typeof item.url !== "string" ||
        !isWebUrl(item.url) ||
        typeof item.title !== "string" || typeof item.content !== "string" ||
        !["web", "bilibili"].includes(item.type) || !Number.isFinite(item.created_at)) {
      throw new Error("备份中的收藏条目格式无效。");
    }
  }
}


export function mapGroups(existing, imported) {
  const groups = existing.slice(), ids = new Map(groups.map(g => [g.id, g.id]));
  for (const {id, name} of imported) {
    const match = groups.find(g => g.id === id || g.name === name);
    if (match) {
      if (match.id === id && match.name !== name) throw new Error("同 ID 分组名称冲突，请核对备份。");
      ids.set(id, match.id);
    } else {
      if (groups.length >= 50) throw new Error("合并后超出 50 个分组上限。");
      groups.push({id, name});
      ids.set(id, id);
    }
  }
  return {groups, ids, groupsAdded: groups.length - existing.length};
}

export function cleanItem(item, ids) {
  const { id, url, title, content, type, created_at } = item;
  return {
    id, url, title: title.slice(0,500), content, type, created_at,
    ...(kinds.includes(item.kind) ? {kind:item.kind} : {}),
    site: new URL(url).hostname,
    group_id: ids.get(item.group_id) || "default",
    summary: typeof item.summary === "string" ? item.summary : "",
    summarized_at: Number.isFinite(item.summarized_at) ? item.summarized_at : 0,
    status: item.status === "archived" ? "archived" : "pending",
    archive: typeof item.archive === "string" ? item.archive : null,
  };
}

// The index already records UTF-8 sizes. Plan bounded exports before requesting bodies.
export function backupVolumes(rows, groups, limit = MAX_BYTES) {
  const base = jsonSize({format:"webbin-local",version:1,groups,items:[]}) + 512;
  const volumes = [[]];
  let size = base;
  for (const {id,bytes} of rows) {
    if (bytes + 1 + base > limit) throw new Error("单条资料超过备份上限，请先单独导出正文。");
    if (size + bytes + 1 > limit) { volumes.push([]); size = base; }
    volumes.at(-1).push(id);
    size += bytes + 1;
  }
  return volumes;
}
