// jev — typed, calibrated judgments from the Jev decision model (Brandon, 2026-10-05).
//
// Three uses on the DA: is a new ticket spam, what type is it (bug / feature /
// feasibility / general, which decides whether it gets an auto-draft), and is a
// customer's reply only a thank-you (a second opinion for the thank-you closer).
//
// Jev answers in under a second with a fixed shape: a choice with probabilities, or a
// yes/no probability. Calls go to jevtypesafeai.com (an independent proxy, not TypeSafe
// AI), so only what a decision needs is sent: the subject and the start of the message
// with email addresses, phone numbers and long numbers removed, and the sender's domain,
// never the address. Any failure returns null and the caller keeps its own answer.
//
// Off when JEV_API_KEY is unset or JEV=0.

const URL = process.env.JEV_URL || "https://jevtypesafeai.com/api/v1/decide";
const configured = () => Boolean(process.env.JEV_API_KEY) && process.env.JEV !== "0";

// Pure: what leaves the building. Emails and phones are removed outright; long digit runs
// (order, card and account numbers) too. Links keep only their host, which is itself a
// spam signal.
function redact(text, max = 1200) {
  return String(text || "")
    .replace(/\[image:[^\]]*\]/gi, " ")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
    .replace(/https?:\/\/([^\s/?#<>]+)[^\s<>]*/gi, "https://$1/…")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]")
    .replace(/\s+/g, " ").trim().slice(0, max);
}

const domainOf = (email) => (String(email || "").split("@")[1] || "").toLowerCase();

// Pure: the state Jev sees for a ticket.
function ticketState(t) {
  return [`Sender domain: ${domainOf(t.senderEmail) || "unknown"}`, `Subject: ${redact(t.subject, 200)}`, "", redact(t.body || t.content, 1200)].join("\n");
}

const TICKET_TYPES = {
  bug: "something in the product is broken, erroring, missing or not working as expected",
  feature: "asks for a new capability, or a change to how the product works",
  feasibility: "asks whether or how something can be done with the product: a how-to, setup help, or 'is it possible'",
  general: "anything else: billing, account, cancellation, refunds, scheduling, a thanks, a reply to an email",
};
const SPAM_Q = "Is this NOT a real customer writing to membership.io support, but spam: phishing, a fake policy, copyright or account-violation notice, a vendor, agency, SEO or review-service pitch, a paid-collaboration or partnership offer, an automated notification, or a mass-marketing message?";
const THANKS_Q = "Is this customer's message ONLY a thank-you or acknowledgement that needs no reply and no action from support? Answer no if it asks anything, reports a problem, adds new information or attachments, or agrees to something we still have to do.";

// Spend guard: at most JEV_DAILY_MAX calls a UTC day. A normal day is 25 to 60 new tickets
// (one call each, stored) and the busiest so far was 127; past the cap the DA uses its own
// answers until the next day. Calls cost about $0.00025 (2026-10-05).
const spend = { day: "", calls: 0, logged: false };
function underCap(log) {
  const today = new Date().toISOString().slice(0, 10);
  if (spend.day !== today) Object.assign(spend, { day: today, calls: 0, logged: false });
  if (spend.calls >= Number(process.env.JEV_DAILY_MAX || 300)) {
    if (!spend.logged && log) log(`jev: daily cap of ${spend.calls} calls reached, using the DA's own answers until tomorrow (UTC)`);
    spend.logged = true;
    return false;
  }
  spend.calls++;
  return true;
}

async function decide(state, questions, { timeoutMs = 8000, fetchImpl = fetch, log } = {}) {
  if (!configured() || !underCap(log)) return null;
  const r = await fetchImpl(URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.JEV_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ state, questions }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (r.status === 402) throw new Error("Jev balance is empty (402): top up at jevtypesafeai.com/pricing");
  if (!r.ok) throw new Error(`Jev ${r.status}: ${(await r.text()).slice(0, 160)}`);
  const j = await r.json();
  return j.answers || null;
}

// Pure: Jev answers → what the DA uses.
function readTicket(answers) {
  if (!answers || !answers.spam || !answers.type) return null;
  const probs = answers.type.probabilities || {};
  const out = { spamP: Number(answers.spam.noul), type: answers.type.choice, typeConfidence: Number(probs[answers.type.choice] ?? answers.type.confidence ?? 0), typeProbs: probs };
  if (answers.case) { // the common case (src/commonCases.js), when asked
    const cp = answers.case.probabilities || {};
    Object.assign(out, { caseId: answers.case.choice, caseConfidence: Number(cp[answers.case.choice] ?? answers.case.confidence ?? 0) });
  }
  return out;
}

// One round trip: spam probability, ticket type and common case.
async function judgeTicket(t, opts = {}) {
  try {
    return readTicket(await decide(ticketState(t), {
      spam: { type: "noul", instructions: SPAM_Q },
      type: { type: "choice", instructions: "What kind of support request is this?", criteria: TICKET_TYPES },
      case: { type: "choice", instructions: "Which of these common support requests is this, if any?", criteria: require("./commonCases").criteria() },
    }, opts));
  } catch (e) { if (opts.log) opts.log(`jev: ${e.message}`); return null; }
}

// Probability that a customer reply is only a thank-you (null when Jev is off or fails).
async function thankYouProbability(replyText, opts = {}) {
  try {
    const a = await decide(redact(replyText, 800), { thanks: { type: "noul", instructions: THANKS_Q } }, opts);
    return a && a.thanks ? Number(a.thanks.noul) : null;
  } catch (e) { if (opts.log) opts.log(`jev: ${e.message}`); return null; }
}

module.exports = { spend, configured, redact, ticketState, readTicket, judgeTicket, thankYouProbability, decide, TICKET_TYPES, SPAM_Q, THANKS_Q };
