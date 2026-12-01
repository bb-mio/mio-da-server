// Release Train station v2, the concourse (Brandon, 2026-11-23): open PRs into main (the hall), MIO
// tickets in Jira Review (the pen) and In QA (the QA stations, by tester), and the passes and fails as
// tickets leave QA. Read-only (github-ro GET, Jira search). Design:
// mio-activity-dashboard/docs/plans/2026-11-23-station-concourse-design.md
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { REPOS, keysOf, jiraSearch } = require("./trainStation");

const GITHUB_RO = path.join(os.userInfo().homedir, "nova-tools", "github-ro.mjs");
const CACHE = path.join(__dirname, "..", "..", "data", "concourse-cache.json");
const QA_FIELD = "customfield_10082";   // Jira's "QA" user picker: the tester (GET /rest/api/3/field, 2026-11-23)
const HOUR = 3600e3, DAY = 864e5;
const HALL_MS = 24 * HOUR;             // the hall: open PRs updated in the last 24 hours
const REVIEW_MS = 7 * DAY;             // the pen: Review tickets updated in the last 7 days
const EVENT_MS = 30 * 60e3;            // a pass or fail stays on the board this long
const REPO_MEMORY_MS = 30 * DAY;       // how long a ticket's repo is remembered after its last open PR
const PASS = new Set(["done", "merged", "live"]);
const FAIL = new Set(["in progress", "to do", "review", "blocked"]);
const MIO = /^MIO-\d+$/;
const BOARD_JQL = 'project = MIO AND status in ("Review", "In QA") ORDER BY updated DESC';

// github-ro `open` TSV: number, updated_at, draft (0|1), head ref, title.
function parseOpenTsv(text) {
  return String(text || "").split("\n").map((l) => l.split("\t")).filter((c) => c.length >= 5 && /^\d+$/.test(c[0]))
    .map(([n, updatedAt, draft, branch, ...t]) => ({ number: Number(n), updatedAt, draft: draft === "1", branch, title: t.join("\t") }));
}
// The station's rule: the MIO key from the branch, else the first one in the title, else the PR itself.
const hallKey = (pr) => keysOf(pr)[0] || `PR #${pr.number}`;
// "Claudiu Nicula" -> "CLAUDIU". Only the first name ever leaves this module.
function testerOf(user) {
  const first = String(user?.displayName || "").trim().split(/\s+/)[0];
  return first ? first.toUpperCase() : null;
}
const statusOf = (i) => String(i?.fields?.status?.name || "").trim().toLowerCase();
const isoOr = (s, fallback) => { const t = Date.parse(s); return Number.isFinite(t) ? new Date(t).toISOString() : fallback; };

// Every open PR's repo by ticket key, the newest update winning when a ticket has PRs in two repos.
function reposFrom(prsByRepo) {
  const rows = Object.entries(prsByRepo).flatMap(([repo, prs]) => prs.map((p) => ({ ...p, repo: REPOS[repo] || repo })))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  const out = {};
  for (const p of rows) for (const k of keysOf(p)) out[k] = p.repo;
  return out;
}
// Hall candidates: open PRs updated in the last 24 hours, newest first, one per PR (not per ticket).
function hallCandidates(prsByRepo, now) {
  return Object.entries(prsByRepo).flatMap(([repo, prs]) => prs.map((p) => ({ ...p, repo: REPOS[repo] || repo })))
    .filter((p) => now - Date.parse(p.updatedAt) < HALL_MS).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((p) => ({ key: hallKey(p), repo: p.repo, prTitle: p.title, number: p.number, draft: p.draft, updatedAt: p.updatedAt }));
}
function buildHall({ candidates, titles = {}, busy = new Set(), now }) {
  return candidates.filter((p) => now - Date.parse(p.updatedAt) < HALL_MS && !busy.has(p.key))
    .map((p) => ({ key: p.key, repo: p.repo, title: titles[p.key] || p.prTitle, number: p.number, draft: p.draft, updatedAt: p.updatedAt }));
}
// The Jira board search -> the pen (Review, updated in 7 days) and the QA lines, oldest first. Repos come later.
function readBoard(issues, now) {
  const rows = issues.filter((i) => MIO.test(i?.key || "")).map((i) => ({
    key: i.key, status: statusOf(i), title: String(i.fields?.summary || i.key), tester: testerOf(i.fields?.[QA_FIELD]),
    since: isoOr(i.fields?.updated, new Date(now).toISOString()) }));
  const bySince = (a, b) => a.since.localeCompare(b.since);
  return {
    review: rows.filter((r) => r.status === "review" && now - Date.parse(r.since) < REVIEW_MS).sort(bySince)
      .map(({ key, title, since }) => ({ key, title, since })),
    qa: rows.filter((r) => r.status === "in qa").sort(bySince).map(({ key, title, tester, since }) => ({ key, title, tester, since })),
  };
}
// Tickets that were In QA last run and aren't now, with their status today -> pass / fail events.
// A ticket still In QA (the board search was cut short) or in any other status makes no event.
function qaEvents({ left, issues, now }) {
  const byKey = new Map(issues.filter((i) => i?.key).map((i) => [i.key, i]));
  const events = [], still = [];
  for (const prev of left) {
    const i = byKey.get(prev.key);
    if (!i) continue;
    const s = statusOf(i);
    const title = String(i.fields?.summary || prev.title || prev.key);
    if (s === "in qa") { still.push({ key: prev.key, title, tester: testerOf(i.fields?.[QA_FIELD]) ?? prev.tester ?? null, since: isoOr(i.fields?.updated, prev.since) }); continue; }
    const kind = PASS.has(s) ? "pass" : FAIL.has(s) ? "fail" : null;
    if (!kind) continue;
    const t = Date.parse(i.fields?.updated);
    const at = new Date(Number.isFinite(t) && t <= now ? t : now).toISOString();
    events.push({ key: prev.key, title, tester: prev.tester ?? testerOf(i.fields?.[QA_FIELD]), kind, at });
  }
  return { events, still };
}

// ---- fetchers: github-ro (its guardrails, rate limit and audit log) and Jira search (GET only) ----
const runFile = (bin, args) => new Promise((resolve, reject) => {
  execFile(bin, args, { timeout: 60000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
    if (err) return reject(new Error(String(stderr || err.message).trim().split("\n").pop().slice(0, 160)));
    resolve(stdout);
  });
});
// `script` points a dry run at a scratch copy of github-ro; production always uses ~/nova-tools.
async function githubRo(args, { run = runFile, script = GITHUB_RO } = {}) { return run(process.execPath, [script, ...args]); }

// → { data: { checkedAt, openPrs, hall, review, qa, events }, error? }.
// Every run reads the Jira board (one search, plus one more when a ticket leaves QA). The open-PR lists
// (four github-ro calls, side by side, and one Jira title search) are re-read when older than listMaxAgeMs.
// A side that fails keeps its last good values (the cache file); QA leavers are only judged on a good read,
// so a failed run never loses a pass or fail.
async function concourse({ gh = githubRo, jira = jiraSearch, cache = CACHE, now = Date.now(), listMaxAgeMs = 0 } = {}) {
  const cached = (() => { try { return JSON.parse(fs.readFileSync(cache, "utf8")); } catch { return null; } })();
  const iso = (ms) => new Date(ms).toISOString();
  const errors = [];
  const fail = (side, e) => { const m = `${side}: ${e.message}`; if (!errors.includes(m)) errors.push(m); };
  let openPrs = cached?.openPrs ?? null, candidates = cached?.candidates ?? null, listsAt = cached?.listsAt ?? null;
  let titles = { ...(cached?.titles || {}) }, repos = { ...(cached?.repos || {}) };
  let review = cached?.review ?? null, qa = cached?.qa ?? null, events = cached?.events ?? [];
  let ghOk = false, jiraOk = false;

  const githubSide = (async () => {
    if (candidates && listsAt && now - Date.parse(listsAt) < listMaxAgeMs) { ghOk = true; return; }
    try {
      // Side by side: one after another is four node processes in a row (6-7 s for the station's queue).
      const names = Object.keys(REPOS);
      const lists = await Promise.all(names.map((repo) => gh(["open", repo, "main", "--limit", "300"])));
      const prsByRepo = Object.fromEntries(names.map((repo, i) => [repo, parseOpenTsv(lists[i])]));
      const next = hallCandidates(prsByRepo, now);
      const keys = [...new Set(next.map((p) => p.key).filter((k) => MIO.test(k)))];
      if (keys.length) {
        try {
          for (const i of await jira(`key in (${keys.join(", ")})`, "summary")) if (i?.key && i.fields?.summary) titles[i.key] = String(i.fields.summary);
        } catch (e) { fail("jira", e); }
      }
      titles = Object.fromEntries(keys.filter((k) => titles[k]).map((k) => [k, titles[k]]));
      for (const [k, repo] of Object.entries(reposFrom(prsByRepo))) repos[k] = { repo, at: iso(now) };
      openPrs = Object.values(prsByRepo).reduce((n, prs) => n + prs.length, 0);
      candidates = next;
      listsAt = iso(now);
      ghOk = true;
    } catch (e) { fail("github", e); }
  })();

  let fresh = [];
  const jiraSide = (async () => {
    try {
      const board = readBoard(await jira(BOARD_JQL, `summary,status,updated,${QA_FIELD}`, { maxPages: 3 }), now);
      const nowQa = new Set(board.qa.map((t) => t.key));
      const left = cached?.qa ? cached.qa.filter((t) => !nowQa.has(t.key)) : [];
      if (left.length) {
        const r = qaEvents({ left, issues: await jira(`key in (${left.map((t) => t.key).join(", ")})`, `summary,status,updated,${QA_FIELD}`), now });
        fresh = r.events;
        board.qa.push(...r.still);
        board.qa.sort((a, b) => a.since.localeCompare(b.since));
      }
      review = board.review;
      qa = board.qa;
      jiraOk = true;
    } catch (e) { fresh = []; fail("jira", e); }
  })();

  await Promise.all([githubSide, jiraSide]);
  if (!ghOk && !jiraOk && !cached) return { data: null, error: errors.join("; ") };

  // A ticket's repo: its open PR in the latest lists, else the last one known (the cache), else Other.
  const prevRepo = new Map([...(cached?.review || []), ...(cached?.qa || [])].map((t) => [t.key, t.repo]));
  const repoOf = (t) => repos[t.key]?.repo || [t.repo, prevRepo.get(t.key)].find((r) => r && r !== "Other") || "Other";
  review = (review || []).map((t) => ({ key: t.key, repo: repoOf(t), title: t.title, since: t.since }));
  qa = (qa || []).map((t) => ({ key: t.key, repo: repoOf(t), title: t.title, tester: t.tester ?? null, since: t.since }));
  events = [...events, ...fresh.map((e) => ({ key: e.key, repo: repoOf(e), title: e.title, tester: e.tester ?? null, kind: e.kind, at: e.at }))];
  events = [...new Map(events.filter((e) => now - Date.parse(e.at) < EVENT_MS).map((e) => [`${e.key}|${e.kind}|${e.at}`, e])).values()]
    .sort((a, b) => a.at.localeCompare(b.at));
  repos = Object.fromEntries(Object.entries(repos).filter(([, v]) => now - Date.parse(v.at) < REPO_MEMORY_MS));
  const busy = new Set([...review, ...qa].map((t) => t.key));
  const data = { checkedAt: iso(now), openPrs: openPrs ?? 0, hall: buildHall({ candidates: candidates || [], titles, busy, now }), review, qa, events };
  if (ghOk || jiraOk) fs.writeFileSync(cache, JSON.stringify({ ...data, listsAt, candidates, titles, repos }));
  return errors.length ? { data, error: errors.join("; ") } : { data };
}

// The last good concourse data, straight from the cache file: what the minute job shows when the reader is slow or throws.
function lastGoodConcourse(cache = CACHE) {
  try {
    const c = JSON.parse(fs.readFileSync(cache, "utf8"));
    return { checkedAt: c.checkedAt, openPrs: c.openPrs ?? 0, hall: c.hall || [], review: c.review || [], qa: c.qa || [], events: c.events || [] };
  } catch { return null; }
}

module.exports = { QA_FIELD, parseOpenTsv, hallKey, testerOf, reposFrom, hallCandidates, buildHall, readBoard, qaEvents,
  githubRo, concourse, lastGoodConcourse };
