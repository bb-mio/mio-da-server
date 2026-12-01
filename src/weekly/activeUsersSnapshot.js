// The live dashboard's data (mio-activity-dashboard on Vercel, Brandon 2026-11-06). Every 30 minutes
// (launchd com.mioda.active-users-snapshot) this builds the same numbers as the Monday report for
// "This week so far" (Sunday 00:00 Eastern to now), plus 8 full weeks of trend and every active
// user's row, then uploads it to a PRIVATE Vercel Blob, AES-256-GCM encrypted. Since 2026-11-09 it
// also builds the TV's plan slides (current / legacy / special, monthly vs yearly) and the Largest
// Communities list (members per team from Nova), with staff logins left out of every number, and since
// 2026-11-10 the Connect Mastermind sales totals from HubSpot (connectSales.js).
//
//   node src/weekly/activeUsersSnapshot.js           → build + upload
//   node src/weekly/activeUsersSnapshot.js --out f   → build, write PLAIN JSON to f, upload nothing (dev)
//
// Secrets live in ~/.config/mio-dashboard.env (chmod 600), not .env (env.js would hand them to
// every DA worker): BLOB_READ_WRITE_TOKEN (the Vercel Blob store's) and DASHBOARD_DATA_KEY (32
// bytes base64, the same value set on the Vercel project). Vercel never sees PostHog or Nova.
//
// Hub counts are cached in data/hub-counts-cache.json: a full Nova refresh every 6 hours, and in
// between only teams the cache hasn't seen. Every 30 minutes in full would be ~75,000 Nova calls a
// day for numbers that barely move.

require("../env");

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createCipheriv, randomBytes } = require("crypto");
const R = require("./activeUsersReport");
const { hubCounts, memberCounts, onboardedCounts, teamLabels } = require("./teamHubs");
const { connectSales } = require("./connectSales");
const { tmeTools, TME_PROJECT } = require("./tmeTools");
const { bfSales } = require("./bfSales");
const { KEYS: LIVE_KEYS, redisSet, tvView } = require("./tvLive");

const CONFIG = path.join(os.userInfo().homedir, ".config", "mio-dashboard.env");
const CACHE = path.join(__dirname, "..", "..", "data", "hub-counts-cache.json");
const MEMBERS_CACHE = path.join(__dirname, "..", "..", "data", "member-counts-cache.json");
const SNAPSHOT_PATH = "snapshots/active-users.json.enc"; // the dashboard reads this exact pathname
const FULL_REFRESH_MS = 6 * 60 * 60 * 1000;
// Live cadence (Brandon, 2026-11-16): this job runs every 5 minutes so the PostHog slides stay fresh;
// Nova (hubs, members, onboarded, labels) and the Blob upload keep a 30-minute rhythm (Blob on the
// Hobby plan allows 2,000 uploads a month). Each run writes the TV's view to Redis (tvLive.js).
const LIVE_STATE = path.join(__dirname, "..", "..", "data", "tv-live-state.json");
const SLOW_EVERY_MS = 30 * 60 * 1000 - 60 * 1000; // a minute's slack, so the 30-min tick isn't missed
const slowDue = (state, key, now) => !state[key] || now - Date.parse(state[key]) >= SLOW_EVERY_MS;
const TZ = "America/Toronto";

function readConfig(file = CONFIG) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  return out;
}

// AES-256-GCM, the envelope src/lib/snapshot.ts in the dashboard decrypts.
function encrypt(plaintext, keyB64) {
  const key = Buffer.from(keyB64 || "", "base64");
  if (key.length !== 32) throw new Error("DASHBOARD_DATA_KEY must be 32 bytes, base64");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return JSON.stringify({ v: 1, alg: "A256GCM", iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") });
}

// Which teams Nova must be asked about this run: all of them every 6 hours, otherwise only the
// ones the cache has never counted.
function planHubFetch(cache, teams, now = Date.now()) {
  const full = !cache.checkedAt || now - Date.parse(cache.checkedAt) >= FULL_REFRESH_MS;
  return { full, ids: full ? teams : teams.filter((t) => !(t in (cache.counts || {}))) };
}

// planprices rows → plans rows ({plan, users}, biggest first), for the period's bars and breakdown.
function byPlan(planPrices) {
  const m = new Map();
  for (const r of planPrices) m.set(r.plan, (m.get(r.plan) || 0) + r.users);
  return [...m].map(([plan, users]) => ({ plan, users })).sort((a, b) => b.users - a.users);
}

const teamsOf = (users) => {
  const i = users.columns.indexOf("mio_team_id");
  return [...new Set(users.rows.map((r) => r[i]).filter((t) => t !== null && t !== undefined && t !== "").map(String))];
};

// A readable name for each Chargebee plan inside its bar (Brandon, 2026-11-06: "how many have the
// Black Friday variant or the regular Grow, how many TME users"). Distinctive Chargebee names are
// used as they are; ids that share a generic name ("Grow") are named by what the id itself says.
const VARIANT_NAMES = {
  "summit-full": "Summit (full)", "summit-plan": "Summit (plan)", "scale-bundle": "Scale Bundle", "scale-tme-plus-bundle": "Scale TME+ Bundle",
  "tme-grow": "TME Offer", "grow-tme-2024": "TME 2024", "grow-dca": "DCA", "grow-dca-2024": "DCA 2024", "grow-pibi": "PIBI",
  "trends-grow": "3 Trends", "scale-vip": "VIP", "grow-90-day-plan": "Grow Offer (90-day)", "grow-30-day": "30-day",
  "grow-99-3-months": "99 / 3 months", "grow-fml": "Founding Member", "grow-fml-14-day": "Founding Member (14-day)",
  "may-2023-wisdom": "Wisdom (May 2023)", "wisdom-special": "Wisdom Special", "stu-secret-weapon": "Stu's Secret Weapon",
  "convertkit-promo": "Craft + Commerce Special",
};
function variantLabel(planId) {
  const p = String(planId || "").toLowerCase();
  if (VARIANT_NAMES[p]) return VARIANT_NAMES[p];
  if (/^(grow|scale|start|business|pro|basic)$/.test(p)) return "Regular";
  if (/^may-2023-/.test(p)) return "May 2023 pricing";
  if (/-notrl$/.test(p)) return "No trial";
  if (/-ask$/.test(p)) return "ASK Method";
  if (/-trial$/.test(p)) return "Trial";
  const bf = p.match(/^bf-[a-z]+(-bundle)?(?:-(\d{4}))?$/);
  if (bf) return ["Black Friday", bf[2], bf[1] ? "Bundle" : ""].filter(Boolean).join(" ");
  return String(planId);
}

// Each bar's plans, biggest first: [{ label, color, icon, total, variants: [{ plan, label, users }] }].
function breakdown(plans) {
  return R.PLAN_GROUPS.map((g) => {
    const variants = plans.filter((p) => R.planGroup(p.plan) === g.label)
      .map((p) => ({ plan: p.plan, label: variantLabel(p.plan), users: p.users }))
      .sort((a, b) => b.users - a.users);
    return { label: g.label, color: g.color, icon: g.icon, total: variants.reduce((a, v) => a + v.users, 0), variants };
  });
}

// ---- The TV's plan slides (Brandon, 2026-11-09) ----
// Current plans (Start, Grow, Scale), legacy plans (Business, Pro, Basic), and special plans (TME
// Bundles, offers, everything else). Black Friday stays inside its plan; offers (TME Offer, DCA,
// 99 / 3 months…) move to Special so no one is counted on two slides. Monthly vs yearly comes from
// the Chargebee item price id's suffix ("grow-USD-Monthly", "bf-grow-2025-USD-Yearly").
const CURRENT = ["Start", "Grow", "Scale"];
const LEGACY = ["Business", "Pro", "Basic"];
const GROUP = Object.fromEntries(R.PLAN_GROUPS.map((g) => [g.label, g]));
const MAX_ROWS = 7; // rows a column shows; past that the smallest roll up into "N more"
const SOFT = "#C9D6D3";

// Which part of its plan a Chargebee plan id is: "bf" (Black Friday, any year), "regular" (the plan as
// sold, with its no-trial and trial ids), "dated" (a dated price change: may-2023-pro) or "offer".
function planKind(planId) {
  const p = String(planId || "").toLowerCase();
  if (/^bf-/.test(p)) return "bf";
  const dated = /^may-20\d\d-/.test(p);
  const base = p.replace(/^may-20\d\d-/, "").replace(/-(notrl|trial)$/, "");
  if (/^(start|grow|scale|business|pro|basic)$/.test(base)) return dated ? "dated" : "regular";
  return "offer";
}

const billing = (price) => (/-monthly$/i.test(price || "") ? "monthly" : /-yearly$/i.test(price || "") ? "yearly" : null);
const sumUsers = (list) => list.reduce((a, r) => a + r.users, 0);

// [{label, n, color?}] biggest first; past MAX_ROWS the rest become one "N more" row.
function capRows(rows) {
  const sorted = rows.filter((r) => r.n > 0 || r.keep).sort((a, b) => b.n - a.n).map(({ keep, ...r }) => r);
  if (sorted.length <= MAX_ROWS) return sorted;
  const rest = sorted.slice(MAX_ROWS - 1);
  return [...sorted.slice(0, MAX_ROWS - 1), { label: `${rest.length} more`, n: rest.reduce((a, r) => a + r.n, 0) }];
}

// Sum rows by label, keeping the first color seen for it.
function rowsBy(list, labelOf, colorOf = () => undefined) {
  const m = new Map();
  for (const r of list) {
    const label = labelOf(r);
    const cur = m.get(label) || { label, n: 0, color: colorOf(r) };
    cur.n += r.users;
    m.set(label, cur);
  }
  return [...m.values()].map(({ color, ...r }) => (color ? { ...r, color } : r));
}

function column({ label, color, icon, list, rows, split = true }) {
  const monthly = sumUsers(list.filter((r) => billing(r.price) === "monthly"));
  const yearly = sumUsers(list.filter((r) => billing(r.price) === "yearly"));
  return { label, color, icon: icon || null, total: sumUsers(list), monthly, yearly, split, rows: capRows(rows) };
}

// planPrices = [{plan, price, users}] (posthog-ro planprices) → { current, legacy, special }, each a
// list of columns { label, color, icon, total, monthly, yearly, split, rows: [{label, n, color?}] }.
function buildPlanSlides(planPrices) {
  const items = planPrices.map((r) => ({ ...r, group: R.planGroup(r.plan), kind: planKind(r.plan) }));
  const KIND = { regular: "Regular", dated: "May 2023 pricing" };
  // Black Friday by year (Brandon, 2026-11-16): this year's plans on their own row, shown on Start /
  // Grow / Scale even before anyone is on them; earlier years after it (the yearless bf-* ids are
  // Chargebee's Nov 2023 prices, so BF 2023).
  const BF_ROWS = ["BF 2026", "BF 2024/2025", "BF 2023"];
  const bfLabel = (plan) => (/2026/.test(plan) ? "BF 2026" : /202[45]/.test(plan) ? "BF 2024/2025" : "BF 2023");
  const plan = (label) => {
    const list = items.filter((r) => r.group === label && r.kind !== "offer");
    const rows = [
      ...["regular", "dated"].map((k) => ({ label: KIND[k], n: sumUsers(list.filter((r) => r.kind === k)) })),
      ...BF_ROWS.map((l) => ({ label: l, n: sumUsers(list.filter((r) => r.kind === "bf" && bfLabel(r.plan) === l)), keep: l === "BF 2026" && CURRENT.includes(label) })),
    ];
    return column({ label, color: GROUP[label].color, icon: GROUP[label].icon, list, rows: rows.filter((r, i) => i === 0 || r.n > 0 || r.keep) });
  };
  const tme = items.filter((r) => r.group === "TME Bundle");
  const offers = items.filter((r) => (CURRENT.includes(r.group) || LEGACY.includes(r.group)) && r.kind === "offer");
  const rest = items.filter((r) => !GROUP[r.group]);
  return {
    current: CURRENT.map(plan),
    legacy: LEGACY.map(plan),
    special: [
      column({ label: "TME Bundles", color: GROUP["TME Bundle"].color, icon: "tme", list: tme, rows: rowsBy(tme, (r) => variantLabel(r.plan)) }),
      column({ label: "Offers", color: SOFT, list: offers, rows: rowsBy(offers, (r) => variantLabel(r.plan), (r) => GROUP[r.group].color) }),
      column({ label: "Everything else", color: SOFT, list: rest, rows: rowsBy(rest, (r) => r.group), split: false }),
    ],
  };
}

// The few biggest communities among this week's active teams, from Nova (which counts per creator
// team, not per hub). Ranked by members who have onboarded once those are counted (Brandon,
// 2026-11-11), else by all members; named after the team's main hub (see teamLabels).
const CANDIDATES = 12; // the biggest teams by members get their onboarded members counted
function topCommunities(teams, members, hubsByTeam, labels = {}, n = 5, onboarded = {}) {
  const ranked = Object.keys(onboarded).length > 0;
  return teams
    .filter((t) => Number.isFinite(Number(members[t])) && (!ranked || Number.isFinite(Number(onboarded[t]))))
    .map((t) => ({ team: t, members: Number(members[t]), onboarded: ranked ? Number(onboarded[t]) : null, hubs: hubsByTeam.has(t) ? hubsByTeam.get(t) : null }))
    .sort((a, b) => (b.onboarded ?? b.members) - (a.onboarded ?? a.members) || Number(a.team) - Number(b.team))
    .slice(0, n)
    .map((c) => ({ ...c, name: labels[c.team]?.name ?? null, hubTitle: labels[c.team]?.hubTitle ?? null }));
}
const biggest = (teams, members, n = CANDIDATES) => teams.filter((t) => Number.isFinite(Number(members[t]))).sort((a, b) => members[b] - members[a]).slice(0, n);

// One period for the dashboard. wau = [this window, the window before] from `posthog-ro wau --weeks 2`.
function buildPeriod({ key, label, wau, plans, users, counts, error }) {
  const teams = teamsOf(users);
  const hubsByTeam = new Map(Object.entries(counts).map(([k, v]) => [k, Number(v)]));
  const known = teams.filter((t) => hubsByTeam.has(t));
  const { bars, other, total } = R.groupPlans(plans);
  return {
    key,
    label,
    from: wau[0].from,
    to: wau[0].to,
    users: wau[0].users,
    prevUsers: wau[1] ? wau[1].users : null,
    teams: teams.length,
    hubs: error && !known.length
      ? { total: null, failed: teams.length, error }
      : { total: known.reduce((a, t) => a + hubsByTeam.get(t), 0), failed: teams.length - known.length },
    bars,
    breakdown: breakdown(plans),
    other,
    total,
    table: R.usersTable(users, hubsByTeam),
  };
}

async function main() {
  const out = (() => { const i = process.argv.indexOf("--out"); return i > -1 ? process.argv[i + 1] : null; })();
  const cfg = readConfig();
  const t0 = Date.now();
  const nowAnchor = String(Math.floor(t0 / 1000));
  const weekAnchor = String(Math.floor(R.weekAnchorMs() / 1000));
  // Staff logins (membership.io, searchie.io, northresults) are left out of every number on the TV
  // (Brandon, 2026-11-09). The Monday report doesn't pass the flag.
  const ph = (args) => R.posthog(R.MIO_PROJECT, [...args, "--exclude-staff"]);

  // "This week so far" (Brandon, 2026-11-06): unique users since Sunday 00:00 Eastern, so it only
  // grows through the week, compared with the same stretch of last week (Sunday to this moment - 7 d).
  const weekStart = R.weekAnchorMs();
  const sec = (ms) => String(Math.floor(ms / 1000));
  const win = ["--from", sec(weekStart), "--anchor", nowAnchor];
  const planPrices = ph(["planprices", ...win]);
  const thisWeek = {
    wau: [ph(["count", ...win]), ph(["count", "--from", sec(weekStart - 7 * 86400000), "--anchor", sec(t0 - 7 * 86400000)])],
    plans: byPlan(planPrices),
    users: ph(["users", ...win]),
  };
  const trend = ph(["wau", "--weeks", "8", "--anchor", weekAnchor]).slice().reverse();

  // Nova only every 30 minutes (and the Blob upload with it); in between, the caches stand in.
  let liveState = {};
  try { liveState = JSON.parse(fs.readFileSync(LIVE_STATE, "utf8")); } catch {}
  const novaDue = slowDue(liveState, "novaAt", t0) || process.argv.includes("--nova");
  const blobDue = slowDue(liveState, "blobAt", t0) || process.argv.includes("--blob");

  // Hubs: refresh from Nova as planned, keep the cache for everything else.
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch {}
  const teams = teamsOf(thisWeek.users);
  const plan = novaDue ? planHubFetch(cache, teams, t0) : { full: false, ids: [] };
  let hubError;
  if (plan.ids.length) {
    const r = await hubCounts(plan.ids);
    if (r.error) hubError = r.error;
    const counts = plan.full && !r.error ? {} : { ...(cache.counts || {}) };
    for (const [k, v] of r.counts) counts[k] = v;
    cache = { checkedAt: plan.full && !r.error ? new Date(t0).toISOString() : cache.checkedAt || null, counts };
    fs.writeFileSync(CACHE, JSON.stringify(cache));
  }
  const counts = cache.counts || {};

  // Members per team (Largest Communities): the same refresh rhythm as hubs, in its own cache, with
  // the names of the few teams on the slide (cleared on each full refresh so renames show up).
  let mcache = {};
  try { mcache = JSON.parse(fs.readFileSync(MEMBERS_CACHE, "utf8")); } catch {}
  const mplan = novaDue ? planHubFetch(mcache, teams, t0) : { full: false, ids: [] };
  let memberError;
  if (mplan.ids.length) {
    const r = await memberCounts(mplan.ids);
    if (r.error) memberError = r.error;
    const fresh = mplan.full && !r.error;
    const mc = fresh ? {} : { ...(mcache.counts || {}) };
    for (const [k, v] of r.counts) mc[k] = v;
    mcache = { checkedAt: fresh ? new Date(t0).toISOString() : mcache.checkedAt || null, counts: mc, labels: fresh ? {} : mcache.labels || {}, onboarded: fresh ? {} : mcache.onboarded || {} };
  }
  // Onboarded members for the biggest teams: recounted on each full refresh, else only new candidates.
  const onb = mcache.onboarded || {};
  const needOnb = novaDue ? biggest(teams, mcache.counts || {}).filter((t) => !(t in onb)) : [];
  let onboardedError;
  if (needOnb.length) {
    const r = await onboardedCounts(needOnb);
    if (r.error) onboardedError = r.error;
    for (const [k, v] of r.counts) onb[k] = v;
    mcache.onboarded = onb;
  }
  const candidates = new Set(biggest(teams, mcache.counts || {}));
  const onbNow = Object.fromEntries(Object.entries(onb).filter(([t]) => candidates.has(t)));
  const hubsByTeam = new Map(Object.entries(counts).map(([k, v]) => [k, Number(v)]));
  const top = () => topCommunities(teams, mcache.counts || {}, hubsByTeam, mcache.labels || {}, 5, onbNow);
  const unnamed = novaDue ? top().filter((c) => (mcache.labels || {})[c.team]?.v !== 2).map((c) => ({ id: c.team, hubs: c.hubs })) : [];
  if (unnamed.length) {
    const got = await teamLabels(unnamed);
    for (const [id, l] of Object.entries(got)) if (!l.error) (mcache.labels ||= {})[id] = { name: l.name, hubTitle: l.hubTitle, v: 2 };
  }
  if (mplan.ids.length || unnamed.length || needOnb.length) fs.writeFileSync(MEMBERS_CACHE, JSON.stringify(mcache));
  const communities = top();

  // Connect Mastermind sales from HubSpot (2026-11-10). A failed read keeps the last good totals.
  const connect = await connectSales();

  // The Membership Workshop's lead tools (Niche Check, Sales Page Grader) and this week's lead
  // segments, 2026-11-11. A failed read keeps the last good result.
  const tme = await tmeTools({ weekStartMs: weekStart, posthog: (args) => R.posthog(TME_PROJECT, args) });

  // Black Friday 2026 (Rick, 2026-11-16): new customers from Chargebee, upgrades from HubSpot.
  // A failed read keeps the last good numbers.
  const bf = await bfSales({ deadlineMaxAgeMs: 10 * 60e3 });

  const snapshot = {
    v: 1,
    generatedAt: new Date().toISOString(),
    hubsCheckedAt: cache.checkedAt || null,
    tz: TZ,
    periods: [buildPeriod({ key: "thisWeek", label: "This week so far", ...thisWeek, counts, error: hubError })],
    trend,
    planSlides: buildPlanSlides(planPrices),
    communities,
    communitiesCheckedAt: mcache.checkedAt || null,
    connect: connect.data,
    tme: tme.data,
    bf: bf.data,
  };
  const json = JSON.stringify(snapshot);
  const took = `${Math.round((Date.now() - t0) / 1000)}s`;
  const summary = `this week so far ${snapshot.periods[0].users} (same point last week ${snapshot.periods[0].prevUsers}), hubs ${snapshot.periods[0].hubs.total} (nova: ${plan.full ? "full" : `${plan.ids.length} new teams`}${hubError ? `, error: ${hubError}` : ""}), communities ${communities.length} (members: ${mplan.full ? "full" : `${mplan.ids.length} new teams`}, onboarded counted for ${needOnb.length}${memberError ? `, error: ${memberError}` : ""}${onboardedError ? `, onboarded error: ${onboardedError}` : ""}), connect ${connect.data ? `Q won $${connect.data.wonQuarter.amount}, open $${connect.data.openAmount}` : "none"}${connect.error ? ` (hubspot error: ${connect.error})` : ""}, tme ${tme.data ? `niche ${tme.data.niche.weeks.at(-1).leads} / grader ${tme.data.grader.weeks.at(-1).leads} this week, segments ${tme.data.segments ? "ok" : "none"}` : "none"}${tme.error ? ` (error: ${tme.error})` : ""}, bf ${bf.data ? `new ${bf.data.newCustomers?.total ?? "-"} / upgrades ${bf.data.upgrades?.total ?? "-"}` : "none"}${bf.error ? ` (error: ${bf.error})` : ""}, ${Math.round(json.length / 1024)} KB`;

  if (out) {
    fs.writeFileSync(out, json, { mode: 0o600 });
    console.log(`${new Date().toISOString()} wrote ${out} (${summary}) in ${took}`);
    return;
  }
  // The TV's view (no per-user rows) to Redis on every run; a Redis failure leaves the Blob path.
  let live = "redis ok";
  try { await redisSet(cfg, LIVE_KEYS.snap, encrypt(JSON.stringify(tvView(snapshot)), cfg.DASHBOARD_DATA_KEY)); }
  catch (e) { live = `redis error: ${e.message}`; }
  if (novaDue) liveState.novaAt = new Date(t0).toISOString();
  if (!blobDue) {
    fs.writeFileSync(LIVE_STATE, JSON.stringify(liveState));
    console.log(`${new Date().toISOString()} live snapshot, ${live} (${summary}) in ${took}`);
    return;
  }
  const { put } = require("@vercel/blob");
  await put(SNAPSHOT_PATH, encrypt(json, cfg.DASHBOARD_DATA_KEY), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge: 60,
    token: cfg.BLOB_READ_WRITE_TOKEN,
  });
  liveState.blobAt = new Date(t0).toISOString();
  fs.writeFileSync(LIVE_STATE, JSON.stringify(liveState));
  console.log(`${new Date().toISOString()} uploaded snapshot, ${live} (${summary}) in ${took}`);
}

if (require.main === module) {
  main().catch((e) => { console.error(`${new Date().toISOString()} snapshot failed:`, e.message); process.exitCode = 1; });
}

module.exports = { encrypt, planHubFetch, buildPeriod, variantLabel, breakdown, readConfig, SNAPSHOT_PATH, planKind, buildPlanSlides, topCommunities, byPlan, slowDue };
