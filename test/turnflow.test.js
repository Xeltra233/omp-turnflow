import assert from "node:assert/strict";
import test from "node:test";
import turnflow from "../index.js";

const limit = "400 当前会话模型已回复 105 轮，达到上限。This conversation has reached 105 model\n turns. (type=invalid_request_error param=session_turn_limit_exceeded)\n raw-http-request=C:\\logs\\request.json";
const assistant = (errorMessage = limit, extra = {}) => ({
  role: "assistant", stopReason: "error", errorMessage,
  timestamp: 1, provider: "fixture", model: "fixture", ...extra,
});

function harness(flag) {
  const handlers = new Map();
  const commands = new Map();
  const calls = [];
  const notices = [];
  const state = { session: "session-a", idle: true, queued: false };
  const ctx = {
    mode: "rpc", model: { provider: "fixture" },
    sessionManager: {
      getSessionId: () => state.session,
    },
    isIdle: () => state.idle,
    hasPendingMessages: () => state.queued,
    ui: { notify: (...args) => notices.push(args) },
    compact: async options => {
      calls.push(options);
      options.onComplete({ summary: "summary" });
    },
  };
  const flags = new Map();
  turnflow({
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: (name, command) => commands.set(name, command),
    registerFlag: (name, options) => flags.set(name, options),
    getFlag: name => flags.has(name) ? flag : undefined,
  });
  const emit = (type, data = {}) => handlers.get(type)({ type, ...data }, ctx);
  emit("session_start");
  return {
    state, ctx, calls, notices, emit,
    configure: (args = "") => commands.get("turnflow").handler(args, ctx),
    request: messages => emit("context", { messages })?.messages ?? messages,
    end: (...messages) => handlers.get("message_end")({ message: messages.at(-1) }, ctx),
    flush: () => new Promise(resolve => setImmediate(resolve)),
  };
}

for (const text of [limit, '{"error":{"type":"invalid_request_error","param":"session_turn_limit_exceeded"}}']) {
  test(`exact turn-limit error compacts once: ${text.slice(0, 40)}`, async () => {
    const h = harness();
    assert.equal(h.end(assistant(text)), undefined, "never await compaction inside the event chain");
    assert.equal(h.calls.length, 1, "must enter the host's foreground barrier synchronously");
    await h.flush();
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
  h.end(assistant(limit, { timestamp: 2 }));
  await h.flush();
  assert.equal(attempts, 2);
});

test("a live failed turn and queued input do not postpone compaction", async () => {
  const h = harness();
  h.state.idle = false;
  h.state.queued = true;
  h.end(assistant());
  assert.equal(h.calls.length, 1, "claim the barrier before the old run can retry");
  await h.flush();
});

test("slow compaction holds the guard until completion without blocking event dispatch", async () => {
  const h = harness();
  const gate = Promise.withResolvers();
  const compact = h.ctx.compact;
  h.ctx.compact = async options => {
    await compact({ ...options, onComplete() {} });
    await gate.promise;
    options.onComplete({ summary: "summary" });
  };
  assert.equal(h.end(assistant()), undefined);
  assert.equal(h.calls.length, 1);
  await h.flush();
  h.end(assistant(limit, { timestamp: 2 }));
  assert.equal(h.calls.length, 1, "no second compaction while the summary is pending");
  assert.equal(h.notices.length, 0, "never announce success before commit");
  gate.resolve();
  await h.flush();
  assert.equal(h.notices[0][1], "info");
  h.end(assistant(limit, { timestamp: 2 }));
  await h.flush();
  assert.equal(h.calls.length, 2, "a later independent error remains eligible");
});

test("synchronous compaction failure releases the guard but does not retry that error", async () => {
  const h = harness();
  h.ctx.compact = () => { throw new Error("Compaction already in progress"); };
  h.end(assistant());
  await h.flush();
  h.end(assistant());
  await h.flush();
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0][1], "error");
});

test("a new session is not suppressed by the prior session's error identity", async () => {
  const h = harness();
  h.end(assistant());
  await h.flush();
  h.state.session = "session-b";
  h.end(assistant());
  await h.flush();
  assert.equal(h.calls.length, 2);
});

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

const user = content => ({ role: "user", content });
const reply = text => ({
  role: "assistant", stopReason: "stop", content: [{ type: "text", text }],
  api: "fixture", provider: "fixture", model: "test", timestamp: 1, usage: {},
});
const history = n => Array.from({ length: n }, (_, i) => [user(`ask-${i}`), reply(`answer-${i}`)]).flat();
const responses = messages => messages.filter(m => m.role === "assistant");
const tool = id => ({ type: "toolCall", name: "read", id, arguments: { path: "private-argument" } });
const result = id => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "raw-result" }] });

test("default, wrong provider and invalid options never opt in; overrides end at session switch", async () => {
  const input = history(100);
  for (const flag of [undefined, "fixture-other", "fixture:85:85", "fixture:85:0", "fixture:3", ":5:1"]) {
    assert.equal(harness(flag).request(input), input);
  }
  const h = harness("fixture");
  assert.notEqual(h.request(input), input);
  await h.configure("off");
  assert.equal(h.request(input), input);
  h.ctx.model.provider = "other";
  assert.equal(h.request(input), input);
  await h.configure("on");
  assert.notEqual(h.request(input), input);
  h.ctx.model.provider = "fixture";
  assert.equal(h.request(input), input);
  h.emit("session_switch");
  assert.notEqual(h.request(input), input);
  h.ctx.model.provider = "other";
  assert.equal(h.request(input), input);
});

test("anchored windows reserve the digest turn, preserve every steer and stay stable between cuts", () => {
  const h = harness("fixture");
  const initial = history(85);
  assert.equal(h.request(initial), initial);
  const over = history(86);
  const original = structuredClone(over);
  const first = h.request(over);
  assert.deepEqual(over, original);
  assert.deepEqual(first.filter(m => m.role === "user"), over.filter(m => m.role === "user"));
  assert.deepEqual(first.slice(-62), over.slice(-62));
  const anchor = responses(first)[0];
  assert.match(anchor.content[0].text, /前 55 轮/);
  const end = responses(h.request(history(139)));
  assert.deepEqual(end[0], anchor);
  assert.equal(end.length, 85);
  const next = responses(h.request(history(140)));
  assert.match(next[0].content[0].text, /前 110 轮/);
  assert.deepEqual(next.slice(1), responses(history(140)).slice(-30));
  assert.deepEqual(h.calls, []);
});

test("all small windows retain the most recent replies and never exceed their configured cap", () => {
  for (let max = 2; max <= 8; max++) {
    for (let keep = 1; keep < max; keep++) {
      const h = harness(`fixture:${max}:${keep}`);
      for (let n = max + 1; n <= 3 * max; n++) {
        const before = history(n);
        const after = responses(h.request(before));
        assert.ok(after.length <= max);
        assert.deepEqual(after.slice(-keep), responses(before).slice(-keep));
      }
    }
  }
});

test("consecutive replies count once; errors and aborts do not count as model turns", () => {
  const h = harness("fixture:3:1");
  const input = [user("start"), reply("one"), reply("part two"), assistant(), user("again"),
    assistant(limit, { stopReason: "aborted" }), ...history(2)];
  assert.equal(h.request(input), input);
  assert.deepEqual(h.calls, []);
});

test("folds complete parallel exchanges without promoting payloads, preserves recent tool pairs and instructions", () => {
  const h = harness("fixture:4:2");
  const old = { ...reply("progress"), providerPayload: { raw: "native-history" }, responseId: "old-id" };
  old.content.push({ type: "thinking", thinking: "hidden" }, tool("a"), tool("b"));
  const system = { role: "system", content: "rules" };
  const dev = { role: "developer", content: "constraints" };
  const steer = user([{ type: "image", data: "prompt-image" }]);
  const summary = { role: "compactionSummary", summary: "prior summary" };
  const recent = [{ ...reply("active"), content: [tool("recent")] }, result("recent"), ...history(2), user("now")];
  const messages = [system, summary, user("start"), reply("first"), dev, steer, old, result("b"),
    { ...result("a"), isError: true }, ...recent];
  const output = h.request(messages);
  assert.deepEqual(output.slice(0, 5), [system, summary, user("start"), dev, steer]);
  assert.deepEqual(output.slice(6), recent);
  assert.equal(output[5].role, "assistant");
  assert.match(output[5].content[0].text, /progress[\s\S]*read:ok.*read:error/);
  assert.doesNotMatch(JSON.stringify(output), /hidden|native-history|old-id/);
  assert.doesNotMatch(JSON.stringify(output[5]), /raw-result|private-argument|toolCall/);
});

test("uncertain, duplicate and late tool pairings leave the request intact", () => {
  const old = { ...reply("old"), content: [tool("1")] };
  for (const messages of [
    [old, ...history(4)], [old, ...history(4), result("1")], [old, result("2"), ...history(4)],
    [old, result("1"), result("1"), ...history(4)], [old, result("1"), ...history(4), result("1")],
    [old, old, result("1"), ...history(4)],
  ]) {
    const h = harness("fixture:4:2");
    assert.equal(h.request(messages), messages);
    assert.equal(h.request(messages), messages);
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0][1], "warning");
  }
});

test("TUI choices, cancel, invalid input and non-interactive status reflect the effective window", async () => {
  const h = harness();
  const input = history(90);
  await h.configure();
  assert.match(h.notices.at(-1)[0], /仅报错/);
  h.ctx.mode = "tui";
  h.ctx.ui.select = async (_, choices) => choices.find(c => c.includes("轻量"));
  await h.configure();
  assert.equal(responses(h.request(input)).length, 18);
  await h.configure("status");
  assert.match(h.notices.at(-1)[0], /90 → 18/);
  h.ctx.ui.select = async () => undefined;
  await h.configure();
  h.ctx.ui.select = async (_, choices) => choices.find(c => c.includes("自定义"));
  h.ctx.ui.input = async () => undefined;
  await h.configure();
  for (const value of ["-1 2", "4 4", "4 3.5", "4 1 2", "9007199254740992 3"]) {
    await h.configure(value);
    assert.equal(h.notices.at(-1)[1], "warning");
  }
  assert.equal(responses(h.request(input)).length, 18);
  h.ctx.ui.input = async () => "4 2";
  await h.configure();
  assert.equal(responses(h.request(input)).length, 3);
  h.emit("session_compact");
  await h.configure("status");
  assert.doesNotMatch(h.notices.at(-1)[0], /上次/);
  h.ctx.ui.select = async (_, choices) => choices.find(c => c.includes("仅报错"));
  await h.configure();
  assert.equal(h.request(input), input);
});

test("even with proactive folding a real limit error still claims foreground compaction immediately", async () => {
  const h = harness("fixture:4:2");
  h.request(history(6));
  h.end(assistant());
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].suppressContinuation, true);
  await h.flush();
});
