const test = require("node:test");
const assert = require("node:assert");
const { summarizeNew, summarizeUpgrades, pathOf, isStaff, fetchDeadline } = require("./bfSales");

test("staff emails, including + variants, are recognised", () => {
  assert.ok(isStaff("briton@searchie.io"));
  assert.ok(isStaff("Name+bf1@Membership.io"));
  assert.ok(isStaff("x@northresults.com"));
  assert.ok(!isStaff("customer@gmail.com"));
  assert.ok(!isStaff(""));
});

test("new customers: counts and cash per plan, staff tests and cancelled subscriptions left out", () => {
  const s = summarizeNew([
    { plan: "start", status: "active", staff: false, cents: 12200 },
    { plan: "grow", status: "active", staff: false, cents: 29700 },
    { plan: "grow", status: "non_renewing", staff: false, cents: 29700 },
    { plan: "scale", status: "cancelled", staff: false, cents: 54700 },
    { plan: "start", status: "active", staff: true, cents: 12200 },
    { plan: null, status: "active", staff: false, cents: 100 },
  ]);
  assert.deepStrictEqual(s.plans, { start: { n: 1, cash: 122 }, grow: { n: 2, cash: 594 }, scale: { n: 0, cash: 0 } });
  assert.strictEqual(s.total, 3);
  assert.strictEqual(s.cash, 716);
  assert.strictEqual(s.staffTests, 1);
});

test("upgrade paths come from the deal name, by the plan the customer ends on", () => {
  assert.strictEqual(pathOf("Acme - Grow Scale"), "scale");
  assert.strictEqual(pathOf("Acme - Scale Annual"), "scale");
  assert.strictEqual(pathOf("Acme - Start to Scale"), "scale");
  assert.strictEqual(pathOf("Acme - Grow Annual"), "grow");
  assert.strictEqual(pathOf("Acme - Scale Publish Together"), "pt");
  assert.strictEqual(pathOf("Acme"), "other");
});

test("upgrades: Won only, staff left out, amount or the path price, free Publish Together capped at 10", () => {
  const deals = [
    { name: "A Grow Annual", won: true, amount: "714", staff: false },
    { name: "B Grow Scale", won: true, amount: "", staff: false },
    { name: "C Scale Publish", won: true, amount: "1000", staff: false },
    { name: "D Grow Scale", won: false, amount: "", staff: false },
    { name: "E Grow Scale", won: true, amount: "1314", staff: true },
  ];
  const u = summarizeUpgrades(deals);
  assert.strictEqual(u.total, 3);
  assert.deepStrictEqual(u.paths.grow, { n: 1, cash: 714 });
  assert.deepStrictEqual(u.paths.scale, { n: 1, cash: 1314 });
  assert.deepStrictEqual(u.paths.pt, { n: 1, cash: 1000 });
  assert.strictEqual(u.cash, 3028);
  assert.strictEqual(u.estimated, 1);
  assert.strictEqual(u.open, 1);
  assert.strictEqual(u.freePtClaimed, 1);
  const many = Array.from({ length: 14 }, (_, i) => ({ name: `S${i} Scale Annual`, won: true, amount: "1314", staff: false }));
  assert.strictEqual(summarizeUpgrades(many).freePtClaimed, 10);
});

test("sale toast feed: counted purchases and Won upgrades, newest first, no staff, no raw ids", () => {
  const n = summarizeNew([
    { plan: "scale", status: "active", staff: false, cents: 54700, ref: "aaa", firstAt: "2026-11-16T16:30:00.000Z", firstCents: 54700 },
    { plan: "grow", status: "active", staff: false, cents: 29700, ref: "bbb", firstAt: "2026-11-16T17:00:00.000Z", firstCents: 29700 },
    { plan: "start", status: "active", staff: true, cents: 12200, ref: "ccc", firstAt: "2026-11-16T18:00:00.000Z", firstCents: 12200 },
    { plan: "start", status: "cancelled", staff: false, cents: 12200, ref: "ddd", firstAt: "2026-11-16T18:00:00.000Z", firstCents: 12200 },
    { plan: "start", status: "future", staff: false, cents: 0, ref: "eee", firstAt: null, firstCents: 0 },
  ]);
  assert.deepStrictEqual(n.recent, [
    { id: "bbb", kind: "new", plan: "Grow", amount: 297, at: "2026-11-16T17:00:00.000Z" },
    { id: "aaa", kind: "new", plan: "Scale", amount: 547, at: "2026-11-16T16:30:00.000Z" },
  ]);
  const u = summarizeUpgrades([
    { name: "A Grow Annual", won: true, amount: "714", staff: false, ref: "u1", wonAt: "2026-11-16T15:00:00.000Z" },
    { name: "B Scale Publish", won: true, amount: "", staff: false, ref: "u2", wonAt: "2026-11-16T19:00:00.000Z" },
    { name: "C Grow Scale", won: false, amount: "1314", staff: false, ref: "u3", wonAt: null },
    { name: "D Grow Scale", won: true, amount: "1314", staff: true, ref: "u4", wonAt: "2026-11-16T20:00:00.000Z" },
    { name: "E Mystery", won: true, amount: "500", staff: false, ref: "u5", wonAt: "2026-11-16T21:00:00.000Z" },
  ]);
  assert.deepStrictEqual(u.recent, [
    { id: "u2", kind: "upgrade", plan: "Publish Together", amount: 1000, at: "2026-11-16T19:00:00.000Z", estimated: true },
    { id: "u1", kind: "upgrade", plan: "Grow", amount: 714, at: "2026-11-16T15:00:00.000Z" },
  ]);
  for (const e of [...n.recent, ...u.recent]) assert.deepStrictEqual(Object.keys(e).filter((k) => /mail|name/i.test(k)), []);
});

test("the countdown deadline comes from the sales page's Black Friday script", async () => {
  const files = {
    "https://membership.io/black-friday": '<link rel="modulepreload" href="/_nuxt/Main1.js"><link rel="modulepreload" href="/_nuxt/Bf2.js">',
    "https://membership.io/_nuxt/Main1.js": 'summitOfferEndDate:new Date("2026-04-15T22:00:00.000Z"),isDone:new Date>new Date("2025-11-29T08:01:00Z"),blackFriday:1',
    "https://membership.io/_nuxt/Bf2.js": 'const r=new Date("2026-11-28T04:59:00Z"),f=new Date("2026-11-16T14:00:00Z");function T(){const{blackFridayPreview:u}=1}',
  };
  const fetchImpl = async (url, opts) => {
    assert.match(opts.headers["user-agent"], /Mozilla/);
    return { ok: url in files, status: url in files ? 200 : 404, text: async () => files[url] };
  };
  assert.strictEqual(await fetchDeadline({ fetchImpl }), "2026-11-28T04:59:00.000Z");
  const none = { ...files, "https://membership.io/_nuxt/Bf2.js": "nothing here" };
  assert.strictEqual(await fetchDeadline({ fetchImpl: async (u) => ({ ok: true, status: 200, text: async () => none[u] }) }), null);
});
