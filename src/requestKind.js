// requestKind — what kind of request this is, which decides who checks the answer and what is looked
// up first (Brandon, 2026-10-27: "Second opinions don't need to trigger everytime either, mostly for
// feasibility/implementation questions. When it comes to customer success tasks, that should be
// outsourced into slack/past messaging from Karleigh/Paulina.")
//
//   feasibility  "is it possible / is there a way / how do I set up …": the answers that get Codex and
//                Grok (reviewLoop.js). A ticket's Jev type (feasibility, feature) counts too.
//   success      customer success work: staying or leaving, plan changes, offers and their prices,
//                onboarding and strategy, Enterprise, the Accelerator. No second opinion: the DA gets
//                Karleigh's and Paulina's past Slack messages on the topic and follows them
//                (successPrecedent.js). It wins over feasibility ("can I get a mobile app built?").
// Keyword-based on purpose: free, instant, and testable. A best-effort hint, not a label.

// Asked outright: always feasibility, even next to a bug report.
const EXPLICIT = [
  /\bis it possible\b/, /\bis there a way\b/, /\bdoes (it|membership\.io|the platform|the hub) support\b/,
  /\bpossible to\b/, /\bis there an option\b/, /\bare we able to\b/, /\bwould it be possible\b/,
  /\bhow (do|can|would|should) (i|we|they|members|my members)\b/, /\bhow to\b/, /\bwhat'?s the best way\b/,
  /\bcan (i|we|members|my members)\b/, /\bfeasib/,
];
// Building words: feasibility unless the request is a bug report ("I set up X and it's broken").
const SOFT = [/\bset ?up\b/, /\bconfigur/, /\bimplement/, /\bbuild(ing)?\b/];
const BUG = [/\bbug\b/, /\bbroken\b/, /not working/, /doesn'?t work/, /isn'?t working/, /\berror/, /won'?t load/, /stopped working/, /\bfail(ed|ing|s)?\b/, /\bstuck\b/, /something went wrong/, /searchie-[0-9a-f]/];

// Customer success topics, each with the Slack search that finds Karleigh's and Paulina's precedent
// (Slack search has no OR, so one search per topic).
const SUCCESS = [
  { topic: "cancelling", query: "cancel", re: /\bcancel(l?ing)? (my|our|the|their|her|his) (account|subscription|plan|membership|trial)\b|\bwants? to cancel\b|\bthinking (of|about) cancel|\bcancellation (request|policy)\b|\b(can|could) you (please )?cancel (this|it|that|my|the)\b|\bcancel (this|the|my) (trial|subscription|account)\b|\btrial\b[^.?!]{0,60}\bcancel|\bcancel\b[^.?!]{0,60}\btrial\b/ },
  { topic: "downgrading", query: "downgrade", re: /\bdowngrad/ },
  { topic: "upgrading", query: "upgrade", re: /\bupgrad(e|ing) (to|my|our|their|her|his)\b|\bwants? to upgrade\b/ },
  { topic: "changing plans", query: "plan", re: /\bwhich plan\b|\bswitch(ing)? (to )?(a |another |a different )?plans?\b|\bchange (my|our|their) plan\b|\bplan (would be|is) (best|right)\b/ },
  { topic: "pausing", query: "pause", re: /\bpaus(e|ing) (my|our|the|their|her|his) (account|subscription|plan|membership)\b/ },
  { topic: "discounts", query: "discount", re: /\bdiscount|\bcoupon\b|\bpromo code\b/ },
  { topic: "renewal", query: "renewal", re: /\brenew(al)?\b.{0,40}\b(plan|subscription|price|discount|annual)\b/ },
  { topic: "done-for-you services", query: "\"done for you\"", re: /\bdone[- ]for[- ]you\b|\bdfy\b/ },
  { topic: "a mobile app build", query: "\"mobile app\"", re: /\bmobile app\b.{0,40}\b(cost|price|fee|how much|quote|package|built|build for)\b|\b(cost|price|fee|how much|quote)\b.{0,40}\bmobile app\b/ },
  { topic: "Enterprise", query: "enterprise", re: /\benterprise\b/ },
  { topic: "onboarding or strategy calls", query: "call", re: /\b(onboarding|strategy|consult(ation)?|coaching|kickoff) call\b|\bbook a call\b/ },
  { topic: "the Accelerator", query: "accelerator", re: /\baccelerator\b/ },
  { topic: "leaving for another platform", query: (t) => (t.match(/\b(kajabi|circle|skool|thinkific|teachable|mighty ?networks|podia|wordpress)\b/) || [])[1] || "leaving", re: /\b(leav(e|ing) (the platform|membership\.io)|switch(ing)? to|moving to|migrat(e|ing) to) (kajabi|circle|skool|thinkific|teachable|mighty ?networks|podia|wordpress)\b/ },
];

// Only the request decides. The server attaches the contact's EARLIER emails from other threads, the
// account lookup and section headers with our own rules; their words ("cancellation", "100% off
// coupon", "strategy call") made a member's login problem look like customer success work
// (Victoria Westcott's thread, 2026-10-27). Those parts are dropped before classifying.
function requestOnly(text) {
  return String(text || "")
    .replace(/^== THIS CONTACT'S EARLIER EMAILS[\s\S]*?(?=^== |^--- END TICKET|(?![\s\S]))/m, "")
    .replace(/^--- ALREADY LOOKED UP FOR YOU[\s\S]*?(?:^--- END OF WHAT WAS LOOKED UP ---|(?![\s\S]))/m, "")
    .replace(/^== [^\n]*$/gm, "");
}

function kindOf(text, { ticketType } = {}) {
  const t = requestOnly(text).toLowerCase();
  const success = SUCCESS.filter((s) => s.re.test(t));
  const explicit = EXPLICIT.some((re) => re.test(t));
  const soft = SOFT.some((re) => re.test(t));
  const bug = BUG.some((re) => re.test(t));
  const typed = ["feasibility", "feature"].includes(String(ticketType || "").toLowerCase());
  return {
    success: success.length > 0,
    feasibility: success.length === 0 && (typed || explicit || (soft && !bug)),
    topics: success.map((s) => ({ topic: s.topic, query: typeof s.query === "function" ? s.query(t) : s.query })),
  };
}

module.exports = { kindOf, requestOnly, SUCCESS };
