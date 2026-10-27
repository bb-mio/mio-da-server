const test = require("node:test");
const assert = require("node:assert");
const { reviewWithGrok, extractJson } = require("./grokReviewer");

const verdict = { verdict: "revise", score: 60, summary: "Missed segments.", issues: [{ severity: "medium", claim: "No way to hide from search", problem: "Segment Access hides a playlist from search", evidence_needed: "https://help.membership.io/what-happens-when-i-add-segments-to-my-content" }], missed_hypotheses: ["Segments"], unanswered: [] };

test("Grok's JSON is found whether bare, fenced, or after a sentence", () => {
  assert.deepStrictEqual(extractJson(JSON.stringify(verdict)), verdict);
  assert.deepStrictEqual(extractJson("I'll check the help centre first.```json\n" + JSON.stringify(verdict) + "\n```"), verdict);
  assert.deepStrictEqual(extractJson("Checked.\n" + JSON.stringify(verdict)), verdict);
  assert.strictEqual(extractJson("no json here"), null);
});

test("a verdict comes back in Codex's shape; customer emails never reach Grok", async () => {
  let sent = "";
  const r = await reviewWithGrok({ question: "From amy@example.com: can I hide pages from search?", answer: "Not possible." }, { ask: async (p) => { sent = p; return { text: JSON.stringify(verdict) }; } });
  assert.strictEqual(r.status, "ok");
  assert.strictEqual(r.passed, false);
  assert.strictEqual(r.issues[0].severity, "medium");
  assert.deepStrictEqual(r.missed_hypotheses, ["Segments"]);
  assert.ok(!sent.includes("amy@example.com"));
  assert.match(sent, /From \[email\]: can I hide pages/);
  assert.match(sent, /Search help\.membership\.io/);
});

test("Grok down or unreadable is unavailable/inconclusive, never a pass", async () => {
  assert.deepStrictEqual((({ status, reason }) => ({ status, reason }))(await reviewWithGrok({ question: "q", answer: "a" }, { ask: async () => ({ error: "timed out after 180s" }) })), { status: "unavailable", reason: "Grok: timed out after 180s" });
  assert.strictEqual((await reviewWithGrok({ question: "q", answer: "a" }, { ask: async () => ({ text: "Looks fine to me" }) })).status, "inconclusive");
  assert.strictEqual((await reviewWithGrok({ question: "q", answer: "  " })).status, "unavailable");
  const pass = await reviewWithGrok({ question: "q", answer: "a" }, { ask: async () => ({ text: JSON.stringify({ ...verdict, verdict: "pass", issues: [] }) }) });
  assert.strictEqual(pass.passed, true);
});

test("reviews ask Grok for low reasoning effort (the 3-minute timeouts, 2026-10-27)", async () => {
  let opts;
  await reviewWithGrok({ question: "q", answer: "a" }, { ask: async (p, o) => { opts = o; return { text: '{"verdict":"pass","score":90,"summary":"ok","issues":[]}' }; } });
  assert.equal(opts.effort, "low");
  assert.equal(opts.timeoutMs, 180000);
});
