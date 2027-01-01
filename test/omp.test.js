import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function runOmp(flags, scenario, agentDir) {
  const temporary = await mkdtemp(join(tmpdir(), "omp-turnflow-"));
  const workspace = join(temporary, "workspace");
  await mkdir(workspace);
  // Allowlist OS process essentials, not the parent's credentials or OMP config.
  const env = {};
  for (const name of ["PATH", "Path", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  Object.assign(env, {
    PI_CONFIG_DIR: join(temporary, "config"),
    PI_CODING_AGENT_DIR: agentDir ?? join(temporary, "config", "agent"),
    OMP_PROFILE: "default",
    PI_NO_TITLE: "1",
    NO_COLOR: "1",
  });
  const child = spawn(process.env.OMP_TEST_BIN ?? "omp", [
    "--mode", "rpc", "--no-session", "--no-extensions", "-e", root,
    "-e", join(root, "test/fixtures/provider.js"),
    "--config", join(root, "test/fixtures/config.yml"),
    "--model", "turnflow-test/fixture", "--smol", "turnflow-test/fixture",
    "--thinking", "off", "--no-lsp", "--no-skills", "--no-rules",
    "--no-context-files", "--no-title", "--offline", "--tools", "read",
    "--system-prompt", "You are a deterministic extension integration test.",
    ...flags,
  ], { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });

  const frames = [];
  const waiters = new Set();
  let stderr = "";
  let sequence = 0;
  let processError;
  child.stderr.on("data", data => { stderr += data; });
  const exited = new Promise(resolveExit => {
    child.on("error", error => {
      processError = error;
      for (const waiter of waiters) waiter.reject(error);
      resolveExit({ code: null, signal: null });
    });
    child.on("close", (code, signal) => {
      for (const waiter of waiters) waiter.reject(new Error(`omp exited ${code}/${signal}: ${stderr}`));
      resolveExit({ code, signal });
    });
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    let frame;
    try { frame = JSON.parse(line); }
    catch {
      for (const waiter of waiters) waiter.reject(new Error(`Non-JSON RPC output: ${line}`));
      return;
    }
    frames.push(frame);
    for (const waiter of waiters) {
      if (waiter.predicate(frame)) waiter.resolve(frame);
    }
  });
  function waitFor(predicate, from = 0) {
    const found = frames.slice(from).find(predicate);
    if (found) return Promise.resolve(found);
    if (processError) return Promise.reject(processError);
    return new Promise((resolveWait, rejectWait) => {
      const timer = setTimeout(() => waiter.reject(new Error(`RPC timeout; events=${frames.map(f => f.method === "notify" ? f.message : f.message?.errorMessage ?? f.type).join(", ")}; stderr=${stderr}`)), 10000);
      const waiter = {
        predicate,
        resolve(frame) { clearTimeout(timer); waiters.delete(waiter); resolveWait(frame); },
        reject(error) { clearTimeout(timer); waiters.delete(waiter); rejectWait(error); },
      };
      waiters.add(waiter);
    });
  }
  async function command(type, fields = {}) {
    const id = `request-${++sequence}`;
    child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const response = await waitFor(f => f.type === "response" && f.id === id);
    assert.equal(response.success, true, JSON.stringify(response));
    return { id, response };
  }
  async function prompt(message, images) {
    const start = frames.length;
    const { id } = await command("prompt", { message, images });
    await waitFor(f => f.type === "prompt_result" && f.id === id, start);
    return start;
  }

  try {
    await waitFor(f => f.type === "ready");
    await command("set_auto_retry", { enabled: false });
    await command("set_auto_compaction", { enabled: false });
    await command("set_cache_warming", { mode: "off" });
    await scenario({ command, frames, prompt, waitFor, workspace });
    assert.deepEqual(frames.filter(f => f.type === "extension_error"), []);
    child.stdin.end();
    assert.deepEqual(await exited, { code: 0, signal: null }, stderr);
    console.log(`omp RPC: pid=${child.pid}, exit=0`);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(temporary, { recursive: true, force: true });
  }
}

test("real omp rescues a 413 without replaying a heavy tool output or changing the original", { timeout: 30000 }, () =>
  runOmp([], async ({ command, frames, prompt, waitFor, workspace }) => {
    await writeFile(join(workspace, "proof.txt"), "TURNFLOW_READ_OK\n" + ("LARGE_BODY".repeat(12) + "\n").repeat(100));
    await prompt("step-1");
    await prompt("run-read");
    const before = (await command("get_state")).response.data.sessionId;
    await command("set_auto_retry", { enabled: true });
    const start = await prompt("trigger-413");
    const report = f => f.type === "message_end" && f.message?.role === "assistant" && f.message.content?.[0]?.text?.startsWith('{"images"');
    const response = await waitFor(report, start);
    assert.deepEqual(JSON.parse(response.message.content[0].text), { images: [], task: true, heavy: false, tools: 1 });
    await waitFor(f => f.type === "agent_end", frames.indexOf(response));
    assert.equal(frames.slice(start).filter(f => f.type === "agent_start").length, 2);
    assert.equal((await command("get_state")).response.data.sessionId, before);
    const next = await prompt("check-413");
    assert.equal(JSON.parse((await waitFor(report, next)).message.content[0].text).heavy, false);
    const { data } = (await command("get_entries")).response;
    assert.ok((data.entries instanceof Array ? data.entries : data).some(e => e.message?.role === "toolResult" && JSON.stringify(e).includes("LARGE_BODY")));
    const at = frames.length;
    await command("prompt", { message: "/turnflow rescue new" });
    await waitFor(f => f.type === "message_end" && f.message?.content?.[0]?.text === "LIGHT_OK", at);
    assert.notEqual((await command("get_state")).response.data.sessionId, before);
  }));

test("real omp manual continue transfers a successful conversation once", { timeout: 30000 }, () =>
  runOmp([], async ({ command, frames, prompt, waitFor }) => {
    await prompt("step-2");
    const before = (await command("get_state")).response.data.sessionId;
    const start = frames.length;
    await command("prompt", { message: "/turnflow continue" });
    await waitFor(f => f.type === "message_end" && f.message?.content?.[0]?.text === "MANUAL_OK", start);
    await waitFor(f => f.type === "agent_end", start);
    assert.notEqual((await command("get_state")).response.data.sessionId, before);
    assert.equal(frames.slice(start).filter(f => f.type === "agent_start").length, 1);
  }));

for (const trigger of ["trigger-cumulative", "trigger-cumulative-code", "trigger-cumulative-persistent", "trigger-cumulative-model"]) {
  test(`real omp moves a cumulative cap to a new session and continues exactly once: ${trigger}`,
    { timeout: 30000 }, () => runOmp([], scenario));

  async function scenario({ command, frames, prompt, waitFor }) {
    await prompt("step-1");
    const before = (await command("get_state")).response.data.sessionId;
    await command("set_auto_retry", { enabled: true });
    const start = await prompt(trigger);
    assert.ok(frames.slice(start).some(f => f.method === "notify" && f.message?.includes("自动新开会话续接")));
    assert.equal(frames.filter(f => f.type === "manual_compaction_start").length, 0);
    assert.equal(frames.slice(start).filter(f => f.type === "agent_start").length, 1);
    const at = frames.length;
    // No command, simulated key or extra prompt after the cap.
    await waitFor(f => f.type === "message_end" && f.message?.content?.[0]?.text === "HANDOFF_OK", at);
    await waitFor(f => f.type === "agent_end", at);
    const after = (await command("get_state")).response.data.sessionId;
    assert.ok(before && after && before !== after);
    assert.equal(frames.slice(at).filter(f => f.type === "agent_start").length, 1);
    const { response } = await command("get_entries");
    const entries = Array.isArray(response.data) ? response.data : response.data.entries;
    assert.equal(entries.some(e => e.message?.stopReason === "error"), false);
    const next = await prompt("inspect-history");
    const reply = frames.slice(next).find(f => f.type === "message_end" && f.message.role === "assistant");
    const { users, replies } = JSON.parse(reply.message.content[0].text);
    assert.equal(users.filter(text => text.endsWith("step-1")).length, 1);
    assert.equal(users.filter(text => text === trigger).length, 1);
    assert.deepEqual(replies, ["HANDOFF_OK"]);
  }
}

test("real omp waits for a running subagent on cumulative cap and carries its result", { timeout: 30000 }, () =>
  runOmp([], async ({ command, frames, prompt, waitFor }) => {
    await prompt("step-1");
    const before = (await command("get_state")).response.data.sessionId;
    const start = await prompt("trigger-worker-cap");
    await waitFor(f => f.type === "message_end" && f.message?.content?.[0]?.text === "WORKER_HANDOFF_OK", start);
    assert.ok(frames.slice(start).some(f => f.method === "notify" && f.message.includes("等待后台任务")));
    const after = (await command("get_state")).response.data.sessionId;
    assert.ok(before && after && before !== after);
    assert.equal(frames.filter(f => f.type === "manual_compaction_start").length, 0);
  }));

test("real omp stops when the first request after cumulative handoff hits the same cap", { timeout: 30000 }, () =>
  runOmp([], async ({ command, frames, prompt, waitFor }) => {
    const before = (await command("get_state")).response.data.sessionId;
    const start = await prompt("trigger-double-cap");
    await waitFor(f => f.method === "notify" && f.message?.includes("停止自动续接"), start);
    const after = (await command("get_state")).response.data.sessionId;
    assert.notEqual(after, before);
    assert.equal(frames.slice(start).filter(f => f.type === "agent_start").length, 2);
    assert.equal(frames.slice(start).filter(f => f.type === "message_end" && f.message?.stopReason === "error").length, 2);
  }));

test("real omp keeps the parent when a native task hits its own cumulative cap", { timeout: 30000 }, () =>
  runOmp(["--tools", "read,task"], async ({ command, frames, prompt, waitFor }) => {
    const before = (await command("get_state")).response.data.sessionId;
    const start = await prompt("run-child");
    await waitFor(f => f.type === "message_end" && f.message?.content?.[0]?.text === "CHILD_RECOVERED", start);
    const results = frames.slice(start).filter(f => f.type === "message_end" && f.message?.customType === "async-result");
    assert.equal(results.length, 1);
    assert.equal(results[0].message.details.jobs[0].status, "failed");
    assert.match(results[0].message.content, /本会话累计调用已达 100 次上限/);
    assert.equal((await command("get_state")).response.data.sessionId, before);
    assert.equal(frames.slice(start).some(f => f.method === "notify" && f.message?.includes("自动新开")), false);
  }));
for (const trigger of ["trigger-limit", "trigger-limit-retryable"]) {
  test(`real omp serializes slow compaction with retry enabled: ${trigger}`, { timeout: 30000 }, () => runOmp([], scenario));

  async function scenario({ command, frames, prompt, waitFor }) {
    await prompt("seed");
    for (const text of ["trigger-network", "trigger-balance", "trigger-model"]) await prompt(text);
    assert.equal(frames.filter(f => f.type === "manual_compaction_start").length, 0);

    await command("set_auto_retry", { enabled: true });
    const start = await prompt(trigger);
    const compacted = await waitFor(f => f.type === "manual_compaction_end", start);
    const compactedAt = frames.indexOf(compacted);
    assert.equal(compacted.aborted, false, JSON.stringify(compacted));
    assert.equal(compacted.errorMessage, undefined, JSON.stringify(compacted));
    const { response } = await command("get_entries");
    const entries = Array.isArray(response.data) ? response.data : response.data.entries;
    const compactions = entries.filter(entry => entry.type === "compaction");
    assert.equal(compactions.length, 1);
    assert.match(compactions[0].summary, /TURNFLOW_TEST_SUMMARY/);
    assert.ok(compactions[0].firstKeptEntryId);
    assert.equal(frames.slice(start, compactedAt + 1).filter(f => f.type === "agent_start").length, 1,
      "the rejected request must not be retried before or during slow compaction");

    await waitFor(f => f.type === "message_end" && f.message?.role === "assistant" &&
      f.message?.content?.some(b => b.type === "text" && b.text === "TURNFLOW_TEST_SUMMARY: Preserve the established task; the last request reached its session turn limit."),
      start);
    assert.equal(frames.filter(f => f.type === "agent_start").length, 6, "compaction should auto-continue once");
    assert.equal(frames.filter(f => f.type === "manual_compaction_start").length, 1);
    const network = await prompt("retry-network-once");
    assert.ok(frames.slice(network).some(f => f.type === "auto_retry_start"),
      "ordinary network-error retry must remain enabled");
    assert.ok(frames.slice(network).some(f => f.type === "message_end" &&
      f.message?.content?.some(b => b.type === "text" && b.text === "NETWORK_RECOVERED")));
    assert.equal(frames.filter(f => f.type === "manual_compaction_start").length, 1);
    console.log(`trigger=${trigger}, slow-compact=1, stale-request-retry=0, network-retry=ok, summary-replay=ok`);
  }
}

test("real omp folds only the outbound request and keeps the full local branch", { timeout: 30000 }, () =>
  runOmp(["--turnflow", "turnflow-test:4:2"], async ({ command, frames, prompt }) => {
    for (let i = 1; i <= 5; i++) await prompt(`step-${i}`);
    const start = await prompt("inspect-history");
    const answer = frames.slice(start).find(f => f.type === "message_end" && f.message.role === "assistant");
    const { firstUnchanged, users, replies } = JSON.parse(answer.message.content[0].text);
    assert.equal(firstUnchanged, true, "keep the complete original prompt including any host reminder");
    assert.match(users[0], /step-1$/);
    assert.deepEqual(users.slice(1), ["step-2", "step-3", "step-4", "step-5", "inspect-history"]);
    assert.match(replies[0], /前 2 轮[\s\S]*done-1[\s\S]*done-2/);
    assert.deepEqual(replies.slice(1), ["done-3", "done-4", "done-5"]);
    const { response } = await command("get_entries");
    const entries = Array.isArray(response.data) ? response.data : response.data.entries;
    const local = entries.filter(e => e.type === "message" && e.message.role === "assistant");
    assert.deepEqual(local.slice(0, 5).map(e => e.message.content[0].text),
      ["done-1", "done-2", "done-3", "done-4", "done-5"]);
    assert.equal(entries.some(e => e.type === "compaction"), false);
    assert.equal(frames.filter(f => f.type === "agent_start").length, 6);
  }));

test("real omp reads the same provider default in two separate workspaces", { timeout: 30000 }, async t => {
  const agentDir = await mkdtemp(join(tmpdir(), "turnflow-profile-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  await writeFile(join(agentDir, "turnflow.json"), JSON.stringify({ "turnflow-test": { max: 4, keep: 2 } }));
  const workspaces = new Set();
  for (let i = 0; i < 2; i++) {
    await runOmp([], async ({ workspace, frames, prompt }) => {
      workspaces.add(workspace);
      for (let n = 1; n <= 5; n++) await prompt(`step-${n}`);
      const start = await prompt("inspect-history");
      const answer = frames.slice(start).find(f => f.type === "message_end" && f.message.role === "assistant");
      const { replies } = JSON.parse(answer.message.content[0].text);
      assert.match(replies[0], /前 2 轮/);
      assert.deepEqual(replies.slice(1), ["done-3", "done-4", "done-5"]);
    }, agentDir);
  }
  assert.equal(workspaces.size, 2);
});

test("real omp can continue from a tool across the folding boundary", { timeout: 30000 }, () =>
  runOmp(["--turnflow", "turnflow-test:4:2"], async ({ frames, prompt, workspace }) => {
    await writeFile(join(workspace, "proof.txt"), "TURNFLOW_READ_OK");
    for (const text of ["run-read", "step-3", "step-4", "run-read"]) await prompt(text);
    const start = await prompt("inspect-history");
    const answer = frames.slice(start).find(f => f.type === "message_end" && f.message.role === "assistant");
    const { replies, calls, results } = JSON.parse(answer.message.content[0].text);
    assert.equal(frames.filter(f => f.type === "tool_execution_end" && !f.isError).length, 2);
    assert.match(replies[0], /前 4 轮[\s\S]*read:ok/);
    assert.doesNotMatch(replies[0], /TURNFLOW_READ_OK/);
    assert.deepEqual(calls, ["read_2"]);
    assert.deepEqual(results, ["read_2"]);
    assert.equal(replies.at(-1), "read-complete");
  }));
