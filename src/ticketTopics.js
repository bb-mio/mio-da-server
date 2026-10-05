// ticketTopics — what are customers asking about most? (Brandon, 2026-10-05)
//
// HubSpot's own AI topics (hs_primary_topic) are empty on every ticket, so each new
// support ticket gets a topic here: one Claude call labels a batch from a fixed list (so
// counts compare week to week) plus a short "specific ask" in plain words. Labels are
// cached per ticket in state.db, so a daily run only labels what's new. Spam, newsletters
// and vendor pitches (a large share of the inbox) are labelled out, not counted.
//
// Used by integrationWatch.js for the weekday digest.
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const DAY = 864e5;
// The support desks counted (HubSpot ticket pipelines).
const PIPELINES = { "26983269": "Mio", "62498899": "Mio", "924612870": "Mio", "0": "TME" }; // Mio Support, Enterprise Support, Mobile; TME Support
const TOPICS = [
  "Login & member access",
  "Billing, plans & invoices",
  "Cancellations & refunds",
  "Video upload, processing & hours",
  "Imports & integrations",
  "Hub pages & design",
  "Segments, gating & drip",
  "Member payments & checkout",
  "Community & notifications",
  "Hub emails",
  "Video playback & player",
  "Mobile app",
  "AI features",
  "TME programs & course access",
  "Feature requests & feedback",
  "Pre-sales questions",
  "Other support",
];
const NOT_SUPPORT = "Not a support request";
// A mass email that asks people to reply ("reply 1 or 2") turns every answer into a ticket:
// "the November 2 workshop is cancelled" made ~30 in a day (2026-10-02). They're counted
// on their own line, by the email they answer, never as a topic.
const BROADCAST = "Reply to a broadcast email";
const baseSubject = (s) => String(s || "").replace(/^\s*((re|fwd?|aw|sv)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().slice(0, 70);
const BATCH = 70;

// ── pure ─────────────────────────────────────────────────────────────────────
// Counts by topic and by specific ask for tickets created in [from, to).
function tally(labelled, from, to) {
  const inWin = labelled.filter((t) => { const c = Date.parse(t.createdate); return c >= from && c < to; });
  const real = inWin.filter((t) => t.topic && t.topic !== NOT_SUPPORT && t.topic !== BROADCAST);
  const broadcasts = inWin.filter((t) => t.topic === BROADCAST).reduce((m, t) => { const k = baseSubject(t.subject); return m.set(k, (m.get(k) || 0) + 1); }, new Map());
  // People type their answer into the subject ("1 please, thanks. Re: the November 2
  // workshop is cancelled"): fold those into the email they answer.
  for (const [k, n] of [...broadcasts]) {
    const home = [...broadcasts.keys()].find((h) => h !== k && h.length >= 12 && k.toLowerCase().includes(h.toLowerCase()));
    if (home) { broadcasts.set(home, broadcasts.get(home) + n); broadcasts.delete(k); }
  }
  const count = (key) => real.reduce((m, t) => (t[key] ? m.set(t[key], (m.get(t[key]) || 0) + 1) : m), new Map());
  const brands = real.reduce((m, t) => m.set(t.brand, (m.get(t.brand) || 0) + 1), new Map());
  return { total: real.length, noise: inWin.filter((t) => t.topic === NOT_SUPPORT).length, unlabelled: inWin.filter((t) => !t.topic).length, topics: count("topic"), asks: count("ask"), brands, broadcasts };
}

const sorted = (m) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
const arrow = (now, before) => (before == null ? "" : now > before ? ` (↑ from ${before})` : now < before ? ` (↓ from ${before})` : " (same)");

function renderTopics(cur, prev, { top = 6, asks = 3 } = {}) {
  if (!cur.total) return "*Tickets, last 7 days:* none labelled yet.";
  const brands = sorted(cur.brands).map(([b, n]) => `${b} ${n}`).join(", ");
  const L = [`*Tickets, last 7 days:* ${cur.total} support requests (${brands})${cur.noise ? `, plus ${cur.noise} spam or marketing not counted` : ""}${prev.total ? `. The week before: ${prev.total}.` : "."}`];
  sorted(cur.topics).slice(0, top).forEach(([t, n], i) => L.push(`${i + 1}. ${t}: ${n}${arrow(n, prev.topics.get(t) || 0)}`));
  const topAsks = sorted(cur.asks).filter(([, n]) => n >= 2).slice(0, asks);
  if (topAsks.length) L.push(`*Most requested:* ${topAsks.map(([a, n]) => `${a} (${n})`).join(" · ")}`);
  const bc = sorted(cur.broadcasts || new Map()).filter(([, n]) => n >= 3); // a mass email, not a stray reply
  if (bc.length) L.push(`*Replies to broadcast emails (not counted above):* ${bc.slice(0, 3).map(([s, n]) => `${n} to "${s}"`).join(", ")}`);
  return L.join("\n");
}

// Model output → labels by ticket id, keeping only known topics.
function parseLabels(json) {
  const out = new Map();
  for (const r of (json && json.items) || []) {
    if (!r || !r.id) continue;
    const topic = TOPICS.includes(r.topic) || r.topic === NOT_SUPPORT || r.topic === BROADCAST ? r.topic : "Other support";
    out.set(String(r.id), { topic, ask: topic === NOT_SUPPORT || topic === BROADCAST ? "" : String(r.ask || "").replace(/\s+/g, " ").trim().slice(0, 60) });
  }
  return out;
}

function buildPrompt(tickets, recentAsks) {
  return `You are sorting membership.io support tickets by topic so the support lead can see what customers ask about most. membership.io is a membership and video-course platform (hubs, video library, community, payments). TME is its training program for creators (courses, workshops, coaching).

For each ticket pick exactly ONE topic from this list, word for word:
${TOPICS.map((t) => `- ${t}`).join("\n")}
- ${BROADCAST} (a short answer to a mass, newsletter or announcement email rather than a request: poll or RSVP answers like "1", "option 2", "yes please", "count me in", or a thanks. The subject is usually "Re:" the email's own subject. If the reply asks for help with something, use the matching topic instead.)
- ${NOT_SUPPORT} (spam, phishing, fake policy or copyright notices, vendor or agency pitches, partnership or collaboration offers, auto-replies, app-store build notices, "invited you to test" invites)

Then write "ask": what the customer needs, in 2 to 6 plain words, so identical problems get identical wording (for example "Zoom recordings not importing", "cancel subscription", "can't log in to hub", "add a second admin"). Reuse wording from this recent list whenever it fits: ${recentAsks.slice(0, 60).map((a) => JSON.stringify(a)).join(", ") || "(none yet)"}.
Leave "ask" empty for ${BROADCAST} and ${NOT_SUPPORT}.

TICKETS:
${tickets.map((t) => JSON.stringify({ id: t.id, subject: String(t.subject || "").slice(0, 140), text: String(t.content || "").replace(/\s+/g, " ").slice(0, 400) })).join("\n")}

Return ONLY one JSON object, nothing after it:
{"items":[{"id":"...","topic":"...","ask":"..."}]}`;
}

// ── IO ───────────────────────────────────────────────────────────────────────
async function fetchTickets(days) {
  const axios = require("axios");
  const H = { headers: { Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}` }, timeout: 20000 };
  const out = [];
  let after;
  do {
    const r = await axios.post("https://api.hubapi.com/crm/v3/objects/tickets/search", {
      filterGroups: [{ filters: [{ propertyName: "createdate", operator: "GTE", value: String(Date.now() - days * DAY) }, { propertyName: "hs_pipeline", operator: "IN", values: Object.keys(PIPELINES) }] }],
      properties: ["subject", "content", "createdate", "hs_pipeline"], sorts: [{ propertyName: "createdate", direction: "DESCENDING" }], limit: 100, ...(after ? { after } : {}),
    }, H);
    for (const t of r.data.results || []) out.push({ id: String(t.id), ...t.properties, brand: PIPELINES[t.properties.hs_pipeline] || "Mio" });
    after = r.data.paging && r.data.paging.next && r.data.paging.next.after;
    await new Promise((res) => setTimeout(res, 350)); // HubSpot's per-second search limit
  } while (after && out.length < 3000);
  return out;
}

function runClaude(prompt) {
  const dir = path.join(ROOT, "data", "ticket-topics");
  fs.mkdirSync(dir, { recursive: true });
  const pf = path.join(dir, "prompt.txt"), of = path.join(dir, "out.txt");
  fs.writeFileSync(pf, prompt);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, "weekly", "weeklyDraftWorker.js"), pf, of],
      { cwd: ROOT, env: { ...process.env, WEEKLY_MODEL: process.env.TOPIC_MODEL || "sonnet" }, stdio: "inherit" });
    child.on("exit", () => { try { resolve(require("./weekly/weeklyForm").firstJsonObject(fs.readFileSync(of, "utf8"))); } catch { resolve(null); } });
    child.on("error", () => resolve(null));
  });
}

// Label every unlabelled ticket from the last `days`, then return them all with labels.
async function labelledTickets(st, { days = 14, log = () => {} } = {}) {
  const tickets = await fetchTickets(days);
  const isSpam = (id) => Boolean(st.getSpamMark && st.getSpamMark(id));
  const get = (id) => { try { return JSON.parse(st.getMeta(`topic:${id}`) || "null"); } catch { return null; } };
  for (const t of tickets) {
    if (isSpam(t.id)) { t.topic = NOT_SUPPORT; continue; } // marked spam in Slack
    const c = get(t.id);
    if (c) Object.assign(t, c);
  }
  const todo = tickets.filter((t) => !t.topic);
  const recentAsks = [...new Set(tickets.map((t) => t.ask).filter(Boolean))];
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const labels = parseLabels(await runClaude(buildPrompt(batch, recentAsks)));
    for (const t of batch) {
      const l = labels.get(t.id);
      if (!l) continue;
      Object.assign(t, l);
      st.setMeta(`topic:${t.id}`, JSON.stringify(l));
      if (l.ask && !recentAsks.includes(l.ask)) recentAsks.push(l.ask);
    }
    log(`labelled ${Math.min(i + BATCH, todo.length)} of ${todo.length} new tickets`);
  }
  return tickets;
}

// The digest section: last 7 days against the 7 before.
async function topicsSection(st, { log = () => {}, now = Date.now() } = {}) {
  const tickets = await labelledTickets(st, { days: 14, log });
  const cur = tally(tickets, now - 7 * DAY, now), prev = tally(tickets, now - 14 * DAY, now - 7 * DAY);
  return { text: renderTopics(cur, prev), cur, prev };
}

module.exports = { TOPICS, NOT_SUPPORT, BROADCAST, PIPELINES, tally, renderTopics, parseLabels, buildPrompt, labelledTickets, topicsSection };
