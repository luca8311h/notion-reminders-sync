// Notion Reminders Sync V5.2 — iPhone / Scriptable
// 双向新建、完成/恢复、内容差异同步、安全删除预览、全程无弹窗
const CFG = {
  tokenKey: "ReminderSyncLuca_NotionToken",
  notionVersion: "2025-09-03",
  dataSourceId: "YOUR_NOTION_DATA_SOURCE_ID",
  remindersListName: "notion同步",
  titleProperty: "名称", statusProperty: "状态",
  dateProperty: "日期", descriptionProperty: "描述",
  summaryProperty: "Summary",
  completedStatus: "已完成", defaultNewNotionStatus: "待办",
  dryRun: true, completionOnly: false, pageSize: 100,
  // 首次运行预演；确认后改为 false。
  // preview: 只记录候选；confirmed: 双次独立确认后限量删除。
  notionDeleteMode: "preview",
  maxDeletesPerRun: 3,
  deletionConfirmMinutes: 2,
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
const statePath = path("state-v52.json");
let state = null;
const runId = Date.now() + "-" + Math.random().toString(36).slice(2);
const logPath = path("run-" + runId + ".log");
let logText = "", token = "", lastRequest = 0, phase = "初始化";
const stats = {
  version: "5.2", mode: CFG.dryRun ? "DRY RUN" : "LIVE",
  notionPages: 0, appleReminders: 0, linked: 0,
  createdApple: 0, createdNotion: 0, updatedApple: 0,
  completedSynced: 0, reopenedSynced: 0, updatedNotion: 0, repairedLinks: 0, skipped: 0,
  conflicts: 0, deletionCandidates: 0, deletionBlocked: 0,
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
function writeState() {
  if (CFG.dryRun) return;
  guard();
  const temp = path("state-" + runId + ".tmp");
  fm.writeString(temp, JSON.stringify(state));
  fm.move(temp, statePath);
}
function loadState(cal) {
  const scope = norm(CFG.dataSourceId) + "|" + (cal.identifier || cal.title);
  const saved = readJSON(statePath);
  if (saved && (saved.schema !== 1 || saved.scope !== scope ||
      !saved.pairs || Array.isArray(saved.pairs) || typeof saved.pairs !== "object")) {
    throw new Error("状态文件不匹配或损坏；停止同步，请检查原有记录。");
  }
  state = saved || {schema: 1, scope, pairs: {}};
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
  if (code < 200 || code >= 300) {
    const error = new Error("Notion HTTP " + code + " " + (result?.code || "") + "：" + (result?.message || url));
    error.httpStatus = code;
    throw error;
  }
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
    pages.push(...data.results.filter(p => p.archived !== true && p.in_trash !== true));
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
    return updated || p;
  }
  return p;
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
  const linkedPage = await addSummary(p,saved.identifier);
  rememberPair(linkedPage,linked);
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
  let created;
  try { created = await request("/pages","POST",body); }
  catch (e) {
    // A definitive rejection can be retried on a future run. An ambiguous
    // timeout/5xx retains the journal until identity can be read back.
    if ([400,401,403,404,429].includes(e.httpStatus)) clearJournal();
    throw e;
  }
  const p = await request("/pages/" + created.id);
  if (markerId(summary(p),A) !== r.identifier)
    throw new Error("Notion 创建回读验证失败；保留恢复记录。");
  r.notes = notes(desc(p),p.id,r.identifier);
  await save(r);
  const saved = (await allReminders(cal)).find(x => x.identifier === r.identifier);
  if (!saved || markerId(saved.notes,P) !== norm(p.id) || markerId(saved.notes,A) !== r.identifier)
    throw new Error("Apple 关联回读验证失败；保留恢复记录。");
  rememberPair(p,saved);
  clearJournal();
  stats.createdNotion++; stats.linked++;
}

// Compare each field against the last successfully observed pair. Never select a
// winner just because an entire task has a newer timestamp.
const status = p => prop(p, CFG.statusProperty)?.status?.name || "";
const archived = p => p?.archived === true || p?.in_trash === true;
const notionView = p => ({
  done: done(p), title: title(p), date: dateKey(date(p)),
  description: clean(desc(p))
});
const appleView = r => ({
  done: Boolean(r.isCompleted), title: String(r.title || ""),
  date: dateKey(toNotion(r)), description: clean(r.notes)
});
function snapshot(p,r) {
  return {appleId:r.identifier, n:notionView(p), a:appleView(r),
    syncedAt:new Date().toISOString(), deletion:null};
}
function rememberPair(p,r,previous = null,blocked = []) {
  if (CFG.dryRun) return;
  const next = snapshot(p,r);
  // Preserve the previous baseline for unresolved fields, so a genuine
  // concurrent edit does not become an apparently unchanged discrepancy.
  for (const k of blocked) {
    if (previous?.n && previous?.a) {
      next.n[k] = previous.n[k];
      next.a[k] = previous.a[k];
    }
  }
  state.pairs[norm(p.id)] = next;
  writeState();
}
function resolution(n,a,prevN,prevA,initial) {
  if (n === a) return "same";
  if (initial) return "notion";
  const nc = n !== prevN, ac = a !== prevA;
  if (nc && !ac) return "notion";
  if (ac && !nc) return "apple";
  return "conflict";
}
function containsFormatting(items) {
  return (items || []).some(x => {
    if (x.type !== "text" || x.text?.link) return true;
    const a = x.annotations || {};
    return ["bold","italic","strikethrough","underline","code"].some(k=>a[k]) ||
      Boolean(a.color && a.color !== "default");
  });
}
function previousPair(p,r) {
  const entry = state.pairs[norm(p.id)];
  if (!entry) return null;
  if (entry.appleId !== r.identifier || !entry.n || !entry.a ||
      typeof entry.n.done !== "boolean" || typeof entry.a.done !== "boolean" ||
      ["title","date","description"].some(k=>typeof entry.n[k]!=="string" || typeof entry.a[k]!=="string"))
    throw new Error("快照与当前任务关联不一致：" + p.id);
  return entry;
}
function conflict(p,k,reason,blocked) {
  blocked.push(k);
  stats.conflicts++;
  log("CONFLICT " + k + " " + p.id + "：" + reason);
}
async function reconcile(p, r, cal) {
  stats.linked++;
  const previous = previousPair(p,r);
  const nv = notionView(p), av = appleView(r), blocked = [];
  const properties = {};
  let changed = false;
  let completed = false, reopened = false;

  if (!status(p)) throw new Error("关联任务缺少有效 Status：" + p.id);
  // 迁移时尚无历史状态，延续 V5.1 的规则：完成优先。
  // 之后比较上一次状态：任意一端主动恢复则同步恢复。
  if (nv.done !== av.done) {
    let direction;
    if (!previous) direction = nv.done ? "notion" : "apple";
    else direction = resolution(nv.done,av.done,previous.n.done,previous.a.done,false);
    if (direction === "conflict") {
      conflict(p,"done","双方状态与快照冲突",blocked);
    } else if (direction === "notion") {
      r.isCompleted = nv.done;
      changed = true;
      completed = nv.done;
      reopened = !nv.done;
    } else if (direction === "apple") {
      properties[CFG.statusProperty] = {status:{name:av.done
        ? CFG.completedStatus : CFG.defaultNewNotionStatus}};
      completed = av.done;
      reopened = !av.done;
    }
  }

  // 内容双向同步仅处理未完成/恢复任务。已完成历史不被批量改写。
  // 若完成状态冲突，内容也不改动，以保留两边数据。
  let desiredDescription = av.description;
  const finalDone = blocked.includes("done") || (nv.done === av.done
    ? nv.done : completed);
  if (!CFG.completionOnly && !finalDone) {
    for (const k of ["title","date","description"]) {
      const direction = resolution(nv[k], av[k], previous?.n[k], previous?.a[k], !previous);
      if (direction === "conflict") {
        conflict(p,k,"两端不同且无法确定单方修改；保留原值",blocked);
        continue;
      }
      if (direction === "notion") {
        if (k === "title") {
          if (!nv.title) { conflict(p,k,"Notion 标题为空",blocked); continue; }
          r.title = nv.title;
        } else if (k === "date") setDue(r,date(p));
        else desiredDescription = nv.description;
        changed = true;
      } else if (direction === "apple") {
        if (k === "title") {
          if (!av.title || containsFormatting(prop(p,CFG.titleProperty)?.title)) {
            conflict(p,k,"Apple 空标题或 Notion 标题含富文本",blocked); continue;
          }
          properties[CFG.titleProperty] = {title:textItems(av.title)};
        } else if (k === "date") {
          if (date(p)?.end) {
            conflict(p,k,"Notion 日期范围不能由单个 Apple 截止日期覆盖",blocked); continue;
          }
          properties[CFG.dateProperty] = {date:toNotion(r)};
        } else {
          if (containsFormatting(prop(p,CFG.descriptionProperty)?.rich_text)) {
            conflict(p,k,"Notion 描述含富文本；不以纯文本覆盖",blocked); continue;
          }
          properties[CFG.descriptionProperty] = {rich_text:textItems(av.description)};
        }
      }
    }
  } else {
    // 历史完成任务的内容差异不视作主动编辑。
    // 保留基线，恢复任务时再判断；第一次迁移保留当前各端值。
    blocked.push("title","date","description");
  }

  if (!CFG.completionOnly) {
    const expected = notes(desiredDescription,p.id,r.identifier);
    if ((r.notes || "") !== expected) {
      r.notes = expected;
      changed = true;
    }
    if (!markerId(summary(p),A)) {
      properties[CFG.summaryProperty] = summaryWithLink(p,r.identifier);
      stats.repairedLinks++;
    }
  }

  const hasNotionChanges = Object.keys(properties).length > 0;
  const expectedApple = appleView(r);
  let verifiedPage = p, verifiedReminder = r;
  if (hasNotionChanges) {
    const result = await patch(p,properties);
    if (!CFG.dryRun) {
      verifiedPage = result;
      if (!result || norm(result.id) !== norm(p.id) ||
          (properties[CFG.statusProperty] &&
           status(result) !== properties[CFG.statusProperty].status.name) ||
          (properties[CFG.titleProperty] && title(result)!==av.title) ||
          (properties[CFG.dateProperty] && dateKey(date(result))!==av.date) ||
          (properties[CFG.descriptionProperty] && clean(desc(result))!==av.description) ||
          (properties[CFG.summaryProperty] && markerId(summary(result),A)!==r.identifier))
        throw new Error("Notion 更新回读不一致：" + p.id);
    }
    stats.updatedNotion++;
  }
  if (changed) {
    await save(r);
    if (!CFG.dryRun) {
      verifiedReminder = (await allReminders(cal)).find(x=>x.identifier===r.identifier);
      if (!verifiedReminder) throw new Error("Apple 更新后找不到提醒：" + r.identifier);
      const actual = appleView(verifiedReminder);
      for (const k of Object.keys(expectedApple)) {
        if (actual[k] !== expectedApple[k]) throw new Error("Apple 更新回读不一致：" + k);
      }
      if (!CFG.completionOnly &&
          (markerId(verifiedReminder.notes,P)!==norm(p.id) ||
           markerId(verifiedReminder.notes,A)!==r.identifier))
        throw new Error("Apple 更新后关联标记验证失败。");
    }
    stats.updatedApple++;
  }
  if (completed) { stats.completedSynced++; log("完成状态同步：" + p.id); }
  if (reopened) { stats.reopenedSynced++; log("恢复未完成：" + p.id); }

  if (!CFG.completionOnly) rememberPair(verifiedPage,verifiedReminder,previous,blocked);
}

// Only a previously verified one-to-one association may be deleted. A missing
// page, 404, permission error, or a moved page is never evidence of deletion.
async function handleDeletedNotion(r, cal, pid) {
  const previous = state.pairs[pid];
  if (!previous || previous.appleId !== r.identifier ||
      markerId(r.notes,A) !== r.identifier) {
    stats.deletionBlocked++;
    log("DELETE_BLOCKED 未经快照验证的关联：" + pid);
    return;
  }
  let p;
  try { p = await request("/pages/" + pid); }
  catch (e) {
    stats.deletionBlocked++;
    if (previous.deletion) {
      previous.deletion = null;
      writeState();
    }
    log("DELETE_BLOCKED 无法独立确认 Notion 回收站状态：" + pid + " / " + safeError(e));
    return;
  }
  const valid = norm(p.id) === pid && archived(p) &&
    p.parent?.type === "data_source_id" &&
    norm(p.parent.data_source_id) === norm(CFG.dataSourceId) &&
    markerId(summary(p),A) === r.identifier;
  const av = appleView(r);
  const unchanged = previous.a && Object.keys(av).every(k=>av[k]===previous.a[k]);
  if (!valid || !unchanged) {
    previous.deletion = null;
    writeState();
    stats.deletionBlocked++;
    log("DELETE_BLOCKED 页面未明确进入回收站或 Apple 已修改：" + pid);
    return;
  }

  stats.deletionCandidates++;
  const now = Date.now();
  const first = previous.deletion;
  if (!first || !Number.isFinite(first.seenAt) || first.seenAt > now ||
      first.mode !== CFG.notionDeleteMode) {
    previous.deletion = {runId,seenAt:now,mode:CFG.notionDeleteMode};
    writeState();
    log("DELETE_CANDIDATE 首次确认：" + pid);
    return;
  }
  if (CFG.dryRun || CFG.notionDeleteMode !== "confirmed" ||
      first.runId === runId ||
      now - first.seenAt < CFG.deletionConfirmMinutes * 60000 ||
      stats.deleted >= CFG.maxDeletesPerRun) {
    log("DELETE_CANDIDATE 预览、等待确认间隔或限额：" + pid);
    return;
  }
  const fresh = (await allReminders(cal)).find(x=>x.identifier===r.identifier);
  if (!fresh || markerId(fresh.notes,P)!==pid ||
      markerId(fresh.notes,A)!==r.identifier ||
      !Object.keys(av).every(k=>appleView(fresh)[k]===av[k])) {
    stats.deletionBlocked++;
    log("DELETE_BLOCKED 删除前 Apple 不再匹配：" + pid);
    return;
  }
  guard();
  await fresh.remove();
  if ((await allReminders(cal)).some(x=>x.identifier===r.identifier))
    throw new Error("Apple 删除回读失败：" + pid);
  previous.deletedAt = new Date().toISOString();
  previous.deletion = null;
  writeState();
  stats.deleted++;
  log("DELETE_CONFIRMED " + pid);
}

async function sync() {
  phase = "检查配置";
  if (!/^[0-9a-f]{32}$/.test(norm(CFG.dataSourceId))) throw new Error("请填写你的 Notion data source ID。");
  if (!["preview","confirmed"].includes(CFG.notionDeleteMode) ||
      !Number.isInteger(CFG.maxDeletesPerRun) || CFG.maxDeletesPerRun < 1 ||
      !Number.isFinite(CFG.deletionConfirmMinutes) || CFG.deletionConfirmMinutes < 1)
    throw new Error("删除保护配置无效。");
  phase = "读取 Keychain";
  if (!Keychain.contains(CFG.tokenKey)) throw new Error("找不到 Notion Token 或锁屏无法访问。");
  token = Keychain.get(CFG.tokenKey);
  if (!token) throw new Error("Notion Token 为空。");
  phase = "检查数据库及列表";
  await schemaCheck();
  const cal = await targetList();
  loadState(cal);
  phase = "读取任务";
  const pages = await allPages(), reminders = await allReminders(cal);
  stats.notionPages = pages.length; stats.appleReminders = reminders.length;
  log("读取 Notion " + pages.length + " / Apple " + reminders.length);
  phase = "检查 ID 关联";
  const ix = indexes(pages,reminders);
  // Restore the missing-side mapping from local state without creating a new task.
  // A conflict in persisted identity stops all further mutations.
  const seenApple = new Set();
  for (const [pid,entry] of Object.entries(state.pairs)) {
    if (!/^[0-9a-f]{32}$/.test(pid) || typeof entry?.appleId !== "string" ||
        !entry.appleId || seenApple.has(entry.appleId))
      throw new Error("快照中的 ID 不合法或重复。");
    seenApple.add(entry.appleId);
    const p = ix.ps.get(pid), r = ix.rs.get(entry.appleId);
    if (p && (markerId(summary(p),A) && markerId(summary(p),A)!==entry.appleId ||
        ix.byP.has(pid) && ix.byP.get(pid).identifier!==entry.appleId))
      throw new Error("Notion 与持久快照关联冲突：" + pid);
    if (r && (markerId(r.notes,P) && markerId(r.notes,P)!==pid ||
        ix.byA.has(entry.appleId) && norm(ix.byA.get(entry.appleId).id)!==pid))
      throw new Error("Apple 与持久快照关联冲突：" + pid);
    if (entry.deletedAt && r) {
      // An Apple reminder was manually restored. Do not delete again automatically.
      throw new Error("已删除提醒重新出现，请人工核对关联：" + pid);
    }
    if (p && r) {
      ix.byP.set(pid,r); ix.byA.set(entry.appleId,p);
      previousPair(p,r);
    }
  }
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
      await reconcile(p,r,cal);
    } else if (done(p)) {
      stats.historicalCompletedNotion++;
    } else if (aid || state.pairs[norm(p.id)]) {
      stats.missingLinks++; stats.skipped++;
      log("跳过已有标记或快照但 Apple 未找到：" + p.id);
      // Apple 消失可能是暂时缺失、移动列表或权限变化；不删除 Notion。
    } else if (!CFG.completionOnly) newPages.push(p);
    else stats.skipped++;
  }
  const stateByApple = new Map(Object.entries(state.pairs).map(([pid,e])=>[e.appleId,pid]));
  for (const r of reminders) {
    if (used.has(r.identifier)) continue;
    const pid = markerId(r.notes,P);
    if (pid || ix.byA.has(r.identifier) || markerId(r.notes,A) || stateByApple.has(r.identifier)) {
      stats.missingLinks++; stats.skipped++;
      log("跳过已有标记但 Notion 未找到：" + r.identifier);
      if (pid && !ix.ps.has(pid) && !CFG.completionOnly) {
        phase = "检查 Notion 回收站";
        await handleDeletedNotion(r,cal,pid);
      }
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
    if (args.shortcutParameter === "预演") CFG.dryRun = true;
    stats.mode = CFG.dryRun ? "DRY RUN" : "LIVE";
    log("START V5.2 " + stats.mode);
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
