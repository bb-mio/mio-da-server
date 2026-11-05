// v3Jira: keeps the V3 assistant in step with the MIO Jira pipeline. Every 10 minutes
// (launchd com.mioda.v3-jira) it writes v3desk/live/jira.md: the live status of every MIO
// ticket the curated V3 notes cite, plus what moved in the last 14 days. The bot's
// CLAUDE.md says this file's status beats anything written in the notes, so answers follow
// Jira straight away. When a cited ticket's stage changes (pending, merged, shipped, closed),
// the note lines that mention it are rewritten and committed automatically (v3Drafts
// autoApplyChange); only a failed update alerts (DA thread in #mio-agent-logs). It lives in
// live/, not generated/, because the knowledge refresh swaps generated/ whole.
//   node src/v3Jira.js
require("./env");
const fs = require("fs");
const path = require("path");
const https = require("https");
const { V3_DIR } = require("./v3Prompt");
const { withRetry } = require("./v3Knowledge");

const KEY = /\bMIO-\d{1,6}\b/g;
// CLAUDE.md is left out on purpose: its examples aren't citations.
const CURATED = ["v3-facts.md", "known-gaps.md", "migration.md", "parity.md", "admin-guide.md"];
const FIELDS = "summary,status,updated,created,issuetype";
const LIMITS = { shipped: 150, merged: 100, qa: 60, closed: 40, created: 100 };
const ALERT_AFTER_FAILS = 2; // one blip is normal; two runs in a row is worth a look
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
  if (/^(done|deployed|released|resolved|closed)$/.test(s)) return "shipped";
  if (/won.?t|cancel|reject|duplicate|obsolete|declined/.test(s)) return "closed";
  if (/merged/.test(s)) return "merged";
  if (/qa|review|testing/.test(s)) return "qa";
  return "open";
}
// What a note's wording depends on: In Progress and In QA bouncing doesn't change it.
const coarse = (status) => { const g = stage(status); return g === "qa" || g === "open" ? "pending" : g; };

const day = (iso) => String(iso || "").slice(0, 10);
const cell = (s) => String(s || "").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
const statusOf = (it) => (it.fields && it.fields.status && it.fields.status.name) || "?";
const line = (it) => `- ${it.key} (${statusOf(it)}, ${day(it.fields.updated)}): ${cell(it.fields.summary)}`;

function render({ cited, citedIssues, missing = [], errored = {}, recent, truncated = false, now, days }) {
  const byKey = new Map(citedIssues.map((it) => [it.key, it]));
  const L = [
    "# V3 Jira status (live)", "",
    `Generated ${new Date(now).toISOString()} from Jira project MIO, refreshed every 10 minutes. **This status beats any status written in v3-facts.md, known-gaps.md, migration.md or parity.md.** If a note describes a ticket as open but it shows Deployed or Done here, the note is out of date: say so and give the date.`, "",
    "Status meaning: Deployed / Done = shipped. Merged = on main (backend main deploys to production on push; admin and portal changes need a release, see generated/releases.md). In QA / In Progress / To Do = not shipped.", "",
    "A ticket's status says whether THAT ticket's work shipped. A ticket can stay open after part of it shipped, or be Deployed on the backend with no admin screen yet. For what users can see in the admin, generated/admin-map.md and generated/releases.md decide.", "",
    "## Tickets the V3 notes cite", "",
    "| Ticket | Status | Updated | Summary | Cited in |", "|---|---|---|---|---|",
  ];
  for (const [key, refs] of [...cited.entries()].sort()) {
    const where = refs.map((r) => `${r.file}:${r.line}`).join(", ");
    const it = byKey.get(key);
    if (it) L.push(`| ${key} | ${statusOf(it)} | ${day(it.fields.updated)} | ${cell(it.fields.summary)} | ${where} |`);
    else if (missing.includes(key)) L.push(`| ${key} | not found in Jira |  |  | ${where} |`);
    else L.push(`| ${key} | unknown (Jira error${errored[key] ? `; last known: ${errored[key]}` : ""}) |  |  | ${where} |`);
  }
  const since = now - days * 864e5;
  const groups = { shipped: [], merged: [], qa: [], closed: [], created: [] };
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
  if (truncated) L.push("", `(Jira returned more than ${recent.length} tickets; only the most recently updated are listed.)`);
  section("Shipped (Deployed / Done)", groups.shipped, LIMITS.shipped);
  section("Merged (on main; may not be live in the admin or portal yet)", groups.merged, LIMITS.merged);
  section("In QA", groups.qa, LIMITS.qa);
  section("Closed without shipping (won't do, duplicate, cancelled)", groups.closed, LIMITS.closed);
  section(`New tickets (created in the last ${days} days, still open)`, groups.created, LIMITS.created);
  return L.join("\n") + "\n";
}

// Cited tickets whose coarse stage moved since the last run. No previous state = silent.
function changeList(prev, current, cited, summaries = {}, updated = {}) {
  const out = [];
  for (const [key, after] of Object.entries(current)) {
    const before = prev[key];
    if (!before || coarse(before) === coarse(after)) continue;
    // Done -> Merged is a workflow step back before Deployed, not news (it made duplicate drafts on 10-27).
    if (coarse(before) === "shipped" && coarse(after) === "merged") continue;
    out.push({ key, before, after, summary: summaries[key] || "", updated: updated[key] || "", refs: cited.get(key) || [] });
  }
  return out;
}
const changeText = (c) => `[V3] ${c.key} moved ${c.before} → ${c.after}${c.summary ? `: "${c.summary}"` : ""}. The V3 notes cite it at ${c.refs.map((r) => `${r.file}:${r.line}`).join(", ")}. Answers already use the new status; update the wording in v3desk.`;
function changes(prev, current, cited, summaries = {}) { return changeList(prev, current, cited, summaries).map(changeText); }

async function searchRecent({ get, days = 14, maxPages = 10 }) {
  const jql = encodeURIComponent(`project = MIO AND updated >= -${days}d ORDER BY updated DESC`);
  const out = [];
  let token = null;
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    const r = await get(`/search/jql?jql=${jql}&maxResults=100&fields=${FIELDS}${token ? `&nextPageToken=${encodeURIComponent(token)}` : ""}`);
    out.push(...(r.issues || []));
    if (r.isLast || !r.nextPageToken) { token = null; break; }
    token = r.nextPageToken;
  }
  if (token) truncated = true;
  return Object.assign(out, { truncated });
}

// Cited tickets not already in the recent search. A 404 is "not found"; an auth error stops
// the run (nothing else will work); any other error marks just that ticket unknown.
async function fetchCited({ get, keys, concurrency = 5 }) {
  const found = [], missing = [], errored = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
    while (i < keys.length) {
      const key = keys[i++];
      try { found.push(await get(`/issue/${key}?fields=${FIELDS}`)); }
      catch (e) {
        if (e.status === 404) missing.push(key);
        else if (e.status === 401 || e.status === 403) throw e;
        else errored.push(key);
      }
    }
  }));
  return { found, missing, errored };
}

function readState(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { return {}; } }
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
}
// The same failure from different tickets or paths counts as one problem.
const errorKey = (msg) => String(msg).replace(/\/\S*/g, "").replace(/MIO-\d+/g, "").replace(/\s+/g, " ").trim();

// onChanges(list): optional handler for stage changes (main() drafts note edits with it);
// without one, each change is a plain alert.
async function run({ dir = V3_DIR, statePath = STATE(), get, alert = () => {}, onChanges = null, now = Date.now, days = 14, log = () => {}, sleep }) {
  const state = readState(statePath);
  const prevStatus = state.status || {};
  const say = (level, text) => { try { alert(level, text); } catch (e) { log("alert failed: " + e.message); } };
  const getR = (p) => withRetry(() => get(p), sleep ? { sleep } : {});
  try {
    const cited = citedKeys(dir);
    const recent = await searchRecent({ get: getR, days });
    const inRecent = new Map(recent.map((it) => [it.key, it]));
    const { found, missing, errored } = await fetchCited({ get: getR, keys: [...cited.keys()].filter((k) => !inRecent.has(k)) });
    const citedIssues = [...found, ...[...cited.keys()].filter((k) => inRecent.has(k)).map((k) => inRecent.get(k))];
    const current = Object.fromEntries(citedIssues.map((it) => [it.key, statusOf(it)]));
    const carried = Object.fromEntries(errored.filter((k) => prevStatus[k]).map((k) => [k, prevStatus[k]]));
    writeAtomic(path.join(dir, "live", "jira.md"), render({ cited, citedIssues, missing, errored: carried, recent, truncated: recent.truncated, now: now(), days }));
    // State first, alerts after: a failed state write must not repeat the same alerts next run.
    writeAtomic(statePath, JSON.stringify({ status: { ...carried, ...current }, failCount: 0, error: null, at: new Date(now()).toISOString() }));
    const summaries = Object.fromEntries(citedIssues.map((it) => [it.key, cell(it.fields.summary)]));
    const updated = Object.fromEntries(citedIssues.map((it) => [it.key, day(it.fields.updated)]));
    const list = changeList(prevStatus, current, cited, summaries, updated);
    if (list.length && onChanges) {
      try { await onChanges(list, { say, log }); }
      catch (e) { log("change handler failed: " + e.message); for (const c of list) say("info", changeText(c)); }
    } else {
      for (const c of list) say("info", changeText(c));
    }
    if ((state.failCount || 0) >= ALERT_AFTER_FAILS) say("info", `[V3] Jira sync is working again (was failing: ${state.error}).`);
    if (errored.length) log(`warning: ${errored.length} cited ticket(s) unreadable this run: ${errored.join(", ")}`);
    log(`ok: ${citedIssues.length} cited (${missing.length} not found, ${errored.length} errored), ${recent.length} recent${recent.truncated ? " (truncated)" : ""}`);
    return { ok: true, cited: citedIssues.length, missing: missing.length, errored: errored.length, recent: recent.length };
  } catch (e) {
    const msg = String(e.message || e).slice(0, 200);
    const failCount = (state.failCount || 0) + 1;
    const key = errorKey(msg);
    const alerted = failCount >= ALERT_AFTER_FAILS && state.alerted !== key;
    try { writeAtomic(statePath, JSON.stringify({ ...state, failCount, error: msg, alerted: alerted ? key : state.alerted || null })); } catch (we) { log("state write failed: " + we.message); }
    if (alerted) say("fail", `[V3] Jira sync has failed ${failCount} runs in a row; the bot keeps the last good status file: ${msg}`);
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
  // Each change is drafted and applied to the notes automatically, then committed (Brandon,
  // 2026-10-27: no review cards; the assistant stays up to date on its own). Only failures alert.
  const onChanges = async (list, { say }) => {
    const { autoApplyChange } = require("./v3Drafts");
    const runClaude = require("./mioVaRunner").runMioVaRaw;
    for (const change of list) {
      try {
        const r = await autoApplyChange({ change, run: runClaude });
        log(`auto-updated notes for ${change.key}: ${r.applied} line(s)${r.sha ? `, committed ${r.sha}` : ""}${r.commitError ? `, NOT committed: ${r.commitError}` : ""}`);
        if (r.commitError) say("info", `[V3] Notes updated for ${change.key} but not committed: ${r.commitError}`);
      } catch (e) {
        log(`auto-update for ${change.key} failed: ${e.message}`);
        say("info", changeText(change) + ` (Automatic update failed: ${String(e.message).slice(0, 120)})`);
      }
    }
  };
  const r = await run({ get: jiraGet, alert, onChanges, log });
  process.exit(r.ok ? 0 : 1);
}

if (require.main === module) main().catch((e) => { console.error("[v3-jira] crashed:", e.message); process.exit(1); });

module.exports = { citedKeys, stage, coarse, render, changes, changeList, searchRecent, fetchCited, run, jiraGet, errorKey };
