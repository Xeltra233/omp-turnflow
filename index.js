// Match the error parameter, never prose that merely mentions the limit.
const TURN_LIMIT_PARAM = /(?:^|[\s(])param=session_turn_limit_exceeded(?=$|[\s)])|"param"\s*:\s*"session_turn_limit_exceeded"/;

const CHECKPOINT = { max: 85, keep: 30 };
const LIGHT = { max: 85, keep: 12 };

function parseWindow(value) {
  const match = /^([1-9]\d*)\s+([1-9]\d*)$/.exec(value);
  if (!match) return;
  const max = Number(match[1]);
  const keep = Number(match[2]);
  if (Number.isSafeInteger(max) && keep < max) return { max, keep };
}

function isReply(message) {
  return message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted";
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

const choices = new Map([
  [`锚点折叠 · 上限 ${CHECKPOINT.max}，保留至少 ${CHECKPOINT.keep} 轮`, "on"],
  [`轻量交接 · 上限 ${LIGHT.max}，保留至少 ${LIGHT.keep} 轮`, "light"],
  ["自定义轮数", "custom"],
  ["仅报错时压缩", "off"],
]);

function registerGuard(pi) {
  pi.registerFlag("turnflow", {
    type: "string", description: "为指定供应商开启请求折叠：provider 或 provider:上限:保留轮数",
  });
  let startup;
  const settings = new Map();
  const last = new Map();
  function current(provider) {
    if (settings.has(provider)) return settings.get(provider);
    if (startup && provider === startup.provider) return startup.window;
  }

  pi.on("session_start", (_, ctx) => {
    const flag = pi.getFlag("turnflow");
    if (!flag) return;
    const [provider, ...args] = flag.split(":");
    const window = args.length === 0 ? CHECKPOINT : args.length === 2 && parseWindow(args.join(" "));
    if (provider && window) startup = { provider, window };
    else ctx.ui.notify("--turnflow 格式错误，未开启折叠。示例：--turnflow magpie:85:30", "warning");
  });
  pi.on("session_switch", () => {
    settings.clear();
    last.clear();
  });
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
    description: "查看或调整当前供应商的轮数保护：on | light | off | 上限 保留轮数 | status",
    async handler(args, ctx) {
      const provider = ctx.model?.provider;
      if (!provider) return ctx.ui.notify("请先选择模型。", "warning");
      const window = current(provider);
      const stats = last.get(provider);
      const mode = window ? `上限 ${window.max} · 保留 ${window.keep}` : "仅报错时压缩";
      const recent = stats ? ` · 最近上下文 ${stats.total} → ${stats.skipped ? "未折叠" : stats.sent + " 轮"}` : "";
      const title = `${provider} · ${mode}${recent}`;
      let action = args.trim();
      if (!action && ctx.mode === "tui") {
        action = choices.get(await ctx.ui.select(title, [...choices.keys()]));
        if (!action) return;
      }
      if (!action || action === "status") return ctx.ui.notify(title, "info");
      let next;
      if (action === "on") next = CHECKPOINT;
      else if (action === "light") next = LIGHT;
      else if (action === "custom" && ctx.mode === "tui") {
        const input = await ctx.ui.input("上限和保留轮数，用空格分隔", "85 30");
        if (input === undefined) return;
        next = parseWindow(input.trim());
      } else next = parseWindow(action);
      if (!next && action !== "off") {
        return ctx.ui.notify("请输入 on、light、off、status 或两个正整数（上限大于保留轮数）。", "warning");
      }
      settings.set(provider, next);
      last.delete(provider);
      ctx.ui.notify(next ? `${provider} · 本会话上限 ${next.max}，保留至少 ${next.keep} 轮。`
        : `${provider} · 本会话仅报错时压缩。`, "info");
    },
  });
}

/** @param {import("@oh-my-pi/pi-coding-agent").ExtensionAPI} pi */
export default function turnflow(pi) {
  registerGuard(pi);
  const attempted = new Set();
  let pending = false;

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (
      pending ||
      message?.role !== "assistant" ||
      message.stopReason !== "error" ||
      typeof message.errorMessage !== "string" ||
      !TURN_LIMIT_PARAM.test(message.errorMessage)
    ) return;

    const sessionId = ctx.sessionManager.getSessionId();
    const key = `${sessionId}:${message.timestamp}:${message.provider}:${message.model}`;
    if (attempted.has(key)) return;

    attempted.add(key);
    pending = true;
    // Enter compact() now: it installs the foreground barrier and aborts old retries.
    // Do not await/return its promise here: abort drains the event-maintenance chain.
    void (async () => {
      try {
        await ctx.compact({
          suppressContinuation: true,
          onComplete: () => ctx.ui.notify("会话轮数达到上限，已自动压缩。", "info"),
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
