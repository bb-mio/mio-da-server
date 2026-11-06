// escalation — has this ticket been escalated anywhere? First hit wins:
//   1. the DA's Escalate button confirmation in the ticket's thread
//   2. a HubSpot "Waiting on Development Team Action" stage
//   3. Slack search (user token) finding the ticket id/link in an escalation channel.
//      `channels` is the Escalate button's own allowlist (escalate.js): a bot feed
//      that auto-posts every ticket (#mio-hubspot-assist) is not an escalation.
//   4. Slack search for the customer's email and full name in the same channels (the
//      escalation watch, 2026-11-05: an Enterprise thread has no ticket id to search).
//   5. an escalation a person linked with the watch's "Why not needed?" dropdown (checked first).
const DA_ESCALATE = /🚨 Escalated to <#([A-Z0-9]+)(?:\|[^>]*)?>(?: — <([^|>]+)\|view the escalation>)?/;
const DEV_STAGE = /Development Team Action/i;

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// What to search for a customer: each email, then each full name (2+ words; one word is too common).
function customerQueries({ emails = [], names = [] } = {}) {
  const q = [];
  for (const e of [...new Set(emails.map((x) => String(x || "").trim().toLowerCase()).filter((x) => x.includes("@")))].slice(0, 5)) {
    q.push({ query: `"${e}"`, re: new RegExp(reEsc(e), "i"), what: e });
  }
  for (const n of [...new Set(names.map((x) => String(x || "").replace(/\s+/g, " ").trim()).filter((x) => x.split(" ").length >= 2))].slice(0, 3)) {
    q.push({ query: `"${n}"`, re: new RegExp(`\\b${reEsc(n).replace(/ /g, "\\s+")}\\b`, "i"), what: n });
  }
  return q;
}

// since / before (ms) bound what counts: the escalation watch passes the episode's start, and the
// replay passes the moment it's replaying. Without them, any time counts (the SLA path, as before).
async function findEscalation({ ticket = null, threadMessages = [], searchSlack = null, ownChannel = "", channels = null, customer = null, since = 0, before = Infinity, linked = null }) {
  const inWindow = (ts) => { const ms = Number(ts) * 1000; return !(since && ms < since) && !(ms > before); };
  if (linked && linked.link) return { source: "linked", where: linked.where || "the linked thread", link: linked.link };
  for (const m of threadMessages) {
    if (m && m.ts && !inWindow(m.ts)) continue;
    const x = DA_ESCALATE.exec(String((m && m.text) || ""));
    if (x) return { source: "da-escalate", where: `<#${x[1]}>`, link: x[2] || null };
  }
  if (ticket && DEV_STAGE.test(ticket.stageName || "")) return { source: "stage", where: `HubSpot (${ticket.stageName})`, link: ticket.url || null };
  if (!searchSlack) return null;
  const counts = (h) => h.channelId && h.channelId !== ownChannel && (!channels || channels.has(h.channelId)) && inWindow(h.ts || 0);
  if (ticket) {
    const id = String(ticket.id);
    const hit = ((await searchSlack(id, { since })) || []).find((h) => counts(h) && String(h.text || "").includes(id));
    if (hit) return { source: "slack", where: `<#${hit.channelId}>`, link: hit.permalink || null };
  }
  for (const q of customerQueries(customer || {})) {
    const hit = ((await searchSlack(q.query, { since })) || []).find((h) => counts(h) && q.re.test(String(h.text || "")));
    if (hit) return { source: "slack", where: `<#${hit.channelId}>`, link: hit.permalink || null, via: q.what };
  }
  return null;
}

// Slack search with the user token (the bot can't search), newest first, from the day before
// `since` (ms), or the last 30 days. null when there's no user token.
function createSlackSearch({ userToken = process.env.SLACK_USER_TOKEN, WebClient = require("@slack/web-api").WebClient } = {}) {
  if (!userToken) return null;
  const user = new WebClient(userToken);
  return async (q, { since = 0 } = {}) => {
    const from = new Date((since || Date.now() - 30 * 864e5) - 864e5).toISOString().slice(0, 10);
    const r = await user.search.messages({ query: `${q} after:${from}`, count: 20, sort: "timestamp", sort_dir: "desc" });
    return (((r.messages || {}).matches) || []).map((m) => ({ channelId: m.channel && m.channel.id, permalink: m.permalink, text: m.text, ts: m.ts }));
  };
}

module.exports = { findEscalation, createSlackSearch, customerQueries, DEV_STAGE };
