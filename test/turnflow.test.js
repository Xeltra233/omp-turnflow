import assert from "node:assert/strict";
import test from "node:test";
import turnflow from "../index.js";

const limit = "400 当前会话模型已回复 105 轮，达到上限。This conversation has reached 105 model\n turns. (type=invalid_request_error param=session_turn_limit_exceeded)\n raw-http-request=C:\\logs\\request.json";
const assistant = (errorMessage = limit, extra = {}) => ({
  role: "assistant", stopReason: "error", errorMessage, ...extra,
});

function harness() {
  const handlers = new Map();
  const timers = [];
  const calls = [];
  const notices = [];
  const state = { session: "session-a", leaf: "error-a", idle: true, queued: false };
  const ctx = {
    sessionManager: {
      getSessionId: () => state.session,
      getLeafId: () => state.leaf,
    },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.queued,
    setTimeout: callback => timers.push(callback),
    ui: { notify: (...args) => notices.push(args) },
    compact: async options => {
      calls.push(options);
      options.onComplete({ summary: "summary" });
    },
  };
  turnflow({ on: (name, handler) => handlers.set(name, handler) });
  return {
    state, ctx, calls, notices,
    end: (...messages) => handlers.get("agent_end")({ messages }, ctx),
    flush: async () => {
      while (timers.length) await timers.shift()();
    },
  };
}

for (const text of [limit, '{"error":{"type":"invalid_request_error","param":"session_turn_limit_exceeded"}}']) {
  test(`exact turn-limit error compacts once: ${text.slice(0, 40)}`, async () => {
    const h = harness();
    h.end(assistant(text));
    assert.equal(h.calls.length, 0, "must leave the event dispatch before compacting");
    await h.flush();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].suppressContinuation, true);
    assert.equal(h.calls[0].mode, undefined, "preserve the user's compaction strategy");
    assert.deepEqual(h.notices, [["会话轮数达到上限，已自动压缩。", "info"]]);
  });
}

for (const text of [
  "ECONNRESET: The socket connection was closed unexpectedly.",
  "403 Insufficient account balance (type=INSUFFICIENT_BALANCE)",
  '404 Model "gpt-6-astra" is not supported (type=model_not_found)',
  "400 Bad Request (type=invalid_request_error)",
  "400 maximum context length exceeded (param=context_length_exceeded)",
  "当前会话模型已回复 105 轮，达到上限。请输入 /compact",
  "This conversation has reached 105 model turns. Run /compact to continue.",
  "session_turn_limit_exceeded",
  "400 (param=session_turn_limit_exceeded_extra)",
  "400 (param=session_turn_limit_exceeded-extra)",
  "400 (other_param=session_turn_limit_exceeded)",
  '{"param":"session_turn_limit_exceeded_extra"}',
  undefined,
]) {
  test(`does not broaden the trigger: ${text ?? "missing error"}`, async () => {
    const h = harness();
    h.end({ role: "assistant", stopReason: "error", errorMessage: text });
    await h.flush();
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.notices, []);
  });
}

for (const messages of [
  [],
  [{ role: "user", content: limit, errorMessage: limit, stopReason: "error" }],
  [{ role: "toolResult", errorMessage: limit, stopReason: "error" }],
  [assistant(limit, { stopReason: "stop", content: [{ type: "text", text: limit }] })],
  [assistant(limit, { stopReason: "aborted" })],
  [assistant(), { role: "user", content: "new input" }],
  [assistant(), assistant("403 Insufficient account balance")],
  [assistant(), assistant(undefined, { stopReason: "stop" })],
]) {
  test(`ignores prose or historical errors: ${JSON.stringify(messages)}`, async () => {
    const h = harness();
    h.end(...messages);
    await h.flush();
    assert.equal(h.calls.length, 0);
  });
}

test("duplicate events and recursive notifications never overlap compactions", async () => {
  const h = harness();
  const compact = h.ctx.compact;
  h.ctx.compact = async options => {
    h.end(assistant());
    await compact(options);
  };
  h.end(assistant());
  h.end(assistant());
  await h.flush();
  h.end(assistant());
  await h.flush();
  assert.equal(h.calls.length, 1);
});

test("failure is reported once, with no retry; a new error remains eligible", async () => {
  const h = harness();
  let attempts = 0;
  h.ctx.compact = async () => {
    attempts++;
    throw new Error("summary service unavailable");
  };
  h.end(assistant());
  await h.flush();
  h.end(assistant());
  await h.flush();
  assert.equal(attempts, 1);
  assert.deepEqual(h.notices, [["会话轮数上限自动压缩失败（不重试）：summary service unavailable", "error"]]);
  h.state.leaf = "error-b";
  h.end(assistant());
  await h.flush();
  assert.equal(attempts, 2);
});

for (const change of [
  { session: "session-b" }, { leaf: "new-user-input" }, { idle: false }, { queued: true },
]) {
  test(`does not interrupt a changed session: ${JSON.stringify(change)}`, async () => {
    const h = harness();
    h.end(assistant());
    Object.assign(h.state, change);
    await h.flush();
    assert.equal(h.calls.length, 0);
    Object.assign(h.state, { session: "session-b", leaf: "error-b", idle: true, queued: false });
    h.end(assistant());
    await h.flush();
    assert.equal(h.calls.length, 1, "a skipped stale attempt must release the guard");
  });
}

test("extension instances do not share compaction guards", async () => {
  const first = harness();
  const second = harness();
  first.end(assistant());
  second.end(assistant());
  await first.flush();
  await second.flush();
  assert.equal(first.calls.length, 1);
  assert.equal(second.calls.length, 1);
});
