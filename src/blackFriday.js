// Black Friday flags on new ticket cards (Rashid, 2026-11-11, #8-mio-support-team: "dont close any
// sneak peek tickets until u verify they are paying mio customers. any existing paying ones we need to
// assign to karleigh"; Karleigh: "anyone on a plan please pass to success for anything black friday
// related"). Stu's nurture email asked readers to reply SNEAKPEEK for the Black Friday preview.
// Pure: the ticket and the card's client-value result (clientValue.assess, null when it timed out).
const SNEAK = /sneak\s*-?\s*peek/i;
const BF = /black\s*-?\s*friday|cyber\s*monday|\bBFCM\b/i;
const PAYING = ["active", "non_renewing"];

function planOf(value) {
  const s = value && value.self && value.self.found ? value.self : null;
  if (!s) return { known: !!value, paying: false, trial: false, plan: null };
  const free = /free|creator/i.test(String(s.plan || ""));
  return { known: true, paying: PAYING.includes(s.status) && !free, trial: s.status === "in_trial", plan: s.plan || null };
}

function bfLine(ticket, value) {
  const text = `${(ticket && ticket.subject) || ""}\n${(ticket && ticket.body) || ""}`;
  const sneak = SNEAK.test(text);
  if (!sneak && !BF.test(text)) return "";
  const p = planOf(value);
  const plan = p.plan ? ` (${p.plan})` : "";
  if (sneak) {
    if (p.paying) return `🖤 *Black Friday sneak peek reply from a paying customer*${plan}: assign to *Karleigh* (Success). Don't close it.`;
    if (!p.known) return "🖤 *Black Friday sneak peek reply*: their plan couldn't be checked yet. Don't close it until you've verified whether they're a paying membership.io customer.";
    const possible = value && value.self && (value.self.possible || []).length ? " A possible other account is listed in the DA lookup: check it first." : "";
    return `🖤 *Black Friday sneak peek reply*: ${p.trial ? "on a trial, not paying yet" : "no paid membership.io plan on this email or their linked accounts"}.${possible} Don't close it until that's verified.`;
  }
  return p.paying ? `🖤 *Black Friday question from a customer on a plan*${plan}: pass to *Karleigh* (Success).` : "";
}

module.exports = { bfLine, planOf, SNEAK, BF };
