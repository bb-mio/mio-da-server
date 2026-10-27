// grokReviewer — the second reviewer's GAP check (Brandon, 2026-10-27: "Claude does initial run,
// reviews with Grok/Codex and gives feedback, then tries again/reverifies claims and asks for review
// again. If Grok/Codex agree, send the results").
//
// Codex checks the answer's claims against the evidence Claude gathered. Grok does a different job:
//   1. did the answer address the question actually asked, in the customer's terms?
//   2. is there another supported way to reach the customer's goal that it missed or ruled out?
//   3. does any step contradict membership.io's public help centre?
// It searches help.membership.io to judge (src/grok.js: locked down, web only), and returns the
// same verdict shape as Codex (codexReviewer.normalize), so the loop treats the two alike.
// Tested on two real misses (2026-10-27): it caught Amy's invented Library flow and missed Import
// route, and Diana's password-after-payment and owner-added free access; it did NOT find segments
// for hiding items from search. A gap finder, not an oracle.
//
// Sends the customer's question (emails stripped) and the answer; never the evidence or account data.
const { normalize } = require("./codexReviewer");

const RULES = `You are the second reviewer ("gap check") of a support assistant's answer for membership.io, a membership-site platform with a public help centre at help.membership.io. Another reviewer checks the answer's claims against evidence; your job is different:
1. Did the answer address the question the customer actually asked, in the customer's own terms? (For example "pages I created inside a playlist" means Create Content text posts. A good answer covers the general mechanism first, then the exception the customer hit.)
2. Is there another supported way (a setting, feature or workflow) to reach the customer's goal that the answer missed or wrongly ruled out? Consider segments and visibility, Import from Library, automations, member statuses, impersonation.
3. Does any step or claim contradict membership.io's public help articles?
Search help.membership.io for the customer's goal before judging (at most 3 searches or fetches). Do not flag tone or style. If the answer is right and complete, pass it.
Severity: high = wrong, or misses what was actually asked; medium = a missed way to reach the goal; low = minor.
Reply with ONLY one JSON object and nothing else:
{"verdict":"pass" or "revise","score":0-100,"summary":"one sentence","issues":[{"severity":"high|medium|low","claim":"the answer's claim or omission","problem":"what is wrong or missing","evidence_needed":"the help article URL or check that settles it"}],"missed_hypotheses":["another way to reach the goal"],"unanswered":["a part of the question not answered"]}`;

const clip = (s, n) => (String(s || "").length > n ? `${String(s).slice(0, n)}\n…(cut)` : String(s || ""));
const noEmails = (s) => String(s || "").replace(/[\w.+'-]+@[\w-]+(\.[\w-]+)+/g, "[email]");

// Grok's reply → the JSON object in it (it may add a sentence before or a code fence around it).
function extractJson(text) {
  const s = String(text || "");
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : s;
  const a = body.indexOf("{"), b = body.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(body.slice(a, b + 1)); } catch { return null; }
}

async function reviewWithGrok({ question = "", answer = "", mode = "quick" } = {}, { ask = (p, o) => require("./grok").ask(p, o) } = {}) {
  const started = Date.now();
  const base = { mode, backend: "grok-cli", model: "grok" };
  if (!String(answer).trim()) return { ...base, status: "unavailable", reason: "empty answer", elapsedMs: 0 };
  const prompt = `${RULES}\n\nCUSTOMER'S QUESTION AND CONTEXT:\n${clip(noEmails(question), 6000)}\n\nTHE ASSISTANT'S ANSWER:\n${clip(noEmails(answer), 8000)}`;
  // Low reasoning effort (Brandon, 2026-10-27: "Grok times out after 3 minutes"). Timed on three real
  // reviews: 19-34 s against 39-117 s at the default, and it still raised the real gaps.
  const r = await ask(prompt, {
    purpose: `review:${mode}`, maxTurns: 8, timeoutMs: Number(process.env.GROK_REVIEW_TIMEOUT_MS || 180000),
    effort: process.env.GROK_REVIEW_EFFORT || "low", model: process.env.GROK_REVIEW_MODEL || undefined,
  });
  if (r.error) return { ...base, status: "unavailable", reason: `Grok: ${String(r.error).slice(0, 160)}`, elapsedMs: Date.now() - started };
  const v = extractJson(r.text);
  if (!v) return { ...base, status: "inconclusive", reason: "could not parse Grok's verdict", elapsedMs: Date.now() - started };
  return { ...base, ...normalize(v), elapsedMs: Date.now() - started };
}

module.exports = { reviewWithGrok, extractJson, RULES };
