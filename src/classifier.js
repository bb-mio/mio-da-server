// Lightweight keyword classifier for support tickets. A best-effort triage hint
// (feature / feasibility / bug / general), not a definitive label. Precedence:
// bug -> feature -> feasibility -> general.

const RULES = [
  ["bug", [
    /\bbug\b/, /\bbroken\b/, /not working/, /doesn'?t work/, /isn'?t working/, /aren'?t working/,
    /\berror(s|ed| out)?\b/, /\bglitch\b/, /\bcrash/, /won'?t load/,
    /can'?t (log ?in|access|open|see)/, /stopped working/, /\bfailing\b/, /\bunable to\b/,
    /\bblank\b/, /\bempty\b/, /\bmissing\b/, /disappeared/, /\bgone\b/, /not show/, /won'?t show/,
    /no longer (work|show|appear|load)/, /\bstuck\b/, /\bcorrupt/, /\bfailed\b/, /\bwrong\b/,
    /incorrect/, /not (load|appear|display|generat|process|sync|updat)/, /oops/, /something went wrong/,
    /searchie-[0-9a-f]/, /trace/,
  ]],
  ["feature", [
    /feature request/, /please add/, /can you add/, /would love/,
    /would be (great|nice|helpful)/, /\bsuggestion\b/, /i wish/, /it would be (great|nice)/,
  ]],
  ["feasibility", [
    /is it possible/, /is there a way/, /does it support/, /can the platform/,
    /possible to/, /is there an option/, /are we able to/,
  ]],
];

function classifyTicket(ticket) {
  const text = `${ticket.subject || ""} ${ticket.body || ""}`.toLowerCase();
  for (const [category, patterns] of RULES) {
    if (patterns.some((re) => re.test(text))) return category;
  }
  return "general";
}

module.exports = { classifyTicket };
