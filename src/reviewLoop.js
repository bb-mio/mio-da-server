// reviewLoop — PEER-style Plan/Execute/Review with Codex as the reviewer, built
// natively rather than through agentUniverse (a Python framework: it would have meant a
// sidecar service wrapping both claude and codex for a ~30-line loop).
//
// Borrowed from PEER: separate roles on different model families (Claude executes,
// Codex reviews, so their blind spots overlap less) and a hard cap on retries.
// Fixed versus PEER, all three verified in its source:
//   1. the reviewer sees the evidence, not just the final text;
//   2. the critique is fed into the retry (PEER throws it away, so its retry is a re-roll);
//   3. a disagreement that survives the retry is shown in the thread (PEER silently
//      returns the last rejected answer).
//
// mode: "deep"   Investigate deeper: always reviewed (CODEX_REVIEW_DEEP=gated to gate it)
//       "quick"  first-invoke answers: reviewed only when the gate says it's worth it
//       "forced" the on-demand button: always reviewed
const fs = require("fs");
const path = require("path");
const { scoreForReview } = require("./reviewGate");
const { reviewWithCodex } = require("./codexReviewer");

const LOG_PATH = () => process.env.CODEX_REVIEW_LOG || path.join(__dirname, "..", "data", "codex-review.jsonl");

// On when CODEX_REVIEW=1 and the chosen backend has what it needs: the ChatGPT-backed
// CLI checks its own sign-in per run; the API backend needs a key.
function enabled() {
  if (process.env.CODEX_REVIEW !== "1") return false;
  return (process.env.CODEX_REVIEW_BACKEND || "").toLowerCase() === "cli" || !!process.env.CODEX_OPENAI_API_KEY;
}

function record(entry) {
  try { fs.appendFileSync(LOG_PATH(), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n"); } catch {}
}

// One DM a day per cause when the reviewer is down, so it never fails silently.
const DOWN_ALERTS = {
  "OpenAI account has no API credits": ["codex_credits",
    "🧪 The DA's Codex reviewer is out of OpenAI API credits, so answers are going out unreviewed. Add credits at https://platform.openai.com/settings/organization/billing/"],
  "Codex ChatGPT sign-in expired": ["codex_signin",
    "🧪 The DA's Codex reviewer lost its ChatGPT sign-in, so answers are going out unreviewed. Re-run the device login on the Air: `CODEX_HOME=~/.mioda-codex-chatgpt codex login --device-auth`, then approve the code from your browser."],
  "ChatGPT Codex usage limit reached": ["codex_limit",
    "🧪 The DA's Codex reviewer hit your ChatGPT plan's Codex usage limit, so answers go out unreviewed until it resets."],
};

function alertIfReviewerDown(review) {
  const hit = review && DOWN_ALERTS[review.reason];
  if (!hit) return;
  try { require("./uptimeLog").alert(hit[0], hit[1], { cooldownMs: 24 * 3600 * 1000, quiet: true }); } catch {}
}

// The revision prompt: the critique goes back to the investigator (the GRR-style fix).
function critiqueForRerun(review) {
  const lines = [
    "A second reviewer (Codex) checked your answer against the evidence and raised the points below. Re-verify EACH one with a real check before concluding. Keep what holds up, correct what doesn't, and say explicitly which points you confirmed and which you refuted. Do not just rephrase your previous answer.",
  ];
  review.issues.forEach((i, n) => lines.push(`${n + 1}. [${i.severity}] Claim: "${i.claim}". Problem: ${i.problem}${i.evidence_needed ? ` Check: ${i.evidence_needed}` : ""}`));
  if (review.missed_hypotheses.length) lines.push("Explanations not yet ruled out: " + review.missed_hypotheses.join("; "));
  if (review.unanswered.length) lines.push("Parts of the question not answered: " + review.unanswered.join("; "));
  return lines.join("\n");
}

const ICON = { high: "🔴", medium: "🟠", low: "⚪" };

// The block posted under the answer. Agent-facing, not customer copy.
function formatReviewBlock(review, { revised = false, firstReview = null } = {}) {
  if (!review) return "";
  if (review.status === "unavailable") return `🧪 _Codex second opinion unavailable (${review.reason}). The answer above is unreviewed._`;
  if (review.status === "inconclusive") return `🧪 _Codex second opinion inconclusive (${review.reason}). Treat the answer above as unreviewed._`;
  const firstScore = revised && firstReview && firstReview.status === "ok" ? firstReview.score : null;
  const scoreText = `${firstScore != null ? `${firstScore} → ` : ""}${review.score}/100`;
  const head = review.passed
    ? `🧪 *Codex second opinion:* ✅ agrees${revised ? " after one revision" : ""} (${scoreText})`
    : `🧪 *Codex second opinion:* ${review.verdict === "fail" ? "❌ disagrees" : "⚠️ has concerns"}${revised ? " even after one revision" : ""} (${scoreText})`;
  const lines = [head];
  if (review.summary) lines.push(review.summary);
  // Show what the revision fixed, so the thread records the correction, not just the result.
  if (review.passed && firstScore != null && firstReview.issues.length) {
    lines.push("_Corrected after the first pass flagged:_");
    for (const i of firstReview.issues.slice(0, 3)) lines.push(`• ${i.claim}: ${i.problem}`);
  }
  if (!review.passed) {
    for (const i of review.issues.slice(0, 3)) lines.push(`• ${ICON[i.severity] || "•"} *${i.claim}*: ${i.problem}${i.evidence_needed ? ` _Check: ${i.evidence_needed}_` : ""}`);
    if (review.missed_hypotheses.length) lines.push(`• _Not ruled out:_ ${review.missed_hypotheses.slice(0, 2).join("; ")}`);
    if (review.unanswered.length) lines.push(`• _Unanswered:_ ${review.unanswered.slice(0, 2).join("; ")}`);
  }
  return lines.join("\n");
}

const roundSummary = (r) => ({ status: r.status, verdict: r.verdict, passed: r.passed, score: r.score, issues: (r.issues || []).length, reason: r.reason, elapsedMs: r.elapsedMs, usage: r.usage });

// rerun(critiqueText) -> string | { answer, evidence }. One revision round, max.
async function runReviewLoop({
  mode = "quick", question = "", answer = "", evidence = "", toolCount = null, fallbackTier = null,
  rerun = null, onStatus = () => {}, log = () => {}, reviewer = reviewWithCodex, context = {},
} = {}) {
  const gate = scoreForReview({ question, answer, toolCount, fallbackTier });
  const base = { mode, gate: { score: gate.score, threshold: gate.threshold, signals: gate.signals.map((s) => s.key) }, ...context };
  if (!enabled()) return { answer, review: null, gate, skipped: "disabled", block: "" };

  const always = mode === "forced" || (mode === "deep" && process.env.CODEX_REVIEW_DEEP !== "gated");
  if (!always && !gate.shouldReview) {
    record({ ...base, outcome: "skipped-below-threshold" });
    return { answer, review: null, gate, skipped: "below-threshold", block: "" };
  }

  const status = (t) => { try { onStatus(t); } catch {} };
  const reviewMode = mode === "deep" ? "deep" : "quick";
  status("🧪 Codex is reviewing the answer…");
  const first = await reviewer({ question, answer, evidence, mode: reviewMode });
  let review = first;
  let finalAnswer = answer;
  let revised = false;

  if (review.status === "ok" && !review.passed && typeof rerun === "function") {
    status(`🧪 Codex flagged ${review.issues.length || "some"} issue(s), re-verifying…`);
    try {
      const r2 = await rerun(critiqueForRerun(review));
      const a2 = typeof r2 === "string" ? r2 : r2 && r2.answer;
      if (a2 && String(a2).trim()) {
        finalAnswer = String(a2).trim();
        revised = true;
        status("🧪 Codex is re-checking the revision…");
        review = await reviewer({ question, answer: finalAnswer, evidence: (r2 && r2.evidence) || evidence, mode: reviewMode });
      }
    } catch (e) {
      log(`codex revision round failed: ${e.message}`);
    }
  }

  alertIfReviewerDown(review);
  record({
    ...base,
    outcome: review.status !== "ok" ? review.status : review.passed ? "pass" : "disputed",
    revised,
    rounds: [first, ...(revised ? [review] : [])].map(roundSummary),
    model: review.model,
  });
  return {
    answer: finalAnswer, review, firstReview: first, gate, revised,
    block: formatReviewBlock(review, { revised, firstReview: first }),
  };
}

module.exports = { runReviewLoop, formatReviewBlock, critiqueForRerun, enabled };
