import { getGroups, listItems, mapLimit, newId } from "./collection.js";

const CONFIG = "sync:config";
const jobKey = (library, id) => "upload:" + library + ":" + id;
const receiptKey = (library, id) => "receipt:" + library + ":" + id;
const asJson = JSON.stringify;

function destination(input) {
  const url = new URL(input.trim());
  const testHost = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(testHost && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("请填写 HTTPS Worker 根地址，不能包含口令、路径或查询参数。");
  }
  return url.origin;
}

export function createUploads(store, transport, { schedule = setTimeout, now = Date.now } = {}) {
  const config = () => store.get(CONFIG, "json");
  let running = false, rerun = false, lastError = "", scheduledAt = Infinity;
  const read = key => store.get(key, "json");
  const save = (key, value) => store.put(key, asJson(value));

  async function call(cfg, path, body) {
    const {status, data} = await transport(cfg.endpoint, cfg.token, path, body);
    if (status < 200 || status >= 300 || !data || data.error) {
      const hint = {401:"口令无效，请重新连接",403:"无权上传",404:"请升级 Worker 后再连接",
        409:"资料库或条目冲突，请核对云端",413:"条目超过上传限制",429:"请求过多，请稍后再试"};
      const err = new Error(hint[status] || "Worker 请求失败（" + status + "）");
      err.permanent = status > 0 && status < 500 && ![408,429].includes(status);
      err.pause = [401,403,404].includes(status);
      throw err;
    }
    return data;
  }

  async function connect({endpoint, token}) {
    if (typeof token !== "string" || !token.trim()) throw new Error("请输入 Worker 口令");
    const next = {endpoint:destination(endpoint), token:token.trim(), auto:false, paused:false, session:newId()};
    const info = await call(next, "/api/sync/info");
    if (info.version !== 1 || !/^[a-f0-9]{32}$/.test(info.library_id)) throw new Error("请先升级 Worker 以支持本地上传。");
    next.library = info.library_id;
    const previous = await config();
    if (previous?.library === next.library && previous.endpoint === next.endpoint) {
      next.auto = previous.auto;
      next.paused = previous.paused;
    }
    await save(CONFIG, next);
    lastError = "";
  }

  function pending(cfg, id) {
    return [jobKey(cfg.library, id), asJson({state:"pending", attempts:0, at:0})];
  }

  async function state(rows) {
    const cfg = await config();
    const result = {connected:!!cfg, endpoint:cfg?.endpoint || "", auto:!!cfg?.auto, paused:!!cfg?.paused,
      running, pending:0, pendingBytes:0, failed:0, uploaded:0, lastError,
      session:cfg?.session, historyIds:[], historyBytes:0};
    if (cfg) {
      await mapLimit(rows, 12, async row => {
        if (await read(receiptKey(cfg.library, row.id))) { result.uploaded++; return; }
        const job = await read(jobKey(cfg.library, row.id));
        if (!job) {
          result.historyIds.push(row.id);
          result.historyBytes += row.bytes;
          return;
        }
        result.pending++;
        result.pendingBytes += row.bytes;
        if (job.state === "failed") result.failed++;
        if (job.error && !result.lastError) result.lastError = job.error;
      });
    }
    return result;
  }

  async function control(name, payload = {}) {
    if (name === "configure") return connect(payload);
    const cfg = await config();
    if (!cfg) throw new Error("请先连接 Worker");
    if (payload?.session && payload.session !== cfg.session) throw new Error("已更换连接，请刷新后确认。");
    if (name === "disconnect") {
      await store.delete(CONFIG);
      lastError = "";
      return;
    }
    if (name === "auto" || name === "pause" || name === "resume") {
      if (name === "auto") cfg.auto = !!payload.enabled;
      else cfg.paused = name === "pause";
      await save(CONFIG, cfg);
    } else if (name === "uploadAll" || name === "retry") {
      const selected = name === "uploadAll" && Array.isArray(payload?.ids) ? new Set(payload.ids) : null;
      const ids = await listItems(store);
      for (const id of ids) {
        if (selected && !selected.has(id)) continue;
        if (await read(receiptKey(cfg.library,id))) continue;
        const job = await read(jobKey(cfg.library, id));
        if ((!job && name === "uploadAll") || (job?.state === "failed" && name === "retry")) {
          await store.put(...pending(cfg, id));
        }
      }
      lastError = "";
    } else throw new Error("未知上传操作");
    if (!cfg.paused) kick();
  }

  // No item bodies or credentials in the queue. The Worker checks the target
  // library too; an address can keep its name while the backing KV changes.
  async function drain() {
    if (running) { rerun = true; return; }
    running = true;
    let nextAt = Infinity;
    try {
      const cfg = await config();
      if (!cfg || cfg.paused) return;
      const prefix = "upload:" + cfg.library + ":";
      let cursor;
      do {
        const page = await store.list({prefix, cursor});
        for (const {name:key} of page.keys) {
          const job = await read(key);
          if (!job || job.state !== "pending") continue;
          if (job.at > now()) { nextAt = Math.min(nextAt, job.at); continue; }
          const id = key.slice(prefix.length);
          const item = await read("item:" + id);
          if (!item) { await store.delete(key); continue; }
          const group = (await getGroups(store)).find(g => g.id === item.group_id);
          const active = await config();
          if (cfg.session !== active?.session || active.paused) return;
          try {
            const {id,url,title,site,type,content,created_at,kind,summary,summarized_at} = item;
            const data = await call(cfg, "/api/sync/items", {
              library_id:cfg.library, group_name:group?.name || "",
              item:{id,url,title,site,type,content,created_at,kind,summary,summarized_at,group_id:group?.id || "default"}
            });
            if (!data.ok || data.library_id !== cfg.library || data.id !== item.id) {
              throw new Error("云端尚未确认该条目");
            }
            if (await read(key)) await store.batch([
              [receiptKey(cfg.library,id),asJson({at:now()})], [key,null]
            ]);
            lastError = "";
          } catch (error) {
            if (!(await read(key))) continue;
            job.attempts++;
            job.error = lastError = error.message;
            if (error.permanent || job.attempts >= 4) job.state = "failed";
            else {
              job.at = now() + 1000 * 2 ** job.attempts;
              nextAt = Math.min(nextAt, job.at);
            }
            await save(key, job);
            if (error.pause) {
              const current = await config();
              if (current?.session === cfg.session) await save(CONFIG,{...current,paused:true});
              return;
            }
          }
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
    } finally {
      running = false;
      if (rerun) { rerun = false; kick(); }
      else if (Number.isFinite(nextAt)) kick(Math.max(50, nextAt - now()));
    }
  }

  function kick(delay = 0) {
    if (running && !delay) { rerun = true; return; }
    const due = now() + delay;
    if (scheduledAt <= due) return;
    scheduledAt = due;
    schedule(() => {
      if (scheduledAt !== due) return;
      scheduledAt = Infinity;
      drain().catch(e => { lastError = e.message; });
    }, delay);
  }
  function deleteEntries(cfg, id) {
    return [[jobKey(cfg.library, id), null], [receiptKey(cfg.library, id), null]];
  }
  return {config, pending, state, control, drain, kick, deleteEntries};
}
