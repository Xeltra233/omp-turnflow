import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

for (const trigger of ["trigger-limit", "trigger-limit-retryable"]) {
test(`real omp serializes slow compaction with retry enabled: ${trigger}`, { timeout: 30000 }, async () => {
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
    PI_CODING_AGENT_DIR: join(temporary, "config", "agent"),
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
      const timer = setTimeout(() => waiter.reject(new Error(`RPC timeout; frames=${JSON.stringify(frames)}; stderr=${stderr}`)), 10000);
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
  async function prompt(message) {
    const start = frames.length;
    const { id } = await command("prompt", { message });
    await waitFor(f => f.type === "prompt_result" && f.id === id, start);
    return start;
  }

  try {
    await waitFor(f => f.type === "ready");
    await command("set_auto_retry", { enabled: false });
    await command("set_auto_compaction", { enabled: false });
    await command("set_cache_warming", { mode: "off" });
    await prompt("seed");
    for (const text of ["trigger-network", "trigger-balance", "trigger-model"]) await prompt(text);
    assert.equal(frames.filter(f => f.type === "manual_compaction_start").length, 0);

    await command("set_auto_retry", { enabled: true });
    const start = await prompt(trigger);
    const compacted = await waitFor(f => f.type === "manual_compaction_end", start);
    assert.equal(compacted.aborted, false, JSON.stringify(compacted));
    assert.equal(compacted.errorMessage, undefined, JSON.stringify(compacted));
    const { response } = await command("get_entries");
    const entries = Array.isArray(response.data) ? response.data : response.data.entries;
    const compactions = entries.filter(entry => entry.type === "compaction");
    assert.equal(compactions.length, 1);
    assert.match(compactions[0].summary, /TURNFLOW_TEST_SUMMARY/);
    assert.ok(compactions[0].firstKeptEntryId);
    assert.equal(frames.filter(f => f.type === "agent_start").length, 5, "no automatic continuation");
    assert.equal(frames.slice(start).filter(f => f.type === "agent_start").length, 1,
      "the rejected request must not be retried before or during slow compaction");

    const resumed = await prompt("continue-manually");
    assert.ok(frames.slice(resumed).some(f => f.type === "message_end" &&
      f.message?.content?.some(b => b.type === "text" && b.text === "AFTER_COMPACTION")),
      "the real provider call must see the persisted summary");
    assert.equal(frames.filter(f => f.type === "manual_compaction_start").length, 1);
    assert.deepEqual(frames.filter(f => f.type === "extension_error"), []);
    const network = await prompt("retry-network-once");
    assert.ok(frames.slice(network).some(f => f.type === "auto_retry_start"),
      "ordinary network-error retry must remain enabled");
    assert.ok(frames.slice(network).some(f => f.type === "message_end" &&
      f.message?.content?.some(b => b.type === "text" && b.text === "NETWORK_RECOVERED")));
    assert.equal(frames.filter(f => f.type === "manual_compaction_start").length, 1);
    child.stdin.end();
    assert.deepEqual(await exited, { code: 0, signal: null }, stderr);
    console.log(`omp RPC: pid=${child.pid}, trigger=${trigger}, slow-compact=1, stale-request-retry=0, network-retry=ok, summary-replay=ok, exit=0`);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(temporary, { recursive: true, force: true });
  }
});
}
