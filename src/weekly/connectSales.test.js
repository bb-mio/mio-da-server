const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { connectSales, summarize, etMidnight, PIPELINE } = require("./connectSales");

test("Eastern midnight, daylight saving days included", () => {
  assert.equal(new Date(etMidnight(2026, 10, 1)).toISOString(), "2026-10-01T04:00:00.000Z", "EDT");
  assert.equal(new Date(etMidnight(2026, 11, 1)).toISOString(), "2026-11-01T04:00:00.000Z", "the day DST ends: midnight is still EDT");
  assert.equal(new Date(etMidnight(2026, 11, 10)).toISOString(), "2026-11-10T05:00:00.000Z", "EST");
});

// The Connect - Sales stages as HubSpot returns them (metadata values are strings).
const stages = [
  ["1", "Initial Lead", "false", "0.2"], ["2", "Contacted - Qualified", "false", "0.2"], ["3", "Call Booked", "false", "0.3"],
  ["4", "Payment Link Sent", "false", "0.2"], ["5", "Deposit Paid", "false", "0.2"], ["6", "Long Term Deals", "false", "0.7"],
  ["7", "Closed - Won", "true", "1.0"], ["8", "Closed - Lost", "true", "0.0"],
].map(([id, label, isClosed, probability], i) => ({ id, label, displayOrder: i, metadata: { isClosed, probability } }));

const now = Date.parse("2026-11-10T20:00:00Z"); // Tuesday Nov 10, 3 pm Eastern
const deal = (stage, amount, closedate, createdate = "2026-06-01T12:00:00Z") => ({ dealstage: stage, amount: String(amount), closedate, createdate });
const deals = [
  deal("7", 20000, "2026-11-08T15:00:00Z"), // won, last 7 days + November + Q4
  deal("7", 15000, "2026-11-01T04:30:00Z"), // won Nov 1 00:30 ET: November + Q4, not the last 7 days
  deal("7", 10000, "2026-10-31T23:00:00Z"), // won Oct 31 (7 pm ET): Q4 only
  deal("7", 5000, "2026-09-30T12:00:00Z"), // won last quarter: none of them
  deal("8", 9000, "2026-11-09T12:00:00Z"), // lost: never counted as won
  deal("2", 15000, null, "2026-11-03T12:00:00Z"), // created in November
  deal("2", 15000, null, "2026-10-31T12:00:00Z"),
  deal("6", "", null, "2026-11-10T19:00:00Z"), // no amount: counts as a deal worth $0
];

test("Connect totals: won by last 7 days / month / quarter, created this month, value by stage in pipeline order", () => {
  const s = summarize({ stages, deals }, now);
  assert.deepEqual(s.wonWeek, { deals: 1, amount: 20000 });
  assert.deepEqual(s.wonMonth, { deals: 2, amount: 35000 });
  assert.deepEqual(s.wonQuarter, { deals: 3, amount: 45000 });
  assert.equal(s.createdMonth, 2);
  assert.equal(s.monthLabel, "November");
  assert.equal(s.quarterLabel, "Q4");
  assert.equal(s.openAmount, 30000);
  assert.deepEqual(s.stages.map((x) => x.short), ["Initial Lead", "Qualified", "Call Booked", "Link Sent", "Deposit Paid", "Long Term", "Won", "Lost"]);
  assert.deepEqual(s.stages.map((x) => x.kind), ["open", "open", "open", "open", "open", "open", "won", "lost"]);
  assert.deepEqual(s.stages[1], { id: "2", label: "Contacted - Qualified", short: "Qualified", kind: "open", deals: 2, amount: 30000 });
  assert.deepEqual(s.stages[5], { id: "6", label: "Long Term Deals", short: "Long Term", kind: "open", deals: 1, amount: 0 });
  assert.deepEqual(s.stages[7], { id: "8", label: "Closed - Lost", short: "Lost", kind: "lost", deals: 1, amount: 9000 });
});

test("connectSales: reads only the Connect pipeline, caches a good read, falls back to it on an error", async () => {
  const cache = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "connect-")), "cache.json");
  const calls = [];
  const ok = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    if (url.includes("/pipelines/deals/")) return { ok: true, json: async () => ({ stages }) };
    return { ok: true, json: async () => ({ results: deals.map((properties) => ({ properties: { ...properties, dealname: "never copied" } })) }) };
  };
  const good = await connectSales({ token: "t", cache, fetchImpl: ok, now });
  assert.equal(good.error, undefined);
  assert.deepEqual(good.data.wonQuarter, { deals: 3, amount: 45000 });
  assert.ok(calls[0].url.endsWith(`/crm/v3/pipelines/deals/${PIPELINE}`) && calls[0].method === "GET");
  assert.ok(calls[1].url.endsWith("/crm/v3/objects/deals/search") && JSON.parse(calls[1].body).filterGroups[0].filters[0].value === PIPELINE);
  assert.ok(!JSON.stringify(good.data).includes("never copied"), "no deal names in the totals");

  const down = await connectSales({ token: "t", cache, fetchImpl: async () => ({ ok: false, status: 502 }), now });
  assert.match(down.error, /HubSpot 502/);
  assert.deepEqual(down.data, good.data, "the last good totals are shown");
  assert.deepEqual(await connectSales({ token: "", cache: cache + ".none" }), { data: null, error: "no HUBSPOT_TOKEN" });
});
