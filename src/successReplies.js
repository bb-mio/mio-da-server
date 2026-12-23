"use strict";
// successReplies: what Karleigh decided, read from her replies in an escalation's thread (Brandon, 2026-12-22:
// "Karleigh seems to be using automated approval requests so can we ensure that all current escalations are marked
// accordingly and can be marked according to comment + check mark. Don't just use words as triggers, actually use a
// touch of Grok to help you identify.").
//
// She often answers in the thread ("Refund approved for Kevin ($109)…", written with the Build app) instead of using
// the buttons. Grok (src/grok.js, locked down; told not to search) reads the request, the refundable charges, her
// check mark and the thread, and says what she decided. successEscalation records that as her decision, the same
// record a button click makes. No keyword rules: a question, a conditional yes, "thanks!" and a decision a few
// messages back are Grok's call, with a confidence; below the bar nothing changes.
//
// Sent to Grok: the request summary, the plan, charge amounts and dates, staff names and the thread's text, with
// emails and links removed. Never account ids, payment ids or contact details.
const { extractJson } = require("./grokReviewer");

const DECISIONS = ["refund_approved", "refund_denied", "downgrade_approved", "downgrade_denied", "more_info", "alternative", "none"];
const MIN_CONFIDENCE = () => Number(process.env.SUCCESS_REPLY_MIN_CONFIDENCE || 70);

const clip = (s, n) => { const t = String(s || "").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// A Slack message's text as plain words: mentions as @names, "Sent using @Build" dropped, links reduced to their
// label, emails removed.
function plainText(text, nameOf = (id) => id) {
  return String(text || "")
    .replace(/\*?_?Sent using_?\*?\s*<@[A-Z0-9]+(?:\|[^>]*)?>/gi, "")
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id) => `@${nameOf(id)}`)
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_, n) => `@${n || "team"}`)
    .replace(/<mailto:[^|>]+\|[^>]+>/g, "[email]")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, (_, u, label) => (/^https?:|\.(com|io|co)\b/i.test(label) ? "[link]" : label))
    .replace(/<https?:[^>]+>/g, "[link]")
    .replace(/[\w.+'-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
    .replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const RULES = `You read one Slack thread for membership.io's Success team. A support agent escalated a customer's request (usually a refund or a move to a lower plan). The decider (Karleigh, Success) answers it, often by replying in the thread instead of clicking the Approve / Deny buttons, and sometimes with a check mark on the post.
Say what the DECIDER has decided so far. Other people's messages are context only: a decision counts only when the decider made it (an agent writing "marking as approved" is not the decider's decision; the decider answering "yes" to an agent's question is).
Do not search the web and do not use any tool. Use only what is below.

Choose one:
- refund_approved: the decider approves a refund, even with conditions ("confirm the card first", "minus the 5% fee", "and cancel the subscription").
- refund_denied: the decider says no refund.
- downgrade_approved / downgrade_denied: the same for a move to a lower plan (Scale to Grow, Grow to Start, and so on).
- more_info: the decider asks a question, or asks support to check something or ask the customer something, before deciding.
- alternative: the decider settles it another way instead: a credit on the account, a pause, reactivating a plan, a switch of plan or billing that is not a downgrade, a paid service, a call, or the customer withdrew and the decider agreed.
- none: nothing about this request is decided or asked yet (thanks, chit-chat, a side topic, a question about something else).
When the decider's messages change over time, their LATEST position on the request counts (a question, then "yes minus 5%" is refund_approved).

Reply with ONLY one JSON object and nothing else:
{"decision":"one of the choices","confidence":0-100,"message":the number of the decider's message the decision rests on,"summary":"one plain sentence: what the decider decided, with any amounts","charges":[numbers from the charge list the refund covers, empty if unclear],"amount":the dollar amount the decider says to refund as a number, or null,"fee":true if the refund is minus the 5% fee,"cancel":true if the decider also says to cancel the subscription,"downgrade_to":"creator, start, grow or scale, or empty","timing":"now, renewal or unknown","category":"for alternative: 2 to 6 words naming the outcome, else empty"}`;

// The prompt: the request, the charges (numbered as the decision reads them back), the check mark, the thread.
function buildPrompt({ request = {}, charges = [], checked = false, status = "", lines = [] }) {
  const req = [
    `Request type: ${request.type || "not given"}${request.downgradeTo ? ` (asks to move to ${request.downgradeTo})` : ""}`,
    request.issue ? `Escalated as: ${request.issue}` : "",
    request.review ? `What support asked the decider: ${clip(request.review, 800)}` : "",
    request.plan ? `Current membership.io plan: ${request.plan}` : "",
    `Status on the post now: ${status || "pending review"}`,
    `The decider's check mark on the post: ${checked ? "yes" : "no"}`,
  ].filter(Boolean).join("\n");
  const list = charges.length ? charges.map((c, i) => `[${i + 1}] ${c}`).join("\n") : "(none listed)";
  const thread = lines.map((l) => `[${l.n}] ${l.who}${l.decider ? " (DECIDER)" : ""}${l.isNew ? " [NEW]" : ""}, ${l.at}: ${clip(l.text, 1500)}`).join("\n");
  return `${RULES}\n\nTHE ESCALATION\n${req}\n\nCHARGES THAT CAN BE REFUNDED (newest first)\n${list}\n\nTHE THREAD (oldest first; [NEW] marks the decider's messages not read before)\n${clip(thread, 14000)}`;
}

// Grok's answer → a checked verdict, or null when it isn't one.
function parseVerdict(text) {
  const j = extractJson(text);
  if (!j || !DECISIONS.includes(j.decision)) return null;
  const num = (v) => (v == null || v === "" ? null : Number(String(v).replace(/[$,\s]/g, "")));
  const amount = num(j.amount);
  const plan = String(j.downgrade_to || "").toLowerCase().match(/\b(creator|free|start|grow|scale)\b/);
  return {
    decision: j.decision,
    confidence: Math.max(0, Math.min(100, Number(j.confidence) || 0)),
    message: Number.isInteger(Number(j.message)) && Number(j.message) > 0 ? Number(j.message) : null,
    summary: clip(j.summary, 300),
    charges: [...new Set((Array.isArray(j.charges) ? j.charges : []).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= 50))],
    amount: amount > 0 ? Math.round(amount * 100) / 100 : null,
    fee: j.fee === true,
    cancel: j.cancel === true,
    downgrade_to: plan ? (plan[1] === "free" ? "creator" : plan[1]) : "",
    timing: ["now", "renewal"].includes(j.timing) ? j.timing : "unknown",
    category: clip(j.category, 60),
  };
}

// Ask Grok. → { verdict } or { error }. `ask` is injectable for tests.
async function classify(input, { ask = (p, o) => require("./grok").ask(p, o) } = {}) {
  const r = await ask(buildPrompt(input), {
    purpose: "success-reply", maxTurns: 3, effort: process.env.SUCCESS_REPLY_EFFORT || "low",
    timeoutMs: Number(process.env.SUCCESS_REPLY_TIMEOUT_MS || 120000),
  });
  if (r.error) return { error: `Grok: ${String(r.error).slice(0, 160)}` };
  const verdict = parseVerdict(r.text);
  return verdict ? { verdict } : { error: `Grok's answer wasn't a verdict: ${clip(r.text, 120)}` };
}

module.exports = { classify, buildPrompt, parseVerdict, plainText, DECISIONS, MIN_CONFIDENCE, RULES };
