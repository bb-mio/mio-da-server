// Deterministic "@DA jira" rundown — NO LLM, NO sandbox. Lists the team's SRCH
// tickets grouped by the SUPPORT PERSON who owns them, where "owner" = the owner
// of the HubSpot ticket linked from the Jira description (NOT the Jira assignee,
// who is a dev, nor the reporter, which is a bot). Read-only: GET/search only.
//
// Pipeline: JQL search SRCH → pull each description → extract the HubSpot ticket id
// → batch-read those tickets for hubspot_owner_id → resolve owner → group → format.
// Output mirrors Brandon's hand-written layout, with two changes he asked for:
//   • the SRCH key is a clickable Jira link
//   • the HubSpot URL is shortened to a clickable "Ticket Link"
require("./env");
const https = require("https");

const BASE = String(process.env.JIRA_BASE_URL || "northresults.atlassian.net").replace(/^https?:\/\//, "").replace(/\/+$/, "");
const EMAIL = process.env.JIRA_EMAIL;
const TOKEN = process.env.JIRA_TOKEN || process.env.JIRA_API_TOKEN;
const AUTH = "Basic " + Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
const HS_TOKEN = process.env.HUBSPOT_TOKEN;
const PORTAL_FALLBACK = String(process.env.HUBSPOT_PORTAL_ID || "23365482");

// The board is a rolling working set: everything not-Done, plus anything Done but
// touched recently (so a just-shipped fix still shows for one cycle). Overridable
// wholesale via JIRA_RUNDOWN_JQL if the team wants a different scope.
const DEFAULT_JQL = process.env.JIRA_RUNDOWN_JQL
  || `project = SRCH AND (statusCategory != Done OR updated >= -21d) ORDER BY created DESC`;

// Short group labels. firstName is the default; alias only where the desired label
// differs from the first name (e.g. two Jamals → "Jamal N"). Keyed by lowercased
// first name. Extend via JIRA_OWNER_ALIASES = {"jamal":"Jamal N", ...} (JSON).
let OWNER_ALIASES = { jamal: "Jamal N" };
try { if (process.env.JIRA_OWNER_ALIASES) OWNER_ALIASES = { ...OWNER_ALIASES, ...JSON.parse(process.env.JIRA_OWNER_ALIASES) }; } catch {}

const PRIORITY_EMOJI = { Highest: "🔴", High: "🔺", Medium: "🔶", Low: "🔷", Lowest: "⚪" };
const priEmoji = (name) => PRIORITY_EMOJI[name] || "⬜";

// ---- Jira (read-only) ----------------------------------------------------
// The GA /search/jql endpoint pages with nextPageToken (NOT startAt), and returns
// at most maxResults per page — mirror jira_pull.py: POST + loop until no token.
function jpost(path, body) {
  const data = JSON.stringify(body);
  return new Promise((res, rej) => {
    const { host, prefix } = require("./jiraApi").jiraTarget();
    const r = https.request({ host, path: prefix + "/rest/api/3" + path, method: "POST",
      headers: { Authorization: AUTH, "user-agent": "mio-da/1.0", accept: "application/json", "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
      (x) => { let d = ""; x.on("data", (c) => (d += c)); x.on("end", () => res({ status: x.statusCode, body: d })); });
    r.on("error", rej); r.write(data); r.end();
  });
}

async function searchIssues(jql) {
  const out = [];
  let tok = null;
  for (let page = 0; page < 8; page++) { // hard cap 8 pages (~800) — a backstop, not a real limit
    const body = { jql, fields: ["summary", "status", "priority", "description"], maxResults: 100 };
    if (tok) body.nextPageToken = tok;
    const r = await jpost("/search/jql", body);
    if (r.status < 200 || r.status >= 300) throw new Error(`Jira /search/jql → ${r.status}: ${r.body.slice(0, 160)}`);
    const j = JSON.parse(r.body);
    out.push(...(j.issues || []));
    tok = j.nextPageToken;
    if (!tok) break;
  }
  return out;
}

// The HubSpot link lives somewhere in the Jira description (visible text OR a link
// mark href). A description can reference MORE THAN ONE HubSpot ticket (e.g. a
// related/superseded ticket alongside the real one) — pick the ticket id that is
// referenced MOST OFTEN (the primary subject); ties keep first-seen order.
function hubspotRefFromDescription(description) {
  if (!description) return null;
  const blob = typeof description === "string" ? description : JSON.stringify(description);
  const matches = [...blob.matchAll(/app\.hubspot\.com\/contacts\/(\d+)\/(?:ticket|record\/0-5)\/(\d+)/gi)];
  if (!matches.length) return null;
  const counts = {}; const order = []; const portalOf = {};
  for (const m of matches) {
    const id = m[2];
    if (!(id in counts)) { counts[id] = 0; order.push(id); }
    counts[id]++; portalOf[id] = m[1];
  }
  order.sort((a, b) => counts[b] - counts[a]); // stable: sort() preserves first-seen on ties
  const ticketId = order[0];
  return { portal: portalOf[ticketId], ticketId };
}

// ---- HubSpot (read-only) -------------------------------------------------
function hsPost(path, body) {
  const data = JSON.stringify(body);
  return new Promise((res, rej) => {
    const r = https.request({ host: "api.hubapi.com", path, method: "POST",
      headers: { Authorization: `Bearer ${HS_TOKEN}`, "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
      (x) => { let d = ""; x.on("data", (c) => (d += c)); x.on("end", () => res({ status: x.statusCode, body: d })); });
    r.on("error", rej); r.write(data); r.end();
  });
}
function hsGet(path) {
  return new Promise((res, rej) => {
    const r = https.request({ host: "api.hubapi.com", path, method: "GET",
      headers: { Authorization: `Bearer ${HS_TOKEN}` } },
      (x) => { let d = ""; x.on("data", (c) => (d += c)); x.on("end", () => res({ status: x.statusCode, body: d })); });
    r.on("error", rej); r.end();
  });
}

// ticketId -> ownerId, in one batch call (up to 100 ids per batch).
async function ticketOwners(ids) {
  const map = {};
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const r = await hsPost("/crm/v3/objects/tickets/batch/read", {
      properties: ["hubspot_owner_id", "subject"],
      inputs: chunk.map((id) => ({ id: String(id) })),
    });
    if (r.status < 200 || r.status >= 300) throw new Error(`HubSpot batch/read → ${r.status}: ${r.body.slice(0, 160)}`);
    for (const t of (JSON.parse(r.body).results || [])) map[t.id] = (t.properties || {}).hubspot_owner_id || null;
  }
  return map;
}

// ownerId -> short display name (firstName, aliased where configured).
async function ownerNames() {
  const byId = {};
  let after;
  do {
    const r = await hsGet(`/crm/v3/owners?limit=100${after ? `&after=${after}` : ""}`);
    if (r.status < 200 || r.status >= 300) throw new Error(`HubSpot owners → ${r.status}: ${r.body.slice(0, 160)}`);
    const j = JSON.parse(r.body);
    for (const o of (j.results || [])) {
      const first = (o.firstName || "").trim();
      const label = OWNER_ALIASES[first.toLowerCase()] || first || (o.email || "").split("@")[0] || String(o.id);
      byId[String(o.id)] = label;
    }
    after = j.paging && j.paging.next && j.paging.next.after;
  } while (after);
  return byId;
}

// ---- Assemble ------------------------------------------------------------
async function runRundown({ jql } = {}) {
  if (!EMAIL || !TOKEN) throw new Error("Jira creds not set (JIRA_EMAIL / JIRA_API_TOKEN)");
  if (!HS_TOKEN) throw new Error("HUBSPOT_TOKEN not set");
  const issues = await searchIssues(jql || DEFAULT_JQL);

  // Attach the HubSpot ref to each issue.
  const rows = issues.map((it) => {
    const f = it.fields || {};
    const ref = hubspotRefFromDescription(f.description);
    return {
      key: it.key,
      num: Number((it.key.match(/(\d+)$/) || [])[1] || 0),
      status: (f.status || {}).name || "—",
      priority: (f.priority || {}).name || "—",
      hsId: ref ? ref.ticketId : null,
      portal: ref ? ref.portal : PORTAL_FALLBACK,
    };
  });

  // The support rundown is ONLY tickets a support person filed from a HubSpot
  // ticket (HubSpot link in the description). Everything else in the JQL window is
  // dev/legacy — excluded from the groups, reported as a count (no silent drop).
  const linked = rows.filter((r) => r.hsId);
  const excludedNoLink = rows.length - linked.length;

  const ids = [...new Set(linked.map((r) => r.hsId))];
  const owners = ids.length ? await ticketOwners(ids) : {};
  const names = ids.length ? await ownerNames() : {};

  // Group by owner short-name; a linked ticket whose owner can't be resolved goes
  // to a trailing "Unknown owner" bucket (rare — owner deleted / no owner set).
  const UNKNOWN = "Unknown owner";
  const groups = {};
  for (const r of linked) {
    const ownerId = owners[r.hsId];
    const name = (ownerId && names[ownerId]) ? names[ownerId] : UNKNOWN;
    (groups[name] = groups[name] || []).push(r);
  }

  const names_sorted = Object.keys(groups)
    .filter((n) => n !== UNKNOWN)
    .sort((a, b) => a.localeCompare(b));
  if (groups[UNKNOWN]) names_sorted.push(UNKNOWN);

  return {
    jql: jql || DEFAULT_JQL,
    total: linked.length,
    scanned: rows.length,
    excludedNoLink,
    groups: names_sorted.map((name) => ({
      name,
      tickets: groups[name].sort((a, b) => a.num - b.num),
    })),
  };
}

// ---- Slack blocks --------------------------------------------------------
function line(r) {
  const jira = `<https://${BASE}/browse/${r.key}|${r.key}>`;
  const hs = r.hsId
    ? `<https://app.hubspot.com/contacts/${r.portal}/record/0-5/${r.hsId}|Ticket Link>`
    : "_(no HubSpot link)_";
  return `${priEmoji(r.priority)} ${r.priority}\t\t${jira}\t\t${r.status}\t\t${hs}`;
}

function rundownBlocks(result) {
  const blocks = [{ type: "header", text: { type: "plain_text", text: `SRCH rundown — ${result.total} tickets`, emoji: true } }];
  if (!result.groups.length) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: "_No SRCH tickets matched._" } });
    return blocks;
  }
  for (const g of result.groups) {
    const body = `*${g.name} - ${g.tickets.length} ticket${g.tickets.length === 1 ? "" : "s"}*\n` +
      g.tickets.map(line).join("\n");
    // Slack section text caps at 3000 chars — chunk a huge group just in case.
    for (let i = 0; i < body.length; i += 2900) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: body.slice(i, i + 2900) } });
    }
  }
  const note = `Grouped by HubSpot ticket owner · ${result.scanned} SRCH scanned, ${result.excludedNoLink} without a HubSpot link excluded · scope: \`${result.jql}\``;
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: note }] });
  return blocks;
}

module.exports = { runRundown, rundownBlocks };

// CLI: node src/jiraRundown.js   → prints the resolved groups (for smoke-testing)
if (require.main === module) {
  runRundown().then((r) => {
    console.log(`JQL: ${r.jql}`);
    console.log(`Linked: ${r.total} · scanned ${r.scanned} · excluded (no HS link) ${r.excludedNoLink}`);
    for (const g of r.groups) {
      console.log(`\n${g.name} - ${g.tickets.length} tickets`);
      for (const t of g.tickets) console.log(`  ${priEmoji(t.priority)} ${t.priority}  ${t.key}  ${t.status}  hs:${t.hsId || "-"}`);
    }
  }).catch((e) => { console.error("ERR:", e.message); process.exit(1); });
}
