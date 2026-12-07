// Match the error parameter, never prose that merely mentions the limit.
const TURN_LIMIT_PARAM = /(?:^|[\s(])param=session_turn_limit_exceeded(?=$|[\s)])|"param"\s*:\s*"session_turn_limit_exceeded"/;

/** @param {import("@oh-my-pi/pi-coding-agent").ExtensionAPI} pi */
export default function turnflow(pi) {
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
