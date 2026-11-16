const test = require("node:test");
const assert = require("node:assert");
const s = require("./stripeSpend");

// A fake pair of accounts. Cards: fpA (••4242 exp 4/27) is Ann's; fpS (••1111) is a VA's card used by
// five people; fpN is Ann's same physical card as North Results sees it (another fingerprint, same
// last 4 + expiry).
const card = (fp, last4, m = 4, y = 2027) => ({ card: { fingerprint: fp, last4, exp_month: m, exp_year: y, brand: "visa" } });
const ch = (id, cus, dollars, fp, last4, extra = {}) => ({ id, customer: cus, status: "succeeded", paid: true, currency: "usd", amount: dollars * 100, amount_refunded: 0, created: 1700000000, payment_method_details: card(fp, last4), billing_details: {}, ...extra });
function fakeAccounts() {
  const tme = {
    customers: [
      { id: "cus_A", email: "ann@x.com", name: "Ann Lee" },
      { id: "cus_B", email: "ann.billing@other.com", name: "A Lee" },
      { id: "cus_P", email: "pay@biz.com", name: "Lee Biz" },
      ...["v1", "v2", "v3", "v4"].map((v) => ({ id: `cus_${v}`, email: `${v}@clients.com`, name: v })),
    ],
    charges: [
      ch("ch1", "cus_A", 100, "fpA", "4242"),
      ch("ch2", "cus_A", 50, "fpA", "4242", { amount_refunded: 2000 }),
      ch("ch3", "cus_A", 10, "fpA", "4242", { billing_details: { email: "pay@biz.com" } }),
      ch("chF", "cus_A", 999, "fpA", "4242", { status: "failed", paid: false }),
      ch("ch4", "cus_B", 200, "fpA", "4242"),
      ch("ch5", "cus_P", 40, "fpP", "5555"),
      ch("ch6", "cus_A", 5, "fpS", "1111"),
      ...["v1", "v2", "v3", "v4"].map((v, i) => ch(`chv${i}`, `cus_${v}`, 1000, "fpS", "1111")),
    ],
  };
  tme.subs = [
    { customer: "cus_A", status: "active", start_date: 1700000000, plan: { interval: "year", amount: 176400, product: { name: "The Membership Experience Plus" } } },
    { customer: "cus_B", status: "canceled", start_date: 1600000000, ended_at: 1650000000, plan: { interval: "month", amount: 14700, product: { name: "Connect Mastermind" } } },
  ];
  const nr = {
    customers: [
      { id: "cus_H", email: "h@y.com", name: "Ann L." },
      { id: "cus_BN", email: "ann.billing@other.com", name: "Ann Lee" },
      { id: "cus_N2", email: "annie@else.com", name: "Ann Lee" },
      { id: "cus_N3", email: "different.ann@z.com", name: "Ann Lee" },
    ],
    charges: [
      ch("n1", "cus_H", 300, "fpH", "9999"),
      ch("n2", "cus_BN", 70, "fpB2", "3333"),
      ch("n3", "cus_N2", 25, "fpN", "4242"),
      ch("n4", "cus_N3", 70, "fpZ", "7777", { payment_method_details: card("fpZ", "7777", 1, 2030) }),
    ],
  };
  const data = { tme, nr };
  const api = async (acct, path) => {
    const d = data[acct.key];
    const url = new URL(`https://x/${path}`);
    const query = url.searchParams.get("query") || "";
    const val = (query.match(/'(.*)'$/) || [])[1];
    if (url.pathname === "/customers/search") return { data: d.customers.filter((c) => (query.startsWith("email:") ? c.email === val : c.name === val)) };
    if (url.pathname.startsWith("/customers/")) {
      const c = d.customers.find((x) => x.id === url.pathname.split("/")[2]);
      if (!c) throw Object.assign(new Error(`${acct.label} Stripe 404: No such customer`), { status: 404 });
      return c;
    }
    if (url.pathname === "/charges") return { data: d.charges.filter((x) => x.customer === url.searchParams.get("customer")), has_more: false };
    if (url.pathname === "/subscriptions") { assert.equal(acct.key, "tme", "subscriptions are read from TME Stripe only"); return { data: (d.subs || []).filter((x) => x.customer === url.searchParams.get("customer")) }; }
    if (url.pathname === "/charges/search") return { data: d.charges.filter((x) => x.payment_method_details.card.fingerprint === val).map((x) => ({ ...x, customer: d.customers.find((c) => c.id === x.customer) })) };
    throw new Error(`unexpected ${path}`);
  };
  return { api, accounts: [{ key: "tme", label: "TME", token: "t" }, { key: "nr", label: "North Results", token: "n" }] };
}

test("netPaid counts succeeded USD charges minus refunds; failed and other currencies are left out", () => {
  const r = s.netPaid([ch("a", "c", 100, "f", "1"), ch("b", "c", 50, "f", "1", { amount_refunded: 2000 }), ch("c", "c", 9, "f", "1", { status: "failed" }), ch("d", "c", 7, "f", "1", { currency: "eur" })]);
  assert.deepStrictEqual([r.paid, r.charges, r.otherCurrency], [130, 2, 1]);
});

test("links every way a client paid from another email, and keeps shared cards and name-only matches out", async () => {
  const { api, accounts } = fakeAccounts();
  const r = await s.stripeSpend({ emails: ["Ann@x.com"], stripeCustomerIds: ["cus_H"], names: ["Ann Lee"], api, accounts });
  const linked = Object.fromEntries(r.linked.map((x) => [`${x.account}:${x.email}`, x.reason]));
  assert.equal(linked["TME:ann.billing@other.com"], "same card ••4242");
  assert.equal(linked["TME:pay@biz.com"], "paid as pay@biz.com on their own charge");
  assert.equal(linked["North Results:h@y.com"], "their HubSpot contact's Stripe customer");
  assert.match(linked["North Results:ann.billing@other.com"], /^ann\.billing@other\.com, found by same card ••4242, TME$/);
  assert.equal(linked["North Results:annie@else.com"], "same name and same card ••4242 (exp 4/27)");
  // the VA's card: five emails, listed and not counted
  assert.deepStrictEqual(r.shared, [{ account: "TME", last4: "1111", emails: 5 }]);
  assert.ok(!r.linked.some((x) => /clients\.com/.test(x.email)));
  // same name, nothing else in common: possible only
  assert.deepStrictEqual(r.possible, [{ account: "North Results", email: "different.ann@z.com", name: "Ann Lee", paid: 70, reason: "same name only" }]);
  // TME: 100 + 30 + 10 + 5 (Ann) + 200 (same card) + 40 (paid-as) ; NR: 300 + 70 + 25
  assert.deepStrictEqual(r.accounts.map((a) => [a.label, a.paid]), [["TME", 385], ["North Results", 395]]);
  assert.equal(r.paid, 780);
  assert.deepStrictEqual(r.errors, []);
  assert.ok(r.cards.some((k) => k.last4 === "4242" && k.exp === "4/27"));
  // TME subscriptions, every status, from TME Stripe (the source of truth for active TME subscriptions)
  assert.deepStrictEqual(r.subscriptions.map((x) => [x.email, x.product, x.interval, x.status, x.amount]).sort(), [
    ["ann.billing@other.com", "Connect Mastermind", "month", "canceled", 147],
    ["ann@x.com", "The Membership Experience Plus", "year", "active", 1764],
  ]);
});

test("a failing account is reported, and the other account still counts", async () => {
  const { api, accounts } = fakeAccounts();
  const broken = async (acct, path) => { if (acct.key === "nr") throw new Error("North Results Stripe 401: Invalid API Key"); return api(acct, path); };
  const r = await s.stripeSpend({ emails: ["ann@x.com"], api: broken, accounts });
  assert.equal(r.accounts.find((a) => a.key === "tme").paid, 385);
  assert.equal(r.accounts.find((a) => a.key === "nr").paid, 0);
  assert.ok(r.errors.some((e) => /401/.test(e)));
});

test("no keys, no accounts: nothing counted, nothing called", async () => {
  assert.deepStrictEqual(s.accountsFrom({}), []);
  const r = await s.stripeSpend({ emails: ["ann@x.com"], accounts: [], api: async () => { throw new Error("called"); } });
  assert.deepStrictEqual([r.paid, r.linked.length, r.errors.length], [0, 0, 0]);
});

// Brandon, 2026-11-16: "combine the TME Net Spend from a Stripe profile (even if there are duplicates,
// include those)". Janice Anderson: two TME profiles on one email, $12.5k on the card instead of $21k.
function dupAccounts({ slowMs = 0, failCardSearch = false } = {}) {
  const tme = {
    customers: [{ id: "cus_J1", email: "jan@x.com", name: "Jan Doe" }, { id: "cus_J2", email: "Jan@X.com", name: "Jan Doe" }],
    charges: [ch("j1", "cus_J1", 4000, "fpJ", "0672"), ch("j2", "cus_J1", 95, "fpJ", "0672"), ch("j3", "cus_J2", 4000, "fpK", "1234")],
  };
  let inFlight = 0, maxInFlight = 0;
  const api = async (acct, path) => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
      if (acct.key !== "tme") return { data: [] };
      const url = new URL(`https://x/${path}`);
      const query = url.searchParams.get("query") || "";
      const val = (query.match(/'(.*)'$/) || [])[1];
      // Stripe's customer search ignores capitalisation (checked live 2026-11-16).
      if (url.pathname === "/customers/search") return { data: tme.customers.filter((c) => (query.startsWith("email:") ? c.email.toLowerCase() === val.toLowerCase() : c.name === val)) };
      if (url.pathname === "/charges") return { data: tme.charges.filter((x) => x.customer === url.searchParams.get("customer")), has_more: false };
      if (url.pathname === "/subscriptions") return { data: [] };
      if (url.pathname === "/charges/search") {
        if (failCardSearch) throw new Error(s.OUT_OF_TIME);
        return { data: tme.charges.filter((x) => x.payment_method_details.card.fingerprint === val).map((x) => ({ ...x, customer: tme.customers.find((c) => c.id === x.customer) })) };
      }
      throw new Error(`unexpected ${path}`);
    } finally { inFlight--; }
  };
  return { api, accounts: [{ key: "tme", label: "TME", token: "t" }, { key: "nr", label: "North Results", token: "n" }], max: () => maxInFlight };
}

test("duplicate Stripe profiles on one email (any capitalisation) are all counted", async () => {
  const { api, accounts } = dupAccounts();
  const r = await s.stripeSpend({ emails: ["jan@x.com"], api, accounts });
  assert.deepStrictEqual(r.accounts.map((a) => [a.label, a.customers, a.paid]), [["TME", 2, 8095], ["North Results", 0, 0]]);
  assert.equal(r.paid, 8095);
  assert.deepStrictEqual([r.errors, r.partial], [[], []]);
});

test("calls run in parallel, so a slow network doesn't run the lookup out of time", async () => {
  const { api, accounts, max } = dupAccounts({ slowMs: 40 });
  const t0 = Date.now();
  const r = await s.stripeSpend({ emails: ["jan@x.com"], names: ["Jan Doe"], api, accounts });
  assert.equal(r.paid, 8095);
  assert.ok(max() >= 4, `at most ${max()} calls in flight`);
  assert.ok(Date.now() - t0 < 40 * 14, "faster than one call at a time");
});

test("a step cut off by the time budget is listed in partial; their own profiles still count", async () => {
  const { api, accounts } = dupAccounts({ failCardSearch: true });
  const r = await s.stripeSpend({ emails: ["jan@x.com"], api, accounts });
  assert.equal(r.paid, 8095);
  assert.deepStrictEqual(r.partial, ["TME same-card search"]);
  assert.deepStrictEqual(r.errors, [s.OUT_OF_TIME]);
});

test("makeApi names the network error code instead of an empty message, and stops at the deadline", async () => {
  const acct = { label: "TME", token: "t" };
  let calls = 0;
  const netFail = s.makeApi({ fetchImpl: async () => { calls++; throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } }); } });
  await assert.rejects(netFail(acct, "charges"), /TME Stripe: ETIMEDOUT/);
  assert.equal(calls, 2, "one retry on a network error");
  const late = s.makeApi({ fetchImpl: async () => { throw new Error("should not be called"); }, deadline: Date.now() - 1 });
  await assert.rejects(late(acct, "charges"), { message: s.OUT_OF_TIME });
});

test("limiter keeps at most n calls in flight", async () => {
  const lim = s.limiter(2);
  let now = 0, max = 0;
  await Promise.all(Array.from({ length: 6 }, () => lim(async () => { now++; max = Math.max(max, now); await new Promise((r) => setTimeout(r, 5)); now--; })));
  assert.equal(max, 2);
});
