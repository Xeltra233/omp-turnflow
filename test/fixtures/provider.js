import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai";

// Test-only deterministic provider. Production never loads this file.
export default function fixture(pi) {
  let networkAttempts = 0;
  pi.registerProvider("turnflow-test", {
    baseUrl: "http://127.0.0.1/unused",
    apiKey: "unused-local-test-key",
    api: "turnflow-test-api",
    models: [{
      id: "fixture", name: "Turnflow fixture", reasoning: false,
      input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000, maxTokens: 4096,
    }],
    streamSimple(model, context, options) {
      const last = context.messages.at(-1)?.content;
      const prompt = typeof last === "string" ? last : (last ?? []).filter(b => b.type === "text").map(b => b.text).join("");
      const errors = {
        "trigger-network": "ECONNRESET: The socket connection was closed unexpectedly.",
        "trigger-balance": "403 Insufficient account balance (type=INSUFFICIENT_BALANCE)",
        "trigger-model": '404 Model "gpt-6-astra" is not supported (type=model_not_found)',
        "trigger-limit": "400 当前会话模型已回复 105 轮，达到上限。This conversation has reached 105 model turns. (type=invalid_request_error param=session_turn_limit_exceeded)",
      };
      errors["trigger-limit-retryable"] = `${errors["trigger-limit"]} Please retry your request.`;
      if (prompt === "retry-network-once" && networkAttempts++ === 0) {
        errors[prompt] = errors["trigger-network"];
      }
      const errorMessage = errors[prompt];
      let text;
      if (prompt === "seed") text = "Established task context to retain during compaction. ".repeat(120);
      else if (prompt === "continue-manually") {
        text = JSON.stringify(context.messages).includes("TURNFLOW_TEST_SUMMARY") ? "AFTER_COMPACTION" : "MISSING_SUMMARY";
      } else if (prompt === "retry-network-once") text = "NETWORK_RECOVERED";
      else text = "TURNFLOW_TEST_SUMMARY: Preserve the established task; the last request reached its session turn limit.";
      const message = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: errorMessage ? "error" : "stop",
        content: errorMessage ? [] : [{ type: "text", text }],
        usage: {
          input: 1500, output: errorMessage ? 0 : 100, cacheRead: 0, cacheWrite: 0,
          totalTokens: errorMessage ? 1500 : 1600,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        ...(errorMessage ? { errorMessage } : {}),
      };
      const stream = new AssistantMessageEventStream();
      const finish = () => {
        stream.push(errorMessage
          ? { type: "error", reason: "error", error: message }
          : { type: "done", reason: "stop", message });
        stream.end();
      };
      const isSummary = !errorMessage && text.startsWith("TURNFLOW_TEST_SUMMARY");
      if (isSummary) {
        // Cross several normal retry delays; no ordinary request may race this.
        const timer = setTimeout(() => {
          options?.signal?.removeEventListener("abort", abort);
          finish();
        }, 150);
        const abort = () => {
          clearTimeout(timer);
          options?.signal?.removeEventListener("abort", abort);
          stream.push({ type: "error", reason: "aborted", error: {
            ...message, content: [], stopReason: "aborted", errorMessage: "Aborted",
          } });
          stream.end();
        };
        if (options?.signal?.aborted) abort();
        else options?.signal?.addEventListener("abort", abort, { once: true });
      } else finish();
      return stream;
    },
  });
}
