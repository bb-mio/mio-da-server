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
process.env.REVIEW_SCOPE = "risk"; // these cases pin the risk-score gate; reviewScope.test.js covers the default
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

// ── Codex + Grok together (Brandon, 2026-10-27): each round both review at once; the answer
// passes only when both agree; one revision with both critiques, then both re-check.
const two = (codexResults, grokResults) => {
  const codex = stubReviewer(codexResults), grok = stubReviewer(grokResults);
  return { codex, grok, reviewers: [
    { name: "codex", label: "Codex", job: "checks claims against the evidence", fn: codex },
    { name: "grok", label: "Grok", job: "checks for gaps", fn: grok },
  ] };
};
const gap = ok({ verdict: "revise", passed: false, score: 55, summary: "Missed the Import from Library route.",
  issues: [{ severity: "medium", claim: "Pages can't be reused", problem: "Uploaded Library files can go in many playlists via Import from Library", evidence_needed: "https://help.membership.io/add-customize-and-manage-content-playlists-in-your-hub" }],
  missed_hypotheses: ["Segments keep items out of search"], unanswered: [] });

test("two reviewers: both agree on the first pass, so no revision and one 'both agree' line", async () => {
  const t = two([ok()], [ok({ model: "grok" })]);
  let reran = false;
  const r = await runReviewLoop({ mode: "quick", ...RISKY, reviewers: t.reviewers, rerun: async () => { reran = true; return "x"; } });
  assert.strictEqual(reran, false);
  assert.strictEqual(t.codex.calls.length + t.grok.calls.length, 2);
  assert.match(r.block, /Second opinions:\* ✅ Codex and Grok both agree\n/);
  assert.match(r.block, /\*Codex\* \(evidence\): ✅ agrees/);
  assert.match(r.block, /\*Grok\* \(gaps\): ✅ agrees/);
});

test("Codex passes but Grok finds a gap: one revision gets Grok's critique, then BOTH re-check", async () => {
  const t = two([ok(), ok()], [gap, ok({ model: "grok" })]);
  let critique = "";
  const r = await runReviewLoop({ mode: "quick", ...RISKY, reviewers: t.reviewers, rerun: async (c) => { critique = c; return "Revised: Import from Library, and segments for search."; } });
  assert.match(critique, /^Two reviewers checked your answer/);
  assert.match(critique, /Grok \(checks for gaps\):\n1\. \[medium\] Claim: "Pages can't be reused"/);
  assert.match(critique, /Segments keep items out of search/);
  assert.doesNotMatch(critique, /Codex \(/, "a reviewer that passed adds nothing to the critique");
  assert.strictEqual(t.codex.calls.length, 2);
  assert.strictEqual(t.grok.calls.length, 2);
  assert.strictEqual(t.grok.calls[1].answer, "Revised: Import from Library, and segments for search.");
  assert.strictEqual(r.answer, "Revised: Import from Library, and segments for search.");
  assert.match(r.block, /✅ Codex and Grok both agree after one revision/);
  assert.match(r.block, /\*Grok\* \(gaps\): ✅ agrees \(55 → 90\/100\)\n   _Fixed after it flagged:_ Pages can't be reused/);
});

test("still disputed after the one revision: it posts, and says who disagrees about what", async () => {
  const t = two([ok(), ok()], [gap, gap]);
  const r = await runReviewLoop({ mode: "quick", ...RISKY, reviewers: t.reviewers, rerun: async () => "Revised but still wrong." });
  assert.strictEqual(r.answer, "Revised but still wrong.");
  assert.strictEqual(r.review.passed, false);
  assert.match(r.block, /^🧪 \*Second opinions:\* ⚠️ still disputed after one revision/);
  assert.match(r.block, /\*Grok\* \(gaps\): ⚠️ has concerns \(55\/100\): Missed the Import from Library route\.\n   🟠 \*Pages can't be reused\*/);
  assert.strictEqual(lastLog().outcome, "disputed");
  assert.deepStrictEqual(lastLog().reviewers, ["codex", "grok"]);
});

test("a reviewer that's down never counts as a pass or blocks the answer; the other one decides", async () => {
  const t = two([ok()], [{ status: "unavailable", reason: "Grok: timed out after 180s" }]);
  const r = await runReviewLoop({ mode: "quick", ...RISKY, reviewers: t.reviewers });
  assert.strictEqual(r.review.passed, true);
  assert.match(r.block, /✅ Codex agrees\n/);
  assert.match(r.block, /\*Grok:\* _unavailable \(Grok: timed out after 180s\)_/);
  const down = two([{ status: "unavailable", reason: "ChatGPT Codex usage limit reached" }], [{ status: "unavailable", reason: "Grok: x" }]);
  const r2 = await runReviewLoop({ mode: "quick", ...RISKY, reviewers: down.reviewers });
  assert.match(r2.block, /Second opinions unavailable \(Codex: ChatGPT Codex usage limit reached; Grok: Grok: x\)\. The answer above is unreviewed\./);
  const throws = two([ok()], []);
  throws.reviewers[1].fn = async () => { throw new Error("boom"); };
  assert.match((await runReviewLoop({ mode: "quick", ...RISKY, reviewers: throws.reviewers })).block, /\*Grok:\* _unavailable \(reviewer error: boom\)_/);
});

test("a single reviewer keeps today's block, under its own name", () => {
  const { combine } = require("./reviewLoop");
  const solo = combine([{ name: "grok", label: "Grok", review: ok() }]);
  assert.match(formatReviewBlock(solo), /^🧪 \*Grok second opinion:\* ✅ agrees \(90\/100\)/);
  assert.match(critiqueForRerun(combine([{ name: "grok", label: "Grok", review: bad }])), /^A second reviewer \(Grok\) checked your answer/);
});
