// bugReport — answers the weekly "Bug Report Request" (C069EHJBV8W, Mondays
// 09:15 ET) in its thread with the list Brandon used to paste from KibanaToolUI's
// "Weekly Report" export: every open HubSpot ticket linked to a Jira issue,
// grouped by ticket owner, one row per Jira key.
//   • Status and priority come live from Jira (HubSpot's synced copy goes stale);
//     if Jira is unreachable the HubSpot copy is used and the reply says so.
//   • Weekly scope = Jira To Do / In Progress / In QA / Done (and anything else
//     KibanaToolUI files under To Do); Blocked, Merged, Deployed, Closed drop out.
//   • An important customer raises the priority one level: $5k+ lifetime spend
//     (HubSpot) AND a customer for 2+ years (Chargebee). Brandon, 2026-09-29.
// Design: docs/plans/2026-09-29-ticket-watch-design.md
const { jiraTarget } = require("./jiraApi");
const YEAR = 365.25 * 864e5;
const PORTAL = process.env.HUBSPOT_PORTAL_ID || "23365482";
const LEVELS = ["Lowest", "Low", "Medium", "High", "Highest"];
const WEEKLY_OUT = new Set(["blocked", "merged", "deployed", "closed"]);
// KibanaToolUI's owner labels (backend/routes/bug-tickets.js); anyone else gets
// their HubSpot first name.
const OWNER_NAMES = { 1958763385: "Brandon", 320982915: "Erika", 1816788133: "Jamal N", 289169057: "Kat R", 312165263: "Rashid", 320982912: "Remshar", 320982913: "Zyra" };
const IMPORTANT_SPEND = 5000;
const IMPORTANT_YEARS = 2;

function bump(priority) {
  const i = LEVELS.findIndex((l) => l.toLowerCase() === String(priority || "").toLowerCase());
  return i < 0 ? priority : LEVELS[Math.min(i + 1, LEVELS.length - 1)];
}

function isImportant(customer, now = new Date()) {
  if (!customer || customer.spend == null || !customer.since) return false;
  return customer.spend >= IMPORTANT_SPEND && now.getTime() - customer.since >= IMPORTANT_YEARS * YEAR;
}

// One row per Jira key, in ticket order (most recently modified first, so a key on
// two tickets goes with the newer one). `live` = { KEY: {status, priority} } or null.
function selectRows(tickets, live) {
  const seen = new Set();
  const rows = [];
  for (const t of tickets) {
    t.keys.forEach((key, i) => {
      const l = (live && live[key]) || {};
      const status = l.status || t.statuses[i] || t.statuses[0] || "Unknown";
      const jiraPriority = l.priority || t.priorities[i] || t.priorities[0] || "None";
      if (WEEKLY_OUT.has(status.trim().toLowerCase()) || seen.has(key)) return;
      seen.add(key);
      rows.push({ key, ticketId: t.id, ownerId: t.ownerId, status, jiraPriority });
    });
  }
  return rows;
}

async function collectReport({ hsTickets, jiraLive, customerOf, ownerName = async () => null, now = new Date(), log = () => {} }) {
  const tickets = await hsTickets.openJiraTickets();
  const keys = [...new Set(tickets.flatMap((t) => t.keys))];
  let live = null;
  try { live = keys.length ? await jiraLive(keys) : {}; } catch (e) { log(`bug report: Jira unreachable (${e.message}); using HubSpot's synced copy`); }
  const rows = selectRows(tickets, live);
  for (const r of rows) {
    const c = await customerOf(r.ticketId).catch((e) => { log(`bug report: customer lookup failed for ${r.ticketId}: ${e.message}`); return null; });
    r.priority = isImportant(c, now) ? bump(r.jiraPriority) : r.jiraPriority;
    r.owner = OWNER_NAMES[r.ownerId] || (r.ownerId ? await ownerName(r.ownerId).catch(() => null) : null) || "Unassigned";
  }
  return { rows, jiraLive: live !== null };
}

const EMOJI = { highest: "🔴", critical: "🔴", high: "🔺", medium: "🔶", low: "🔹", lowest: "🔹" };
const WEIGHT = { highest: 0, critical: 0, high: 1, medium: 2, low: 3, lowest: 4 };

const JIRA_DOWN = "Jira was unreachable, so statuses and priorities are HubSpot's synced copy.";
const jiraUrl = (key) => `https://${jiraTarget().site}/browse/${key}`;
const hsUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/0-5/${id}`;
const emoji = (p) => EMOJI[String(p).toLowerCase()] || "◾";
const heading = (name, n) => `${name} - ${n} ticket${n === 1 ? "" : "s"}`;

// Owners A-Z (Unassigned last); inside each, priority then Jira key.
function groupRows(rows) {
  const groups = new Map();
  for (const r of rows) (groups.get(r.owner) || groups.set(r.owner, []).get(r.owner)).push(r);
  const weight = (p) => WEIGHT[String(p).toLowerCase()] ?? 5;
  return [...groups.keys()].sort((a, b) => (a === "Unassigned") - (b === "Unassigned") || a.localeCompare(b))
    .map((name) => [name, groups.get(name).sort((a, b) => weight(a.priority) - weight(b.priority) || a.key.localeCompare(b.key))]);
}

// Plain text: KibanaToolUI's export layout, with the key linked to Jira and the
// HubSpot URL shortened to "Ticket Link". Slack draws tabs as fixed-width gaps, so
// this doesn't line up; it is the notification/search fallback for reportBlocks.
function formatReport({ rows, jiraLive = true }) {
  if (!rows.length) return "No open tickets are linked to Jira right now.";
  const priLen = Math.max(...rows.map((r) => r.priority.length));
  const stsLen = Math.max(...rows.map((r) => r.status.length));
  const out = [];
  for (const [name, g] of groupRows(rows)) {
    if (out.length) out.push("");
    out.push(heading(name, g.length));
    for (const r of g) out.push(`${emoji(r.priority)} ${r.priority.padEnd(priLen)}\t\t<${jiraUrl(r.key)}|${r.key}>\t\t${r.status.padEnd(stsLen)}\t\t<${hsUrl(r.ticketId)}|Ticket Link>`);
  }
  if (!jiraLive) out.push("", `_${JIRA_DOWN}_`);
  return out.join("\n");
}

// What Slack shows: each owner's heading as text, their rows in a monospace block
// so the columns line up (Brandon picked this over tabs and a Slack table,
// 2026-09-29). Links stay clickable inside the block. null when there's nothing.
function reportBlocks({ rows, jiraLive = true }) {
  if (!rows.length) return null;
  const priLen = Math.max(...rows.map((r) => r.priority.length));
  const keyLen = Math.max(...rows.map((r) => r.key.length));
  const stsLen = Math.max(...rows.map((r) => r.status.length));
  const text = (t) => ({ type: "text", text: t });
  const elements = [];
  groupRows(rows).forEach(([name, g], gi) => {
    elements.push({ type: "rich_text_section", elements: [text(`${gi ? "\n" : ""}${heading(name, g.length)}`)] });
    const pre = [];
    g.forEach((r, i) => {
      // Emoji as characters: preformatted blocks reject emoji elements.
      pre.push(text(`${emoji(r.priority)} ${r.priority.padEnd(priLen)}   `), { type: "link", url: jiraUrl(r.key), text: r.key },
        text(`${" ".repeat(keyLen - r.key.length)}   ${r.status.padEnd(stsLen)}   `), { type: "link", url: hsUrl(r.ticketId), text: "Ticket Link" });
      if (i < g.length - 1) pre.push(text("\n"));
    });
    elements.push({ type: "rich_text_preformatted", border: 0, elements: pre });
  });
  if (!jiraLive) elements.push({ type: "rich_text_section", elements: [{ type: "text", text: `\n${JIRA_DOWN}`, style: { italic: true } }] });
  return [{ type: "rich_text", elements }];
}

const TRIGGER = /weekly Bug Report/i;

// Called on every poll. Reads the channel since the last seen message; the first
// run looks back one day, so an old request is never answered late.
async function pollBugReportOnce({ web, channel, botId, store, collect, now = new Date(), log = () => {} }) {
  const key = `bugreport:lastTs:${channel}`;
  const oldest = store.getMeta(key) || String(Math.floor((now.getTime() - 864e5) / 1000));
  const r = await web.conversations.history({ channel, oldest, limit: 200 });
  const msgs = (r.messages || []).slice().sort((a, b) => Number(a.ts) - Number(b.ts));
  let replied = 0;
  for (const m of msgs) {
    if (m.bot_id !== botId || !TRIGGER.test(String(m.text || ""))) continue;
    if (store.getMeta(`bugreport:${m.ts}`)) continue;
    const report = await collect(); // throws → nothing posted, lastTs not advanced, retried next poll
    const blocks = reportBlocks(report);
    await web.chat.postMessage({ channel, thread_ts: m.ts, text: formatReport(report), ...(blocks ? { blocks } : {}), unfurl_links: false, unfurl_media: false });
    store.setMeta(`bugreport:${m.ts}`, now.toISOString());
    replied++;
    log(`bug report posted in ${channel} thread ${m.ts} (${report.rows.length} Jira issues)`);
  }
  if (msgs.length) store.setMeta(key, msgs[msgs.length - 1].ts);
  return replied;
}

function depsFromEnv({ store, log = () => {} }) {
  const { WebClient } = require("@slack/web-api");
  const axios = require("axios");
  const { createHubspotTickets } = require("./hubspotTickets");
  const { createChargebeeClient } = require("./chargebeeClient");
  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  const hsTickets = createHubspotTickets();
  const chargebee = createChargebeeClient();
  // bulkfetch, not JQL: one deleted/renamed key fails a whole `key in (...)` query.
  const jiraLive = async (keys) => {
    const { host, prefix } = jiraTarget();
    const auth = { username: process.env.JIRA_EMAIL, password: process.env.JIRA_TOKEN || process.env.JIRA_API_TOKEN };
    const out = {};
    for (let i = 0; i < keys.length; i += 100) {
      const r = await axios.post(`https://${host}${prefix}/rest/api/3/issue/bulkfetch`, { issueIdsOrKeys: keys.slice(i, i + 100), fields: ["status", "priority"] }, { auth, timeout: 20000 });
      for (const it of r.data.issues || []) out[it.key] = { status: ((it.fields || {}).status || {}).name || null, priority: ((it.fields || {}).priority || {}).name || null };
    }
    return out;
  };
  const collect = () => {
    const byEmail = new Map(); // per run: a customer with several tickets is looked up once
    const customerOf = async (ticketId) => {
      const email = await hsTickets.customerEmail(ticketId);
      if (!email) return null;
      if (!byEmail.has(email)) {
        byEmail.set(email, Promise.all([hsTickets.contactSpend(email), chargebee.findCustomersByEmail(email)]).then(([spend, customers]) => {
          const created = customers.map((c) => c.created_at).filter(Boolean);
          return { email, spend, since: created.length ? Math.min(...created) * 1000 : null };
        }));
      }
      return byEmail.get(email);
    };
    return collectReport({ hsTickets, jiraLive, customerOf, ownerName: hsTickets.ownerFirstName, now: new Date(), log });
  };
  return {
    web, store, log, collect,
    channel: process.env.BUG_REPORT_CHANNEL || "C069EHJBV8W",
    botId: process.env.BUG_REPORT_BOT_ID || "B076J3B6W1L",
  };
}

module.exports = { bump, isImportant, selectRows, collectReport, formatReport, reportBlocks, pollBugReportOnce, depsFromEnv };

if (require.main === module) {
  require("./env");
  if (!process.argv.includes("--dry-run")) { console.log("usage: node src/bugReport.js --dry-run"); process.exit(2); }
  (async () => {
    const deps = depsFromEnv({ store: null, log: (s) => console.error("  ·", s) });
    console.log(formatReport(await deps.collect()));
  })().catch((e) => { console.error("dry run failed:", e.message); process.exit(1); });
}
