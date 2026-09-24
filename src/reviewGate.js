// reviewGate — the cheap "is this answer worth a second opinion?" measure.
//
// Deterministic, no LLM call, so it adds zero latency to a DA run. It scores an
// answer on signals that go with a wrong or risky answer; on the first-invoke path
// (ticket drafts, @mentions, DMs) only answers at or above the threshold are raised
// to the Codex reviewer. Deep investigations are always reviewed, but the score is
// still computed and logged there too, so the threshold can be tuned from real data
// (data/codex-review.jsonl).
//
// The heaviest signal is a confident "that isn't possible / doesn't exist" answer:
// that is exactly how the DA told a customer the hub Terms of Service feature didn't
// exist (Jess Weiss, 2026-09-07), twice.

const DEFAULT_THRESHOLD = 40;

const NEGATIVE_CAPABILITY = new RegExp([
  String.raw`\bnot (?:currently )?possible\b`,
  String.raw`\bisn'?t possible\b`,
  String.raw`\b(?:does not|doesn'?t|do not|don'?t) (?:exist|support|allow|offer)\b`,
  String.raw`\bno (?:native|built[- ]?in)\b.{0,50}?\b(?:way|option|feature|setting|field|checkbox|capability|step|support)\b`,
  String.raw`\bthere(?: is|'s) no (?:way|option|feature|setting|native|built[- ]?in)\b`,
  String.raw`\bnot (?:supported|available|a feature)\b`,
  String.raw`\bisn'?t (?:supported|available)\b`,
  String.raw`\bcan(?:no|')t be (?:done|changed|set|configured|enabled|renamed)\b`,
  String.raw`\bfeature gap\b`,
  String.raw`\bcapability (?:does not|doesn'?t) exist\b`,
].join("|"), "i");

const UNCONFIRMED = /\bnot (?:yet )?confirmed\b|\bleading hypothesis\b|\bunverified\b|\bcould(?:n'?t| not) (?:confirm|verify|check|reproduce)\b|\bunable to (?:confirm|verify|check|reproduce)\b|\bconfidence:?\**\s*low\b|\blow confidence\b/i;
const MEDIUM_CONFIDENCE = /\bconfidence:?\**\s*medium\b/i;
const HEDGE = /\b(?:likely|probably|possibly|may be|might be|appears to|seems to|could be|presumably|suspect)\b/gi;
const ROOT_CAUSE_CLAIM = /\broot cause:?\**/i;
const HIGH_STAKES = /\b(?:refund|charged?|chargeback|billing|invoice|cancel(?:led|lation)?|deleted?|data loss|lost (?:all|my|their)|security|breach|hacked|legal|lawsuit|terms (?:and|&) conditions|gdpr|locked out|can'?t (?:log ?in|access|sign in)|launch(?:ing|es)?|deadline|urgent|asap|enterprise|churn)\b/i;

// Concrete, checkable evidence pointers: links, file:line, Sentry / Jira ids, commits.
const POINTERS = [
  /https?:\/\/[^\s>|)]+/g,
  /\b[\w./-]+\.(?:php|js|ts|vue|py|rb|go|json):\d+\b/g,
  /\bSEARCHIE-[A-Z0-9]+\b/g,
  /\b(?:SRCH|MIO)-\d+\b/g,
  /\bcommit\s+[0-9a-f]{7,40}\b/gi,
];

function countPointers(text) {
  const seen = new Set();
  for (const re of POINTERS) for (const m of String(text).match(re) || []) seen.add(m);
  return seen.size;
}

function snippet(text, re) {
  const m = String(text).match(re);
  if (!m) return "";
  const i = Math.max(0, m.index - 30);
  return String(text).slice(i, m.index + m[0].length + 30).replace(/\s+/g, " ").trim();
}

// input: { question, answer, toolCount?, fallbackTier? }
function scoreForReview({ question = "", answer = "", toolCount = null, fallbackTier = null } = {}, { threshold } = {}) {
  const th = Number(threshold ?? process.env.CODEX_REVIEW_THRESHOLD ?? DEFAULT_THRESHOLD);
  const signals = [];
  const add = (key, weight, detail) => signals.push({ key, weight, detail });

  if (NEGATIVE_CAPABILITY.test(answer)) add("negative_capability", 35, snippet(answer, NEGATIVE_CAPABILITY));
  if (UNCONFIRMED.test(answer)) add("unconfirmed", 25, snippet(answer, UNCONFIRMED));
  else if (MEDIUM_CONFIDENCE.test(answer)) add("medium_confidence", 10, "Confidence: medium");

  const hedges = (String(answer).match(HEDGE) || []).length;
  if (hedges >= 3) add("hedging", 10, `${hedges} hedge words`);

  const assertsCause = ROOT_CAUSE_CLAIM.test(answer) && !UNCONFIRMED.test(answer);
  const pointers = countPointers(answer);
  if (assertsCause && pointers < 2) add("thin_evidence", 20, `root cause asserted with ${pointers} evidence pointer(s)`);

  if (toolCount != null && toolCount < 3) add("from_memory", 15, `only ${toolCount} tool call(s)`);
  if (fallbackTier) add("backup_llm", 40, `answered by backup model (${fallbackTier})`);

  const stakes = `${question}\n${answer}`;
  if (HIGH_STAKES.test(stakes)) add("high_stakes", 15, snippet(stakes, HIGH_STAKES));

  const score = Math.min(100, signals.reduce((s, x) => s + x.weight, 0));
  return { score, threshold: th, shouldReview: score >= th, signals };
}

module.exports = { scoreForReview, countPointers, DEFAULT_THRESHOLD };
