// jevTriage — how Jev's answers (src/jev.js) combine with the DA's own (2026-10-05).
//
//   spam    The rule filter (spam.js) stays in charge. Jev adds a flag the rules missed when
//           it is confident, and says so on the card when it disagrees with a flag. An
//           agent's "Not spam" for a sender always wins.
//   type    bug / feature / feasibility / general decides whether a ticket gets an
//           auto-draft. Jev's type is used when it is confident, else the keyword sorter.
//   thanks  The thank-you closer acts only when its filter AND Jev both say the reply is
//           only a thank-you.
//
// Thresholds from a benchmark over 554 tickets with the DA's topic labels (2026-10-05): spam at 0.9
// caught 178 of 206 with no real ticket flagged (0.8 flagged a cancellation); the one rule flag
// Jev put under 0.5 was a real customer; every debatable type call sat under 0.7. Thank-yous: of 17
// filter matches in 60 days of replies, the two that weren't (a wrong-link report, a choice to act
// on) scored 0.07 and 0.27; real ones 0.73 to 0.92, one at 0.5.
const jev = require("./jev");
const cases = require("./commonCases");

const SPAM_FLAG = () => Number(process.env.JEV_SPAM_FLAG || 0.9);
const SPAM_DOUBT = () => Number(process.env.JEV_SPAM_DOUBT || 0.5);
const TYPE_MIN = () => Number(process.env.JEV_TYPE_MIN || 0.7);
const THANKS_MIN = () => Number(process.env.JEV_THANKS_MIN || 0.7);
const pct = (p) => `${Math.round(p * 100)}%`;

// Pure: the spam verdict and type after Jev.
function applyJev(verdict, jv) {
  const v = { ...verdict, reasons: [...(verdict.reasons || [])] };
  if (!jv) return { verdict: v, type: null };
  if (!v.spam && !v.ham && jv.spamP >= SPAM_FLAG()) {
    v.spam = true; v.score = (v.score || 0) + 3; v.reasons.push(`Jev: ${pct(jv.spamP)} likely spam`);
  } else if (v.spam && jv.spamP < SPAM_DOUBT()) {
    v.reasons.push(`Jev disagrees: only ${pct(jv.spamP)} likely spam, check before closing`);
  }
  return { verdict: v, type: jv.typeConfidence >= TYPE_MIN() ? jv.type : null };
}

// New ticket: one Jev call, stored per ticket for the draft worker and the card. A
// ticket the poller saw before (a capped poll leaves the rest for the next) reuses it.
const stored = (store, key) => { try { return store && store.getMeta ? JSON.parse(store.getMeta(key) || "null") : null; } catch { return null; } };

async function triage(t, verdict, { store, log = () => {}, judge = jev.judgeTicket } = {}) {
  if (!jev.configured()) return verdict;
  let jv = stored(store, `jev:${t.id}`);
  if (!jv) {
    jv = await judge(t, { log });
    if (!jv) return verdict;
    if (store && store.setMeta) store.setMeta(`jev:${t.id}`, JSON.stringify({ ...jv, at: new Date().toISOString() }));
    log(`jev ${t.id}: spam ${pct(jv.spamP)}, ${jv.type} ${pct(jv.typeConfidence)}${jv.caseId ? `, case ${jv.caseId} ${pct(jv.caseConfidence)}` : ""}`);
  }
  const r = applyJev(verdict, jv);
  if (r.type) t.type = r.type;
  t._case = cases.caseFor(jv); // the card's "Common case" line
  return r.verdict;
}

// The type Jev gave a ticket at triage, when confident (the draft worker re-reads tickets).
function storedType(store, ticketId) {
  const jv = stored(store, `jev:${ticketId}`);
  return jv && jv.typeConfidence >= TYPE_MIN() ? jv.type : null;
}

// The common case Jev matched at triage, when confident (its playbook goes to the draft).
const storedCase = (store, ticketId) => cases.caseFor(stored(store, `jev:${ticketId}`));

// Thank-you closer: a match stands only if Jev agrees. Jev off or failing leaves it as is.
// The watch re-reads open tickets every pass, so the answer is kept per email.
async function secondOpinion(thankYou, replyText, { store, emailId, log = () => {}, probability = jev.thankYouProbability } = {}) {
  if (!thankYou || !thankYou.match || !jev.configured()) return thankYou;
  const key = emailId ? `jevty:${emailId}` : null;
  let p = key ? stored(store, key) : null;
  if (p == null) {
    p = await probability(replyText, { log });
    if (p == null) return thankYou;
    if (key && store && store.setMeta) store.setMeta(key, JSON.stringify(p));
  }
  return p >= THANKS_MIN() ? { ...thankYou, second: p } : { match: false, reason: `second opinion: only ${pct(p)} a thank-you`, second: p };
}

module.exports = { applyJev, triage, storedType, storedCase, secondOpinion };
