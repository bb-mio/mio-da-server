// v3Jira: keeps the V3 assistant in step with the MIO Jira pipeline. Every 10 minutes
// (launchd com.mioda.v3-jira) it writes v3desk/live/jira.md: the live status of every MIO
// ticket the curated V3 notes cite, plus what moved in the last 14 days. The bot's
// CLAUDE.md says this file's status beats anything written in the notes, so answers follow
// Jira straight away. When a cited ticket changes status, one alert (DA thread in
// #mio-agent-logs) names the note lines that mention it, so the wording gets updated.
// It lives in live/, not generated/, because the nightly refresh swaps generated/ whole.
//   node src/v3Jira.js
require("./env");
const fs = require("fs");
const path = require("path");
const https = require("https");
const { V3_DIR } = require("./v3Prompt");

const KEY = /\bMIO-\d{1,6}\b/g;
const CURATED = ["v3-facts.md", "known-gaps.md", "migration.md", "CLAUDE.md"];
const FIELDS = "summary,status,updated,created,issuetype";
const LIMITS = { shipped: 150, merged: 100, qa: 60, created: 100 };
const STATE = () => process.env.V3_JIRA_STATE || path.join(__dirname, "..", "data", "v3-jira-state.json");

// Every MIO key in the curated notes, with where it's cited.
function citedKeys(dir = V3_DIR) {
  const out = new Map();
  for (const file of CURATED) {
    let text;
    try { text = fs.readFileSync(path.join(dir, file), "utf8"); } catch { continue; }
    text.split("\n").forEach((line, i) => {
      for (const key of new Set(line.match(KEY) || [])) {
        if (!out.has(key)) out.set(key, []);
        out.get(key).push({ file, line: i + 1 });
      }
    });
  }
  return out;
}

function stage(status) {
  const s = String(status || "").toLowerCase();
  if (/^(done|deployed|closed|released|resolved)$/.test(s)) return "shipped";
  if (/merged/.test(s)) return "merged";
  if (/qa|review|testing/.test(s)) return "qa";
  return "open";
}

const day = (iso) => String(iso || "").slice(0, 10);
const cell = (s) => String(s || "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
const statusOf = (it) => (it.fields && it.fields.status && it.fields.status.name) || "?";
const line = (it) => `- ${it.key} (${statusOf(it)}, ${day(it.fields.updated)}): ${cell(it.fields.summary)}`;

function render({ cited, citedIssues, missing = [], recent, now, days }) {
  const generatedAt = new Date(now).toISOString();
  const byKey = new Map(citedIssues.map((it) => [it.key, it]));
  const L = [
    "# V3 Jira status (live)", "",
    `Generated ${generatedAt} from Jira project MIO, refreshed every 10 minutes. **This status beats any status written in v3-facts.md, known-gaps.md or migration.md.** If a note describes a ticket as open but it shows Deployed or Done here, the note is out of date: say so and give the date.`, "",
    "Status meaning: Deployed / Done = shipped. Merged = on main (backend main deploys to production on push; admin and portal changes need a release, see generated/releases.md). In QA / In Progress / To Do = not shipped.", "",
    "A ticket's status says whether THAT ticket's work shipped. A ticket can stay open after part of it shipped, or be Deployed on the backend with no admin screen yet. For what users can see in the admin, generated/admin-map.md and generated/releases.md decide.", "",
    "## Tickets the V3 notes cite", "",
    "| Ticket | Status | Updated | Summary | Cited in |", "|---|---|---|---|---|",
  ];
  for (const [key, refs] of [...cited.entries()].sort()) {
    const where = refs.map((r) => `${r.file}:${r.line}`).join(", ");
    const it = byKey.get(key);
    L.push(it ? `| ${key} | ${statusOf(it)} | ${day(it.fields.updated)} | ${cell(it.fields.summary)} | ${where} |`
      : `| ${key} | ${missing.includes(key) ? "not found in Jira" : "unknown"} |  |  | ${where} |`);
  }
  const since = now - days * 864e5;
  const groups = { shipped: [], merged: [], qa: [], created: [] };
  for (const it of recent) {
    const g = stage(statusOf(it));
    if (g !== "open") groups[g].push(it);
    else if (Date.parse(it.fields.created) >= since) groups.created.push(it);
  }
  const section = (title, items, cap) => {
    L.push("", `### ${title}`, "");
    if (!items.length) { L.push("(none)"); return; }
    L.push(...items.slice(0, cap).map(line));
    if (items.length > cap) L.push(`(${items.length - cap} more not listed)`);
  };
  L.push("", `## Moved in the last ${days} days (newest first)`);
  section("Shipped (Deployed / Done)", groups.shipped, LIMITS.shipped);
  section("Merged (on main; may not be live in the admin or portal yet)", groups.merged, LIMITS.merged);
  section("In QA", groups.qa, LIMITS.qa);
  section(`New tickets (created in the last ${days} days, still open)`, groups.created, LIMITS.created);
  return L.join("\n") + "\n";
}

// Alert lines for cited tickets whose status moved since the last run. No previous state = silent.
function changes(prev, citedIssues, cited) {
  const out = [];
  for (const it of citedIssues) {
    const before = prev[it.key];
    const after = statusOf(it);
    if (!before || before === after) continue;
    const where = (cited.get(it.key) || []).map((r) => `${r.file}:${r.line}`).join(", ");
    out.push(`[V3] ${it.key} moved ${before} → ${after}: "${cell(it.fields.summary)}". The V3 notes cite it at ${where}. Answers already use the new status; update the wording in v3desk.`);
  }
  return out;
}

async function searchRecent({ get, days = 14, maxPages = 10 }) {
  const jql = encodeURIComponent(`project = MIO AND updated >= -${days}d ORDER BY updated DESC`);
  const out = [];
  let token = null;
  for (let page = 0; page < maxPages; page++) {
    const r = await get(`/search/jql?jql=${jql}&maxResults=100&fields=${FIELDS}${token ? `&nextPageToken=${encodeURIComponent(token)}` : ""}`);
    out.push(...(r.issues || []));
    if (r.isLast || !r.nextPageToken) break;
    token = r.nextPageToken;
  }
  return out;
}

async function fetchCited({ get, keys, concurrency = 5 }) {
  const found = [], missing = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
    while (i < keys.length) {
      const key = keys[i++];
      try { found.push(await get(`/issue/${key}?fields=${FIELDS}`)); }
      catch (e) { if (e.status === 404) missing.push(key); else throw e; }
    }
  }));
  return { found, missing };
}

function readState(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } }
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

async function run({ dir = V3_DIR, statePath = STATE(), get, alert = () => {}, now = Date.now, days = 14, log = () => {} }) {
  const state = readState(statePath);
  const say = (level, text) => { try { alert(level, text); } catch (e) { log("alert failed: " + e.message); } };
  try {
    const cited = citedKeys(dir);
    const { found, missing } = await fetchCited({ get, keys: [...cited.keys()] });
    const recent = await searchRecent({ get, days });
    writeAtomic(path.join(dir, "live", "jira.md"), render({ cited, citedIssues: found, missing, recent, now: now(), days }));
    for (const text of changes(state.status || {}, found, cited)) say("info", text);
    if (state.error) say("info", `[V3] Jira sync is working again (was failing: ${state.error}).`);
    writeAtomic(statePath, JSON.stringify({ status: Object.fromEntries(found.map((it) => [it.key, statusOf(it)])), error: null, at: new Date(now()).toISOString() }));
    log(`ok: ${found.length} cited (${missing.length} not found), ${recent.length} recent`);
    return { ok: true, cited: found.length, missing: missing.length, recent: recent.length };
  } catch (e) {
    const msg = String(e.message || e).slice(0, 200);
    if (state.error !== msg) say("fail", `[V3] Jira sync failed, the bot keeps the last good status file: ${msg}`);
    writeAtomic(statePath, JSON.stringify({ ...state, error: msg }));
    log("failed: " + msg);
    return { ok: false, error: msg };
  }
}

// Jira GET through jiraApi's target (the cloud gateway for scoped tokens). Errors carry .status.
function jiraGet(apiPath) {
  const { host, prefix } = require("./jiraApi").jiraTarget();
  const auth = "Basic " + Buffer.from(`${process.env.JIRA_EMAIL || ""}:${process.env.JIRA_TOKEN || process.env.JIRA_API_TOKEN || ""}`).toString("base64");
  return new Promise((resolve, reject) => {
    const req = https.request({ host, path: `${prefix}/rest/api/3${apiPath}`, headers: { Authorization: auth, Accept: "application/json", "User-Agent": "mioda-v3-jira" } }, (r) => {
      let body = "";
      r.on("data", (c) => (body += c));
      r.on("end", () => {
        if (r.statusCode < 200 || r.statusCode >= 300) return reject(Object.assign(new Error(`Jira ${r.statusCode} ${apiPath.split("?")[0]}`), { status: r.statusCode }));
        try { resolve(JSON.parse(body)); } catch { reject(new Error(`Jira sent invalid JSON for ${apiPath.split("?")[0]}`)); }
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error("Jira request timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function main() {
  const log = (...a) => console.log(new Date().toISOString(), "[v3-jira]", ...a);
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const alert = (level, text) => require("./ops/events").emit({ agent: "da", level, text: esc(text) });
  const r = await run({ get: jiraGet, alert, log });
  process.exit(r.ok ? 0 : 1);
}

if (require.main === module) main().catch((e) => { console.error("[v3-jira] crashed:", e.message); process.exit(1); });

module.exports = { citedKeys, stage, render, changes, searchRecent, fetchCited, run, jiraGet };
