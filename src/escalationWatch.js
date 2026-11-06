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

const turns = require("./turns");
const { isThankYouOnly, stripReply } = require("./thankYou");
const MAX_TRIES = 3;
// The watch's own fields in a conversation's state (watch:<id> or ent:<channel>:<ts>).
const ESC_KEYS = ["escCheckedAt", "escEpisode", "escWarnedFor", "escQuiet", "escRead", "escRestart", "escSkip", "escLastTurn", "escalation"];
const plain = (t) => stripReply(t) || String(t || "");
const lastN = (obj, n) => Object.fromEntries(Object.entries(obj).slice(-n));

// One decision for one conversation (a ticket's emails or a Slack thread), at most one warning
// per episode. messages: [{ id, ts (ms), side, text }] oldest first. resets: close / ✅ times (ms).
// deps: valueOf() → highValueOf(...) or null; read(input) → { label } or null;
// findEscalation({ since, linked }) → { where, link } | null, throws when the search failed.
// Returns { action | null, state, why, retry }.
async function decide({ messages, state = {}, resets = [], deps, log = () => {} }) {
  const s = { ...state, escRead: { ...(state.escRead || {}) } };
  const skip = new Set(s.escSkip || []);
  const ep = turns.currentEpisode(turns.toTurns(messages.filter((m) => !skip.has(m.id))), { resets, restartIds: s.escRestart || [] });
  s.escEpisode = ep ? ep.id : null;
  if (!turns.atTurnThree(ep)) return { action: null, state: s, why: ep ? `client turn ${ep.clientTurns}${ep.last.side === "us" ? ", answered" : ""}` : "no client turn" };
  if (s.escWarnedFor === ep.id || s.escQuiet === ep.id) return { action: null, state: s, why: "already handled this episode" };

  const last = ep.last, latest = last.msgs[last.msgs.length - 1], key = latest.id;
  const done = s.escRead[key];
  if (done && done.label) return { action: null, state: s, why: `already read: ${done.label}` };
  const fail = (why) => {
    const tries = ((done && done.tries) || 0) + 1;
    s.escRead = lastN({ ...s.escRead, [key]: tries >= MAX_TRIES ? { label: "failed", tries } : { tries } }, 20);
    return { action: null, state: s, why, retry: tries < MAX_TRIES };
  };
  const note = (label, extra = {}) => { s.escRead = lastN({ ...s.escRead, [key]: { label, ...extra } }, 20); };

  if (isThankYouOnly(latest.text).match) { note("thanks"); return { action: null, state: s, why: "thank-you" }; }
  const who = await (async () => deps.valueOf())().catch(() => null);
  if (!who) return fail("value check failed");
  if (!who.high) { note("not high value"); return { action: null, state: s, why: "not high value" }; }

  const clientText = last.msgs.map((m) => plain(m.text)).join("\n\n");
  const ours = ep.turns[ep.turns.length - 2];
  const r = await deps.read({ first: plain(ep.turns[0].msgs[0].text), lastUs: plain(ours.msgs[ours.msgs.length - 1].text), lastClient: clientText });
  if (!r) return fail("AI read failed");
  note(r.label, { why: r.why });
  if (r.label === "new_topic") { s.escRestart = [...(s.escRestart || []), last.id].slice(-20); return { action: null, state: s, why: "new topic: the count restarts here" }; }
  if (r.label === "auto_reply") { s.escSkip = [...(s.escSkip || []), ...last.msgs.map((m) => m.id)].slice(-50); return { action: null, state: s, why: "auto-reply: skipped" }; }
  if (r.label !== "unresolved") return { action: null, state: s, why: r.label };

  let escalation = null, unchecked = false;
  try { escalation = await deps.findEscalation({ since: ep.startTs, linked: s.escalation || null }); }
  catch (e) { unchecked = true; log(`escalation search failed: ${e.message}`); }
  s.escWarnedFor = ep.id;
  s.escLastTurn = { id: last.id, msgIds: last.msgs.map((m) => m.id) };
  const action = escalation
    ? { kind: "reminder", who, escalation, episodeId: ep.id, read: r }
    : { kind: "suggest", who, quote: clientText, episodeId: ep.id, unchecked, read: r };
  return { action, state: s, why: action.kind };
}

module.exports = { mode, highValueOf, messageFor, decide, ESC_KEYS, REASONS };
