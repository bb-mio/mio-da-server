// The evidence log is what lets the reviewer check claims instead of vibes: it pairs
// each tool call with its result, redacts secrets, and stays within a byte budget.
const test = require("node:test");
const assert = require("node:assert");
const { createEvidenceLog, resultText } = require("./evidence");

test("pairs calls with results in call order", () => {
  const log = createEvidenceLog();
  log.onEvidence({ kind: "call", id: "a", name: "Bash", input: { command: "node nova-ro.mjs /nova-api/files/5631238" } });
  log.onEvidence({ kind: "call", id: "b", name: "Read", input: { file_path: "/x/agent.md" } });
  log.onEvidence({ kind: "result", id: "a", content: "status_upload: media_processed" });
  log.onEvidence({ kind: "result", id: "b", content: [{ type: "text", text: "## Hub Policies" }] });
  const out = log.render();
  assert.ok(out.indexOf("[1] Bash: node nova-ro.mjs") < out.indexOf("[2] Read: /x/agent.md"));
  assert.ok(out.includes("media_processed"));
  assert.ok(out.includes("## Hub Policies"));
  assert.strictEqual(log.count(), 2);
});

test("redacts secrets in both the call and the result", () => {
  const log = createEvidenceLog();
  log.onEvidence({ kind: "call", id: "a", name: "Bash", input: { command: "curl -H 'Authorization: Bearer abc.def.ghi' https://app.membership.io/api/v2/me" } });
  log.onEvidence({ kind: "result", id: "a", content: "token=supersecretvalue ok" });
  const out = log.render();
  assert.ok(!out.includes("abc.def.ghi"));
  assert.ok(!out.includes("supersecretvalue"));
});

test("marks errored results and a call that never returned", () => {
  const log = createEvidenceLog();
  log.onEvidence({ kind: "call", id: "a", name: "Bash", input: { command: "ls" } });
  log.onEvidence({ kind: "call", id: "b", name: "Bash", input: { command: "false" } });
  log.onEvidence({ kind: "result", id: "b", content: "exit 1", isError: true });
  const out = log.render();
  assert.ok(out.includes("(no result captured)"));
  assert.ok(out.includes("(ERROR) exit 1"));
});

test("truncates long results and omits calls past the byte budget", () => {
  const log = createEvidenceLog({ maxBytes: 600, maxResultChars: 100 });
  for (let n = 0; n < 10; n++) {
    log.onEvidence({ kind: "call", id: String(n), name: "Bash", input: { command: `cmd ${n}` } });
    log.onEvidence({ kind: "result", id: String(n), content: "x".repeat(500) });
  }
  const out = log.render();
  assert.ok(out.includes("...[+400 chars]"));
  assert.ok(/\(\d+ more tool call\(s\) omitted for length\)/.test(out));
  assert.ok(out.length < 900);
});

test("resultText handles string, block array and junk", () => {
  assert.strictEqual(resultText("a"), "a");
  assert.strictEqual(resultText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]), "a\n\nb");
  assert.strictEqual(resultText(null), "");
});
