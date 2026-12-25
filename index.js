import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Match the error parameter, never prose that merely mentions the limit.
const TURN_LIMIT_PARAM = /(?:^|[\s(])param=session_turn_limit_exceeded(?=$|[\s)])|"param"\s*:\s*"session_turn_limit_exceeded"/;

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
  return window ? `上限 ${window.max} · 保留 ${window.keep}` : "仅报错时压缩";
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
  choices.set("本会话 · 仅报错时压缩", "off");
  choices.set(`保存为 ${provider} 的跨项目默认 · ${saved ? describe(saved) : "未设置"}`, "global");
  choices.set("查看所有按供应商保存的全局默认", "list");
  const action = choices.get(await ui.select(`${provider} · 选择策略（只对该供应商生效）`, [...choices.keys()]));
  if (action !== "global") return action;
  const options = new Map(presets);
  if (saved) options.set("移除全局默认", "off");
  const policy = options.get(await ui.select(`${provider} · 跨项目默认`, [...options.keys()]));
  if (policy) return `global ${policy}`;
}

function registerGuard(pi) {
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
  const clearStats = () => last.clear();
  pi.on("session_clear", clearStats);
  pi.on("session_compact", clearStats);

  pi.on("context", (event, ctx) => {
    const provider = ctx.model?.provider;
    const window = current(provider);
    if (!window) return;
    const { total, folded, messages } = fold(event.messages, window);
    if (folded && !messages) {
      if (!last.get(provider)?.skipped) ctx.ui.notify("工具调用与结果无法安全配对，本次未折叠。", "warning");
      last.set(provider, { total, skipped: true });
      return;
    }
    last.set(provider, { total, sent: folded ? total - folded + 1 : total });
    if (messages) return { messages };
  });

  pi.registerCommand("turnflow", {
    description: "轮数保护（按供应商）：全局默认、会话覆盖与状态",
    async handler(args, ctx) {
      const provider = ctx.model?.provider;
      let action = args.trim();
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
}

/** @param {import("@oh-my-pi/pi-coding-agent").ExtensionAPI} pi */
export default function turnflow(pi) {
  registerGuard(pi);
  const attempted = new Set();
  let pending = false;
  let awaitingContinuation = false;
  let continued = false;
  let activeSession;

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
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
