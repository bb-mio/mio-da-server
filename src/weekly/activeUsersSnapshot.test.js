const test = require("node:test");
const assert = require("node:assert");
const { createDecipheriv, randomBytes } = require("crypto");
const { encrypt, planHubFetch, buildPeriod } = require("./activeUsersSnapshot");

test("encrypt: AES-256-GCM envelope the dashboard can open; a wrong key can't", () => {
  const key = randomBytes(32).toString("base64");
  const env = JSON.parse(encrypt('{"hello":"world"}', key));
  assert.equal(env.v, 1);
  assert.equal(env.alg, "A256GCM");
  const open = (k) => {
    const d = createDecipheriv("aes-256-gcm", Buffer.from(k, "base64"), Buffer.from(env.iv, "base64"));
    d.setAuthTag(Buffer.from(env.tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(env.data, "base64")), d.final()]).toString("utf8");
  };
  assert.equal(open(key), '{"hello":"world"}');
  assert.throws(() => open(randomBytes(32).toString("base64")), "tampering or the wrong key fails");
  assert.throws(() => encrypt("x", "short"), /32 bytes/);
});

test("hub refresh: everything every 6 hours, otherwise only teams the cache hasn't counted", () => {
  const now = Date.parse("2026-11-06T18:00:00Z");
  assert.deepEqual(planHubFetch({}, ["1", "2"], now), { full: true, ids: ["1", "2"] });
  const fresh = { checkedAt: "2026-11-06T15:00:00Z", counts: { 1: 3 } };
  assert.deepEqual(planHubFetch(fresh, ["1", "2"], now), { full: false, ids: ["2"] });
  assert.deepEqual(planHubFetch({ ...fresh, checkedAt: "2026-11-06T11:59:00Z" }, ["1", "2"], now), { full: true, ids: ["1", "2"] });
});

const users = {
  columns: ["email", "name", "plan", "mio_team_id", "first_active", "last_active", "active_days", "events", "pageviews"],
  rows: [
    ["a@x.com", "A", "grow", 10, "t", "t", 2, 9, 5],
    ["b@x.com", "B", "grow", 10, "t", "t", 1, 3, 2],
    ["c@x.com", "C", "summit-full", 11, "t", "t", 1, 3, 2],
    ["d@x.com", "D", "", null, "t", "t", 1, 1, 1],
  ],
};
const wau = [{ from: "2026-10-30T18:00:00.000Z", to: "2026-11-06T18:00:00.000Z", users: 4 }, { from: "x", to: "y", users: 3 }];
const plans = [{ plan: "grow", users: 2 }, { plan: "summit-full", users: 1 }, { plan: "", users: 1 }];

test("period: users, change, distinct teams, hubs counted once per team, table rows with hubs", () => {
  const p = buildPeriod({ key: "last7", label: "Last 7 days", wau, plans, users, counts: { 10: 4, 11: 7 } });
  assert.equal(p.users, 4);
  assert.equal(p.prevUsers, 3);
  assert.equal(p.teams, 2, "two distinct teams; the no-team user isn't one");
  assert.deepEqual(p.hubs, { total: 11, failed: 0 }, "team 10 counted once, not per member");
  assert.equal(p.bars.find((b) => b.label === "TME Bundle").users, 1);
  assert.deepEqual(p.other, [{ label: "No plan", users: 1 }]);
  assert.equal(p.table.rows.length, 4);
  assert.equal(p.table.rows[0][p.table.columns.indexOf("hubs")], 4);
});

test("period: unknown teams are reported; no counts at all plus a Nova error shows no total", () => {
  assert.deepEqual(buildPeriod({ key: "last7", label: "x", wau, plans, users, counts: { 10: 4 } }).hubs, { total: 4, failed: 1 });
  assert.deepEqual(buildPeriod({ key: "last7", label: "x", wau, plans, users, counts: {}, error: "Session lapsed" }).hubs, { total: null, failed: 2, error: "Session lapsed" });
});

const { variantLabel, breakdown } = require("./activeUsersSnapshot");

test("variant names: Regular, Black Friday by year, TME, no-trial, partner deals, unknown ids as-is", () => {
  assert.equal(variantLabel("grow"), "Regular");
  assert.equal(variantLabel("business"), "Regular");
  assert.equal(variantLabel("bf-grow-2025"), "Black Friday 2025");
  assert.equal(variantLabel("bf-grow"), "Black Friday");
  assert.equal(variantLabel("bf-grow-bundle-2024"), "Black Friday 2024 Bundle");
  assert.equal(variantLabel("tme-grow"), "TME Offer");
  assert.equal(variantLabel("grow-tme-2024"), "TME 2024");
  assert.equal(variantLabel("start-notrl"), "No trial");
  assert.equal(variantLabel("scale-ask"), "ASK Method");
  assert.equal(variantLabel("Grow-FML-14-Day"), "Founding Member (14-day)");
  assert.equal(variantLabel("grow-PIBI"), "PIBI");
  assert.equal(variantLabel("summit-plan"), "Summit (plan)");
  assert.equal(variantLabel("may-2023-pro"), "May 2023 pricing");
  assert.equal(variantLabel("brand-new-plan"), "brand-new-plan");
});

const { planKind, buildPlanSlides, topCommunities, byPlan } = require("./activeUsersSnapshot");

test("plan kind: Black Friday any year, regular incl. no-trial/trial, dated price changes, offers", () => {
  for (const p of ["bf-grow-2025", "bf-scale", "bf-grow-bundle-2024", "bf-start-2026"]) assert.equal(planKind(p), "bf", p);
  for (const p of ["grow", "Scale", "start-notrl", "grow-trial", "business"]) assert.equal(planKind(p), "regular", p);
  for (const p of ["may-2023-pro", "may-2023-business"]) assert.equal(planKind(p), "dated", p);
  for (const p of ["tme-grow", "grow-dca-2024", "Grow-FML", "grow-99-3-months", "scale-vip", "may-2023-wisdom", "scale-ask"]) assert.equal(planKind(p), "offer", p);
});

// This week's mix (2026-11-09 afternoon, staff excluded), the numbers the mockups showed.
const week = [
  ["grow", "grow-USD-Monthly", 92], ["business", "business-USD-Monthly", 73], ["business", "business-USD-Yearly", 63],
  ["grow", "grow-USD-Yearly", 52], ["scale", "scale-USD-Monthly", 39], ["scale", "scale-USD-Yearly", 34],
  ["start", "start-USD-Monthly", 23], ["pro", "pro-USD-Monthly", 18], ["pro", "pro-USD-Yearly", 17],
  ["summit-full", "summit-full-USD-Monthly", 16], ["bf-grow-2025", "bf-grow-2025-USD-Yearly", 16], ["start", "start-USD-Yearly", 12],
  ["bf-scale", "bf-scale-USD-Yearly", 11], ["bf-scale-2025", "bf-scale-2025-USD-Yearly", 11], ["basic", "basic-USD-Monthly", 10],
  ["bf-grow", "bf-grow-USD-Yearly", 6], ["bf-grow-2024", "bf-grow-2024-USD-Yearly", 6], ["summit-plan", "summit-plan-USD-Monthly", 6],
  ["start-notrl", "start-notrl-USD-Monthly", 5], ["grow-99-3-months", "grow-99-3-months-USD-Monthly", 5], ["may-2023-pro", "may-2023-pro-USD-Monthly", 4],
  ["bf-start-2025", "bf-start-2025-USD-Yearly", 3], ["scale-bundle", "scale-bundle-USD-Monthly", 3], ["grow-tme-2024", "grow-tme-2024-USD-Monthly", 3],
  ["bf-scale-2024", "bf-scale-2024-USD-Yearly", 2], ["tme-grow", "tme-grow-USD-Monthly", 2], ["creator", "creator-USD-Monthly", 2],
  ["may-2023-business", "may-2023-business-USD-Yearly", 2], ["", "", 2], ["creator-plus", "creator-plus-USD-Monthly", 1],
  ["may-2023-pro", "may-2023-pro-USD-Yearly", 1], ["scale-vip", "scale-vip-USD-Monthly", 1], ["enterprise", "enterprise-USD-Yearly", 1],
  ["new-user-trial", "new-user-trial-USD-Daily", 1], ["grow-dca-2024", "grow-dca-2024-USD-Yearly", 1], ["grow-30-day", "grow-30-day-USD-Monthly", 1],
  ["pause", "pause-USD-Monthly", 1], ["Grow-FML", "Grow-FML-USD-Monthly", 1], ["bf-grow-bundle-2024", "bf-grow-bundle-2024-USD-Yearly", 1],
  ["may-2023-basic", "may-2023-basic-USD-Monthly", 1],
].map(([plan, price, users]) => ({ plan, price, users }));

test("plan slides: Black Friday inside its plan, offers on Special, monthly/yearly split, nobody counted twice", () => {
  const s = buildPlanSlides(week);
  const col = (slide, label) => s[slide].find((c) => c.label === label);
  assert.deepEqual(s.current.map((c) => c.label), ["Start", "Grow", "Scale"]);
  assert.deepEqual(s.legacy.map((c) => c.label), ["Business", "Pro", "Basic"]);
  assert.deepEqual(s.special.map((c) => c.label), ["TME Bundles", "Offers", "Everything else"]);
  const grow = col("current", "Grow");
  assert.deepEqual([grow.total, grow.monthly, grow.yearly], [173, 92, 81]);
  assert.deepEqual(grow.rows, [{ label: "Regular", n: 144 }, { label: "Black Friday", n: 29 }]);
  assert.deepEqual([col("current", "Start").total, col("current", "Scale").total], [43, 97]);
  const pro = col("legacy", "Pro");
  assert.deepEqual([pro.total, pro.monthly, pro.yearly], [40, 22, 18]);
  assert.deepEqual(pro.rows, [{ label: "Regular", n: 35 }, { label: "May 2023 pricing", n: 5 }]);
  assert.deepEqual(col("legacy", "Basic").rows.map((r) => r.label), ["Regular", "May 2023 pricing"]);
  const offers = col("special", "Offers");
  assert.deepEqual([offers.total, offers.monthly, offers.yearly], [14, 13, 1]);
  assert.deepEqual(offers.rows.slice(0, 2), [{ label: "99 / 3 months", n: 5, color: "#F45FC5" }, { label: "TME 2024", n: 3, color: "#F45FC5" }]);
  assert.equal(offers.rows.length, 7, "7 offers fit without an 'N more' row");
  assert.deepEqual(col("special", "TME Bundles").rows.map((r) => `${r.label} ${r.n}`), ["Summit (full) 16", "Summit (plan) 6", "Scale Bundle 3"]);
  const rest = col("special", "Everything else");
  assert.equal(rest.split, false);
  assert.equal(rest.total, 8);
  const all = [...s.current, ...s.legacy, ...s.special].reduce((a, c) => a + c.total, 0);
  assert.equal(all, week.reduce((a, r) => a + r.users, 0), "every active user lands on exactly one slide");
});

test("plan slides: a long list keeps 6 rows and rolls the rest into 'N more'", () => {
  const many = ["tme-grow", "grow-tme-2024", "grow-dca", "grow-dca-2024", "grow-pibi", "trends-grow", "scale-vip", "grow-30-day", "grow-fml"]
    .map((plan, i) => ({ plan, price: `${plan}-USD-Monthly`, users: 20 - i }));
  const offers = buildPlanSlides(many).special.find((c) => c.label === "Offers");
  assert.equal(offers.rows.length, 7);
  assert.deepEqual(offers.rows[6], { label: "3 more", n: 14 + 13 + 12 });
});

test("byPlan: planprices rows summed back into plans", () => {
  assert.deepEqual(byPlan([{ plan: "grow", price: "grow-USD-Monthly", users: 2 }, { plan: "grow", price: "grow-USD-Yearly", users: 3 }, { plan: "pro", price: "", users: 1 }]),
    [{ plan: "grow", users: 5 }, { plan: "pro", users: 1 }]);
});

test("communities: biggest teams first, with hub counts and names when known", () => {
  const hubs = new Map([["1", 1], ["2", 3]]);
  const c = topCommunities(["1", "2", "3", "4"], { 1: 500, 2: 9000, 3: 70 }, hubs, { 2: { name: "Acme", hubTitle: null } }, 2);
  assert.deepEqual(c, [
    { team: "2", members: 9000, hubs: 3, name: "Acme", hubTitle: null },
    { team: "1", members: 500, hubs: 1, name: null, hubTitle: null },
  ]);
});

const { teamLabels } = require("./teamHubs");

test("team labels: team name always, the hub title only for one-hub teams, errors kept per team", async () => {
  const calls = [];
  const get = async (p) => {
    calls.push(p);
    if (p === "/nova-api/teams/7") throw new Error("HTTP 500");
    if (p.startsWith("/nova-api/teams/")) return { resource: { title: "x", fields: [{ attribute: "name", value: `Team ${p.split("/").pop()}` }] } };
    return { resources: [{ title: "t", fields: [{ attribute: "title", value: "Main Hub" }] }] };
  };
  const l = await teamLabels([{ id: "5", hubs: 1 }, { id: "6", hubs: 4 }, { id: "7", hubs: 1 }, { id: "../x", hubs: 1 }], get);
  assert.deepEqual(l["5"], { name: "Team 5", hubTitle: "Main Hub" });
  assert.deepEqual(l["6"], { name: "Team 6", hubTitle: null });
  assert.equal(l["7"].error, "HTTP 500");
  assert.equal(l["../x"], undefined, "junk ids never reach Nova");
  assert.equal(calls.filter((p) => p.includes("/hubs?")).length, 1, "only the one-hub team's hubs are read");
});

test("breakdown: every bar in order, its plans biggest first, totals matching the bars", () => {
  const b = breakdown([
    { plan: "grow", users: 700 }, { plan: "bf-grow-2025", users: 37 }, { plan: "tme-grow", users: 9 },
    { plan: "summit-full", users: 30 }, { plan: "scale-bundle", users: 11 }, { plan: "pause", users: 7 },
  ]);
  assert.deepEqual(b.map((g) => g.label), ["TME Bundle", "Scale", "Grow", "Start", "Business", "Pro", "Basic"]);
  const grow = b.find((g) => g.label === "Grow");
  assert.equal(grow.total, 746);
  assert.deepEqual(grow.variants.map((v) => `${v.label} ${v.users}`), ["Regular 700", "Black Friday 2025 37", "TME Offer 9"]);
  assert.deepEqual(b[0].variants.map((v) => v.label), ["Summit (full)", "Scale Bundle"]);
  assert.equal(b.find((g) => g.label === "Start").variants.length, 0, "empty bars stay, with no plans");
});
