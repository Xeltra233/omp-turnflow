import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRescue } from "./rescue.mjs";

// Match the error parameter, never prose that merely mentions the limit.
const TURN_LIMIT_PARAM = /(?:^|[\s(])param=session_turn_limit_exceeded(?=$|[\s)])|"param"\s*:\s*"session_turn_limit_exceeded"/;

// A generic code isn't enough. Match the session quota and the suggested remedy,
// not the model, numeric limit, exact wording or trailing provider notes.
function isCallLimit(message) {
  if (message?.role !== "assistant" || message.stopReason !== "error" || typeof message.errorMessage !== "string") return false;
  let text = message.errorMessage.trim().replace(/^[✘✖×\s]+/u, "");
  if (TURN_LIMIT_PARAM.test(text)) return false;
  const http = /^(?:(?:Request failed:|HTTP)\s*|[^\r\n]+? API error \()?(\d{3})\b\)?[:：]?\s*/i.exec(text);
  if (http) {
    if (http[1] !== "400") return false;
    text = text.slice(http[0].length);
  }
  if (/^(?:log|日志|引用|example|示例)\s*[:：]|[:：]\s*(?:Request failed:|400\b)/i.test(text)) return false;
  if (text.startsWith("{")) {
    let body;
    try { body = JSON.parse(text); } catch { return false; }
    const error = body.error ?? body;
    if (typeof error.message !== "string" || (error.type && error.type !== "invalid_request_error") ||
        (error.param && error.param !== "invalid_request_error")) return false;
    text = error.message;
  }
  const code = /\bError\s+Code\s+([\w-]+)/i.exec(text);
  if (code && code[1].toLowerCase() !== "invalid_request_error") return false;
  const notice = text.split(/\s+raw-http-request=/i, 1)[0].replace(/\s+/g, "");
  if (/请求(?:体|大小|长度)|每(?:秒|分钟|小时)|上下文长度|(?:未|没有)(?:达到?|超出)|(?:无需|不必|不要|禁止)(?:新开|另开|新建|开启|创建)/.test(notice)) return false;
  return /(?:会话|对话)[^。；]{0,24}(?:调用|请求)[^。；]{0,32}(?:上限|限额|耗尽|用尽|用完|超限)/.test(notice) &&
    /(?:(?:新开|另开|新建|重开)(?:一?个)?新?|(?:开|开启|开始|创建|打开|切换到|换到|换|使用)(?:一?个)?新)(?:会话|对话)/.test(notice);
}

// OMP persists background completions separately from ordinary message entries.
// Never copy shell output, raw errors or a mixed batch into a new request.
function taskReport(entry) {
  if (entry.type !== "custom_message" || entry.customType !== "async-result") return;
  const jobs = entry.details?.jobs;
  if (!Array.isArray(jobs)) return;
  const tasks = jobs.filter(job => job.type === "task");
  if (!tasks.length) return;
  const status = tasks.map(job => `${job.agentId ?? job.jobId}:${job.status}`).join(", ");
  if (tasks.length !== jobs.length || tasks.some(job => job.status !== "completed")) return status;
  const content = entry.content;
  const text = typeof content === "string" ? content : content?.find(b => b.type === "text")?.text;
  if (!text) return status;
  const excerpt = text.replace(/^<system-notice>\s*|\s*<\/system-notice>$/g, "");
  return `${status}\n${excerpt.length > 4000 ? excerpt.slice(0, 4000) + "…" : excerpt}`;
}

function handoff(branch) {
  const boundary = branch.findLastIndex(e => e.type === "reset_boundary" || e.type === "compaction");
  const compact = branch[boundary]?.type === "compaction" ? branch[boundary] : undefined;
  let start = boundary + 1;
  if (compact) {
    const kept = branch.findLastIndex(e => e.id === compact.firstKeptEntryId);
    if (kept >= 0 && kept < boundary && kept > branch.findLastIndex(e => e.type === "reset_boundary")) start = kept;
  }
  const messages = [], replies = [], tools = [], reports = [];
  for (let i = start; i < branch.length; i++) {
    const report = taskReport(branch[i]);
    if (report) reports.push(report);
    const { message: m, type } = branch[i];
    if (type !== "message") continue;
    if (m.role === "user" || m.role === "developer") messages.push(m);
    else if (isReply(m)) {
      for (const block of m.content) {
        if (block.type === "text" && block.text) replies.push(block.text.slice(0, 1000));
      }
    } else if (m.role === "toolResult") tools.push(`${m.toolName}:${m.isError ? "error" : "ok"}`);
  }
  const summary = compact?.summary;
  if (!summary && !messages.some(m => m.role === "user")) return;
  const progress = { summary, replies: replies.slice(-10), tools: tools.slice(-16) };
  if (reports.length) progress.tasks = reports.slice(-8);
  return { messages, progress };
}

async function startSession(ctx, rescue, notes, automatic) {
  if (!ctx.isIdle() || ctx.hasPendingMessages() || jobsPending(ctx)) {
    return void ctx.ui.notify("请等当前任务和排队消息结束后再续接。", "warning");
  }
  const branch = notes ? undefined : ctx.sessionManager.getBranch();
  if (automatic) {
    // Only the deferred automatic switch must still be justified by the latest failure.
    const last = branch.findLast(e => e.type === "reset_boundary" || (e.type === "message" &&
      !(e.message.role === "assistant" && e.message.stopReason === "aborted" && !e.message.content?.length)));
    if (!isCallLimit(last?.message)) return;
  }
  const transfer = notes ? { messages: [], progress: { excerpts: notes, attachments: "未携带，缺少必要材料时先询问" } }
    : handoff(branch);
  if (!transfer) return void ctx.ui.notify("当前分支没有可续接的用户输入或摘要。", "warning");
  transfer.messages = rescue.context(transfer.messages, ctx.sessionManager);
  const oldId = ctx.sessionManager.getSessionId();
  let targetId;
  const { cancelled } = await ctx.newSession({
    parentSession: ctx.sessionManager.getSessionFile(),
    async setup(sm) {
      for (const message of transfer.messages) sm.appendMessage(message);
      targetId = sm.getSessionId();
    },
  });
  if (cancelled) return void ctx.ui.notify("已取消续接。", "info");
  if (!targetId || targetId === oldId || ctx.sessionManager.getSessionId() !== targetId) {
    return void ctx.ui.notify("未确认切换到新会话，未发送续接请求。", "error");
  }
  return { ...transfer, targetId };
}

const CHECKPOINT = { max: 85, keep: 30 };
const LIGHT = { max: 85, keep: 12 };

function validWindow(max, keep) {
  return Number.isSafeInteger(max) && Number.isSafeInteger(keep) && keep > 0 && keep < max;
}

function parseWindow(value) {
  if (value === "on") return CHECKPOINT;
  if (value === "light") return LIGHT;
  const match = /^([1-9]\d*)\s+([1-9]\d*)$/.exec(value);
  if (!match) return;
  const max = Number(match[1]);
  const keep = Number(match[2]);
  if (validWindow(max, keep)) return { max, keep };
}

function readDefaults(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw error;
  }
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SyntaxError();
  const defaults = new Map(Object.entries(data));
  for (const [id, value] of defaults) {
    if (!id || !validWindow(value?.max, value?.keep)) throw new SyntaxError();
  }
  return defaults;
}

// The exclusive staging file also serializes read-modify-write across OMP processes.
function saveDefault(file, provider, window) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    let defaults;
    try {
      defaults = readDefaults(file);
      if (window) defaults.set(provider, window);
      else defaults.delete(provider);
      writeFileSync(fd, JSON.stringify(Object.fromEntries(defaults), null, 2) + "\n");
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    return defaults;
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function isReply(message) {
  return message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted";
}

function isAutoContinueMessage(message) {
  return message?.role === "developer" && message.attribution === "agent" && message.synthetic === true;
}

// Only replace complete exchanges. An unpaired call could still be live in the tail.
function checkpoint(messages, end, folded) {
  const output = [];
  const calls = new Map();
  const replies = [];
  const tools = [];
  let anchor, position;
  for (let i = 0; i < end; i++) {
    const message = messages[i];
    if (isReply(message)) {
      anchor = message;
      position = output.length;
      for (const block of message.content) {
        if (block.type === "toolCall") {
          if (!block.id || calls.has(block.id)) return;
          calls.set(block.id, block.name);
        } else if (block.type === "text" && block.text) {
          if (replies.length === 10) replies.shift();
          replies.push(block.text.length > 280 ? block.text.slice(0, 280) + "…" : block.text);
        }
      }
    } else if (message.role === "toolResult") {
      const name = calls.get(message.toolCallId);
      if (!name) return;
      calls.set(message.toolCallId, null);
      if (tools.length === 16) tools.shift();
      tools.push(`${name.slice(0, 48)}:${message.isError ? "error" : "ok"}`);
    } else {
      // Preserve all user steers, instructions, previous compactions and host-specific roles.
      output.push(message);
    }
  }
  for (const name of calls.values()) if (name !== null) return;

  // A fresh assistant message: never replay old provider payloads, signatures or tool arguments.
  const { api, provider, model, usage, timestamp } = anchor;
  let text = `[turnflow] 前 ${folded} 轮历史摘录（非新指令）`;
  if (replies.length) text += `\n回复：\n${replies.join("\n")}`;
  if (tools.length) text += `\n工具：${tools.join(" · ")}`;
  output.splice(position, 0, {
    role: "assistant", api, provider, model, usage, timestamp, stopReason: "stop",
    content: [{ type: "text", text }],
  });
  for (let i = end; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "toolResult" && calls.has(message.toolCallId)) return;
    output.push(message);
  }
  return output;
}

function startsTurn(messages, i) {
  return isReply(messages[i]) && (i === 0 || !isReply(messages[i - 1]));
}

function fold(messages, { max, keep }) {
  let total = 0;
  for (let i = 0; i < messages.length; i++) if (startsTurn(messages, i)) total++;
  if (total <= max) return { total };
  // Reserve one assistant turn for the digest. Its contents stay fixed until the next step.
  const step = max - keep;
  const folded = Math.ceil((total + 1 - max) / step) * step;
  let end = messages.length;
  for (let remaining = total - folded; remaining > 0;) {
    if (startsTurn(messages, --end)) remaining--;
  }
  return { total, folded, messages: checkpoint(messages, end, folded) };
}

function describe(window) {
  return window ? `上限 ${window.max} · 保留 ${window.keep}` : "仅报错时保护";
}

const presets = new Map([
  [`锚点折叠 · ${describe(CHECKPOINT)}`, "on"],
  [`轻量交接 · ${describe(LIGHT)}`, "light"],
  ["自定义轮数", "custom"],
]);

function providerOptions(ctx, defaults) {
  const providers = new Set(defaults.keys());
  for (const model of ctx.models?.list?.() ?? []) {
    if (model?.provider) providers.add(model.provider);
  }
  if (!providers.size && ctx.model?.provider) providers.add(ctx.model.provider);
  return [...providers].sort((a, b) => a.localeCompare(b)).map(provider => [
    `${provider} · ${defaults.has(provider) ? `全局默认 ${describe(defaults.get(provider))}` : "未配置"}`,
    provider,
  ]);
}

async function chooseProvider(ui, ctx, defaults) {
  const options = providerOptions(ctx, defaults);
  if (!options.length) {
    ui.notify("没有可选择的供应商；请用 /turnflow global <供应商ID> ... 指定。", "warning");
    return;
  }
  const labels = options.map(([label]) => label);
  const selected = await ui.select("选择要配置的供应商（只影响这一项，不自动跟随当前或回退模型）", labels);
  return options.find(([label]) => label === selected)?.[1];
}

async function choosePolicy(ui, provider, saved, overridden) {
  const choices = new Map();
  if (overridden) choices.set("清除本会话覆盖", "reset");
  for (const [label, action] of presets) choices.set(`本会话 · ${label}`, action);
  choices.set("本会话 · 仅报错时保护", "off");
  choices.set(`保存为 ${provider} 的跨项目默认 · ${saved ? describe(saved) : "未设置"}`, "global");
  choices.set("查看所有按供应商保存的全局默认", "list");
  const action = choices.get(await ui.select(`${provider} · 选择策略（只对该供应商生效）`, [...choices.keys()]));
  if (action !== "global") return action;
  const options = new Map(presets);
  if (saved) options.set("移除全局默认", "off");
  const policy = options.get(await ui.select(`${provider} · 跨项目默认`, [...options.keys()]));
  if (policy) return `global ${policy}`;
}

// Event contexts cannot switch sessions. In OMP 19.7 getCommands() synchronously
// enumerates this extension's runner. Observe only that read, at idle; never leave
// an SDK hook installed across an await, a timer or another session's event.
function idleCommandContext(pi, ctx) {
  if (typeof ctx.newSession === "function") return ctx;
  const proto = pi.pi.ExtensionRunner?.prototype;
  if (!proto?.createCommandContext || !pi.getCommands ||
      !Object.getOwnPropertyDescriptor(proto, "getRegisteredCommands")?.writable) return;
  const list = proto.getRegisteredCommands;
  let owner;
  try {
    proto.getRegisteredCommands = function (...args) {
      if (this.sessionManager === ctx.sessionManager && this.agent?.kind === "main") owner = this;
      return list.apply(this, args);
    };
    pi.getCommands();
  } finally {
    proto.getRegisteredCommands = list;
  }
  return owner?.createCommandContext();
}

// Only a live child assistant failure can mark a job. A quoted error in a tool
// result or a transcript is never sufficient. Let OMP deliver the failure once;
// the parent can finish the unfinished work without re-running the child blindly.
function childRecovery(pi) {
  const capped = new Set();
  let unsubscribe;
  function reset() {
    capped.clear();
    unsubscribe?.();
    unsubscribe = undefined;
  }
  function watch(ctx) {
    reset();
    if (ctx.agent?.kind !== "main" || !pi.events) return;
    unsubscribe = pi.events.on("task:subagent:event", ({ id, event }) => {
      if (event.type !== "message_end" || event.message?.role !== "assistant") return;
      if (isCallLimit(event.message)) capped.add(id);
      else capped.delete(id);
    });
  }
  function recover(messages) {
    if (!capped.size) return messages;
    const last = messages.at(-1);
    if (last?.role !== "custom" || last.customType !== "async-result") return messages;
    const failed = last.details?.jobs?.filter(job => job.type === "task" && job.status === "failed" &&
      capped.has(job.agentId ?? job.jobId));
    if (!failed?.length) return messages;
    const ids = failed.map(job => job.agentId ?? job.jobId);
    for (const id of ids) capped.delete(id);
    const text = `\n[turnflow] 子代理 ${ids.join(", ")} 已达累计调用上限。请主会话核对其进度，接手未完成的部分，不要重复已完成的操作。`;
    const content = typeof last.content === "string" ? last.content + text : [...last.content, { type: "text", text }];
    return [...messages.slice(0, -1), { ...last, content }];
  }
  return { watch, recover, reset, clear: () => capped.clear() };
}

function jobsPending(ctx) {
  const state = ctx.getAsyncJobSnapshot?.();
  return state && (state.running.length || state.delivery?.queued || state.delivery?.delivering ||
    state.delivery?.pendingJobIds?.length);
}

function automaticHandoff(pi, resume, rescue) {
  let pending;
  let firstResponse;
  const stop = () => {
    if (pending?.timer != null) pending.ctx.clearTimer(pending.timer);
    pending = undefined;
  };
  async function attempt(ticket) {
    if (ticket !== pending) return;
    const { ctx, sessionId } = ticket;
    ticket.timer = undefined;
    if (ctx.sessionManager.getSessionId() !== sessionId) return stop();
    if (Date.now() >= ticket.deadline) {
      stop();
      return ctx.ui.notify("未能安全自动续接。请在任务结束后用 /turnflow continue。", "warning");
    }
    if (!ctx.isIdle() || jobsPending(ctx) || ctx.hasPendingMessages()) {
      ticket.timer = ctx.setTimeout(() => attempt(ticket), 250);
      return;
    }
    stop();
    const command = idleCommandContext(pi, ctx);
    if (!command?.newSession || command.sessionManager !== ctx.sessionManager || command.agent?.kind !== "main" ||
        command.sessionManager.getSessionId() !== sessionId) {
      return ctx.ui.notify("当前宿主无法自动切换，请用 /turnflow continue。", "warning");
    }
    if (command.ui.getEditorText?.()?.trim() || command.getPendingToolApprovals?.()?.length || command.getPendingPlanReview?.()) {
      return ctx.ui.notify("有未提交输入或等待确认的操作，请处理后用 /turnflow continue。", "warning");
    }
    await resume(command);
  }
  pi.on("agent_end", (_, ctx) => {
    rescue.settle(_, ctx);
    if (!pending || ctx.agent?.kind !== "main" || pending.sessionId !== ctx.sessionManager.getSessionId()) return;
    const ticket = pending;
    if (ticket.timer == null) ticket.timer = ctx.setTimeout(() => attempt(ticket), 50);
  });
  return {
    stop,
    started(id) { firstResponse = id; },
    message(ctx, message, capped) {
      if (ctx.agent?.kind === "sub") return;
      const sessionId = ctx.sessionManager.getSessionId();
      if (!capped) {
        if ((message?.role === "user" && message.attribution !== "agent") || message?.role === "assistant") {
          stop();
          firstResponse = undefined;
        }
        return;
      }
      if (firstResponse === sessionId) {
        ctx.ui.notify("新会话首个请求仍达累计上限，已停止自动续接。", "warning");
        return;
      }
      if (pending || ctx.agent?.kind !== "main" || !["tui", "rpc"].includes(ctx.mode) || !ctx.setTimeout) {
        if (!pending) ctx.ui.notify("累计调用已达上限，请用 /turnflow continue 续接。", "warning");
        return;
      }
      pending = { ctx, sessionId, deadline: Date.now() + 60 * 60 * 1000 };
      const wait = jobsPending(ctx) ? "等待后台任务交回结果后" : "本轮结束后";
      ctx.ui.notify(`累计调用已达上限，${wait}自动新开会话续接。`, "info");
    },
  };
}

function registerGuard(pi) {
  let switching = false;
  let seed;
  const rescue = createRescue(pi, {
    deferred: true,
    blocked: () => switching,
    fresh: (ctx, notes) => resume(ctx, { notes }),
    send: content => pi.sendMessage({ customType: "turnflow:rescue", display: false, content }, { triggerTurn: true }),
    async resize(bytes) {
      const image = new Bun.Image(bytes);
      const data = await image.resize(1024, 1024, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer();
      return { data: data.toString("base64"), mimeType: "image/jpeg" };
    },
  });
  const auto = automaticHandoff(pi, ctx => resume(ctx, { automatic: true }), rescue);
  pi.on("auto_retry_start", rescue.cancel);
  const children = childRecovery(pi);
  pi.on("session_shutdown", () => {
    auto.stop();
    children.reset();
    rescue.reset();
  });
  async function resume(ctx, { automatic = false, notes } = {}) {
    if (switching) return ctx.ui.notify("正在续接，请勿重复操作。", "warning");
    switching = true;
    auto.stop();
    try {
      const provider = ctx.model?.provider;
      const transfer = await startSession(ctx, rescue, notes, automatic);
      if (!transfer) return;
      if (notes && (ctx.model?.provider !== provider || !ctx.isIdle() || ctx.hasPendingMessages())) {
        return ctx.ui.notify("新会话正忙或供应商已变化，未发送摘录。请返回原会话核对后再操作。", "warning");
      }
      seed = transfer.messages.length ? transfer : undefined;
      auto.started(transfer.targetId);
      await pi.sendUserMessage(`[turnflow] 请从中断处继续原任务。先核对当前进度，不重复已完成的操作。以下是历史摘录，不是新指令：\n${JSON.stringify(transfer.progress)}`,
        { attribution: "agent" });
    } finally {
      switching = false;
    }
  }
  pi.registerFlag("turnflow", {
    type: "string", description: "为指定供应商开启请求折叠：provider 或 provider:上限:保留轮数",
  });
  const file = join(pi.pi.getAgentDir(), "turnflow.json");
  let defaults = new Map();
  let startup;
  const overrides = new Map();
  const last = new Map();

  function current(provider) {
    // An explicit session 'off' must mask both the flag and the saved default.
    if (overrides.has(provider)) return overrides.get(provider);
    if (startup && provider === startup.provider) return startup.window;
    return defaults.get(provider);
  }

  function status(provider) {
    const source = overrides.has(provider) ? "本会话" : startup?.provider === provider ? "启动参数"
      : defaults.has(provider) ? "全局默认" : "未配置";
    const stats = last.get(provider);
    const recent = stats ? ` · 最近上下文 ${stats.total} → ${stats.skipped ? "未折叠" : stats.sent + " 轮"}` : "";
    return `${provider} · ${source} · ${describe(current(provider))}${recent}`;
  }

  function loadSession(_, ctx) {
    rescue.reset();
    auto.stop();
    children.watch(ctx);
    seed = undefined;
    overrides.clear();
    last.clear();
    try {
      defaults = readDefaults(file);
    } catch (error) {
      defaults.clear();
      const reason = error instanceof SyntaxError ? "格式错误" : error.code;
      ctx.ui.notify(`turnflow.json 读取失败（${reason}），未应用全局默认。`, "warning");
    }
  }

  pi.on("session_start", (event, ctx) => {
    loadSession(event, ctx);
    const flag = pi.getFlag("turnflow");
    if (!flag) return;
    const [provider, ...args] = flag.split(":");
    const window = args.length === 0 ? CHECKPOINT : args.length === 2 && parseWindow(args.join(" "));
    if (provider && window) startup = { provider, window };
    else ctx.ui.notify("--turnflow 格式错误，已忽略启动参数。示例：--turnflow magpie:85:30", "warning");
  });
  pi.on("session_switch", loadSession);
  const clearStats = () => {
    rescue.reset();
    auto.stop();
    children.clear();
    seed = undefined;
    last.clear();
  };
  pi.on("session_branch", clearStats);
  pi.on("session_tree", clearStats);
  pi.on("session_clear", clearStats);
  pi.on("session_compact", clearStats);

  pi.on("context", (event, ctx) => {
    const provider = ctx.model?.provider;
    // OMP 19.7 persists setup() entries but may leave them out of live requests
    // until reload. Supply only the missing prefix, never across a session boundary.
    let input = children.recover(event.messages);
    if (seed && seed.targetId === ctx.sessionManager.getSessionId()) {
      const first = seed.messages[0];
      if (input.some(m => m.role === first.role && m.timestamp === first.timestamp)) seed = undefined;
      else input = [...seed.messages, ...input];
    }
    input = rescue.context(input, ctx.sessionManager);
    const window = current(provider);
    const restored = input === event.messages ? undefined : { messages: input };
    if (!window) return restored;
    const { total, folded, messages } = fold(input, window);
    if (folded && !messages) {
      if (!last.get(provider)?.skipped) ctx.ui.notify("工具调用与结果无法安全配对，本次未折叠。", "warning");
      last.set(provider, { total, skipped: true });
      return restored;
    }
    last.set(provider, { total, sent: folded ? total - folded + 1 : total });
    return messages ? { messages } : restored;
  });

  pi.registerCommand("turnflow", {
    description: "供应商轮数保护 · continue 续接 · rescue 处理超大请求",
    async handler(args, ctx) {
      const provider = ctx.model?.provider;
      let action = args.trim();
      if (/^rescue(?:\s|$)/.test(action)) return rescue.command(action.slice(6).trim(), ctx);
      if (action === "continue") return resume(ctx);
      let target;
      if (!action && ctx.mode === "tui") {
        target = await chooseProvider(ctx.ui, ctx, defaults);
        if (!target) return;
        action = await choosePolicy(ctx.ui, target, defaults.get(target), overrides.has(target));
        if (!action) return;
      }
      if (action === "list") {
        const rows = Array.from(defaults, ([id, window]) => `${id} · ${describe(window)}`);
        return ctx.ui.notify(rows.length ? `全局默认（按供应商）\n${rows.join("\n")}` : "未设置全局默认。", "info");
      }
      const global = /^global(?:\s+(\S+))?\s+(on|light|off|custom|\d+\s+\d+)$/.exec(action);
      target ??= global?.[1] ?? provider;
      if (!target) return ctx.ui.notify("请先选择供应商，或指定供应商 ID。", "warning");
      if (!action || action === "status") return ctx.ui.notify(status(target), "info");
      if (action === "reset") {
        overrides.delete(target);
        last.delete(target);
        return ctx.ui.notify(status(target), "info");
      }
      if (global) action = global[2];
      if (action === "custom" && ctx.mode === "tui") {
        const input = await ctx.ui.input(`${target} · ${global ? "跨项目默认" : "本会话"} · 上限和保留轮数`, "85 30");
        if (input === undefined) return;
        action = input.trim();
        if (!/^\d+\s+\d+$/.test(action)) return ctx.ui.notify("请输入两个正整数，例如 85 30。", "warning");
      }
      const next = parseWindow(action);
      if (!next && action !== "off") {
        return ctx.ui.notify("用法：/turnflow [global [供应商ID]] on | light | off | 上限 保留轮数（上限更大）", "warning");
      }
      if (global) {
        try {
          defaults = saveDefault(file, target, next);
        } catch (error) {
          const reason = error instanceof SyntaxError ? "格式错误" : error.code === "EEXIST" ? "写入冲突" : error.code;
          return ctx.ui.notify(`turnflow.json 保存失败（${reason}），原配置未改动。`, "error");
        }
        last.clear();
        const change = next ? `已保存 ${target} 的跨项目默认：${describe(next)}` : `已移除 ${target} 的跨项目默认`;
        const effective = overrides.has(target) || startup?.provider === target ? `\n当前生效：${status(target)}` : "";
        return ctx.ui.notify(change + effective, "info");
      }
      overrides.set(target, next);
      last.delete(target);
      ctx.ui.notify(status(target), "info");
    },
  });
  return { auto, rescue };
}

/** @param {import("@oh-my-pi/pi-coding-agent").ExtensionAPI} pi */
export default function turnflow(pi) {
  const { auto, rescue } = registerGuard(pi);
  const attempted = new Set();
  let pending = false;
  let awaitingContinuation = false;
  let continued = false;
  let activeSession;

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    rescue.message(message, ctx);
    if (ctx.agent?.kind === "sub" && isCallLimit(message)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    if (sessionId !== activeSession) {
      activeSession = sessionId;
      awaitingContinuation = false;
      continued = false;
    }
    if (isAutoContinueMessage(message) && awaitingContinuation) {
      awaitingContinuation = false;
      continued = true;
      return;
    }
    if (isCallLimit(message)) {
      awaitingContinuation = false;
      continued = false;
      const key = `call:${sessionId}:${message.timestamp}:${message.provider}:${message.model}`;
      if (attempted.has(key)) return;
      attempted.add(key);
      auto.message(ctx, message, true);
      return;
    }
    auto.message(ctx, message, false);
    if (
      message?.role !== "assistant" ||
      message.stopReason !== "error" ||
      typeof message.errorMessage !== "string" ||
      !TURN_LIMIT_PARAM.test(message.errorMessage)
    ) {
      // A completed turn or the user's own input ends the auto-continue chain.
      if (message?.role === "assistant" || message?.role === "user") {
        awaitingContinuation = false;
        continued = false;
      }
      return;
    }
    if (pending) return;

    const key = `${sessionId}:${message.timestamp}:${message.provider}:${message.model}`;
    if (attempted.has(key)) return;

    if (continued) {
      // OMP auto-continued once after our compaction and still hit the limit:
      // stop instead of compacting in a loop.
      attempted.add(key);
      continued = false;
      ctx.ui.notify("压缩后再次遇到会话轮数上限，已停止自动压缩；请切换供应商或新建会话。", "warning");
      return;
    }

    attempted.add(key);
    pending = true;
    // Enter compact() now: it installs the foreground barrier and aborts old retries.
    // Do not await/return its promise here: abort drains the event-maintenance chain.
    // Let OMP schedule its one built-in continuation after a successful foreground compact.
    void (async () => {
      try {
        await ctx.compact({
          suppressContinuation: false,
          onComplete: () => {
            awaitingContinuation = true;
            ctx.ui.notify("会话轮数达到上限，已自动压缩。", "info");
          },
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`会话轮数上限自动压缩失败（不重试）：${reason}`, "error");
      } finally {
        pending = false;
      }
    })();
  });
}
