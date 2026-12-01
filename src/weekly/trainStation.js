// Release Train station (Brandon, 2026-11-16): who's queued for the next member.dev production train,
// which trains left, and new MIO tickets. Read-only (github-ro GET, Jira search). Design:
// mio-activity-dashboard/docs/plans/2026-11-16-release-train-station-design.md
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { jiraTarget } = require("../jiraApi");

const REPOS = { "mio-backend": "Backend", "mio-hub": "Hub", "mio-platform": "Admin", "mio-cli": "CLI" };
const RELEASES = "mio-releases";
const GITHUB_RO = path.join(os.userInfo().homedir, "nova-tools", "github-ro.mjs");
const CACHE = path.join(__dirname, "..", "..", "data", "train-station-cache.json");
const DAY = 864e5;
const FRESH_MS = 45 * 60e3;   // a departure this new may still play on a TV (30 min), so it needs its manifest
const KEYS = /\bMIO-\d+\b/g;

function parsePrsTsv(text) {
  return String(text || "").split("\n").map((l) => l.split("\t")).filter((c) => c.length >= 4 && /^\d+$/.test(c[0]))
    .map(([n, mergedAt, branch, ...t]) => ({ number: Number(n), mergedAt, branch, title: t.join("\t") }));
}
function keysOf({ branch, title }) {
  const b = String(branch || "").match(/\bMIO-\d+\b/);
  if (b) return [b[0]];
  return [...new Set(String(title || "").match(KEYS) || [])];
}
// ET wall time -> UTC ISO (handles daylight time with Intl, no libraries).
function etToUtc(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h + 5, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    .formatToParts(new Date(guess)).map((x) => [x.type, Number(x.value)]));
  const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return new Date(guess - (shown - Date.UTC(y, mo - 1, d, h, mi))).toISOString();
}
function cutAtOf({ branch, mergedAt }) {
  const m = String(branch).match(/^train\/(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)$/);
  return m ? etToUtc(+m[1], +m[2], +m[3], +m[4], +m[5]) : mergedAt;
}
function parseManifest(text) {
  const j = JSON.parse(text);
  if (j.dry_run) return null;
  const cars = (j.pins || []).filter((p) => p.tag).map((p) => ({ repo: REPOS[String(p.repo).split("/")[1]] || p.repo, tag: p.tag }));
  return { id: j.id, cars, keys: [...new Set((j.pins || []).flatMap((p) => p.keys || []))] };
}
function buildQueue({ cutAt, prsByRepo, titles = {} }) {
  const seen = new Map();
  const rows = Object.entries(prsByRepo).flatMap(([repo, prs]) => prs.map((p) => ({ ...p, repo: REPOS[repo] || repo })))
    .filter((p) => p.mergedAt > cutAt).sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  for (const p of rows) {
    const keys = keysOf(p);
    for (const key of keys.length ? keys : [`PR #${p.number}`]) {
      if (!seen.has(key)) seen.set(key, { key, repo: p.repo, title: titles[key] || p.title, at: p.mergedAt });
    }
  }
  return [...seen.values()];
}
function departuresFrom(prs) {
  return prs.filter((p) => /^(train|hotfix)\//.test(p.branch)).sort((a, b) => a.mergedAt.localeCompare(b.mergedAt))
    .map((p) => ({ id: p.branch, number: p.number, kind: p.branch.startsWith("hotfix/") ? "express" : "train", mergedAt: p.mergedAt, cutAt: cutAtOf(p) }));
}

// ---- fetchers: github-ro (its guardrails, rate limit and audit log) and Jira search (GET only) ----
const runFile = (bin, args) => new Promise((resolve, reject) => {
  execFile(bin, args, { timeout: 60000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
    if (err) return reject(new Error(String(stderr || err.message).trim().split("\n").pop().slice(0, 160)));
    resolve(stdout);
  });
});
async function githubRo(args, { run = runFile } = {}) { return run(process.execPath, [GITHUB_RO, ...args]); }
// github-ro's `file` prints a "# org/repo/path@ref (n bytes)" line before the content.
const fileBody = (stdout) => String(stdout).replace(/^#[^\n]*\n/, "");

async function jiraSearch(jql, fields, { fetchImpl = fetch, env = process.env, maxPages = 1 } = {}) {
  const token = env.JIRA_TOKEN || env.JIRA_API_TOKEN;
  if (!env.JIRA_EMAIL || !token) throw new Error("no Jira creds (JIRA_EMAIL / JIRA_API_TOKEN)");
  const { host, prefix } = jiraTarget(env);
  const headers = { authorization: "Basic " + Buffer.from(`${env.JIRA_EMAIL}:${token}`).toString("base64"), accept: "application/json" };
  const out = [];
  let next = null;
  for (let page = 0; page < maxPages; page++) {
    const url = `https://${host}${prefix}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=${encodeURIComponent(fields)}&maxResults=100${next ? `&nextPageToken=${encodeURIComponent(next)}` : ""}`;
    const r = await fetchImpl(url, { method: "GET", headers, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`jira ${r.status}`);
    const j = await r.json();
    out.push(...(j.issues || []));
    if (j.isLast || !j.nextPageToken) break;
    next = j.nextPageToken;
  }
  return out;
}

function issueType(name) {
  const n = String(name || "").toLowerCase();
  return /bug/.test(n) ? "bug" : /story/.test(n) ? "story" : /task/.test(n) ? "task" : "other";
}

// A departure's manifest: the trains/*.json its PR added. → { cars, keys }, or { dry: true } for a dry run.
async function manifestFor(dep, gh) {
  const files = String(await gh(["pr", RELEASES, String(dep.number)])).split("\n").map((l) => l.split("\t").pop().trim()).filter((f) => /^trains\/[^/]+\.json$/.test(f));
  if (!files.length) return { cars: [], keys: [] };
  const named = `trains/${dep.id.split("/").pop()}.json`;
  const m = parseManifest(fileBody(await gh(["file", RELEASES, files.includes(named) ? named : files[files.length - 1], "main"])));
  return m ? { cars: m.cars, keys: m.keys } : { dry: true };
}

// → { data: { checkedAt, queue, lastTrain, departures, issued, issuedToday }, error? }.
// Every run reads the departures (one github-ro call) and the new tickets (two Jira searches). The queue
// (four github-ro calls and one Jira search) is re-read when it is older than queueMaxAgeMs, and at once
// when a new departure shows up. A side that fails keeps its last good values (the cache file).
// The queue is cut at the last real TRAIN: an express (hotfix) only takes the tickets on its own manifest.
async function trainStation({ gh = githubRo, jira = jiraSearch, cache = CACHE, now = Date.now(), queueMaxAgeMs = 0 } = {}) {
  const cached = (() => { try { return JSON.parse(fs.readFileSync(cache, "utf8")); } catch { return null; } })();
  const iso = (ms) => new Date(ms).toISOString();
  const errors = [];
  const fail = (side, e) => { const m = `${side}: ${e.message}`; if (!errors.includes(m)) errors.push(m); };
  let queue = cached?.queue ?? null, queueAt = cached?.queueAt ?? null;
  let departures = cached?.departures ?? null, lastTrain = cached?.lastTrain ?? null;
  let issued = cached?.issued ?? [], issuedToday = cached?.issuedToday ?? null;
  let manifests = { ...(cached?.manifests || {}) }, titles = { ...(cached?.titles || {}) };
  let ghOk = false, jiraOk = false;

  try {
    const all = departuresFrom(parsePrsTsv(await gh(["prs", RELEASES, "main", "--since", iso(now - 14 * DAY), "--limit", "30"])));
    // Manifests, newest first: anything fresh, and back to the latest real train. They never change, so each is read once.
    let haveTrain = false;
    for (const d of [...all].reverse()) {
      const fresh = now - Date.parse(d.mergedAt) < FRESH_MS;
      if (!manifests[d.id] && (fresh || !haveTrain)) manifests[d.id] = await manifestFor(d, gh);
      if (manifests[d.id] && !manifests[d.id].dry && d.kind === "train") haveTrain = true;
      if (haveTrain && !fresh) break;
    }
    manifests = Object.fromEntries(all.filter((d) => manifests[d.id]).map((d) => [d.id, manifests[d.id]]));
    const real = all.filter((d) => !manifests[d.id]?.dry).map((d) => ({ ...d, cars: manifests[d.id]?.cars || [], keys: manifests[d.id]?.keys || [] }));
    const newest = real[real.length - 1] || null;
    const isNew = !!newest && newest.id !== cached?.lastTrain?.id;
    departures = real.slice(-5);
    lastTrain = newest;
    if (!(queue && queueAt && now - Date.parse(queueAt) < queueMaxAgeMs && !isNew)) {
      const base = [...real].reverse().find((d) => d.kind === "train") || newest;
      const cutAt = base ? base.cutAt : iso(now - 14 * DAY);
      // The four repos are read side by side: one after another took 6-7 s on the Air (each call is its own process).
      const repos = Object.keys(REPOS);
      const lists = await Promise.all(repos.map((repo) => gh(["prs", repo, "main", "--since", cutAt, "--limit", "30"])));
      const prsByRepo = Object.fromEntries(repos.map((repo, i) => [repo, parsePrsTsv(lists[i])]));
      const gone = new Set(real.filter((d) => d.kind === "express" && d.mergedAt > cutAt).flatMap((d) => d.keys));
      const waiting = (t) => buildQueue({ cutAt, prsByRepo, titles: t }).filter((p) => !gone.has(p.key));
      const keys = waiting({}).map((p) => p.key).filter((k) => /^MIO-\d+$/.test(k));
      if (keys.length) {
        try {
          for (const i of await jira(`key in (${keys.join(", ")})`, "summary")) if (i?.key && i.fields?.summary) titles[i.key] = String(i.fields.summary);
          jiraOk = true;
        } catch (e) { fail("jira", e); }
      }
      titles = Object.fromEntries(keys.filter((k) => titles[k]).map((k) => [k, titles[k]]));
      queue = waiting(titles);
      queueAt = iso(now);
    }
    ghOk = true;
  } catch (e) { fail("github", e); }

  try {
    const fresh = (await jira("project = MIO AND created >= -10m ORDER BY created ASC", "issuetype,created"))
      .filter((i) => i?.key && Number.isFinite(Date.parse(i.fields?.created)))
      .map((i) => ({ key: i.key, type: issueType(i.fields.issuetype?.name), at: iso(Date.parse(i.fields.created)) }));
    issued = [...new Map([...issued, ...fresh].map((i) => [i.key, i])).values()];
    issuedToday = (await jira("project = MIO AND created >= startOfDay() ORDER BY created ASC", "created", { maxPages: 5 })).length;
    jiraOk = true;
  } catch (e) { fail("jira", e); }
  issued = issued.filter((i) => now - Date.parse(i.at) < 2 * 3600e3).sort((a, b) => a.at.localeCompare(b.at)).slice(-20);

  if (!ghOk && !jiraOk && !cached) return { data: null, error: errors.join("; ") };
  const data = { checkedAt: iso(now), queue: queue || [], lastTrain, departures: departures || [], issued, issuedToday: issuedToday ?? 0 };
  if (ghOk || jiraOk) fs.writeFileSync(cache, JSON.stringify({ ...data, queue, departures, issuedToday, queueAt, manifests, titles }));
  return errors.length ? { data, error: errors.join("; ") } : { data };
}

// The last good station data, straight from the cache file: what the minute job shows when the reader is slow or throws.
function lastGood(cache = CACHE) {
  try {
    const c = JSON.parse(fs.readFileSync(cache, "utf8"));
    return { checkedAt: c.checkedAt, queue: c.queue || [], lastTrain: c.lastTrain || null, departures: c.departures || [], issued: c.issued || [], issuedToday: c.issuedToday ?? 0 };
  } catch { return null; }
}

module.exports = { REPOS, parsePrsTsv, keysOf, etToUtc, cutAtOf, parseManifest, buildQueue, departuresFrom,
  githubRo, fileBody, jiraSearch, issueType, manifestFor, trainStation, lastGood };
