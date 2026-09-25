// buildIntent — does an @mention ask the DA to BUILD / change something (→ the build
// surface: research, propose a plan, a human approves it with ▶️ Build it) or to answer?
//
// Why this exists (2026-09-25, thread 1788795662.799399): once a thread has a chat
// session, every follow-up resumed the read-only desk chat and nothing checked for a
// build, so "copy the hub via its Template URL and apply the CSS" and then "Proceed
// with the build" were refused three times with no way forward. wantsBuild() now runs
// on follow-ups too. It only looks at text the agent TYPED (never forwarded customer
// text), treats how-to questions and drafting requests as answers, and never builds
// by itself: the build surface still stops at a plan for approval.

// First-turn heuristic (unchanged since it shipped; also used by /mio-da).
function looksLikeBuild(text) {
  const t = String(text || "").toLowerCase();
  return /\b(build|create|set ?up|add|make|configure|design|generate)\b/.test(t) &&
    /\b(page|section|hub|playlist|menu|nav|onboarding|faq|tier|price|pricing|content|course|community|space|segment|achievement|badge)\b/.test(t);
}

// An explicit go-ahead for a build that was just discussed.
const GO_AHEAD = /\b(proceed with (the |this )?build|go ahead (and|with) (the |this )?build|(run|start|do|kick off) (the|this) build|build it( now)?)\b/i;

// A mention asking to re-run/build the plan already approved in this thread.
function isRerunRequest(text) {
  return /\b(re-?run|run it( again)?|build it( again)?|rebuild|re-?execute|redo|do it again|try again)\b/i.test(String(text || "")) || GO_AHEAD.test(String(text || ""));
}

const VERBS = /\b(build|create|set ?up|add|make|configure|design|generate|copy|duplicate|clone|import|apply|install|paste)\b/;
const NOUNS = /\b(page|section|hub|playlist|menu|nav|onboarding|faq|tier|price|pricing|content|course|community|space|segment|achievement|badge|css|stylesheet|theme|template|register|checkout|login)\b/;
// Asking HOW / WHETHER is a question. "can you / could you / would you / please" are requests.
const QUESTION = /^\s*(how|why|what|where|when|which|who|is it|is there|are there|does|do|did|should|will it|would it|can (i|we|they|he|she|it|the|a|this)|could (i|we|they|he|she|it))\b/i;
const DRAFTING = /\b(draft|reply|respond|response|email (them|him|her|the customer)|write (a|the|an) )/i;

function wantsBuild(typed) {
  const t = String(typed || "").trim();
  if (!t) return false;
  if (GO_AHEAD.test(t)) return true;
  if (QUESTION.test(t) || DRAFTING.test(t)) return false;
  const l = t.toLowerCase();
  return VERBS.test(l) && NOUNS.test(l);
}

module.exports = { looksLikeBuild, isRerunRequest, wantsBuild, GO_AHEAD };
