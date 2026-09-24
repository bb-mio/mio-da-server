// The review loop: gate -> review -> (one) revision -> re-review -> thread block.
// Each case pins a fix over agentUniverse's PEER: the critique reaches the retry, the
// retry is capped at one, and a surviving disagreement is shown, not swallowed.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const LOG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rl-")), "codex-review.jsonl");
process.env.CODEX_REVIEW_LOG = LOG;
process.env.CODEX_OPENAI_API_KEY = "sk-test-000000000000000000";
process.env.CODEX_REVIEW = "1";
delete process.env.CODEX_REVIEW_DEEP;

const { runReviewLoop, formatReviewBlock, critiqueForRerun } = require("./reviewLoop");

const ok = (over = {}) => ({ status: "ok", verdict: "pass", passed: true, score: 90, summary: "Fine.", issues: [], missed_hypotheses: [], unanswered: [], model: "gpt-5.5", ...over });
const bad = ok({ verdict: "revise", passed: false, score: 45, summary: "Unsupported negative claim.",
  issues: [{ severity: "high", claim: "No native T&C feature", problem: "KB says hubs have Terms of Service with acceptance", evidence_needed: "GET /api/hub/{hash}/policies" }],
  missed_hypotheses: ["The feature exists under Hub settings"], unanswered: [] });

function stubReviewer(results) {
  const calls = [];
  const fn = async (args) => { calls.push(args); return results[Math.min(calls.length - 1, results.length - 1)]; };
  fn.calls = calls;
  return fn;
}
const lastLog = () => JSON.parse(fs.readFileSync(LOG, "utf8").trim().split("\n").pop());

const CLEAN = { question: "How do I add a page?", answer: "Customize, then Add Page. https://help.membership.io/add-pages" };
const RISKY = { question: "Members must accept our terms and conditions at registration", answer: "Root cause: feature gap, the capability doesn't exist." };

test("quick mode below the threshold skips the reviewer entirely", async () => {
  const reviewer = stubReviewer([ok()]);
  const r = await runReviewLoop({ mode: "quick", ...CLEAN, reviewer });
  assert.strictEqual(r.skipped, "below-threshold");
  assert.strictEqual(reviewer.calls.length, 0);
  assert.strictEqual(r.block, "");
  assert.strictEqual(lastLog().outcome, "skipped-below-threshold");
});

test("deep mode is always reviewed, even on a clean answer", async () => {
  const reviewer = stubReviewer([ok()]);
  const r = await runReviewLoop({ mode: "deep", ...CLEAN, reviewer });
  assert.strictEqual(reviewer.calls.length, 1);
  assert.strictEqual(reviewer.calls[0].mode, "deep");
  assert.ok(r.block.includes("✅ agrees"));
});

test("a pass does not trigger a revision", async () => {
  const reviewer = stubReviewer([ok()]);
  let reran = false;
  const r = await runReviewLoop({ mode: "quick", ...RISKY, reviewer, rerun: async () => { reran = true; return "x"; } });
  assert.strictEqual(reran, false);
  assert.strictEqual(r.revised, false);
  assert.strictEqual(r.answer, RISKY.answer);
});

test("a dispute feeds the critique into ONE revision, then re-reviews it", async () => {
  const reviewer = stubReviewer([bad, ok({ score: 86 })]);
  const seen = [];
  const r = await runReviewLoop({ mode: "quick", ...RISKY, reviewer, rerun: async (critique) => { seen.push(critique); return { answer: "Hubs DO have a native Terms of Service with required acceptance.", evidence: "[1] GET policies -> tos" }; } });
  assert.strictEqual(seen.length, 1);
  assert.ok(seen[0].includes("No native T&C feature") && seen[0].includes("GET /api/hub/{hash}/policies"));
  assert.strictEqual(reviewer.calls.length, 2);
  assert.strictEqual(reviewer.calls[1].evidence, "[1] GET policies -> tos");
  assert.strictEqual(r.revised, true);
  assert.ok(r.answer.startsWith("Hubs DO have"));
  assert.ok(r.block.includes("agrees after one revision") && r.block.includes("45 → 86/100"));
  assert.ok(r.block.includes("Corrected after the first pass flagged") && r.block.includes("No native T&C feature"));
  const entry = lastLog();
  assert.strictEqual(entry.outcome, "pass");
  assert.strictEqual(entry.rounds.length, 2);
});

test("a disagreement that survives the revision is shown, not swallowed", async () => {
  const reviewer = stubReviewer([bad, bad]);
  const r = await runReviewLoop({ mode: "deep", ...RISKY, reviewer, rerun: async () => "revised but still wrong" });
  assert.strictEqual(reviewer.calls.length, 2, "revision is capped at one round");
  assert.ok(r.block.includes("even after one revision"));
  assert.ok(r.block.includes("No native T&C feature"));
  assert.strictEqual(lastLog().outcome, "disputed");
});

test("an unavailable reviewer posts the original answer, flagged as unreviewed", async () => {
  const reviewer = stubReviewer([{ status: "unavailable", reason: "timed out after 120s", model: "gpt-5.5" }]);
  let reran = false;
  const r = await runReviewLoop({ mode: "deep", ...RISKY, reviewer, rerun: async () => { reran = true; return "x"; } });
  assert.strictEqual(reran, false);
  assert.strictEqual(r.answer, RISKY.answer);
  assert.ok(r.block.includes("unavailable (timed out after 120s)"));
});

test("a failing rerun keeps the original answer and the first verdict", async () => {
  const reviewer = stubReviewer([bad]);
  const r = await runReviewLoop({ mode: "quick", ...RISKY, reviewer, rerun: async () => { throw new Error("claude stalled"); } });
  assert.strictEqual(r.revised, false);
  assert.strictEqual(r.answer, RISKY.answer);
  assert.ok(r.block.includes("has concerns"));
});

test("disabled (CODEX_REVIEW!=1) never calls the reviewer", async () => {
  process.env.CODEX_REVIEW = "0";
  const reviewer = stubReviewer([ok()]);
  const r = await runReviewLoop({ mode: "forced", ...RISKY, reviewer });
  process.env.CODEX_REVIEW = "1";
  assert.strictEqual(r.skipped, "disabled");
  assert.strictEqual(reviewer.calls.length, 0);
});

test("forced mode reviews even a clean answer", async () => {
  const reviewer = stubReviewer([ok()]);
  await runReviewLoop({ mode: "forced", ...CLEAN, reviewer });
  assert.strictEqual(reviewer.calls.length, 1);
});

test("critique and block formatting", () => {
  const c = critiqueForRerun(bad);
  assert.ok(c.startsWith("A second reviewer (Codex)"));
  assert.ok(c.includes("Explanations not yet ruled out: The feature exists under Hub settings"));
  assert.strictEqual(formatReviewBlock(null), "");
  assert.ok(formatReviewBlock({ status: "inconclusive", reason: "could not parse the verdict" }).includes("inconclusive"));
  assert.ok(formatReviewBlock(ok({ verdict: "fail", passed: false, score: 10 })).includes("❌ disagrees"));
});

test("the ChatGPT-backed CLI counts as enabled without an API key", async () => {
  const saved = { key: process.env.CODEX_OPENAI_API_KEY, b: process.env.CODEX_REVIEW_BACKEND };
  delete process.env.CODEX_OPENAI_API_KEY;
  process.env.CODEX_REVIEW_BACKEND = "cli";
  const reviewer = stubReviewer([ok()]);
  try { await runReviewLoop({ mode: "forced", ...CLEAN, reviewer }); }
  finally {
    process.env.CODEX_OPENAI_API_KEY = saved.key;
    if (saved.b === undefined) delete process.env.CODEX_REVIEW_BACKEND; else process.env.CODEX_REVIEW_BACKEND = saved.b;
  }
  assert.strictEqual(reviewer.calls.length, 1);
});
