// Weekly activity report: membership.io Platform Active Users (Karleigh's Monday exec KPI, replacing
// Userpilot, which shuts off 2026-11-07) as one Slack message with a short summary, a PNG card
// (headline, change vs the week before, by-plan breakdown) and a CSV of every active user. Posts to
// ACTIVE_USERS_CHANNEL (#8-mio-success-questions since 2026-11-04, Brandon); without it, DMs Brandon.
//
//   node src/weekly/activeUsersReport.js          → post it (the Monday 08:00 launchd run)
//   node src/weekly/activeUsersReport.js --dm     → DM it to Brandon only (for tests: never the channel)
//   node src/weekly/activeUsersReport.js --dry    → write the PNG + CSV, print their paths and the text, send nothing
//
// Definition (Karleigh, 2026-11-04): anyone with any activity in the app (page view, click, any
// tracked event, not only a login) in a 7-day window, each person once. The window is the last
// completed Sunday-to-Saturday week in Eastern time, labeled "Week of Nov 1 to Nov 7". Source is PostHog
// project 47673 via ~/nova-tools/posthog-ro.mjs: identified creators with any event on
// app.membership.io. Calibrated 2026-11-04 against the DB (team_users.last_seen_at) and Userpilot's
// 30-day count: all three within 2%.
//
// TME (its own PostHog project 49811: marketing and funnel sites, not the member hub) is OFF until
// it's needed (Brandon, 2026-11-04). ACTIVE_USERS_TME=1 in .env adds its section to the summary.
// If the image fails, the full text report goes out instead, so Karleigh's number always arrives.

require("../env");

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { TZ, ymdInTz, ymdShift, zonedMidnightMs } = require("./dates");
const { cardHtml, renderPng, toCsv } = require("./activeUsersCard");
const { hubCounts, totalHubs } = require("./teamHubs");

const DRY = process.argv.includes("--dry");
const WITH_TME = process.env.ACTIVE_USERS_TME === "1";
const DM_TARGET = process.env.ACTIVE_USERS_DM || process.env.USAGE_REPORT_DM || process.env.SUPPORT_SPY_USER_ID || "";

// Counting hubs in Nova takes ~6 minutes (1,609 teams on 2026-11-04), so launchd starts the run at
// 07:50 and the channel post waits for ACTIVE_USERS_POST_AT ("08:00", Eastern). Never waits more than
// 30 minutes, and never on a --dm test. (Runs are Mondays, so no DST change happens that day.)
function msUntilPostAt(postAt, now = Date.now()) {
  if (!/^\d{2}:\d{2}$/.test(postAt || "")) return 0;
  const [h, m] = postAt.split(":").map(Number);
  const wait = zonedMidnightMs(ymdInTz(new Date(now))) + (h * 60 + m) * 60000 - now;
  return wait > 0 && wait <= 30 * 60000 ? wait : 0;
}

// Where the report goes: the team channel, or Brandon's DM for a --dm test (or if no channel is set).
function resolveTarget({ channel = process.env.ACTIVE_USERS_CHANNEL || "", dm = DM_TARGET, forceDm = process.argv.includes("--dm") } = {}) {
  if (channel && !forceDm) return { kind: "channel", id: channel };
  if (dm) return { kind: "dm", id: dm };
  return null;
}
const POSTHOG_RO = path.join(os.userInfo().homedir, "nova-tools", "posthog-ro.mjs");
const MIO_PROJECT = "47673";
const TME_PROJECT = "49811";

const day = (iso) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: TZ });
const ymd = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: TZ });
const fmt = (n) => Number(n).toLocaleString("en-US");
const signed = (n) => `${n >= 0 ? "+" : ""}${fmt(n)}`;
const withChange = (cur, prev) => (prev == null ? fmt(cur) : `${fmt(cur)} (${signed(cur - prev)})`);

// The chart's plan groups, left to right, with their bar color and icon (Brandon, 2026-11-04):
// the TME Bundle (membership.io on Scale + TME+) gets the TME mark, current plans the membership.io
// M, legacy Searchie plans the Searchie mark. Promo and dated plans count as their parent.
// `note` is a small line under the bar's label naming what the group holds.
const PLAN_GROUPS = [
  { label: "TME Bundle", color: "#22C4D3", icon: "tme", note: "Summit, Scale Bundle" },
  { label: "Scale", color: "#8ADC6D", icon: "mio" },
  { label: "Grow", color: "#F45FC5", icon: "mio" },
  { label: "Start", color: "#FF9248", icon: "mio" },
  { label: "Business", color: "#A880FF", icon: "searchie" },
  { label: "Pro", color: "#FFDB6D", icon: "searchie" },
  { label: "Basic", color: "#93A5FF", icon: "searchie" },
];

// $49/mo plans with Start-level entitlements that don't say "start" in their id (Chargebee
// catalog audit 2026-11-04): grouped by pricing tier, the same rule as may-2023-wisdom.
const START_PRICED = new Set(["stu-secret-weapon", "convertkit-promo"]);
// Same $297/mo price and the same 52 entitlements as Summit (Scale + TME+), so the same bundle.
const TME_BUNDLES = new Set(["scale-bundle", "scale-tme-plus-bundle"]);

// Chargebee plan id → its group. Enterprise, Paused (still a subscription), No plan and anything
// that fits no bar go in the footer's "Other" line; unknown ids are listed by their own name.
function planGroup(planId) {
  const p = String(planId || "").toLowerCase();
  if (!p) return "No plan";
  if (p.startsWith("enterprise")) return "Enterprise";
  if (p.startsWith("pause")) return "Paused";
  if (p.startsWith("summit") || TME_BUNDLES.has(p)) return "TME Bundle";
  if (p === "creator") return "Free"; // Chargebee's "Free Plan": $0, no Hubs, 5 hours
  const legacy = p.replace(/^(may-20\d\d|bf)-/, "");
  if (/^business(-|$)/.test(legacy)) return "Business";
  if (/^pro(-|$)/.test(legacy)) return "Pro";
  if (/^basic(-|$)/.test(legacy)) return "Basic";
  if (/^creator(-|$)/.test(legacy)) return "Creator"; // creator-plus, bf-creator*: $8/mo or $80/yr, no Hubs
  // Wisdom ($49/mo, May 2023 switch from unlimited to metered hours) shares Start's pricing tier.
  if (/^wisdom(-|$)/.test(legacy) || START_PRICED.has(p)) return "Start";
  if (p.includes("scale")) return "Scale";
  if (p.includes("grow")) return "Grow";
  if (p.includes("start")) return "Start";
  if (p.includes("trial")) return "Trial";
  return String(planId);
}

// plans = [{plan, users}] → { bars: PLAN_GROUPS with users (zeros kept, so the layout never shifts),
// other: [{label, users}] Enterprise, Paused and No plan first, then anything else largest first,
// total: every active user }.
const OTHER_FIRST = ["Enterprise", "Paused", "No plan"];
function groupPlans(plans) {
  const sums = {};
  for (const { plan, users } of plans) {
    const g = planGroup(plan);
    sums[g] = (sums[g] || 0) + users;
  }
  const charted = new Set(PLAN_GROUPS.map((g) => g.label));
  const rank = (label) => (OTHER_FIRST.includes(label) ? OTHER_FIRST.indexOf(label) : OTHER_FIRST.length);
  return {
    bars: PLAN_GROUPS.map((g) => ({ ...g, users: sums[g.label] || 0 })),
    other: Object.entries(sums).filter(([g]) => !charted.has(g)).map(([label, users]) => ({ label, users }))
      .sort((a, b) => rank(a.label) - rank(b.label) || b.users - a.users),
    total: Object.values(sums).reduce((a, b) => a + b, 0),
  };
}

const otherText = (other) => other.map((o) => `${o.label} - ${fmt(o.users)} member${o.users === 1 ? "" : "s"}`).join(", ");

// The 7 PostHog events TME's funnels report on, counted as unique people.
const TME_EVENTS = {
  scan_completed: "scanned",
  lead_captured: "leads",
  plan_checkout_started: "started checkout",
  plan_purchased: "bought a plan",
  "HubSpot Form Submit": "form submits",
  onboarding_complete: "finished onboarding",
  grade_completed: "grades completed",
};
// Vercel preview deploys and the GTM preview host are build traffic, not visitors.
const TME_REAL_HOST = "properties.$host != '' AND properties.$host NOT LIKE '%.vercel.app' AND properties.$host != 'gtm-msr.appspot.com'";

function tmeQueries(anchorSec) {
  const end = `fromUnixTimestamp(${anchorSec})`;
  const cur = `timestamp >= ${end} - INTERVAL 7 DAY`;
  const twoWeeks = `timestamp >= ${end} - INTERVAL 14 DAY AND timestamp < ${end}`;
  const names = Object.keys(TME_EVENTS).map((e) => `'${e}'`).join(", ");
  return {
    visitors: `SELECT count(DISTINCT if(${cur}, person_id, NULL)) AS cur, count(DISTINCT if(NOT (${cur}), person_id, NULL)) AS prev
FROM events WHERE ${twoWeeks} AND event = '$pageview' AND ${TME_REAL_HOST}`,
    events: `SELECT event, count(DISTINCT if(${cur}, person_id, NULL)) AS cur, count(DISTINCT if(NOT (${cur}), person_id, NULL)) AS prev
FROM events WHERE ${twoWeeks} AND event IN (${names}) GROUP BY event`,
    sites: `SELECT properties.$host AS host, count(DISTINCT person_id) AS visitors
FROM events WHERE ${cur} AND timestamp < ${end} AND event = '$pageview' AND ${TME_REAL_HOST}
GROUP BY host ORDER BY visitors DESC LIMIT 5`,
  };
}

function posthog(project, args) {
  const out = execFileSync(process.execPath, [POSTHOG_RO, ...args, "--json"], {
    encoding: "utf8",
    timeout: 4 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, POSTHOG_PROJECT_ID: project },
  });
  return JSON.parse(out);
}

function fetchTme(anchorSec) {
  const q = tmeQueries(anchorSec);
  const [v] = posthog(TME_PROJECT, ["query", q.visitors]).rows;
  const events = {};
  for (const [name, cur, prev] of posthog(TME_PROJECT, ["query", q.events]).rows) events[name] = { cur: Number(cur), prev: Number(prev) };
  const sites = posthog(TME_PROJECT, ["query", q.sites]).rows.map(([host, n]) => ({ host, visitors: Number(n) }));
  return { visitors: { cur: Number(v[0]), prev: Number(v[1]) }, events, sites };
}

function mioSection(weeks, plans, hubs) {
  const [cur, prev, ...older] = weeks;
  const lines = ["*Membership.io: Platform Active Users*"];
  const change = prev ? ` (${signed(cur.users - prev.users)} vs the week before)` : "";
  lines.push(`*${fmt(cur.users)}* unique users active in the app${change}`);
  if (hubs && !hubs.error) lines.push(`*${fmt(hubs.total)}* hubs from active members`);
  if (prev) lines.push(`Prior weeks: ${[prev, ...older].map((w) => `week of ${day(w.from)}: ${fmt(w.users)}`).join(" · ")}`);
  if (plans && plans.error) {
    lines.push(`_By plan: couldn't load (${plans.error})_`);
  } else if (plans) {
    const { bars, other, total } = groupPlans(plans);
    lines.push("", "By plan:");
    for (const b of bars) lines.push(`• ${b.label}: ${fmt(b.users)} (${total ? ((100 * b.users) / total).toFixed(1) : "0.0"}%)`);
    if (other.length) lines.push(`Other: ${otherText(other)}`);
  }
  return lines;
}

// The report covers the last COMPLETED Sunday-to-Saturday week in TZ (Brandon, 2026-11-04: "Week of
// Nov 1 to Nov 7"), so the label and the data window are the same 7 days. On the DST weekend the
// 7×24 h windows sit an hour off local midnight; that hour is overnight and doesn't move the count.
function weekAnchorMs(now = new Date()) {
  const today = ymdInTz(now);
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay(); // 0 = Sunday
  return zonedMidnightMs(ymdShift(today, -dow)); // this week's Sunday 00:00 = end of last week
}
const lastDay = (w) => day(new Date(Date.parse(w.to) - 1).toISOString()); // `to` is exclusive
const weekLabel = (weeks) => `Week of ${day(weeks[0].from)} to ${lastDay(weeks[0])}`;

function tmeSection(tme) {
  const lines = ["*TME* _(its own PostHog project: marketing and funnel sites, not the member hub)_"];
  if (tme.error) return [...lines, `_Couldn't load TME (${tme.error})_`];
  const e = (name) => {
    const v = tme.events[name] || { cur: 0, prev: 0 };
    return `${withChange(v.cur, v.prev)} ${TME_EVENTS[name]}`;
  };
  lines.push(`*${fmt(tme.visitors.cur)}* unique site visitors (${signed(tme.visitors.cur - tme.visitors.prev)} vs the week before)`);
  lines.push(`Idea scanner: ${["scan_completed", "lead_captured", "plan_checkout_started", "plan_purchased"].map(e).join(" · ")}`);
  lines.push(`Membership Workshop: ${["HubSpot Form Submit", "onboarding_complete"].map(e).join(" · ")}`);
  lines.push(`Grade My Sales Page: ${e("grade_completed")}`);
  if (tme.sites.length) lines.push(`Top sites: ${tme.sites.map((s) => `${s.host} ${fmt(s.visitors)}`).join(" · ")}`);
  return lines;
}

// The full text report (the fallback when the image can't be made). tme = null leaves TME out.
function buildReport({ weeks, plans, tme, hubs }) {
  const lines = [`*${weekLabel(weeks)}*`, ""];
  lines.push(...mioSection(weeks, plans, hubs), "");
  const hn = hubsNote(hubs);
  if (hn) lines.push(hn, "");
  if (tme) lines.push(...tmeSection(tme), "");
  lines.push("_Source: PostHog. Membership.io counts logged-in users with any page view, click or tracked event on app.membership.io, each once, under their latest plan that week._");
  return lines.join("\n");
}

// Only speaks when the hub count is missing or partial, so the total is never read as complete when it isn't.
function hubsNote(hubs) {
  if (!hubs) return "";
  if (hubs.error) return `_Hub counts unavailable this week: ${hubs.error}_`;
  if (hubs.failed) return `_${fmt(hubs.failed)} team${hubs.failed === 1 ? "'s" : "s'"} hub counts couldn't be read from Nova, so the hubs total leaves them out._`;
  return "";
}

// The comment above the attached card + CSV (Slack mrkdwn). csvError = why there's no CSV, if so.
function summaryComment({ weeks, tme, csvError, hubs }) {
  const [cur, prev] = weeks;
  const change = prev ? ` (${signed(cur.users - prev.users)} vs the week before)` : "";
  const lines = [`*${weekLabel(weeks)}*`, `*Platform Active Users:* *${fmt(cur.users)}*${change}`];
  lines.push(csvError ? `_No CSV this week: ${csvError}_` : "The CSV lists every active user with their plan, hubs and activity for the week.");
  const hn = hubsNote(hubs);
  if (hn) lines.push(hn);
  if (tme) lines.push("", ...tmeSection(tme));
  return lines.join("\n");
}

// The CSV: one row per active user, plan grouped exactly like the chart. HogQL reserves
// `team_id`, so posthog-ro returns that column as mio_team_id. `hubs` = hubs in that user's current
// team (teammates show the same number; the image's total counts each team once).
const CSV_HEADER = ["email", "name", "plan", "plan_group", "team_id", "hubs", "first_active", "last_active", "active_days", "events", "pageviews"];
const CSV_SOURCE = { team_id: "mio_team_id" };
// The per-user rows behind the CSV and the dashboard table: { columns: CSV_HEADER, rows }.
function usersTable(users, hubsByTeam = new Map()) {
  const idx = Object.fromEntries(users.columns.map((c, i) => [c, i]));
  const cell = (r, h) => {
    if (h === "plan_group") return planGroup(r[idx.plan]);
    if (h === "hubs") return hubsByTeam.get(String(r[idx.mio_team_id] ?? "")) ?? "";
    return r[idx[CSV_SOURCE[h] || h]];
  };
  return { columns: CSV_HEADER, rows: users.rows.map((r) => CSV_HEADER.map((h) => cell(r, h))) };
}
const usersCsv = (users, hubsByTeam) => toCsv(CSV_HEADER, usersTable(users, hubsByTeam).rows);

async function main() {
  const anchorSec = Math.floor(weekAnchorMs() / 1000);
  const at = ["--anchor", String(anchorSec)];
  const weeks = posthog(MIO_PROJECT, ["wau", "--weeks", "5", ...at]);
  const attempt = (label, fn) => { try { return fn(); } catch (err) { return { error: String(err.stderr || err.message).trim().slice(0, 160), label }; } };
  const plans = attempt("plans", () => posthog(MIO_PROJECT, ["plans", ...at]));
  let users = attempt("users", () => posthog(MIO_PROJECT, ["users", ...at]));
  // Same filter and window as the headline, so the row count must match it exactly; anything else
  // means the list was cut off somewhere (e.g. a server-side row cap) and the CSV would mislead.
  if (!users.error && users.rows.length !== weeks[0].users) {
    users = { error: `the list came back with ${fmt(users.rows.length)} rows for ${fmt(weeks[0].users)} active users` };
  }
  const tme = WITH_TME ? attempt("tme", () => fetchTme(anchorSec)) : null;

  // Hubs from active members: each active user's current team, counted once, read from Nova.
  let hubs;
  if (users.error) {
    hubs = { error: "no user list to take teams from" };
  } else {
    const t0 = Date.now();
    const teamCol = users.columns.indexOf("mio_team_id");
    const r = await hubCounts(users.rows.map((row) => row[teamCol])).catch((e) => ({ counts: new Map(), error: e.message }));
    hubs = r.error ? { error: r.error } : { counts: r.counts, total: totalHubs(r.counts), failed: r.failed };
    console.log(`${new Date().toISOString()} hubs: ${r.error ? `unavailable (${r.error})` : `${hubs.total} across ${r.counts.size} teams, ${r.failed} failed`} in ${Math.round((Date.now() - t0) / 1000)}s`);
  }

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "active-users-"));
  const stamp = ymd(weeks[0].from); // the week's Sunday
  const label = weekLabel(weeks);
  const files = [];
  if (!plans.error) {
    try {
      const png = path.join(outDir, `platform-active-users-week-of-${stamp}.png`);
      const { bars, other, total } = groupPlans(plans);
      const html = cardHtml({ weeks, bars, other, total, hubs: hubs.error ? undefined : hubs.total, periodLabel: `${label}, ${ymd(weeks[0].from).slice(0, 4)}` });
      const { brandFont } = await renderPng(html, png);
      if (!brandFont) console.error(`${new Date().toISOString()} card: Circular XX didn't load from membership.io (renamed on a deploy?), used the system sans`);
      files.push({ path: png, title: `Platform Active Users, ${label}` });
    } catch (err) {
      console.error(`${new Date().toISOString()} card render failed:`, err.message);
    }
  }
  if (!users.error) {
    const csv = path.join(outDir, `active-users-week-of-${stamp}.csv`);
    fs.writeFileSync(csv, usersCsv(users, hubs.counts));
    files.push({ path: csv, title: `Active users, ${label} (${fmt(users.rows.length)} rows)` });
  }
  const hasCard = files.some((f) => f.path.endsWith(".png"));
  const text = hasCard ? summaryComment({ weeks, tme, csvError: users.error, hubs }) : buildReport({ weeks, plans, tme, hubs });

  const target = resolveTarget();
  if (DRY || !target) {
    if (!target && !DRY) console.log("(no ACTIVE_USERS_CHANNEL or DM target set, printing instead of sending)");
    if (target) console.log(`(would post to ${target.kind} ${target.id})`);
    console.log(text);
    for (const f of files) console.log(`FILE ${f.path}`);
    if (users.error) console.log(`(no CSV: ${users.error})`);
    fs.rmSync(outDir, { recursive: true, force: true }); // the CSV holds customer emails
    return;
  }

  try {
    if (target.kind === "channel") {
      const wait = msUntilPostAt(process.env.ACTIVE_USERS_POST_AT);
      if (wait) { console.log(`${new Date().toISOString()} ready; holding ${Math.round(wait / 1000)}s for ${process.env.ACTIVE_USERS_POST_AT}`); await new Promise((r) => setTimeout(r, wait)); }
    }
    const { WebClient } = require("@slack/web-api");
    const web = new WebClient(process.env.SLACK_BOT_TOKEN);
    // A channel post needs the bot to be a member (no chat:write.public scope); a DM needs one opened.
    const channelId = target.kind === "channel" ? target.id : (await web.conversations.open({ users: target.id })).channel.id;
    const upload = (list, comment) => web.files.uploadV2({
      channel_id: channelId,
      initial_comment: comment,
      file_uploads: list.map((f) => ({ file: fs.createReadStream(f.path), filename: path.basename(f.path), title: f.title })),
    });
    if (hasCard) {
      await upload(files, text);
    } else {
      // No card: the full text report, then the CSV (if any) underneath.
      await web.chat.postMessage({ channel: channelId, text: `Weekly activity report: ${fmt(weeks[0].users)} Platform Active Users`, blocks: [{ type: "markdown", text }] });
      if (files.length) await upload(files, undefined);
    }
    console.log(`${new Date().toISOString()} sent activity report to ${target.kind} ${target.id} (mio ${weeks[0].users}, hubs ${hubs.error ? "no" : hubs.total}, card ${hasCard ? "yes" : "no"}, csv ${users.error ? "no" : users.rows.length}${tme ? `, TME ${tme.error ? "failed" : tme.visitors.cur}` : ""})`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true }); // the CSV holds customer emails: don't leave it in /tmp
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(`${new Date().toISOString()} activity report failed:`, e.message); process.exitCode = 1; });
}

module.exports = { buildReport, summaryComment, planGroup, groupPlans, PLAN_GROUPS, tmeQueries, usersCsv, usersTable, weekAnchorMs, weekLabel, resolveTarget, msUntilPostAt, posthog, MIO_PROJECT };
