const test = require("node:test");
const assert = require("node:assert");
const { lookupAccount, format, gate } = require("./lookup");

const res = (rows) => ({ resources: rows.map(([id, fields]) => ({ id: { value: id }, fields: Object.entries(fields).map(([attribute, value]) => (value && value.id ? { attribute, value: value.label, belongsToId: value.id } : { attribute, value })) })) });

// A fake Nova that answers by path after a short delay and records how many reads overlapped.
function fakeNova(routes) {
  let inFlight = 0, peak = 0;
  const calls = [];
  const nova = async (path) => {
    calls.push(path);
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    for (const [re, body] of routes) if (re.test(path)) return typeof body === "function" ? body() : body;
    return res([]);
  };
  return { nova, calls, peak: () => peak };
}

const routes = [
  [/^\/nova-api\/users\?search/, res([[68110, { name: "Tyler", email: "t@x.com" }], [5, { name: "Other", email: "other@x.com" }]])],
  [/^\/nova-api\/audiences\?search/, res([[1, { name: "Tyler", email: "t@x.com" }], [2, { name: "Tyler", email: "T@X.com" }], [3, { name: "Lookalike", email: "t@x.co" }]])],
  [/viaResource=users&viaResourceId=68110/, res([[68160, { name: "Tyler Wasson" }]])],
  [/viaResource=teams&viaResourceId=68160/, res([[43438, { title: "Queering Connection Community" }]])],
  [/viaResource=audiences&viaResourceId=1&/, res([[32452, { title: "The Membership Experience™", team: { label: "TME Team", id: 3001 } }]])],
  [/viaResource=audiences&viaResourceId=2&/, res([])],
  [/^\/nova-api\/hubs\/43438$/, { resource: { fields: [{ attribute: "paymentgateway", value: "Freedom Within Reach, LLC" }, { attribute: "domain", value: null }, { attribute: "created_at", value: "2025-11-13 22:08:18" }, { attribute: "ComputedField", value: "54514 Seconds" }] } }],
  [/^\/nova-api\/prices\?viaResource=hubs&viaResourceId=43438/, res([[151174, { "product.name": "Free Access", ComputedField: "$0 every month", type: "recurring", is_active: true }], [151175, { "product.name": "Old Plan", ComputedField: "$29 every month", type: "recurring", is_active: false }]])],
];
const chargebee = { lookup: async () => ({ kind: "one", customer: { id: "Az1", name: "Tyler", url: "https://cb/Az1" }, subscription: { id: "S1", status: "active", plan: { name: "summit-full-USD-Monthly", amount: 297 }, addons: [], nextBillingAt: 1792083983, totalDues: 0, count: 2 }, billing: { totalSpend: 297, currency: "USD" } }) };

test("finds the right records only (exact email), and reads in parallel", async () => {
  const f = fakeNova(routes);
  const hubspot = { contactByEmail: async (e, props) => { assert.deepEqual(props, ["n50__mechanical___tme_mastermind"]); return { id: "77", properties: { n50__mechanical___tme_mastermind: "Purchase;Monthly" } }; } };
  const r = await lookupAccount("t@x.com", { nova: f.nova, chargebee, hubspot, concurrency: 6 });
  assert.deepEqual(r.owners.map((o) => o.user.id), [68110]);
  assert.deepEqual(r.memberships.map((m) => m.audience.id), [1, 2]);
  assert.equal(r.reads, 8); // + the owner hub's record and prices
  assert.ok(f.peak() >= 2, `expected concurrent reads, peak was ${f.peak()}`);
  const text = format(r);
  assert.match(text, /user 68110 Tyler/);
  assert.match(text, /team 68160 "Tyler Wasson" .* hubs: 43438 "Queering Connection Community" \(hash xejB9BxpnW\)/);
  assert.match(text, /team "TME Team" \(3001\) · audience 1/);
  assert.match(text, /hubs: 32452 "The Membership Experience™" \(hash KxVbm0OR1P\)/);
  assert.match(text, /audience 2 Tyler: no hubs/);
  assert.match(text, /hub 43438: gateway "Freedom Within Reach, LLC" · domain none · created 2025-11-13 · content 15\.1 h/);
  assert.match(text, /what THEIR members pay them \(this hub's prices, not their own plan\): Free Access \(\$0 every month, recurring\) · Old Plan \(\$29 every month, recurring, INACTIVE\)/);
  // The levels come first: Tyler is a client on Summit (a TME bundle) and a TME hub member.
  assert.match(text, /^WHO PAYS WHOM \(computed from everything below; read this first\):\n⭐ HIGH-TIER CUSTOMER: Summit Bundle \(TME\) plan in Chargebee; TME member \(The Membership Experience hub\); Mastermind purchase in HubSpot \(TME Mastermind: Purchase, Monthly\)/m);
  assert.match(text, /HUBSPOT: contact 77 · TME Mastermind tags: Purchase, Monthly/);
  assert.match(text, /• AS A CLIENT, what they pay membership\.io: Summit Bundle \(TME\), monthly \(\$297\)/);
  assert.match(text, /customer Az1 Tyler/);
  assert.match(text, /subscription S1: active · summit-full-USD-Monthly \(\$297\) · next billing 2026-10-15 · 2 subscriptions on file \(latest shown\)/);
});

test("a failed read is shown, not swallowed, and the rest still comes back", async () => {
  const f = fakeNova([[/^\/nova-api\/users\?search/, () => { throw new Error("Nova: Unauthenticated."); }], ...routes.slice(1)]);
  const r = await lookupAccount("t@x.com", { nova: f.nova, chargebee: { lookup: async () => ({ kind: "notfound" }) }, hubspot: null });
  const text = format(r);
  assert.match(text, /⚠️ Nova: Unauthenticated\./);
  assert.match(text, /no user account with this email/);
  assert.match(text, /team "TME Team"/);
  assert.match(text, /no Chargebee customer with this email/);
});

test("the gate never runs more than its limit at once", async () => {
  const g = gate(2);
  let inFlight = 0, peak = 0;
  await Promise.all(Array.from({ length: 7 }, () => g(async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 10)); inFlight--; })));
  assert.equal(peak, 2);
});
