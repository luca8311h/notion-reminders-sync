// Notion Reminders Sync V5.1 — iPhone / Scriptable
// LIVE / 双向新建 / Status 完成同步 / 无删除 / 全程无弹窗
const CFG = {
  tokenKey: "ReminderSyncLuca_NotionToken",
  notionVersion: "2025-09-03",
  dataSourceId: "YOUR_NOTION_DATA_SOURCE_ID",
  remindersListName: "notion同步",
  titleProperty: "名称", statusProperty: "状态",
  dateProperty: "日期", descriptionProperty: "描述",
  summaryProperty: "Summary",
  completedStatus: "已完成", defaultNewNotionStatus: "待办",
  dryRun: false, completionOnly: false, pageSize: 100,
  notifyOnError: true, lockMinutes: 15,
  logOnly: false // true = 仅查看最近日志，不做同步
};

const API = "https://api.notion.com/v1";
const P = "NOTION_PAGE_ID", A = "APPLE_REMINDER_ID";
const fm = FileManager.local();
const dir = fm.joinPath(fm.documentsDirectory(), "ReminderSyncLuca");
const path = name => fm.joinPath(dir, name);
const lockPath = path("sync.lock");
const pendingPath = path("pending.json");
const runId = Date.now() + "-" + Math.random().toString(36).slice(2);
const logPath = path("run-" + runId + ".log");
let logText = "", token = "", lastRequest = 0, phase = "初始化";
const stats = {
  version: "5.1", mode: CFG.dryRun ? "DRY RUN" : "LIVE",
  notionPages: 0, appleReminders: 0, linked: 0,
  createdApple: 0, createdNotion: 0, updatedApple: 0,
  completedSynced: 0, repairedLinks: 0, skipped: 0,
  historicalCompletedNotion: 0, historicalCompletedApple: 0,
  missingLinks: 0, deleted: 0
};

function safeError(e) {
  let s = String(e?.message || e);
  if (token) s = s.split(token).join("[TOKEN]");
  return s.slice(0, 600);
}
function log(message) {
  const line = new Date().toISOString() + " " + message;
  console.log(line);
  logText += line + "\n";
  fm.writeString(logPath, logText);
}
function readJSON(p) {
  return fm.fileExists(p) ? JSON.parse(fm.readString(p)) : null;
}
function sleep(ms) {
  return new Promise(resolve => Timer.schedule(ms, false, resolve));
}
function ownLock() {
  const l = readJSON(lockPath);
  return l && l.owner === runId;
}
function guard() {
  const l = readJSON(lockPath);
  if (!l || l.owner !== runId || Date.now() >= l.expires)
    throw new Error("同步锁丢失或过期，停止写入。");
}
async function acquireLock() {
  const l = readJSON(lockPath);
  if (l && (!Number.isFinite(l.expires) || l.expires > Date.now()))
    return false;
  fm.writeString(lockPath, JSON.stringify({
    owner: runId, expires: Date.now() + CFG.lockMinutes * 60000
  }));
  await sleep(250);
  return ownLock();
}
function releaseLock() {
  if (ownLock()) fm.remove(lockPath);
}
function journal(kind, id) {
  guard();
  if (fm.fileExists(pendingPath)) throw new Error("存在未确认创建记录。");
  fm.writeString(pendingPath, JSON.stringify({kind, id, time: new Date().toISOString()}));
}
function clearJournal() {
  guard();
  if (fm.fileExists(pendingPath)) fm.remove(pendingPath);
}
async function notifyError(message) {
  if (!CFG.notifyOnError) return;
  const n = new Notification();
  n.title = "ReminderSync 同步失败";
  n.body = (phase + "：" + message).slice(0, 220);
  await n.schedule();
}

const norm = v => String(v || "").replace(/-/g, "").toLowerCase();
const plain = a => (a || []).map(x => x.plain_text ?? x.text?.content ?? "").join("");
const prop = (p, k) => p.properties?.[k];
const title = p => plain(prop(p, CFG.titleProperty)?.title);
const done = p => prop(p, CFG.statusProperty)?.status?.name === CFG.completedStatus;
const desc = p => plain(prop(p, CFG.descriptionProperty)?.rich_text);
const summary = p => plain(prop(p, CFG.summaryProperty)?.rich_text);
const date = p => prop(p, CFG.dateProperty)?.date || null;
const marker = (type, id) => "[[" + type + ":" + id + "]]";
function markerId(text, type) {
  const s = String(text || "");
  const found = [...s.matchAll(new RegExp("\\[\\[" + type + ":([^\\]\\r\\n]+)\\]\\]", "g"))];
  const starts = s.split("[[" + type + ":").length - 1;
  if (starts !== found.length || found.length > 1)
    throw new Error("标记损坏或重复：" + type);
  if (!found.length) return null;
  let id = found[0][1].trim();
  if (type === P) {
    id = norm(id);
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Notion ID 格式无效。");
  }
  if (!id) throw new Error("空 ID 标记。");
  return id;
}
function clean(s) {
  return String(s || "").replace(/\[\[(NOTION_PAGE_ID|APPLE_REMINDER_ID):[^\]]+\]\]/g, "").trim();
}
function notes(text, pageId, appleId) {
  return [clean(text), marker(P, pageId), appleId ? marker(A, appleId) : ""]
    .filter(Boolean).join("\n");
}
function textItems(s) {
  const chars = Array.from(String(s || "")), items = [];
  for (let i = 0; i < chars.length; i += 900)
    items.push({type: "text", text: {content: chars.slice(i, i+900).join("")}});
  return items;
}
function summaryWithLink(p, id) {
  // 保留原有 Summary 内容及其富文本格式，只追加关联标记。
  const old = prop(p, CFG.summaryProperty)?.rich_text || [];
  const items = old.map(x => {
    const item = {type: x.type, [x.type]: x[x.type]};
    if (x.annotations) item.annotations = x.annotations;
    return item;
  });
  return {rich_text: items.concat(textItems((summary(p) ? "\n" : "") + marker(A, id)))};
}
function localDay(d) {
  return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" +
    String(d.getDate()).padStart(2,"0");
}
function timeDate(d) { return Boolean(d?.start?.includes("T")); }
function toApple(d) {
  if (!d?.start) return null;
  if (timeDate(d)) {
    const result = new Date(d.start);
    if (isNaN(result.getTime())) throw new Error("Notion 日期无效。");
    return result;
  }
  const [y,m,day] = d.start.split("-").map(Number);
  return new Date(y,m-1,day,12,0,0);
}
function toNotion(r) {
  if (!r.dueDate) return null;
  return {start: r.dueDateIncludesTime ? r.dueDate.toISOString() : localDay(r.dueDate)};
}
function dateKey(d) {
  if (!d?.start) return "";
  return timeDate(d) ? "T" + toApple(d).getTime() : "D" + d.start;
}
function setDue(r, d) {
  const target = toApple(d);
  if (target) r.dueDateIncludesTime = timeDate(d);
  r.dueDate = target;
}

async function request(url, method = "GET", body) {
  // 限速；不自动重试写请求，避免不确定响应造成重复创建。
  const wait = 360 - (Date.now() - lastRequest);
  if (wait > 0) await sleep(wait);
  guard();
  lastRequest = Date.now();
  const req = new Request(API + url);
  req.method = method;
  req.timeoutInterval = 15;
  req.headers = {
    Authorization: "Bearer " + token,
    "Notion-Version": CFG.notionVersion,
    "Content-Type": "application/json"
  };
  if (body !== undefined) req.body = JSON.stringify(body);
  let result;
  try { result = await req.loadJSON(); }
  catch (_) { throw new Error("Notion 请求失败：" + method + " " + url); }
  const code = req.response?.statusCode || 0;
  if (code < 200 || code >= 300)
    throw new Error("Notion HTTP " + code + " " + (result?.code || "") + "：" + (result?.message || url));
  return result;
}
async function schemaCheck() {
  const source = await request("/data_sources/" + CFG.dataSourceId);
  const props = source.properties || {};
  for (const [name,type] of [
    [CFG.titleProperty,"title"], [CFG.statusProperty,"status"],
    [CFG.dateProperty,"date"], [CFG.descriptionProperty,"rich_text"],
    [CFG.summaryProperty,"rich_text"]
  ]) if (props[name]?.type !== type) throw new Error("Notion 字段不匹配：" + name + " / " + type);
  const statuses = (props[CFG.statusProperty].status.options || []).map(x => x.name);
  for (const s of [CFG.completedStatus, CFG.defaultNewNotionStatus])
    if (!statuses.includes(s)) throw new Error("缺少状态选项：" + s);
}
async function allPages() {
  const pages = [], seen = new Set();
  let cursor = null;
  do {
    const body = {page_size: CFG.pageSize};
    if (cursor) body.start_cursor = cursor;
    const data = await request("/data_sources/" + CFG.dataSourceId + "/query", "POST", body);
    if (!Array.isArray(data.results)) throw new Error("Notion 分页读取无效。");
    pages.push(...data.results);
    cursor = data.has_more ? data.next_cursor : null;
    if (data.has_more && (!cursor || seen.has(cursor))) throw new Error("Notion 分页不完整。");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return pages;
}
async function targetList() {
  const calendars = await Calendar.forReminders();
  const matches = calendars.filter(c => c.title === CFG.remindersListName);
  if (matches.length !== 1 || !matches[0].allowsContentModifications)
    throw new Error("目标列表不存在、重复或不可写：" + CFG.remindersListName);
  return matches[0];
}
async function allReminders(cal) {
  const [a,b] = await Promise.all([Reminder.allIncomplete([cal]), Reminder.allCompleted([cal])]);
  const map = new Map();
  for (const r of [...a,...b]) {
    if (!r.identifier) throw new Error("Apple 返回空 ID。");
    map.set(r.identifier,r);
  }
  return [...map.values()];
}
async function save(r) {
  guard();
  if (!CFG.dryRun) await r.save();
}
async function patch(p, properties) {
  if (CFG.dryRun) return null;
  return await request("/pages/" + p.id, "PATCH", {properties});
}
async function addSummary(p, id) {
  if (!markerId(summary(p), A)) {
    const updated = await patch(p, {[CFG.summaryProperty]: summaryWithLink(p,id)});
    if (!CFG.dryRun && markerId(summary(updated), A) !== id)
      throw new Error("Notion Summary 关联验证失败。");
    stats.repairedLinks++;
  }
}

function put(map, key, value, label) {
  if (!key) return;
  if (map.has(key)) throw new Error("关联冲突：" + label + " " + key);
  map.set(key,value);
}
function indexes(pages, reminders) {
  const ps = new Map(), rs = new Map(), byA = new Map(), byP = new Map();
  for (const p of pages) {
    if (!/^[0-9a-f]{32}$/.test(norm(p.id))) throw new Error("Notion 页面 ID 无效。");
    put(ps,norm(p.id),p,"Notion 页面");
    put(byA,markerId(summary(p),A),p,"Notion 指向同一 Apple");
  }
  for (const r of reminders) {
    put(rs,r.identifier,r,"Apple ID");
    put(byP,markerId(r.notes,P),r,"Apple 指向同一 Notion");
    const self = markerId(r.notes,A);
    if (self && self !== r.identifier) throw new Error("Apple 自身 ID 标记冲突：" + r.title);
  }
  // 双方只允许一对一映射；发生冲突时先停，不改任务。
  for (const p of pages) {
    const aid = markerId(summary(p),A);
    const r = byP.get(norm(p.id));
    if (aid && r && aid !== r.identifier) throw new Error("页面双向 ID 冲突：" + title(p));
    const mapped = rs.get(aid);
    const pid = mapped && markerId(mapped.notes,P);
    if (pid && pid !== norm(p.id)) throw new Error("Apple 指向另一页面：" + title(p));
  }
  for (const r of reminders) {
    const pid = markerId(r.notes,P), p = byA.get(r.identifier);
    if (pid && p && pid !== norm(p.id)) throw new Error("双向关联不一致：" + r.title);
  }
  return {ps,rs,byA,byP};
}

async function createApple(p, cal) {
  const name = title(p);
  if (!name) { stats.skipped++; log("跳过无标题 Notion：" + p.id); return; }
  log("Notion → Apple 创建：" + name);
  if (CFG.dryRun) { stats.createdApple++; stats.linked++; return; }
  const r = new Reminder();
  r.calendar = cal; r.title = name; r.isCompleted = false;
  r.notes = notes(desc(p),p.id,null);
  setDue(r,date(p));
  journal("apple",norm(p.id));
  await save(r);
  const matches = (await allReminders(cal)).filter(x => markerId(x.notes,P) === norm(p.id));
  if (matches.length !== 1 || matches[0].identifier !== r.identifier)
    throw new Error("Apple 创建回读验证失败；保留恢复记录。");
  const saved = matches[0];
  saved.notes = notes(desc(p),p.id,saved.identifier);
  await save(saved);
  const linked = (await allReminders(cal)).find(x => x.identifier === saved.identifier);
  if (!linked || markerId(linked.notes,A) !== saved.identifier || markerId(linked.notes,P) !== norm(p.id))
    throw new Error("Apple 双标记回读验证失败。");
  await addSummary(p,saved.identifier);
  clearJournal();
  stats.createdApple++; stats.linked++;
}

async function createNotion(r, cal) {
  log("Apple → Notion 创建：" + r.title);
  if (CFG.dryRun) { stats.createdNotion++; stats.linked++; return; }
  const body = {
    parent: {type:"data_source_id",data_source_id:CFG.dataSourceId},
    properties: {
      [CFG.titleProperty]: {title:textItems(r.title || "未命名任务")},
      [CFG.statusProperty]: {status:{name:CFG.defaultNewNotionStatus}},
      [CFG.descriptionProperty]: {rich_text:textItems(clean(r.notes))},
      [CFG.dateProperty]: {date:toNotion(r)},
      [CFG.summaryProperty]: {rich_text:textItems(marker(A,r.identifier))}
    }
  };
  journal("notion",r.identifier);
  const created = await request("/pages","POST",body);
  const p = await request("/pages/" + created.id);
  if (markerId(summary(p),A) !== r.identifier)
    throw new Error("Notion 创建回读验证失败；保留恢复记录。");
  r.notes = notes(desc(p),p.id,r.identifier);
  await save(r);
  const saved = (await allReminders(cal)).find(x => x.identifier === r.identifier);
  if (!saved || markerId(saved.notes,P) !== norm(p.id))
    throw new Error("Apple 关联回读验证失败；保留恢复记录。");
  clearJournal();
  stats.createdNotion++; stats.linked++;
}

async function reconcile(p, r) {
  stats.linked++;
  let changed = false, completed = false;
  const nd = done(p), ad = r.isCompleted;
  if (nd || ad) {
    // 任一侧完成，另一侧完成；从不自动重新打开。
    if (!nd) {
      await patch(p,{[CFG.statusProperty]:{status:{name:CFG.completedStatus}}});
      completed = true;
    }
    if (!ad) {
      r.isCompleted = true;
      changed = true; completed = true;
    }
  } else if (!CFG.completionOnly) {
    if (title(p) && r.title !== title(p)) { r.title = title(p); changed = true; }
    if (dateKey(toNotion(r)) !== dateKey(date(p))) { setDue(r,date(p)); changed = true; }
  }
  if (!CFG.completionOnly) {
    const expected = notes(nd || ad ? clean(r.notes) : desc(p),p.id,r.identifier);
    if ((r.notes || "") !== expected) {
      r.notes = expected; changed = true;
    }
  }
  if (changed) { await save(r); stats.updatedApple++; }
  if (!CFG.completionOnly) await addSummary(p,r.identifier);
  if (completed) { stats.completedSynced++; log("完成状态同步：" + title(p)); }
}

async function sync() {
  phase = "读取 Keychain";
  if (!Keychain.contains(CFG.tokenKey)) throw new Error("找不到 Notion Token 或锁屏无法访问。");
  token = Keychain.get(CFG.tokenKey);
  if (!token) throw new Error("Notion Token 为空。");
  phase = "检查数据库及列表";
  await schemaCheck();
  const cal = await targetList();
  phase = "读取任务";
  const pages = await allPages(), reminders = await allReminders(cal);
  stats.notionPages = pages.length; stats.appleReminders = reminders.length;
  log("读取 Notion " + pages.length + " / Apple " + reminders.length);
  phase = "检查 ID 关联";
  const ix = indexes(pages,reminders);
  const pending = readJSON(pendingPath);
  if (pending) {
    // 创建请求可能已经执行。以持久 ID 回读，禁止盲目重试。
    const recoverable = pending.kind === "apple"
      ? ix.ps.has(pending.id) && ix.byP.has(pending.id)
      : pending.kind === "notion" && ix.rs.has(pending.id) && ix.byA.has(pending.id);
    if (!recoverable) throw new Error("上次创建未确认：" + pending.kind + " / " + pending.id + "。请检查日志，勿重复创建。");
    if (CFG.completionOnly) throw new Error("恢复未完成关联需要完整同步模式。");
    log("恢复上次中断的创建记录。");
  }

  // 先同步已存在关联、修复双向 ID，再执行新建。
  const used = new Set(), newPages = [], newReminders = [];
  for (const p of pages) {
    const aid = markerId(summary(p),A);
    const r = ix.byP.get(norm(p.id)) || ix.rs.get(aid);
    if (r) {
      if (used.has(r.identifier)) throw new Error("Apple 重复关联。");
      used.add(r.identifier);
      phase = "同步已关联任务";
      await reconcile(p,r);
    } else if (done(p)) {
      stats.historicalCompletedNotion++;
    } else if (aid) {
      stats.missingLinks++; stats.skipped++;
      log("跳过已有标记但 Apple 未找到：" + p.id);
    } else if (!CFG.completionOnly) newPages.push(p);
    else stats.skipped++;
  }
  for (const r of reminders) {
    if (used.has(r.identifier)) continue;
    if (markerId(r.notes,P) || ix.byA.has(r.identifier) || markerId(r.notes,A)) {
      stats.missingLinks++; stats.skipped++;
      log("跳过已有标记但 Notion 未找到：" + r.identifier);
    } else if (r.isCompleted) {
      stats.historicalCompletedApple++; stats.skipped++;
    } else if (!CFG.completionOnly) newReminders.push(r);
    else stats.skipped++;
  }
  if (pending && !CFG.dryRun) clearJournal();
  for (const p of newPages) { phase = "新建 Apple"; await createApple(p,cal); }
  for (const r of newReminders) { phase = "新建 Notion"; await createNotion(r,cal); }
  return stats;
}

async function run() {
  let locked = false;
  try {
    if (!fm.fileExists(dir)) fm.createDirectory(dir,true);
    if (CFG.logOnly || args.shortcutParameter === "日志") {
      const files = fm.listContents(dir).filter(x => /^run-.*\.log$/.test(x)).sort();
      const output = files.length ? fm.readString(path(files[files.length-1])) : "尚无同步日志。";
      console.log(output);
      return output;
    }
    log("START V5.1 " + (CFG.dryRun ? "DRY RUN" : "LIVE"));
    locked = await acquireLock();
    if (!locked) {
      log("SKIP：已有同步正在运行。");
      return JSON.stringify({ok:true, skipped:true, reason:"已在运行"});
    }
    const result = await sync();
    log("SUCCESS " + JSON.stringify(result));
    return JSON.stringify({ok:true,...result});
  } catch (e) {
    const msg = safeError(e);
    try { log("ERROR [" + phase + "] " + msg + " " + JSON.stringify(stats)); }
    catch (_) { console.log("ERROR [" + phase + "] " + msg); }
    try { await notifyError(msg); }
    catch (_) { try { log("错误通知发送失败。"); } catch (_) {} }
    return JSON.stringify({ok:false,phase,error:msg,...stats});
  } finally {
    if (locked) {
      try { releaseLock(); }
      catch (_) { console.log("同步锁释放失败，将自动过期。"); }
    }
  }
}
const output = await run();
Script.setShortcutOutput(output);
Script.complete();
