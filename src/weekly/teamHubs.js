// teamHubs — how many hubs each team has right now, read from Nova (read-only).
// For the weekly active-users report (Karleigh, 2026-11-04: "a tempo check as to how many hubs are
// created right now from active users"). One process does every team's small count call
// (~/nova-tools/nova-hub-counts.mjs): a nova-ro process per team meant ~1,600 node start-ups, which
// launchd throttles (6 minutes by hand, ~20 under launchd). Soft-deleted hubs aren't counted.

const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const NOVA_HUB_COUNTS = path.join(os.userInfo().homedir, "nova-tools", "nova-hub-counts.mjs");
const NOVA_RO = path.join(os.userInfo().homedir, "nova-tools", "nova-ro.mjs");
const isTeamId = (t) => /^\d{1,9}$/.test(String(t ?? ""));

// ids → { counts: {id: n}, failed: [id], lastError } from nova-hub-counts (rejects on a lapsed session).
// what = "hubs" (default) or "audiences" (each team's member count).
function runNova(ids, what = "hubs") {
  const concurrency = String(Number(process.env.ACTIVE_USERS_HUB_CONCURRENCY) || 8);
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [NOVA_HUB_COUNTS, "--concurrency", concurrency, "--what", what], { timeout: 15 * 60000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).trim().split("\n").pop().slice(0, 160)));
      try { resolve(JSON.parse(String(stdout).trim().split("\n").pop())); } catch { reject(new Error(`unreadable reply from nova-hub-counts: ${String(stdout).slice(0, 80)}`)); }
    });
    child.stdin.end(JSON.stringify(ids));
  });
}

// teamIds → { counts: Map(teamId → hubs), failed, error? }. If more than `maxFailRate` of teams can't
// be read (after the tool's own retry), it's an error and no total is shown; a few leftovers are
// reported as `failed` so the report can say so.
async function hubCounts(teamIds, { maxFailRate = 0.02, run = runNova } = {}) {
  const ids = [...new Set(teamIds.filter(isTeamId).map(String))];
  if (!ids.length) return { counts: new Map(), failed: 0 };
  let r;
  try { r = await run(ids); } catch (e) { return { counts: new Map(), failed: ids.length, error: e.message }; }
  const counts = new Map(Object.entries(r.counts || {}).map(([k, v]) => [k, Number(v)]));
  const failed = (r.failed || []).length;
  if (failed / ids.length > maxFailRate) return { counts, failed, error: `${failed} of ${ids.length} team lookups failed (${r.lastError})` };
  return { counts, failed };
}

const totalHubs = (counts) => [...counts.values()].reduce((a, b) => a + b, 0);

// Members per team (the TV's Largest Communities): the same tool and rules, counting audiences; and
// how many of them have onboarded (a binary search over Nova's members sorted by is_onboard).
const memberCounts = (teamIds, opts = {}) => hubCounts(teamIds, { ...opts, run: opts.run || ((ids) => runNova(ids, "audiences")) });
const onboardedCounts = (teamIds, opts = {}) => hubCounts(teamIds, { ...opts, run: opts.run || ((ids) => runNova(ids, "onboarded")) });

// One read-only Nova GET through nova-ro (its guardrails, session and audit log), parsed as JSON.
function novaGet(p) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [NOVA_RO, p], { timeout: 60000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).trim().split("\n").pop().slice(0, 160)));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error("unreadable reply from nova-ro")); }
    });
  });
}

const fieldValue = (resource, attr) => (resource?.fields || []).find((f) => f.attribute === attr)?.value;

// Test and parked hubs never stand for a community ("Test Hub - By Mio Support", "… [DO NOT USE]").
const TEST_HUB = /\btest\b|do not use|\bdemo\b|sandbox/i;

// [{id}] → { id: { name, hubTitle } }: the team's name, and the title of its main hub: the most
// recently updated one that isn't a test hub (Brandon, 2026-11-11: show a hub, e.g. "InstaclubHub",
// not "Team Johnson"). Only for the handful of teams on the slide, so a few calls.
async function teamLabels(teams, get = novaGet) {
  const out = {};
  for (const { id } of teams) {
    if (!isTeamId(id)) continue;
    try {
      const t = await get(`/nova-api/teams/${id}`);
      const name = fieldValue(t.resource, "name") ?? t.resource?.title ?? null;
      const h = await get(`/nova-api/hubs?viaResource=teams&viaResourceId=${id}&viaRelationship=hubs&relationshipType=hasMany&orderBy=updated_at&orderByDirection=desc`);
      const titles = (h.resources || []).map((r) => fieldValue(r, "title") ?? r?.title).filter(Boolean);
      const hubTitle = titles.find((x) => !TEST_HUB.test(x)) ?? titles[0] ?? null;
      out[id] = { name, hubTitle, v: 2 };
    } catch (e) {
      out[id] = { name: null, hubTitle: null, error: e.message };
    }
  }
  return out;
}

module.exports = { hubCounts, totalHubs, memberCounts, onboardedCounts, teamLabels };
