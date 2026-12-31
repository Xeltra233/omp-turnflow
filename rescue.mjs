import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MARK = "turnflow:rescue";
const HINT = "请用 /turnflow rescue 处理附件或轻量交接。";
const LARGE = 8192;
const isImage = b => b.type === "image";
const blocks = m => typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
const user = m => m.role === "user" && m.attribution !== "agent";
const completed = m => m.role === "assistant" && m.stopReason === "stop";
const key = m => `${m.role}:${m.timestamp}:${m.toolCallId ?? ""}`;
const size = b => b.type === "text" ? Buffer.byteLength(b.text) : isImage(b) ? b.data?.length ?? 0 : 0;
const format = bytes => bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / 1048576).toFixed(1)} MiB`;

function rejected(m) {
  if (m?.role !== "assistant" || m.stopReason !== "error") return false;
  const text = typeof m.errorMessage === "string" && m.errorMessage.trim();
  if (!text || /context_length_exceeded|maximum context length|session_turn_limit_exceeded|context window|too many tokens/i.test(text)) return false;
  if (/^(?:(?:Request failed:|HTTP(?:\/\d(?:\.\d)?)?)\s*)?413\b|^[^\r\n]+ API error \(413\):/i.test(text)) return true;
  const code = /^(?:request_too_large|payload_too_large|image_too_large|too_many_images|request_entity_too_large)$/i;
  const match = /^(?:(?:400|422):\s*|[^\r\n]+ API error \((?:400|422)\):\s*)?(\{[\s\S]*\})$/.exec(text);
  if (match) {
    try {
      const body = JSON.parse(match[1]);
      const error = body.error ?? body;
      return code.test(error.code) || code.test(error.type) || code.test(error.param);
    } catch { return false; }
  }
  return code.test(/^Error Code (\w+):/.exec(text)?.[1]) ||
    /^(?:(?:Request failed:\s*)?(?:400|422)[: ]+)?(?:request (?:entity |body )?too large|payload too large|too many images|image too large)\b/i.test(text);
}

// Only persist selectors. Originals stay in their existing branch. A batch or
// resized image is an in-memory exception for one response, never a new upload.
function project(messages, rules, once) {
  if (!rules.size) return messages;
  let output;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "user" && m.role !== "toolResult") continue;
    const id = key(m);
    const rule = rules.get(id);
    if (!rule) continue;
    const content = [];
    let image = 0, hidden = 0;
    for (const b of blocks(m)) {
      if (rule.media && isImage(b)) {
        const selected = once?.id === id && once.images.get(++image);
        if (selected) content.push(selected);
        else hidden++;
      } else if (rule.file && b.type === "text") {
        if (!content.some(c => c.type === "text")) content.push({ type: "text", text: `[turnflow] 用户长文本见本地文件 ${rule.file}，请分段读取；不可读时请询问。` });
      } else if (rule.tool && b.type === "text") {
        if (!content.some(c => c.type === "text")) content.push({ type: "text", text: `[turnflow] 已省略过大的工具输出：${m.toolName} (${m.isError ? "error" : "ok"})` });
      } else content.push(b);
    }
    if (hidden) content.push({ type: "text", text: `[turnflow] ${hidden} 张图片未发送` });
    output ??= messages.slice();
    output[i] = { ...m, content };
    if (m.role === "toolResult") {
      delete output[i].details;
      delete output[i].structuredContent;
    }
  }
  return output ?? messages;
}

function inspect(messages) {
  let count = 0, images = 0, tools = 0, other = 0, latest, longest, longestBytes = 0;
  const history = [], all = [];
  const ids = new Set();
  let ambiguous = false;
  const end = Math.min(messages.findLastIndex(completed), messages.findLastIndex(user));
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const tool = m.role === "toolResult";
    let media = false, bytes = 0;
    for (const b of blocks(m)) {
      if (isImage(b)) { media = true; images += size(b); count++; }
      else bytes += size(b);
    }
    if (tool) tools += bytes;
    else other += bytes;
    if ((!tool && !user(m)) || !Number.isFinite(m.timestamp)) continue;
    if (ids.has(key(m))) ambiguous = true;
    ids.add(key(m));
    if (user(m) && bytes > Math.max(LARGE, longestBytes)) { longest = m; longestBytes = bytes; }
    if (user(m) && media) latest = m;
    if (!media && !(tool && bytes > LARGE)) continue;
    const rule = { id: key(m), media, tool: tool && bytes > LARGE };
    all.push(rule);
    if (i < end) history.push(rule);
  }
  const label = `原文约 ${format(images + tools + other)} · 图片 ${count} 张 ${format(images)} · 工具 ${format(tools)} · 文字 ${format(other)}`;
  return { history, all, latest, longest, label, ambiguous };
}

// Limit the serialized excerpt itself, not merely the number of turns. Do not
// copy provider metadata, tool bodies, error text, binary blocks or reasoning.
export function brief(messages) {
  const notes = [];
  for (const m of messages) {
    if (m.role === "toolResult") {
      notes.push(["tool", `${m.toolName}:${m.isError ? "error" : "ok"}`.slice(0, 80)]);
      continue;
    }
    const summary = m.role === "compactionSummary" || m.role === "branchSummary";
    if (!summary && !user(m) && m.role !== "developer" && !completed(m)) continue;
    const parts = summary ? [{ type: "text", text: m.summary }] : blocks(m);
    let text = "";
    for (const b of parts) {
      if (isImage(b)) text += "[图片未携带]";
      else if (b.type === "text" && b.text) text += b.text.length > 1200 ? `${b.text.slice(0, 800)}…[摘录]…${b.text.slice(-380)}` : b.text;
      if (text.length >= 1200) break;
    }
    if (text) notes.push([m.role, text.slice(0, 1200)]);
  }
  const first = notes.findIndex(([role]) => role === "user");
  if (first < 0 && !notes.some(([role]) => role.endsWith("Summary"))) return;
  const keep = new Set();
  let left = 24 * 1024;
  function add(index) {
    if (index < 0 || keep.has(index)) return;
    const cost = Buffer.byteLength(JSON.stringify(notes[index])) + 1;
    if (cost < left) { keep.add(index); left -= cost; }
  }
  add(notes.findLastIndex(([role]) => role === "user"));
  add(first);
  add(notes.findLastIndex(([role]) => role.endsWith("Summary")));
  for (let i = notes.length - 1; i >= 0 && keep.size < 48; i--) add(i);
  return [...keep].sort((a, b) => a - b).map(i => notes[i]);
}

function busy(ctx) {
  const jobs = ctx.getAsyncJobSnapshot?.();
  return !ctx.isIdle() || ctx.hasPendingMessages?.() || ctx.ui.getEditorText?.()?.trim() ||
    ctx.getPendingToolApprovals?.()?.length || ctx.getPendingPlanReview?.() || jobs?.running?.length ||
    jobs?.delivery?.queued || jobs?.delivery?.delivering || jobs?.delivery?.pendingJobIds?.length;
}

function menu(info, active) {
  const options = new Map();
  if (info.history.length) options.set("精简已完成的历史并继续", "history");
  if (info.latest) {
    const count = blocks(info.latest).filter(isImage).length;
    options.set(`逐张发送最近一组图片（${count} 张）`, "batch");
    options.set(`压缩最近一组图片后发送（${count} 张）`, "compress");
  }
  if (info.all.length) options.set("隔离所有图片和过大工具输出并继续", "isolate");
  if (info.longest) options.set("将最长用户输入写入本机临时文件，发送路径", "file");
  options.set("新会话仅带文字摘录继续", "new");
  if (active) options.set("恢复原文（不发送）", "restore");
  options.set("取消", "cancel");
  return options;
}

export function createRescue(pi, { resize, fresh, blocked, send, deferred = false }) {
  const rules = new Map();
  let session, pending, once, retrying, running, timer, seen;
  function cancel() {
    if (timer) timer.ctx.clearTimer(timer.id);
    timer = pending = undefined;
  }
  function reset() {
    cancel();
    rules.clear();
    session = once = retrying = seen = undefined;
  }
  function restore(sm) {
    const id = sm.getSessionId();
    if (id === session) return;
    reset();
    session = id;
    for (const e of sm.getBranch?.() ?? []) {
      if (e.type === "reset_boundary") rules.clear();
      if (e.type !== "custom" || e.customType !== MARK || !Array.isArray(e.data)) continue;
      if (!e.data.length) rules.clear();
      for (const r of e.data) rules.set(r.id, r);
    }
  }
  function context(messages, sm) {
    if (!sm?.getSessionId) return messages;
    restore(sm);
    return project(messages, rules, once);
  }
  function message(m, ctx) {
    if (!m || ctx.agent?.kind === "sub" || (!user(m) && m.role !== "assistant")) return;
    if (!ctx.sessionManager?.getSessionId) return;
    restore(ctx.sessionManager);
    if (pending && m.timestamp === pending.timestamp && rejected(m)) return;
    cancel();
    once = undefined;
    if (user(m) || completed(m)) retrying = false;
    if (!rejected(m) || (deferred && !["tui", "rpc"].includes(ctx.mode))) return;
    if (retrying) return ctx.ui.notify(`减载后仍超限，已停止自动重试。${HINT}`, "warning");
    if (seen === m.timestamp) return;
    seen = m.timestamp;
    pending = { session, provider: ctx.model?.provider, timestamp: m.timestamp };
  }
  function settle(event, ctx) {
    if (!pending || timer) return;
    if (event.aborted) return cancel();
    const ticket = pending;
    const run = () => {
      timer = undefined;
      if (ticket !== pending) return;
      pending = undefined;
      if (ticket.session !== ctx.sessionManager.getSessionId() || ticket.provider !== ctx.model?.provider) return;
      return command("history", ctx, ticket);
    };
    if (deferred) timer = { ctx, id: ctx.setTimeout(run, 100) };
    else return run();
  }
  async function command(action, ctx, auto) {
    const { ui, sessionManager: sm } = ctx;
    const warn = text => ui.notify(text, "warning");
    if (!auto) cancel();
    if (!sm?.getSessionId) return warn("请在命令面板选择「Turnflow · 轻量救援到新会话」。");
    if (running || blocked?.() || busy(ctx) || ctx.agent?.kind === "sub") return warn(`请先处理草稿、排队消息或正在进行的任务。${HINT}`);
    running = true;
    try {
      restore(sm);
      const id = session, leaf = sm.getLeafId?.(), provider = ctx.model?.provider;
      const current = () => session === id && sm.getSessionId() === id && sm.getLeafId?.() === leaf &&
        ctx.model?.provider === provider && !busy(ctx) && !blocked?.();
      const messages = (await (sm.buildSessionProjection?.() ?? sm.buildSessionContext?.()))?.messages;
      if (!messages) return warn("此宿主不提供当前分支，请使用命令面板的轻量交接。");
      if (auto) {
        const last = sm.getBranch().findLast(e => e.type === "message")?.message;
        if (!rejected(last) || last.timestamp !== auto.timestamp) return warn(HINT);
      }
      const info = inspect(messages);
      const status = `${info.label} · 已减载 ${rules.size} 条`;
      if (!action && (ctx.mode === "tui" || (!ctx.mode && ui.select))) {
        const choices = menu(info, rules.size);
        action = choices.get(await ui.select(`会话救援 · ${status}`, [...choices.keys()]));
        if (!action || action === "cancel") return;
        if (action === "batch") {
          const options = blocks(info.latest).filter(isImage).map((b, i) => `第 ${i + 1} 张 · ${format(size(b))}`);
          const selected = options.indexOf(await ui.select("本次只发送哪一张？", options));
          if (selected < 0) return;
          action = `batch ${selected + 1}`;
        }
      }
      if (!action || action === "status") return ui.notify(`${status}。/turnflow rescue history | isolate | batch N | compress | file | new | restore`, "info");
      if (!current()) return warn("当前会话已变化，未发送。");
      if (action === "new") {
        const notes = brief(project(messages, rules));
        if (!notes) return warn("当前分支没有可交接的用户输入或摘要。");
        return await fresh(ctx, notes);
      }
      if (typeof pi.appendEntry !== "function" || !sm.getBranch) return warn("宿主不支持持久隔离，请使用轻量交接。");
      if (action === "restore") {
        pi.appendEntry(MARK, []);
        rules.clear();
        once = undefined;
        return ui.notify("已恢复原文，未发送请求。", "info");
      }
      if (info.ambiguous) return warn("消息标识重复，无法安全隔离。请改用轻量交接。");
      let edits, preview, note = "";
      const batch = /^batch ([1-9]\d*)$/.exec(action);
      if (action === "history" || action === "isolate") {
        edits = action === "history" ? info.history : info.all;
        edits = edits.filter(r => (r.media && !rules.get(r.id)?.media) || (r.tool && !rules.get(r.id)?.tool));
        if (!edits.length) return warn(`没有可继续精简的内容。${info.label}。${HINT}`);
      } else if (batch || action === "compress") {
        if (!info.latest) return warn("当前分支没有可用的用户图片。");
        const images = blocks(info.latest).filter(isImage);
        preview = { id: key(info.latest), images: new Map() };
        if (batch) {
          const n = Number(batch[1]);
          if (!images[n - 1]) return warn(`请选择 1 至 ${images.length} 之间的图片序号。`);
          preview.images.set(n, images[n - 1]);
          note = `本次仅发送最近一组的第 ${n}/${images.length} 张。请先记录这张图的信息，不要假设看过其他图片。`;
        } else {
          let saved = 0;
          for (const [i, b] of images.entries()) {
            const scaled = await resize(Buffer.from(b.data, "base64"), b.mimeType);
            if (!scaled?.data) return warn("无法安全压缩这组图片，请改用逐张发送。");
            if (scaled.data.length < b.data.length) {
              preview.images.set(i + 1, { type: "image", data: scaled.data, mimeType: scaled.mimeType });
              saved += b.data.length - scaled.data.length;
            } else preview.images.set(i + 1, b);
          }
          if (!saved) return warn("图片未能缩小，请改用逐张发送。");
          note = `最近一组为压缩预览，减少约 ${format(saved)}。`;
        }
        edits = info.all;
      } else if (action === "file" && info.longest) {
        if (rules.get(key(info.longest))?.file) return warn("该长文本已转为文件引用，未重复写入。");
        const path = join(mkdtempSync(join(tmpdir(), "turnflow-")), "input.txt");
        const text = blocks(info.longest).filter(b => b.type === "text").map(b => b.text).join("\n");
        writeFileSync(path, text, { flag: "wx", mode: 0o600 });
        ui.notify(`已保存文本，使用完可删除：${path}`, "info");
        edits = [{ id: key(info.longest), file: path }];
      } else return warn("无可用内容或参数不正确。请用 /turnflow rescue 查看选项。");
      if (!current()) return warn("当前会话已变化，未发送。");
      const changes = edits.map(r => ({ ...rules.get(r.id), ...r }));
      pi.appendEntry(MARK, changes);
      for (const r of changes) rules.set(r.id, r);
      once = preview;
      retrying = true;
      ui.notify(`已减载 ${changes.length} 条，原文保留。${note}仅继续一次。`, "info");
      await send(`[turnflow] ${note}部分材料已隔离。请核对进度，缺少必要材料时先询问，不重复已完成的操作。`);
    } catch {
      once = undefined;
      warn("救援未确认，请检查当前会话及 /turnflow rescue status，勿重复提交。");
    } finally { running = false; }
  }
  return { command, context, reset, message, settle, cancel };
}
