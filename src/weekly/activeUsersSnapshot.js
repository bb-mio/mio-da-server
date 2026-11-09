// The live dashboard's data (mio-activity-dashboard on Vercel, Brandon 2026-11-06). Every 30 minutes
// (launchd com.mioda.active-users-snapshot) this builds the same numbers as the Monday report for
// "This week so far" (Sunday 00:00 Eastern to now), plus 8 full weeks of trend and every active
// user's row, then uploads it to a PRIVATE Vercel Blob, AES-256-GCM encrypted. Since 2026-11-09 it
// also builds the TV's plan slides (current / legacy / special, monthly vs yearly) and the Largest
// Communities list (members per team from Nova), with staff logins left out of every number.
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
const { hubCounts, memberCounts, teamLabels } = require("./teamHubs");

const CONFIG = path.join(os.userInfo().homedir, ".config", "mio-dashboard.env");
const CACHE = path.join(__dirname, "..", "..", "data", "hub-counts-cache.json");
const MEMBERS_CACHE = path.join(__dirname, "..", "..", "data", "member-counts-cache.json");
const SNAPSHOT_PATH = "snapshots/active-users.json.enc"; // the dashboard reads this exact pathname
const FULL_REFRESH_MS = 6 * 60 * 60 * 1000;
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
  const sorted = rows.filter((r) => r.n > 0).sort((a, b) => b.n - a.n);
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
  const KIND = { regular: "Regular", dated: "May 2023 pricing", bf: "Black Friday" };
  const plan = (label) => {
    const list = items.filter((r) => r.group === label && r.kind !== "offer");
    const rows = ["regular", "dated", "bf"].map((k) => ({ label: KIND[k], n: sumUsers(list.filter((r) => r.kind === k)) }));
    return column({ label, color: GROUP[label].color, icon: GROUP[label].icon, list, rows: rows.filter((r, i) => i === 0 || r.n > 0) });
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

// The few biggest communities among this week's active teams: members per creator team from Nova
// (Nova can't count per hub), with the team's name and, for a one-hub team, the hub's title.
function topCommunities(teams, members, hubsByTeam, labels = {}, n = 5) {
  return teams
    .filter((t) => Number.isFinite(Number(members[t])))
    .map((t) => ({ team: t, members: Number(members[t]), hubs: hubsByTeam.has(t) ? hubsByTeam.get(t) : null }))
    .sort((a, b) => b.members - a.members || Number(a.team) - Number(b.team))
    .slice(0, n)
    .map((c) => ({ ...c, name: labels[c.team]?.name ?? null, hubTitle: labels[c.team]?.hubTitle ?? null }));
}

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

  // Hubs: refresh from Nova as planned, keep the cache for everything else.
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch {}
  const teams = teamsOf(thisWeek.users);
  const plan = planHubFetch(cache, teams, t0);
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
  const mplan = planHubFetch(mcache, teams, t0);
  let memberError;
  if (mplan.ids.length) {
    const r = await memberCounts(mplan.ids);
    if (r.error) memberError = r.error;
    const fresh = mplan.full && !r.error;
    const mc = fresh ? {} : { ...(mcache.counts || {}) };
    for (const [k, v] of r.counts) mc[k] = v;
    mcache = { checkedAt: fresh ? new Date(t0).toISOString() : mcache.checkedAt || null, counts: mc, labels: fresh ? {} : mcache.labels || {} };
  }
  const hubsByTeam = new Map(Object.entries(counts).map(([k, v]) => [k, Number(v)]));
  const top = () => topCommunities(teams, mcache.counts || {}, hubsByTeam, mcache.labels || {});
  const unnamed = top().filter((c) => !(mcache.labels || {})[c.team]).map((c) => ({ id: c.team, hubs: c.hubs }));
  if (unnamed.length) {
    const got = await teamLabels(unnamed);
    for (const [id, l] of Object.entries(got)) if (!l.error) (mcache.labels ||= {})[id] = { name: l.name, hubTitle: l.hubTitle };
  }
  if (mplan.ids.length || unnamed.length) fs.writeFileSync(MEMBERS_CACHE, JSON.stringify(mcache));
  const communities = top();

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
  };
  const json = JSON.stringify(snapshot);
  const took = `${Math.round((Date.now() - t0) / 1000)}s`;
  const summary = `this week so far ${snapshot.periods[0].users} (same point last week ${snapshot.periods[0].prevUsers}), hubs ${snapshot.periods[0].hubs.total} (nova: ${plan.full ? "full" : `${plan.ids.length} new teams`}${hubError ? `, error: ${hubError}` : ""}), communities ${communities.length} (members: ${mplan.full ? "full" : `${mplan.ids.length} new teams`}${memberError ? `, error: ${memberError}` : ""}), ${Math.round(json.length / 1024)} KB`;

  if (out) {
    fs.writeFileSync(out, json, { mode: 0o600 });
    console.log(`${new Date().toISOString()} wrote ${out} (${summary}) in ${took}`);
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
  console.log(`${new Date().toISOString()} uploaded snapshot (${summary}) in ${took}`);
}

if (require.main === module) {
  main().catch((e) => { console.error(`${new Date().toISOString()} snapshot failed:`, e.message); process.exitCode = 1; });
}

module.exports = { encrypt, planHubFetch, buildPeriod, variantLabel, breakdown, readConfig, SNAPSHOT_PATH, planKind, buildPlanSlides, topCommunities, byPlan };
