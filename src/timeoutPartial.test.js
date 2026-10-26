// A timed-out run posts partial findings with a disclaimer instead of "couldn't finish"
// (Brandon, 2026-10-26). These pin the three write-up tiers and the runner wiring.
const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const tp = require("./timeoutPartial");
const { createEvidenceLog } = require("./evidence");

const entries = (n) => Array.from({ length: n }, (_, i) => ({
  n: i + 1, name: "Bash", description: `check ${i + 1}`, call: `node nova-ro.mjs /x/${i + 1}`, result: `value ${i + 1}\nmore`, isError: false,
}));

test("disclaimer names the limit and says the findings are partial", () => {
  assert.match(tp.disclaimer(12 * 60 * 1000, "resume"), /Timed out after 12 min\. These are partial findings, not a finished answer\./);
  assert.match(tp.disclaimer(45000, "evidence"), /Timed out after 45s/);
  assert.match(tp.disclaimer(720000, "trail"), /write-up step failed too/);
  assert.ok(!/—/.test(tp.disclaimer(720000, "resume") + tp.disclaimer(720000, "trail")), "no em dashes in the disclaimer");
});

test("isTimeout: the runner's timedOut flag or a timed-out message, never a stall", () => {
  assert.ok(tp.isTimeout(Object.assign(new Error("x"), { timedOut: true })));
  assert.ok(tp.isTimeout(new Error("engineer run timed out")));
  assert.ok(!tp.isTimeout(Object.assign(new Error("model stalled (no output)"), { stalled: true })));
  assert.ok(!tp.isTimeout(new Error("claude usage limit")));
  assert.ok(!tp.isTimeout(null));
});

test("tier 1: resumes the same session, tools-off prompt, one call", async () => {
  const calls = [];
  const r = await tp.recoverPartial({
    limitMs: 720000, sessionId: "sess-1", question: "Why is Community missing?", entries: entries(3),
    spawn: {
      resume: async (sid, prompt, t) => { calls.push({ sid, prompt, t }); return "Confirmed: enterprise plan has no discussions entitlement."; },
      fresh: async () => { throw new Error("should not run"); },
    },
  });
  assert.strictEqual(r.source, "resume");
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].sid, "sess-1");
  assert.match(calls[0].prompt, /Do NOT call any tools/);
  assert.ok(calls[0].t.timeoutMs > 0 && calls[0].t.stallMs > 0);
  assert.ok(r.text.startsWith("⏱️ *Timed out after 12 min."));
  assert.ok(r.text.includes("no discussions entitlement"));
});

test("tier 2: the resume fails, so a fresh run writes up from the newest evidence", async () => {
  let freshPrompt = "";
  const r = await tp.recoverPartial({
    limitMs: 720000, sessionId: "sess-1", question: "Why is Community missing?", entries: entries(5),
    spawn: {
      resume: async () => { throw new Error("No conversation found with session ID"); },
      fresh: async (p) => { freshPrompt = p; return "Unverified: likely a plan entitlement."; },
    },
  });
  assert.strictEqual(r.source, "evidence");
  assert.ok(freshPrompt.includes("Why is Community missing?"));
  assert.ok(freshPrompt.includes("check 5") && freshPrompt.includes("value 5"));
  assert.ok(r.text.startsWith("⏱️ *Timed out after 12 min."));
});

test("a usage-limit notice or blank write-up counts as a failure, not findings", async () => {
  const r = await tp.recoverPartial({
    limitMs: 720000, sessionId: "s", entries: entries(2),
    spawn: { resume: async () => "You've hit your weekly limit", fresh: async () => "   " },
    isBad: (t) => /weekly limit/.test(t),
  });
  assert.strictEqual(r.source, "trail");
});

test("tier 3: both write-ups fail, so it posts the last checks it ran, newest last", async () => {
  const list = entries(20);
  list[19] = { ...list[19], result: null };
  list[18] = { ...list[18], isError: true, result: "HTTP 400 bad request" };
  const r = await tp.recoverPartial({
    limitMs: 720000, sessionId: "s", entries: list,
    spawn: { resume: async () => { throw new Error("x"); }, fresh: async () => { throw new Error("y"); } },
  });
  assert.strictEqual(r.source, "trail");
  assert.match(r.text, /write-up step failed too/);
  assert.match(r.text, /Last 12 of 20 checks/);
  assert.ok(!r.text.includes("check 8 "), "older checks beyond the last 12 are dropped");
  assert.match(r.text, /9\. check 9 → value 9/);
  assert.match(r.text, /19\. check 19 → error: HTTP 400/);
  assert.match(r.text, /20\. check 20 → no result yet/);
});

test("no session and no checks yet: skips both write-ups and says so", async () => {
  let ran = 0;
  const r = await tp.recoverPartial({ limitMs: 60000, entries: [], spawn: { resume: async () => { ran++; }, fresh: async () => { ran++; } } });
  assert.strictEqual(ran, 0);
  assert.strictEqual(r.source, "trail");
  assert.match(r.text, /hadn't run any checks yet/);
});

test("evidenceTail keeps the NEWEST calls within the budget", () => {
  const big = entries(50).map((e) => ({ ...e, result: "x".repeat(900) }));
  const tail = tp.evidenceTail(big, 5000);
  assert.ok(tail.includes("[50]"));
  assert.ok(!tail.includes("[1] "));
  assert.match(tail, /earlier tool call\(s\) not shown/);
});

test("evidence.entries(): call order, description kept, secrets redacted", () => {
  const log = createEvidenceLog();
  log.onEvidence({ kind: "call", id: "a", name: "Bash", input: { command: "curl -H 'Authorization: Bearer abc.def.ghi' https://x", description: "Fetch the hub" } });
  log.onEvidence({ kind: "call", id: "b", name: "Read", input: { file_path: "/x/agent.md" } });
  log.onEvidence({ kind: "result", id: "a", content: "token=supersecretvalue ok" });
  const e = log.entries();
  assert.deepStrictEqual(e.map((x) => x.n), [1, 2]);
  assert.strictEqual(e[0].description, "Fetch the hub");
  assert.ok(!e[0].call.includes("abc.def.ghi"));
  assert.ok(!e[0].result.includes("supersecretvalue"));
  assert.strictEqual(e[1].result, null);
});

// ---- runner wiring, with a fake `claude` process ----

// Each spawn gets the next script: { lines: [...stream-json events], hang: true } never
// finishes (so the run times out); otherwise it emits the lines and closes.
function fakeClaude(scripts) {
  const cp = require("child_process");
  const real = cp.spawn;
  const seen = [];
  cp.spawn = (cmd, args) => {
    const script = scripts[seen.length] || { lines: [] };
    seen.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write() {}, end() {} };
    child.pid = 4242;
    child.kill = () => {};
    setImmediate(() => {
      for (const l of script.lines) child.stdout.emit("data", JSON.stringify(l) + "\n");
      if (!script.hang) child.emit("close", 0);
    });
    return child;
  };
  return { seen, restore: () => { cp.spawn = real; } };
}

const RUN_EVENTS = [
  { type: "system", subtype: "init", session_id: "sess-abc" },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "node lookup.js marion@x.com", description: "Look up the account" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "plan: enterprise-USD-Yearly" }] } },
];

test("runMioVaRaw: a timed-out run with partialOnTimeout resumes its session and returns partial findings", async (t) => {
  const fake = fakeClaude([{ lines: RUN_EVENTS, hang: true }, { lines: [{ type: "result", result: "Confirmed: on enterprise-USD-Yearly." }] }]);
  t.after(fake.restore);
  const { runMioVaRaw } = require("./mioVaRunner");
  let info = null, sid = null;
  const out = await runMioVaRaw("question", { timeoutMs: 150, noFallback: true, fallbackText: "question", partialOnTimeout: true, onTimedOut: (i) => { info = i; }, onSessionId: (s) => { sid = s; } });
  assert.ok(out.startsWith("⏱️ *Timed out after 1s. These are partial findings"), out);
  assert.ok(out.includes("Confirmed: on enterprise-USD-Yearly."));
  assert.deepStrictEqual({ source: info.source, steps: info.steps }, { source: "resume", steps: 1 });
  assert.strictEqual(sid, "sess-abc", "the caller still learns the session id");
  const resumeArgs = fake.seen[1].join(" ");
  assert.match(resumeArgs, /-p --resume sess-abc/);
  assert.match(resumeArgs, /--max-turns 1/);
});

test("runMioVaRaw: without partialOnTimeout a timeout still throws (fast lane, revision rounds)", async (t) => {
  const fake = fakeClaude([{ lines: RUN_EVENTS, hang: true }]);
  t.after(fake.restore);
  const { runMioVaRaw } = require("./mioVaRunner");
  await assert.rejects(runMioVaRaw("q", { timeoutMs: 100, noFallback: true }), /timed out/);
  assert.strictEqual(fake.seen.length, 1, "no write-up spawn");
});

test("runMioVaRaw: when the resume fails, the no-tools write-up runs from the evidence", async (t) => {
  const fake = fakeClaude([
    { lines: RUN_EVENTS, hang: true },
    { lines: [] }, // resume exits without a result
    { lines: [{ type: "result", result: "Unverified: probably the plan." }] },
  ]);
  t.after(fake.restore);
  const { runMioVaRaw } = require("./mioVaRunner");
  let info = null;
  const out = await runMioVaRaw("q", { timeoutMs: 150, noFallback: true, fallbackText: "q", partialOnTimeout: true, onTimedOut: (i) => { info = i; } });
  assert.strictEqual(info.source, "evidence");
  assert.ok(out.includes("Unverified: probably the plan."));
  const freshArgs = fake.seen[2].join(" ");
  assert.ok(!/--resume/.test(freshArgs));
  assert.match(freshArgs, /--tools "" --strict-mcp-config/);
});

test("engineer spawnWithRetry: same partial path, resume after the timeout", async (t) => {
  const fake = fakeClaude([{ lines: RUN_EVENTS, hang: true }, { lines: [{ type: "result", result: "Root cause (confirmed): no discussions entitlement." }] }]);
  t.after(fake.restore);
  process.env.ENGINEER_TIMEOUT_MS = "150";
  delete require.cache[require.resolve("./engineerRunner")];
  t.after(() => { delete process.env.ENGINEER_TIMEOUT_MS; delete require.cache[require.resolve("./engineerRunner")]; });
  const { spawnWithRetry } = require("./engineerRunner");
  let info = null;
  const out = await spawnWithRetry("issue", { noFallback: true, fallbackText: "issue", partialOnTimeout: true, onTimedOut: (i) => { info = i; } });
  assert.strictEqual(info.source, "resume");
  assert.ok(out.startsWith("⏱️ *Timed out after 1s."));
  assert.ok(out.includes("no discussions entitlement"));
  assert.match(fake.seen[1].join(" "), /-p --resume sess-abc/);
});
