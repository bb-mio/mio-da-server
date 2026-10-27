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
function codexEnabled() {
  if (process.env.CODEX_REVIEW !== "1") return false;
  return (process.env.CODEX_REVIEW_BACKEND || "").toLowerCase() === "cli" || !!process.env.CODEX_OPENAI_API_KEY;
}
// Grok's gap check (src/grokReviewer.js) runs beside Codex when GROK_REVIEW=1 (Brandon, 2026-10-27).
const grokEnabled = () => process.env.GROK_REVIEW === "1";
function enabled() { return codexEnabled() || grokEnabled(); }

// The reviewers for this run, each with its own job. A caller's single `reviewer` (tests, old
// callers) stands alone as Codex.
function activeReviewers({ reviewer } = {}) {
  if (reviewer) return [{ name: "codex", label: "Codex", job: "checks claims against the evidence", fn: reviewer }];
  const list = [];
  if (codexEnabled()) list.push({ name: "codex", label: "Codex", job: "checks claims against the evidence", fn: reviewWithCodex });
  if (grokEnabled()) list.push({ name: "grok", label: "Grok", job: "checks for gaps: the question actually asked, other ways to the goal, contradictions with the help centre", fn: (a) => require("./grokReviewer").reviewWithGrok(a) });
  return list;
}

// Several reviews → one verdict: it passes only when every reviewer that answered agrees; their
// issues are merged, each tagged with who raised it. One reviewer → its own review, unchanged.
function combine(parts) {
  if (parts.length === 1) return { ...parts[0].review, parts };
  const ok = parts.filter((p) => p.review.status === "ok");
  if (!ok.length) return { ...parts[0].review, reason: parts.map((p) => `${p.label}: ${p.review.reason}`).join("; "), parts };
  const open = ok.filter((p) => !p.review.passed);
  return {
    status: "ok",
    passed: open.length === 0,
    verdict: open.length === 0 ? "pass" : open.some((p) => p.review.verdict === "fail") ? "fail" : "revise",
    score: Math.min(...ok.map((p) => p.review.score)),
    summary: open.map((p) => `${p.label}: ${p.review.summary}`).join(" "),
    issues: open.flatMap((p) => p.review.issues.map((i) => ({ ...i, reviewer: p.label }))),
    missed_hypotheses: open.flatMap((p) => p.review.missed_hypotheses),
    unanswered: open.flatMap((p) => p.review.unanswered),
    model: ok.map((p) => p.review.model).filter(Boolean).join(" + "),
    parts,
  };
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
  if (review && /^Grok: .*(signed in|log ?in|limit)/i.test(String(review.reason || ""))) {
    try { require("./uptimeLog").alert("grok_review", `🔎 The DA's Grok reviewer is down (${review.reason}), so answers are reviewed by Codex alone. If it's the sign-in: \`GROK_HOME=~/.mioda-grok grok login --device-auth\` on the Air.`, { cooldownMs: 24 * 3600 * 1000, quiet: true }); } catch {}
    return;
  }
  const hit = review && DOWN_ALERTS[review.reason];
  if (!hit) return;
  try { require("./uptimeLog").alert(hit[0], hit[1], { cooldownMs: 24 * 3600 * 1000, quiet: true }); } catch {}
}

// The revision prompt: the critique goes back to the investigator (the GRR-style fix).
function critiqueForRerun(review) {
  const parts = (review.parts || []).filter((p) => p.review.status === "ok" && !p.review.passed);
  if ((review.parts || []).length > 1) {
    const lines = ["Two reviewers checked your answer and raised the points below. Re-verify EACH one with a real check before concluding (look, don't infer). Keep what holds up, correct what doesn't, and say explicitly which points you confirmed and which you refuted. Do not just rephrase your previous answer."];
    for (const p of parts) {
      lines.push("", `${p.label} (${p.job}):`);
      p.review.issues.forEach((i, n) => lines.push(`${n + 1}. [${i.severity}] Claim: "${i.claim}". Problem: ${i.problem}${i.evidence_needed ? ` Check: ${i.evidence_needed}` : ""}`));
      if (p.review.missed_hypotheses.length) lines.push(`Not yet ruled out / other ways to the goal: ${p.review.missed_hypotheses.join("; ")}`);
      if (p.review.unanswered.length) lines.push(`Parts of the question not answered: ${p.review.unanswered.join("; ")}`);
    }
    return lines.join("\n");
  }
  const who = ((review.parts || [])[0] || {}).label || "Codex";
  const lines = [
    `A second reviewer (${who}) checked your answer and raised the points below. Re-verify EACH one with a real check before concluding. Keep what holds up, correct what doesn't, and say explicitly which points you confirmed and which you refuted. Do not just rephrase your previous answer.`,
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
  if ((review.parts || []).length > 1) return formatMultiBlock(review, { revised, firstReview });
  const who = ((review.parts || [])[0] || {}).label || "Codex";
  if (review.status === "unavailable") return `🧪 _${who} second opinion unavailable (${review.reason}). The answer above is unreviewed._`;
  if (review.status === "inconclusive") return `🧪 _${who} second opinion inconclusive (${review.reason}). Treat the answer above as unreviewed._`;
  const firstScore = revised && firstReview && firstReview.status === "ok" ? firstReview.score : null;
  const scoreText = `${firstScore != null ? `${firstScore} → ` : ""}${review.score}/100`;
  const head = review.passed
    ? `🧪 *${who} second opinion:* ✅ agrees${revised ? " after one revision" : ""} (${scoreText})`
    : `🧪 *${who} second opinion:* ${review.verdict === "fail" ? "❌ disagrees" : "⚠️ has concerns"}${revised ? " even after one revision" : ""} (${scoreText})`;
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

// Several reviewers: one head line on whether they agree, then a line each.
function formatMultiBlock(review, { revised = false, firstReview = null } = {}) {
  const names = review.parts.map((p) => p.label).join(" and ");
  const answered = review.parts.filter((p) => p.review.status === "ok");
  if (!answered.length) return `🧪 _Second opinions unavailable (${review.reason}). The answer above is unreviewed._`;
  const head = review.passed
    ? `🧪 *Second opinions:* ✅ ${answered.length === review.parts.length ? `${names} both agree` : `${answered.map((p) => p.label).join(" and ")} agrees`}${revised ? " after one revision" : ""}`
    : `🧪 *Second opinions:* ⚠️ still disputed${revised ? " after one revision" : ""}`;
  const lines = [head];
  const firstParts = Object.fromEntries(((firstReview && firstReview.parts) || []).map((p) => [p.name, p.review]));
  for (const p of review.parts) {
    const r = p.review, f = firstParts[p.name];
    if (r.status !== "ok") { lines.push(`• *${p.label}:* _unavailable (${r.reason})_`); continue; }
    const score = `${revised && f && f.status === "ok" && f.score !== r.score ? `${f.score} → ` : ""}${r.score}/100`;
    lines.push(`• *${p.label}* (${p.name === "grok" ? "gaps" : "evidence"}): ${r.passed ? "✅ agrees" : r.verdict === "fail" ? "❌ disagrees" : "⚠️ has concerns"} (${score})${r.passed ? "" : `: ${r.summary}`}`);
    if (!r.passed) for (const i of r.issues.slice(0, 2)) lines.push(`   ${ICON[i.severity] || "•"} *${i.claim}*: ${i.problem}${i.evidence_needed ? ` _Check: ${i.evidence_needed}_` : ""}`);
    if (r.passed && revised && f && f.status === "ok" && f.issues.length) lines.push(`   _Fixed after it flagged:_ ${f.issues.slice(0, 2).map((i) => i.claim).join("; ")}`);
  }
  return lines.join("\n");
}

const roundSummary = (r) => ({ status: r.status, verdict: r.verdict, passed: r.passed, score: r.score, issues: (r.issues || []).length, reason: r.reason, elapsedMs: r.elapsedMs, usage: r.usage });

// rerun(critiqueText) -> string | { answer, evidence }. One revision round, max.
async function runReviewLoop({
  mode = "quick", question = "", answer = "", evidence = "", toolCount = null, fallbackTier = null,
  rerun = null, onStatus = () => {}, log = () => {}, reviewer = null, reviewers = null, context = {},
} = {}) {
  const gate = scoreForReview({ question, answer, toolCount, fallbackTier });
  const base = { mode, gate: { score: gate.score, threshold: gate.threshold, signals: gate.signals.map((s) => s.key) }, ...context };
  if (!enabled()) return { answer, review: null, gate, skipped: "disabled", block: "" };

  const always = mode === "forced" || (mode === "deep" && process.env.CODEX_REVIEW_DEEP !== "gated");
  // Who gets a second opinion on its own (Brandon, 2026-10-27): every feasibility or implementation
  // question; never customer success work (it follows Karleigh's and Paulina's precedent instead,
  // successPrecedent.js); anything else only through the Second opinion button. Investigate deeper
  // stays always-reviewed. REVIEW_SCOPE=risk brings back the risk-score gate for quick answers.
  const kind = require("./requestKind").kindOf(question, { ticketType: context.ticketType });
  const byRisk = (process.env.REVIEW_SCOPE || "feasibility") === "risk";
  if (!always && !(byRisk ? gate.shouldReview : kind.feasibility)) {
    const why = byRisk ? "below-threshold" : kind.success ? "customer-success" : "not-feasibility";
    record({ ...base, outcome: `skipped-${why}` });
    return { answer, review: null, gate, skipped: why, block: "" };
  }

  const status = (t) => { try { onStatus(t); } catch {} };
  const reviewMode = mode === "deep" ? "deep" : "quick";
  const team = reviewers || activeReviewers({ reviewer });
  const names = team.map((r) => r.label).join(" and ");
  // Every reviewer at once; one that errors counts as unavailable, never as a pass.
  const reviewAll = async (ans, ev) => combine(await Promise.all(team.map(async (r) => ({
    name: r.name, label: r.label, job: r.job,
    review: await Promise.resolve().then(() => r.fn({ question, answer: ans, evidence: ev, mode: reviewMode })).catch((e) => ({ status: "unavailable", reason: `reviewer error: ${String(e && e.message).slice(0, 120)}` })),
  }))));
  status(`🧪 ${names} ${team.length > 1 ? "are" : "is"} reviewing the answer…`);
  const first = await reviewAll(answer, evidence);
  let review = first;
  let finalAnswer = answer;
  let revised = false;

  if (review.status === "ok" && !review.passed && typeof rerun === "function") {
    status(`🧪 ${team.length > 1 ? "The reviewers" : names} flagged ${review.issues.length || "some"} issue(s), re-verifying…`);
    try {
      const r2 = await rerun(critiqueForRerun(review));
      const a2 = typeof r2 === "string" ? r2 : r2 && r2.answer;
      if (a2 && String(a2).trim()) {
        finalAnswer = String(a2).trim();
        revised = true;
        status(`🧪 ${names} ${team.length > 1 ? "are" : "is"} re-checking the revision…`);
        review = await reviewAll(finalAnswer, (r2 && r2.evidence) || evidence);
      }
    } catch (e) {
      log(`codex revision round failed: ${e.message}`);
    }
  }

  for (const p of review.parts || [review]) alertIfReviewerDown(p.review || p);
  record({
    ...base,
    outcome: review.status !== "ok" ? review.status : review.passed ? "pass" : "disputed",
    revised,
    reviewers: team.map((r) => r.name),
    rounds: [first, ...(revised ? [review] : [])].map((r) => ((r.parts || []).length > 1 ? { ...roundSummary(r), parts: r.parts.map((p) => ({ name: p.name, ...roundSummary(p.review) })) } : roundSummary(r))),
    model: review.model,
  });
  return {
    answer: finalAnswer, review, firstReview: first, gate, revised,
    block: formatReviewBlock(review, { revised, firstReview: first }),
  };
}

module.exports = { runReviewLoop, formatReviewBlock, critiqueForRerun, enabled, combine, activeReviewers };
