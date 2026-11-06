// escalationWatch — the escalation warning for high-value clients (Brandon, 2026-11-05). On the
// client's 3rd turn after two of ours, still unresolved, the DA suggests escalating in the ticket's
// DA thread, or reminds the owner that it's already escalated. The same decision runs on the
// Enterprise clients' Slack threads (src/enterpriseWatch.js).
// Design: docs/plans/2026-11-05-escalation-watch-design.md.
const { escalateButton } = require("./escalate");

// ESCALATION_WATCH = off (default) | dry (log what it would post) | on.
function mode(env = process.env) {
  const m = String(env.ESCALATION_WATCH || "off").toLowerCase();
  return ["off", "dry", "on"].includes(m) ? m : "off";
}

// Pure: is this client in the ticket card's "check first" set (clientValue.assess)? Their value or
// who they work for; done-for-you alone doesn't count. null = couldn't check: never warn on a guess.
function highValueOf(a) {
  if (!a) return null;
  const s = a.self && a.self.found ? a.self : null;
  const lvl = s ? s.level : null;
  const mm = !!(s && s.mastermind && s.mastermind.state !== "former");
  const link = (a.links || []).find((l) => l.caution) || null;
  const name = s && s.name && !String(s.name).includes("@") ? s.name : "";
  const tier = link && link.client.tier ? ` (${link.client.tier})` : "";
  const label = !link ? name || a.email
    : (link.kinds || []).includes("account") ? `${link.client.name}${tier}`
    : `${name || a.email}, for ${link.client.name}${tier}`;
  const valueBit = [lvl === "very_high" ? "🔴 very high value" : lvl === "high" ? "🟠 high value" : null, mm ? "Mastermind member" : null].filter(Boolean).join(", ");
  return { high: lvl === "very_high" || lvl === "high" || mm || !!link, label, valueBit, name, email: a.email };
}

const quoteOf = (s, n = 400) => {
  const t = String(s || "").trim();
  return (t.length > n ? `${t.slice(0, n)}…` : t).split("\n").map((l) => `> ${l}`).join("\n");
};
const REASONS = [
  ["already", "Escalated already"],
  ["satisfied", "Client satisfied"],
  ["new_topic", "New topic, not a follow-up"],
  ["auto_reply", "Auto-reply or not the client"],
  ["handled", "Handled another way (call or meeting)"],
  ["other", "Other"],
];
// ref: "t:<ticketId>" (a HubSpot ticket) or "s:<channel>:<rootTs>" (an Enterprise Slack thread).
function whyNotNeeded(ref, episodeId) {
  return { type: "static_select", action_id: "esc_why", placeholder: { type: "plain_text", text: "Why not needed?" },
    options: REASONS.map(([v, label]) => ({ text: { type: "plain_text", text: label }, value: `${v}|${ref}|${episodeId}` })) };
}

// The post for a decision. ticket=false words it for a Slack conversation (no ticket to close).
function messageFor(action, { mention = "", threadTs = "", ref = "", ticket = true } = {}) {
  const who = `*${action.who.label}*`;
  if (action.kind === "reminder") {
    const e = action.escalation;
    const where = `${e.where}${e.link ? ` (<${e.link}|view>)` : ""}`;
    const after = ticket ? "Check that thread for updates, or close the ticket if it's resolved." : "Check that thread for updates.";
    return { text: `📌 ${mention ? `${mention}: ` : ""}${who} wrote a third time on a ${ticket ? "ticket" : "conversation"} that's already escalated in ${where}. ${after}` };
  }
  const value = action.who.valueBit ? `, ${action.who.valueBit}` : "";
  const caveat = action.unchecked ? " _(couldn't check for an existing escalation)_" : "";
  const text = `🚨 *Escalation suggested*${mention ? ` ${mention}` : ""}: ${who}${value}. We've replied twice and they've written a third time without saying it's resolved:${caveat}\n${quoteOf(action.quote)}`.slice(0, 2900);
  return { text, blocks: [
    { type: "section", text: { type: "mrkdwn", text } },
    { type: "actions", elements: [escalateButton(threadTs), whyNotNeeded(ref, action.episodeId)] },
  ] };
}

module.exports = { mode, highValueOf, messageFor, REASONS };
