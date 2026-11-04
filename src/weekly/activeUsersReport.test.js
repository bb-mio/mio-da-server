const test = require("node:test");
const assert = require("node:assert");
const { buildReport, summaryComment, planGroup, groupPlans, PLAN_GROUPS, tmeQueries, usersCsv, weekAnchorMs, weekLabel, resolveTarget, msUntilPostAt } = require("./activeUsersReport");

test("post time: a run that finishes early holds until 08:00 Eastern; late, unset or far-off never waits", () => {
  const at = (iso) => Date.parse(iso);
  // Monday Nov 9: ready at 07:56:30 EST (12:56:30Z) → wait 3.5 minutes for 08:00 EST (13:00Z)
  assert.equal(msUntilPostAt("08:00", at("2026-11-09T12:56:30Z")), 210000);
  assert.equal(msUntilPostAt("08:00", at("2026-11-09T13:02:00Z")), 0, "already past 8:00 → post now");
  assert.equal(msUntilPostAt("", at("2026-11-09T12:56:30Z")), 0, "no POST_AT → post now");
  assert.equal(msUntilPostAt("08:00", at("2026-11-09T10:00:00Z")), 0, "more than 30 min early (a manual run) → don't sit and wait");
});

test("target: the team channel by default; --dm sends only to Brandon; DM when no channel is set", () => {
  assert.deepEqual(resolveTarget({ channel: "C075KKQHSHW", dm: "U07EHN238HZ", forceDm: false }), { kind: "channel", id: "C075KKQHSHW" });
  assert.deepEqual(resolveTarget({ channel: "C075KKQHSHW", dm: "U07EHN238HZ", forceDm: true }), { kind: "dm", id: "U07EHN238HZ" });
  assert.deepEqual(resolveTarget({ channel: "", dm: "U07EHN238HZ", forceDm: false }), { kind: "dm", id: "U07EHN238HZ" });
  assert.equal(resolveTarget({ channel: "", dm: "", forceDm: false }), null);
});

test("week window: the last completed Sunday-to-Saturday week in Eastern time", () => {
  const iso = (ms) => new Date(ms).toISOString();
  // Monday Nov 9, 8:00 AM EST (the scheduled run) → week ends Sunday Nov 8 00:00 EST
  assert.equal(iso(weekAnchorMs(new Date("2026-11-09T13:00:00Z"))), "2026-11-08T05:00:00.000Z");
  // Wednesday Nov 4 → last completed week ended Sunday Nov 1 00:00 EDT (before the DST change)
  assert.equal(iso(weekAnchorMs(new Date("2026-11-04T17:00:00Z"))), "2026-11-01T04:00:00.000Z");
  // Saturday Nov 7, 10 PM EST is still Saturday in Eastern time (Sunday in UTC)
  assert.equal(iso(weekAnchorMs(new Date("2026-11-08T03:00:00Z"))), "2026-11-01T04:00:00.000Z");
  assert.equal(weekLabel([{ from: "2026-11-01T05:00:00.000Z", to: "2026-11-08T05:00:00.000Z" }]), "Week of Nov 1 to Nov 7");
  assert.equal(weekLabel([{ from: "2026-10-25T04:00:00.000Z", to: "2026-11-01T04:00:00.000Z" }]), "Week of Oct 25 to Oct 31");
});

// Sunday 00:00 Eastern boundaries (EST after Nov 1, EDT before), as the Monday run produces them.
const weeks = [
  { from: "2026-11-01T05:00:00.000Z", to: "2026-11-08T05:00:00.000Z", users: 1790 },
  { from: "2026-10-25T05:00:00.000Z", to: "2026-11-01T05:00:00.000Z", users: 1762 },
  { from: "2026-10-18T05:00:00.000Z", to: "2026-10-25T05:00:00.000Z", users: 1831 },
];
const plans = [
  { plan: "grow", users: 700 }, { plan: "bf-grow-2025", users: 40 }, { plan: "tme-grow", users: 10 },
  { plan: "business", users: 300 }, { plan: "may-2023-business", users: 9 }, { plan: "pro", users: 100 }, { plan: "may-2023-pro", users: 10 },
  { plan: "basic", users: 26 }, { plan: "creator", users: 19 }, { plan: "creator-plus", users: 6 },
  { plan: "scale", users: 150 }, { plan: "summit-full", users: 30 }, { plan: "summit-plan", users: 20 },
  { plan: "start", users: 90 }, { plan: "enterprise", users: 2 }, { plan: "pause", users: 7 },
  { plan: "new-user-trial", users: 2 }, { plan: "may-2023-wisdom", users: 1 }, { plan: "", users: 20 },
];
const tme = {
  visitors: { cur: 4500, prev: 4300 },
  events: { scan_completed: { cur: 1950, prev: 2000 }, lead_captured: { cur: 690, prev: 650 }, plan_purchased: { cur: 8, prev: 6 } },
  sites: [{ host: "idea.membershipworkshop.com", visitors: 4105 }],
};

test("plan groups: promo plans fold into their parent, the TME Bundle and the Searchie plans stand alone", () => {
  assert.equal(planGroup("bf-grow-2025"), "Grow");
  assert.equal(planGroup("Grow-FML-14-Day"), "Grow");
  assert.equal(planGroup("grow-tme-2024"), "Grow");
  assert.equal(planGroup("bf-scale-2024"), "Scale");
  assert.equal(planGroup("start-notrl"), "Start");
  assert.equal(planGroup("summit-full"), "TME Bundle");
  assert.equal(planGroup("summit-plan"), "TME Bundle");
  assert.equal(planGroup("scale-bundle"), "TME Bundle", "same $297 price and entitlements as Summit");
  assert.equal(planGroup("scale-tme-plus-bundle"), "TME Bundle");
  assert.equal(planGroup("bf-scale-2025"), "Scale", "other scale plans stay Scale");
  assert.equal(planGroup("may-2023-business"), "Business");
  assert.equal(planGroup("may-2023-pro"), "Pro");
  assert.equal(planGroup("basic"), "Basic");
  assert.equal(planGroup("creator"), "Free", "Chargebee's 'Free Plan' has the item id creator");
  assert.equal(planGroup("creator-plus"), "Creator");
  assert.equal(planGroup("bf-creator"), "Creator");
  assert.equal(planGroup("bf-creator-2024"), "Creator");
  assert.equal(planGroup("enterprise"), "Enterprise");
  assert.equal(planGroup("pause"), "Paused");
  assert.equal(planGroup("new-user-trial"), "Trial");
  assert.equal(planGroup("may-2023-wisdom"), "Start", "same pricing tier as Start");
  assert.equal(planGroup("wisdom-special"), "Start");
  assert.equal(planGroup("stu-secret-weapon"), "Start", "$49/mo, Start entitlements");
  assert.equal(planGroup("convertkit-promo"), "Start", "$49/mo");
  assert.equal(planGroup("some-new-plan"), "some-new-plan", "unknown plans surface by id");
  assert.equal(planGroup(""), "No plan");
});

test("chart bars: Brandon's 7 plans in order, zeros kept; No plan and the rest go to the footer", () => {
  const g = groupPlans(plans);
  assert.deepEqual(g.bars.map((b) => b.label), ["TME Bundle", "Scale", "Grow", "Start", "Business", "Pro", "Basic"]);
  assert.equal(g.bars[0].note, "Summit, Scale Bundle");
  assert.deepEqual(g.bars.map((b) => b.users), [50, 150, 750, 91, 309, 110, 26]);
  assert.deepEqual(g.other, [
    { label: "Enterprise", users: 2 }, { label: "Paused", users: 7 }, { label: "No plan", users: 20 },
    { label: "Free", users: 19 }, { label: "Creator", users: 6 }, { label: "Trial", users: 2 },
  ]);
  assert.equal(g.total, plans.reduce((a, p) => a + p.users, 0));
  assert.equal(groupPlans([{ plan: "grow", users: 5 }]).bars.find((b) => b.label === "Basic").users, 0);
  assert.deepEqual(PLAN_GROUPS.map((g) => g.icon), ["tme", "mio", "mio", "mio", "searchie", "searchie", "searchie"]);
});

test("text report: headline, change, prior weeks, every plan group, Other line, paste line; no TME by default", () => {
  const t = buildReport({ weeks, plans, tme: null });
  assert.match(t, /\*1,790\* unique users active in the app \(\+28 vs the week before\)/);
  assert.match(t, /^\*Week of Nov 1 to Nov 7\*/);
  assert.match(t, /Prior weeks: week of Oct 25: 1,762 · week of Oct 18: 1,831/);
  assert.match(t, /• Grow: 750 \(48\.6%\)/); // 750 / 1,542
  assert.match(t, /• TME Bundle: 50 \(3\.2%\)/);
  assert.match(t, /Other: Enterprise - 2 members, Paused - 7 members, No plan - 20 members, Free - 19 members, Creator - 6 members, Trial - 2 members/);
  assert.doesNotMatch(t, /Paste for Karleigh/);
  assert.doesNotMatch(t, /site visitors/);
});

test("TME, when switched on: its own section with changes; missing events read as 0", () => {
  const t = buildReport({ weeks, plans, tme });
  assert.match(t, /\*4,500\* unique site visitors \(\+200 vs the week before\)/);
  assert.match(t, /Idea scanner: 1,950 \(-50\) scanned · 690 \(\+40\) leads · 0 \(\+0\) started checkout · 8 \(\+2\) bought a plan/);
  assert.match(summaryComment({ weeks, tme }), /unique site visitors/);
});

test("a failed section says so and never drops Karleigh's number", () => {
  const t = buildReport({ weeks, plans: { error: "PostHog 503" }, tme: { error: "timeout" } });
  assert.match(t, /By plan: couldn't load \(PostHog 503\)/);
  assert.match(t, /Couldn't load TME \(timeout\)/);
  assert.match(t, /\*1,790\* unique users active in the app/);
});

test("summary comment above the card: number, change, paste line, CSV note", () => {
  const s = summaryComment({ weeks, tme: null });
  assert.equal(s.split("\n")[0], "*Week of Nov 1 to Nov 7*", "the week comes first");
  assert.match(s, /\*Platform Active Users:\* \*1,790\* \(\+28 vs the week before\)/);
  assert.doesNotMatch(s, /Paste for Karleigh/);
  assert.match(s, /The CSV lists every active user/);
  assert.doesNotMatch(s, /TME/);
  const noCsv = summaryComment({ weeks, tme: null, csvError: "PostHog 400" });
  assert.match(noCsv, /_No CSV this week: PostHog 400_/);
  assert.doesNotMatch(noCsv, /The CSV lists/);
});

test("hubs: silent when complete, says so when missing or partial (message and text fallback)", () => {
  const ok = { total: 2140, failed: 0, counts: new Map() };
  assert.doesNotMatch(summaryComment({ weeks, tme: null, hubs: ok }), /hub counts/i);
  assert.match(summaryComment({ weeks, tme: null, hubs: { error: "100 of 100 team lookups failed (Session lapsed)" } }), /_Hub counts unavailable this week: 100 of 100 team lookups failed \(Session lapsed\)_/);
  assert.match(summaryComment({ weeks, tme: null, hubs: { ...ok, failed: 3 } }), /_3 teams' hub counts couldn't be read from Nova, so the hubs total leaves them out\._/);
  assert.match(buildReport({ weeks, plans, tme: null, hubs: ok }), /\*2,140\* hubs from active members/);
  assert.doesNotMatch(buildReport({ weeks, plans, tme: null, hubs: { error: "x" } }), /hubs from active members/);
});

test("CSV: one row per user, plan grouped like the chart, hubs of their team, quoted where needed", () => {
  const users = {
    columns: ["email", "name", "plan", "mio_team_id", "first_active", "last_active", "active_days", "events", "pageviews"],
    rows: [
      ["a@x.com", "Smith, Jo", "bf-grow-2025", 12, "2026-11-03T09:00:00-05:00", "2026-11-04T10:00:00-05:00", 2, 40, 30],
      ["b@y.com", 'Al "Bud"', "may-2023-pro", 13, "2026-11-04T08:00:00-05:00", "2026-11-04T08:05:00-05:00", 1, 3, 2],
      ["c@z.com", "No Team", "", null, "2026-11-04T08:00:00-05:00", "2026-11-04T08:01:00-05:00", 1, 2, 1],
    ],
  };
  const lines = usersCsv(users, new Map([["12", 3], ["13", 0]])).trim().split("\n");
  assert.equal(lines[0], "email,name,plan,plan_group,team_id,hubs,first_active,last_active,active_days,events,pageviews");
  assert.equal(lines[1], 'a@x.com,"Smith, Jo",bf-grow-2025,Grow,12,3,2026-11-03T09:00:00-05:00,2026-11-04T10:00:00-05:00,2,40,30');
  assert.equal(lines[2], 'b@y.com,"Al ""Bud""",may-2023-pro,Pro,13,0,2026-11-04T08:00:00-05:00,2026-11-04T08:05:00-05:00,1,3,2', "zero hubs stays 0, not blank");
  assert.equal(lines[3], "c@z.com,No Team,,No plan,,,2026-11-04T08:00:00-05:00,2026-11-04T08:01:00-05:00,1,2,1", "no team, no hubs");
  assert.match(usersCsv(users).split("\n")[1], /,12,,2026/, "no Nova counts → hubs left blank");
});

test("TME queries: bounded to the window, preview hosts excluded, no em dashes in any message", () => {
  const q = tmeQueries(1793810316);
  for (const s of Object.values(q)) assert.match(s, /timestamp >= fromUnixTimestamp\(1793810316\)/);
  assert.match(q.sites, /NOT LIKE '%\.vercel\.app'/);
  assert.doesNotMatch(buildReport({ weeks, plans, tme }) + summaryComment({ weeks, tme }), /—/);
});
