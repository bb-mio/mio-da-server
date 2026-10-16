// Read-only Jira triage for the DA. Look up an engineering issue by key, or search
// by text/JQL, so a customer ticket can be tied to a tracked bug/incident with real
// status. READ-ONLY: GET only. Creds from .env (piped from wherever they live):
//   JIRA_BASE_URL = your-domain.atlassian.net   (protocol optional)
//   JIRA_EMAIL, JIRA_API_TOKEN                   (Atlassian API token, Basic auth)
// Scope the token to a read-only account/projects — Jira tokens carry the user's
// permissions, so "read-only" is enforced by the account, not the token itself.
//
//   node src/jira.js <ISSUE-KEY>            e.g. SRCH-1234
//   node src/jira.js search "<text or JQL>" e.g. "custom domain 404"

require("./env");
const https = require("https");
const BASE = String(process.env.JIRA_BASE_URL || "northresults.atlassian.net").replace(/^https?:\/\//, "").replace(/\/+$/, "");
const EMAIL = process.env.JIRA_EMAIL;
const TOKEN = process.env.JIRA_TOKEN || process.env.JIRA_API_TOKEN;
const AUTH = "Basic " + Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");

function api(path) {
  return new Promise((res, rej) => {
    const { host, prefix } = require("./jiraApi").jiraTarget();
    const r = https.request({ host, path: prefix + "/rest/api/3" + path, headers: { Authorization: AUTH, "user-agent": "mio-da/1.0", accept: "application/json" } },
      (x) => { let d = ""; x.on("data", c => d += c); x.on("end", () => res({ status: x.statusCode, body: d })); });
    r.on("error", rej); r.end();
  });
}
async function j(path) { const r = await api(path); if (r.status < 200 || r.status >= 300) throw new Error(`${path.split("?")[0]} → ${r.status}: ${r.body.slice(0, 160)}`); return JSON.parse(r.body); }
// Atlassian Document Format → plain text (walk text nodes; break paragraphs).
function adf(n) { if (!n) return ""; if (n.text) return n.text; let s = Array.isArray(n.content) ? n.content.map(adf).join("") : ""; if (n.type === "paragraph" || n.type === "heading") s += "\n"; return s; }
const F = (o, p, d) => (p.split(".").reduce((a, k) => (a && a[k] != null ? a[k] : null), o)) ?? d;

function printIssue(it, full) {
  const f = it.fields || {};
  console.log(`\n● ${it.key}  [${F(f, "status.name", "?")}]  ${F(f, "summary", "")}`);
  console.log(`  type: ${F(f, "issuetype.name", "?")} | priority: ${F(f, "priority.name", "—")} | assignee: ${F(f, "assignee.displayName", "unassigned")}`);
  console.log(`  updated: ${String(F(f, "updated", "")).slice(0, 10)} | created: ${String(F(f, "created", "")).slice(0, 10)}`);
  if (full) { const desc = adf(f.description).replace(/\n{2,}/g, "\n").trim(); if (desc) console.log("  desc: " + desc.slice(0, 400).replace(/\n/g, "\n        ")); }
  console.log(`  link: https://${BASE}/browse/${it.key}`);
}
(async () => {
  if (!BASE || !EMAIL || !TOKEN) { console.error("jira: set JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN in ~/mio-da-server/.env"); process.exit(2); }
  const args = process.argv.slice(2);
  const isSearch = args[0] === "search";
  const q = (isSearch ? args.slice(1) : args).join(" ").trim();
  if (!q) { console.error('usage: node jira.js <ISSUE-KEY> | search "<text or JQL>"'); process.exit(1); }
  const fields = "summary,status,assignee,priority,issuetype,created,updated,description";
  if (!isSearch && /^[A-Z][A-Z0-9]+-\d+$/.test(q)) {
    printIssue(await j(`/issue/${q}?fields=${fields}`), true);
    // Whether and when it went live, from the deploy watch's own record (instant; no replay).
    try {
      const st = require("./store").createStore(process.env.STORE_PATH || require("path").join(__dirname, "..", "data", "state.db"));
      try { const line = require("./deployWatch").shippedLine(st, q); if (line) console.log(line); } finally { st.close(); }
    } catch (e) { console.log(`(deploy status unavailable: ${e.message})`); }
    return;
  }
  const jql = /[~=]|ORDER BY|project\s*=|status\s*=/i.test(q) ? q : `text ~ "${q.replace(/"/g, "")}" ORDER BY updated DESC`;
  const r = await j(`/search/jql?jql=${encodeURIComponent(jql)}&maxResults=6&fields=${fields}`);
  const issues = r.issues || [];
  if (!issues.length) { console.log(`no Jira issues matched: ${q}`); return; }
  console.log(`showing ${issues.length}${r.isLast === false ? "+" : ""} match(es):`);
  issues.forEach(it => printIssue(it, false));
})().catch(e => { console.log("jira error: " + e.message); process.exit(1); });
