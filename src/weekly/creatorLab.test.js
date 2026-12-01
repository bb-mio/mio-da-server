const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { CL_PRICE, HUB_ID, STRIPE_ACCOUNT, STRIPE_VERSION, SESSIONS_FROM, OVERLAP_S, hashEmail, stripeClient, hubClient, baseName, isLab, isWorkshop,
  stripeNumbers, calendarLinks, calDate, topicOf, calendarEvents, creatorLab, lastGoodCreatorLab } = require("./creatorLab");

const NOW = Date.parse("2026-11-23T20:00:00Z");
const M = 60e3, H = 3600e3, D = 864e5;
const ts = (s) => Date.parse(s) / 1000;
const PROD = "prod_CL";

// ---- Stripe fixtures ----
const PRICES = [
  { id: CL_PRICE, product: PROD, type: "recurring", unit_amount: 2700, recurring: { interval: "month", interval_count: 1 } },
  { id: "price_year", product: PROD, type: "recurring", unit_amount: 29700, recurring: { interval: "year", interval_count: 1 } },
  { id: "price_ot1", product: PROD, type: "one_time", unit_amount: 29700, recurring: null },
  { id: "price_ot2", product: PROD, type: "one_time", unit_amount: 39700, recurring: null },
];
const OTHER = { id: "price_other", product: "prod_OTHER", unit_amount: 5000, recurring: { interval: "month", interval_count: 1 } };
const person = (email, name) => ({ id: `cus_${email ? email[0] : "x"}`, email, name });
const sub = (id, status, created, ended, items, email, name = "Somebody Else") => ({
  id, status, created: ts(created), ended_at: ended ? ts(ended) : null, customer: person(email, name),
  items: { data: items.map(([price, quantity]) => ({ price, quantity })) } });
const [MON, YEAR] = PRICES;
const SUBS = {
  s1: sub("s1", "active", "2026-11-05T10:00:00Z", null, [[MON, 1]], "alice@example.com", "Alice Adams"),
  s2: sub("s2", "active", "2026-09-10T10:00:00Z", null, [[MON, 1], [OTHER, 1]], "Bob@Example.com", "Bob Brown"),
  s3: sub("s3", "canceled", "2026-08-01T10:00:00Z", "2026-11-10T10:00:00Z", [[MON, 1]], "carol@example.com"),
  s4: sub("s4", "canceled", "2026-09-01T10:00:00Z", "2026-10-15T10:00:00Z", [[MON, 1]], "hank@example.com"),
  s5: sub("s5", "incomplete_expired", "2026-11-02T10:00:00Z", "2026-11-03T10:00:00Z", [[MON, 1]], "ivy@example.com"),
  s6: sub("s6", "past_due", "2026-10-03T10:00:00Z", null, [[MON, 2]], "jay@example.com"),
  s7: sub("s7", "active", "2026-11-15T10:00:00Z", null, [[MON, 1]], "kim@example.com"),
  y1: sub("y1", "active", "2026-10-20T10:00:00Z", null, [[YEAR, 1]], "dave@example.com", "Dave Davis"),
  y2: sub("y2", "trialing", "2026-07-01T10:00:00Z", null, [[YEAR, 2]], "lou@example.com"),
};
// s2 is in both lists (it must count once).
const SUBS_BY_PRICE = { [CL_PRICE]: ["s1", "s2", "s3", "s4", "s5", "s6", "s7"].map((k) => SUBS[k]), price_year: ["y1", "y2", "s2"].map((k) => SUBS[k]) };

const li = (description, product, price = `price_${product}`) => ({ description, price: { id: price, product, type: "one_time" } });
const sess = (id, at, cents, items, email, { mode = "payment", name = "Erin Example" } = {}) => ({
  id, object: "checkout.session", created: ts(at), amount_total: cents, mode, status: "complete",
  customer_email: null, customer_details: { email: email || null, name }, line_items: { object: "list", data: items, has_more: false } });
const CAROUSEL = li("Carousel Lab", "prod_car"), LMII = li("Lead Magnet Lab II", "prod_lm"), BF = li("Black Friday Offer Lab", "prod_bf");
const STU = li("Stu McLaren's 80 Proven AI Prompts", "prod_stu"), CL1 = li("AI Creator Lab", PROD, "price_ot1");
const SESSIONS = [
  sess("cs_old", "2026-03-15T10:00:00Z", 1000, [li("Old Lab", "prod_old")], "zed@example.com"),
  sess("cs_n1", "2026-06-01T10:00:00Z", 2700, [li("Niche Lab", "prod_n")], "nia@example.com"),
  sess("cs_cl1", "2026-06-05T10:00:00Z", 29700, [CL1], "fay@example.com"),
  sess("cs_cl2", "2026-07-05T10:00:00Z", 29700, [CL1], "FAY@example.com "),
  sess("cs_cl3", "2026-08-05T10:00:00Z", 29700, [CL1], "alice@example.com"),
  sess("cs_cl4", "2026-08-06T10:00:00Z", 39700, [li("AI Creator Lab", PROD, "price_ot2")], "gus@example.com"),
  sess("cs_cl5", "2026-08-07T10:00:00Z", 29700, [CL1], null),
  sess("cs_car1", "2026-09-20T15:00:00Z", 4700, [CAROUSEL], "dave@example.com", { name: "Dave Davis" }),
  sess("cs_car2", "2026-09-21T15:00:00Z", 4700, [CAROUSEL], "eve@example.com", { name: "Eve Evans" }),
  sess("cs_car3", "2026-09-22T15:00:00Z", 4700, [CAROUSEL], "eve@example.com", { name: "Eve Evans" }),
  sess("cs_lm1", "2026-10-10T15:00:00Z", 6400, [LMII, STU], "max@example.com"),
  sess("cs_lm2", "2026-10-11T15:00:00Z", 4700, [LMII], "alice@example.com", { name: "Alice Adams" }),
  sess("cs_lm3", "2026-10-12T15:00:00Z", 4700, [LMII], null),
  sess("cs_sub1", "2026-11-05T09:59:00Z", 2700, [li("AI Creator Lab", PROD, CL_PRICE)], "alice@example.com", { mode: "subscription" }),
  sess("cs_bf1", "2026-11-20T15:00:00Z", 9700, [BF], "fay@example.com"),
  sess("cs_bf2", "2026-11-21T15:00:00Z", 9700, [BF], "bob@example.com", { name: "Bob Brown" }),
  sess("cs_pp", "2026-11-22T15:00:00Z", 2700, [li("The Perfect People Content Plan", "prod_pp")], "pat@example.com"),
];
function fakeStripe({ subsByPrice = SUBS_BY_PRICE, sessions = SESSIONS, pageSize = 100, failOn = null } = {}) {
  const calls = [];
  const page = (list, q) => {
    const i = q.starting_after ? list.findIndex((x) => x.id === q.starting_after) + 1 : 0;
    return { object: "list", data: list.slice(i, i + pageSize), has_more: i + pageSize < list.length };
  };
  const get = async (p, params = []) => {
    const q = Object.fromEntries(params);
    calls.push({ p, q });
    if (failOn && failOn(p, q, calls)) throw new Error(`stripe 503 on ${p}`);
    if (p === `prices/${CL_PRICE}`) return PRICES[0];
    if (p === "prices") { assert.strictEqual(q.product, PROD); return page(PRICES, q); }
    if (p === "subscriptions") {
      assert.deepStrictEqual([q.status, q["expand[]"]], ["all", "data.customer"]);
      return page(subsByPrice[q.price] || [], q);
    }
    if (p === "checkout/sessions") {
      assert.deepStrictEqual([q.status, q["expand[]"]], ["complete", "data.line_items"]);
      const list = sessions.filter((s) => (q["created[gte]"] === undefined || s.created >= Number(q["created[gte]"]))
        && (q["created[gt]"] === undefined || s.created > Number(q["created[gt]"]))).sort((a, b) => b.created - a.created);
      return page(list, q);
    }
    throw new Error(`unexpected GET ${p}`);
  };
  return { get, calls };
}

// ---- hub fixtures ----
const cal = (dates, text, details, extra = "") =>
  `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(text)}&dates=${dates.replace("/", "%2F")}&details=${encodeURIComponent(details)}${extra}`;
const TBA = "Live Creator Lab workshop, 3pm ET. Topic to be announced. Join from https://hub.member.dev/creator-lab";
const TREE = { data: { id: "pg1", children: [
  { type: "button", props: { action: { type: "url", value: cal("20261210T200000Z/20261210T220000Z", "Creator Lab Workshop", TBA) } } },
  { type: "button", props: { action: { type: "url", value: cal("20261210T200000Z/20261210T220000Z", "Creator Lab Workshop", TBA) } } },
  { type: "button", props: { action: { type: "url", value: cal("20270113T200000Z/20270113T220000Z", "Creator Lab Workshop", "Live workshop. Topic: Carousel hooks that sell. Join from https://x.test") } } },
  { type: "text", props: { html: `<p><a href="${cal("20270210T200000Z/20270210T220000Z", "Creator Lab Workshop", TBA).replace(/&/g, "&amp;")}">Add</a></p>` } },
  { type: "text", props: { html: `see ${cal("20270310T200000Z/20270310T220000Z", "Lab Night", "Topic: To Be Announced").replace(/&/g, "\\u0026")} soon` } },
  { type: "button", props: { action: { type: "url", value: cal("20270414T190000Z/20270414T210000Z", "Creator Lab Workshop", TBA) } } },
  { type: "button", props: { action: { type: "url", value: cal("20261101T190000Z/20261101T210000Z", "Creator Lab Workshop", TBA) } } },
  { type: "button", props: { action: { type: "url", value: "https://example.com/not-a-calendar" } } },
] } };
function fakeHub({ tree = TREE, fail = false } = {}) {
  const calls = [];
  const get = async (p) => {
    calls.push(p);
    if (fail) throw new Error("member.dev 502 on /hubs/:id");
    if (p === `/hubs/${HUB_ID}`) return { data: { id: HUB_ID, attributes: { name: "Creator Lab", homepage: { page_id: "pg1" } } } };
    if (p === `/hubs/${HUB_ID}/pages/pg1/tree?audience=author&resolve=true`) return tree;
    throw new Error(`unexpected GET ${p}`);
  };
  return { get, calls };
}
const tmpCache = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cl-")), "cache.json");
const noPeople = (obj) => {
  const s = JSON.stringify(obj);
  assert.ok(!s.includes("@"), "no emails");
  assert.ok(!/\b(Alice|Adams|Bob|Brown|Dave|Davis|Eve|Evans|Erin)\b|cus_/.test(s), "no names or customer ids");
};

const EXPECTED = {
  checkedAt: "2026-11-23T20:00:00.000Z",
  mrr: 209, arr: 2511,
  subscribers: { total: 6, annual: 2, monthly: 4 },
  oneTime: 3,
  netNew: { month: "November", value: 27, prevMonth: "October", prev: 52 },
  churn: { pct: 20, prevPct: 25 },
  labs: [
    { name: "Black Friday Offer Lab", firstSale: "2026-11-20T15:00:00.000Z", lastSale: "2026-11-21T15:00:00.000Z", revenue: 194, buyers: 2, joinedPct: 0 },
    { name: "Lead Magnet Lab II", firstSale: "2026-10-10T15:00:00.000Z", lastSale: "2026-10-12T15:00:00.000Z", revenue: 158, buyers: 3, joinedPct: 33 },
    { name: "Carousel Lab", firstSale: "2026-09-20T15:00:00.000Z", lastSale: "2026-09-22T15:00:00.000Z", revenue: 141, buyers: 3, joinedPct: 50 },
  ],
  // every workshop by revenue: the three labs, then the older Niche Lab (too old for the latest three)
  workshops: [
    { name: "Black Friday Offer Lab", firstSale: "2026-11-20T15:00:00.000Z", lastSale: "2026-11-21T15:00:00.000Z", revenue: 194, buyers: 2, joinedPct: 0 },
    { name: "Lead Magnet Lab II", firstSale: "2026-10-10T15:00:00.000Z", lastSale: "2026-10-12T15:00:00.000Z", revenue: 158, buyers: 3, joinedPct: 33 },
    { name: "Carousel Lab", firstSale: "2026-09-20T15:00:00.000Z", lastSale: "2026-09-22T15:00:00.000Z", revenue: 141, buyers: 3, joinedPct: 50 },
    { name: "Niche Lab", firstSale: "2026-06-01T10:00:00.000Z", lastSale: "2026-06-01T10:00:00.000Z", revenue: 27, buyers: 1, joinedPct: 0 },
  ],
  next: [
    { start: "2026-12-10T20:00:00.000Z", end: "2026-12-10T22:00:00.000Z", title: "Creator Lab Workshop", topic: null },
    { start: "2027-01-13T20:00:00.000Z", end: "2027-01-13T22:00:00.000Z", title: "Creator Lab Workshop", topic: "Carousel hooks that sell" },
    { start: "2027-02-10T20:00:00.000Z", end: "2027-02-10T22:00:00.000Z", title: "Creator Lab Workshop", topic: null },
    { start: "2027-03-10T20:00:00.000Z", end: "2027-03-10T22:00:00.000Z", title: "Lab Night", topic: "To Be Announced" },
  ],
};

// ---- helpers ----
test("calendar dates: UTC, the link's ctz, all day; junk is null", () => {
  assert.strictEqual(calDate("20261210T200000Z"), "2026-12-10T20:00:00.000Z");
  assert.strictEqual(calDate("20261210T150000", "America/New_York"), "2026-12-10T20:00:00.000Z", "EST");
  assert.strictEqual(calDate("20270512T150000", "America/New_York"), "2027-05-12T19:00:00.000Z", "EDT");
  assert.strictEqual(calDate("20261210T150000"), "2026-12-10T15:00:00.000Z", "no zone: UTC");
  assert.strictEqual(calDate("20261210"), "2026-12-10T00:00:00.000Z");
  assert.strictEqual(calDate("2026-12-10"), null);
  assert.strictEqual(calDate(undefined), null);
});

test("topic: the text after Topic: to the end of its sentence or line, else null", () => {
  assert.strictEqual(topicOf("Live workshop. Topic: Carousel hooks that sell. Join from https://x"), "Carousel hooks that sell");
  assert.strictEqual(topicOf("Topic: To Be Announced"), "To Be Announced");
  assert.strictEqual(topicOf("Topic: AI v2.0 prompts\nJoin from the hub"), "AI v2.0 prompts");
  assert.strictEqual(topicOf("<p>Topic - Hooks</p>"), "Hooks");
  assert.strictEqual(topicOf(TBA), null, "the hub's text today has no 'Topic:'");
  assert.strictEqual(topicOf("Topic-based learning"), null);
  assert.strictEqual(topicOf(null), null);
});

test("calendar links: every one in the page, &amp; and \\u0026 undone; events one per date and title, soonest first", () => {
  assert.strictEqual(calendarLinks(TREE).length, 6);
  assert.ok(calendarLinks(TREE).every((l) => !/&amp;|\\u0026/.test(l)));
  const ev = calendarEvents(TREE);
  assert.deepStrictEqual(ev.map((e) => e.start.slice(0, 10)), ["2026-11-01", "2026-12-10", "2027-01-13", "2027-02-10", "2027-03-10", "2027-04-14"]);
  assert.deepStrictEqual(calendarEvents({ a: "no links" }), []);
});

test("lab names: the bundle suffix goes; a lab has the word Lab and isn't the Creator Lab itself", () => {
  assert.strictEqual(baseName({ line_items: { data: [{ description: "Lead Magnet Lab II" }, { description: "Stu McLaren's 80 Proven AI Prompts" }] } }), "Lead Magnet Lab II");
  assert.strictEqual(baseName({ line_items: { data: [{ description: "Black Friday Offer Lab + Bonus" }] } }), "Black Friday Offer Lab");
  assert.strictEqual(baseName({}), "");
  assert.deepStrictEqual(["Carousel Lab", "Lead Magnet Lab II", "AI Creator Lab", "The Perfect People Content Plan", "Laboratory", ""].map(isLab),
    [true, true, false, false, false, false]);
});

test("email hashes: sha256 of the trimmed lower-cased email, null without one", () => {
  assert.strictEqual(hashEmail(" Bob@Example.com"), hashEmail("bob@example.com"));
  assert.match(hashEmail("bob@example.com"), /^[0-9a-f]{64}$/);
  assert.strictEqual(hashEmail(""), null);
});

test("numbers with no subscribers: zeros and null churn", () => {
  const n = stripeNumbers({ product: PROD, subs: [], sessions: [], now: NOW });
  assert.deepStrictEqual(n, { mrr: 0, arr: 0, subscribers: { total: 0, annual: 0, monthly: 0 }, oneTime: 0,
    netNew: { month: "November", value: 0, prevMonth: "October", prev: 0 }, churn: { pct: null, prevPct: null }, labs: [], workshops: [] });
  assert.deepStrictEqual(stripeNumbers({ product: PROD, subs: [], sessions: [], now: Date.parse("2027-01-05T00:00:00Z") }).netNew,
    { month: "January", value: 0, prevMonth: "December", prev: 0 });
});

// ---- clients ----
test("the Stripe client: GET only, the account and API version on every request; errors carry no key", async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => { seen.push({ url: String(url), opts }); return { ok: !/fail/.test(url), status: 401, json: async () => ({ data: [], error: { code: "api_key_invalid", message: "Invalid API Key provided: sk_org_***" } }) }; };
  const get = stripeClient({ key: "sk_org_live_test", fetchImpl });
  await get("prices", [["product", PROD], ["limit", "100"]]);
  assert.strictEqual(seen[0].url, `https://api.stripe.com/v1/prices?product=${PROD}&limit=100`);
  assert.strictEqual(seen[0].opts.method, "GET");
  assert.deepStrictEqual(seen[0].opts.headers, { authorization: "Bearer sk_org_live_test", "stripe-context": STRIPE_ACCOUNT, "stripe-version": STRIPE_VERSION });
  assert.strictEqual(STRIPE_ACCOUNT, "acct_1F7REYBNy8nQkqEa");
  assert.strictEqual(STRIPE_VERSION, "2025-09-30.clover");
  await assert.rejects(get("fail"), (e) => /stripe 401 on fail \(api_key_invalid\)/.test(e.message) && !e.message.includes("sk_"));
  await assert.rejects(stripeClient({ key: "", fetchImpl })("prices"), /no CREATOR_LAB_STRIPE_KEY/);
});

test("the member.dev client: GET with the team key under /teams/<team>; errors hide ids", async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => { seen.push({ url, opts }); return { ok: !/tree/.test(url), status: 500, json: async () => ({ ok: 1 }) }; };
  const get = hubClient({ key: "k1", team: "t1", base: "https://api.example.test/api/v1/", fetchImpl });
  assert.deepStrictEqual(await get(`/hubs/${HUB_ID}`), { ok: 1 });
  assert.strictEqual(seen[0].url, `https://api.example.test/api/v1/teams/t1/hubs/${HUB_ID}`);
  assert.strictEqual(seen[0].opts.method, "GET");
  assert.deepStrictEqual(seen[0].opts.headers, { authorization: "Bearer k1", accept: "application/json" });
  await assert.rejects(get(`/hubs/${HUB_ID}/pages/019f18d9-0000-7be0-a7fe-364159d0ecbb/tree?audience=author`), (e) => e.message === "member.dev 500 on /hubs/:id/pages/:id/tree");
  await assert.rejects(hubClient({ key: "k1", team: "", base: "x", fetchImpl })("/hubs"), /no CREATOR_LAB_API_KEY/);
});

// ---- the reader, its cache and its cadence ----
test("first run: the whole contract, GETs only, nobody's name or email in the data or the cache", async () => {
  const s = fakeStripe(), h = fakeHub(), cache = tmpCache();
  const r = await creatorLab({ stripe: s.get, hub: h.get, cache, now: NOW });
  assert.strictEqual(r.error, undefined);
  assert.deepStrictEqual(r.data, EXPECTED);
  assert.deepStrictEqual(Object.keys(r.data), ["checkedAt", "mrr", "arr", "subscribers", "oneTime", "netNew", "churn", "labs", "workshops", "next"]);
  assert.deepStrictEqual(s.calls.map((c) => c.p), [`prices/${CL_PRICE}`, "prices", "subscriptions", "subscriptions", "checkout/sessions"]);
  assert.deepStrictEqual(s.calls.filter((c) => c.p === "subscriptions").map((c) => c.q.price), [CL_PRICE, "price_year"], "the recurring prices only");
  assert.strictEqual(s.calls[4].q["created[gte]"], String(SESSIONS_FROM));
  assert.deepStrictEqual(h.calls, [`/hubs/${HUB_ID}`, `/hubs/${HUB_ID}/pages/pg1/tree?audience=author&resolve=true`]);
  noPeople(r.data);
  const c = JSON.parse(fs.readFileSync(cache, "utf8"));
  noPeople(c);
  assert.strictEqual(c.sessions.length, 15, "payment-mode sessions since April only");
  assert.ok(c.sessions.every((x) => Object.keys(x).every((k) => ["t", "c", "n", "e", "cl"].includes(k))));
  assert.ok(c.sessions.filter((x) => x.e).every((x) => /^[0-9a-f]{64}$/.test(x.e)));
  assert.strictEqual(c.backfill, null, "the read since April is complete");
});

test("inside both max ages nothing is read or written; a workshop drops off once it has ended", async () => {
  const cache = tmpCache();
  await creatorLab({ stripe: fakeStripe().get, hub: fakeHub().get, cache, now: NOW });
  const before = fs.statSync(cache).mtimeMs;
  const s = fakeStripe(), h = fakeHub();
  const later = Date.parse("2026-12-10T22:30:00Z");
  const r = await creatorLab({ stripe: s.get, hub: h.get, cache, now: NOW + 10 * M, stripeMaxAgeMs: 15 * M, hubMaxAgeMs: 30 * M });
  assert.deepStrictEqual([s.calls.length, h.calls.length], [0, 0]);
  assert.deepStrictEqual({ ...r.data, checkedAt: EXPECTED.checkedAt }, EXPECTED);
  assert.strictEqual(r.data.checkedAt, new Date(NOW + 10 * M).toISOString());
  assert.strictEqual(fs.statSync(cache).mtimeMs, before, "no write");
  const after = await creatorLab({ stripe: s.get, hub: h.get, cache, now: later, stripeMaxAgeMs: 30 * D, hubMaxAgeMs: 30 * D });
  assert.deepStrictEqual(after.data.next.map((e) => e.start.slice(0, 10)), ["2027-01-13", "2027-02-10", "2027-03-10", "2027-04-14"]);
});

test("past the Stripe max age: subscriptions in full, only the sessions since the newest cached one less an hour", async () => {
  const cache = tmpCache();
  await creatorLab({ stripe: fakeStripe().get, hub: fakeHub().get, cache, now: NOW });
  const newest = ts("2026-11-22T15:00:00Z");
  const sessions = [...SESSIONS,
    sess("cs_bf3", "2026-11-23T20:10:00Z", 9700, [BF, STU], "nina@example.com"),
    sess("cs_cl6", "2026-11-23T20:12:00Z", 29700, [CL1], "new@example.com")];
  // Nina joins Creator Lab five minutes after buying the lab.
  const s8 = sub("s8", "active", "2026-11-23T20:15:00Z", null, [[MON, 1]], "nina@example.com");
  const s = fakeStripe({ sessions, subsByPrice: { ...SUBS_BY_PRICE, [CL_PRICE]: [...SUBS_BY_PRICE[CL_PRICE], s8] } }), h = fakeHub();
  const r = await creatorLab({ stripe: s.get, hub: h.get, cache, now: NOW + 20 * M, stripeMaxAgeMs: 15 * M, hubMaxAgeMs: 30 * M });
  assert.strictEqual(r.error, undefined);
  const reads = s.calls.filter((c) => c.p === "checkout/sessions");
  assert.strictEqual(reads.length, 1);
  assert.strictEqual(reads[0].q["created[gt]"], String(newest - OVERLAP_S));
  assert.strictEqual(reads[0].q["created[gte]"], undefined);
  assert.strictEqual(h.calls.length, 0, "the hub is still fresh");
  assert.deepStrictEqual(r.data.labs[0], { name: "Black Friday Offer Lab", firstSale: "2026-11-20T15:00:00.000Z", lastSale: "2026-11-23T20:10:00.000Z", revenue: 291, buyers: 3, joinedPct: 33 });
  // the top workshops: by revenue, highest first, the lab among them
  assert.ok(r.data.workshops.length >= 1 && r.data.workshops.every((w, i, a) => !i || a[i - 1].revenue >= w.revenue));
  assert.ok(r.data.workshops.some((w) => w.name === "Black Friday Offer Lab"));
  assert.strictEqual(r.data.oneTime, 4);
  assert.deepStrictEqual([r.data.mrr, r.data.subscribers.total, r.data.netNew.value], [236, 7, 54]);
  assert.strictEqual(JSON.parse(fs.readFileSync(cache, "utf8")).sessions.length, 17, "the overlap replaces, never doubles");
});

test("a cold cache reads the sessions a few pages a run, keeps its place, and shows labs only once it has them all", async () => {
  const cache = tmpCache();
  const runs = [];
  let at = NOW;
  for (let i = 0; i < 4; i++) {
    const s = fakeStripe({ pageSize: 3 });
    const r = await creatorLab({ stripe: s.get, hub: fakeHub().get, cache, now: at, stripeMaxAgeMs: 15 * M, hubMaxAgeMs: 30 * M, pagesPerRun: 2 });
    runs.push({ r, calls: s.calls.filter((c) => c.p === "checkout/sessions") });
    at += M;
  }
  // 16 sessions since April at 3 a page = 6 pages: 2 + 2 + 2, then a fresh cache.
  assert.deepStrictEqual(runs.map(({ calls }) => calls.length), [2, 3, 3, 0]);
  assert.strictEqual(runs[0].calls[0].q.starting_after, undefined);
  assert.strictEqual(runs[1].calls[0].q["created[gt]"], String(ts("2026-11-22T15:00:00Z") - OVERLAP_S), "a top-up first");
  assert.strictEqual(runs[1].calls[1].q.starting_after, "cs_lm2", "then on from where the last run stopped");
  assert.strictEqual(runs[2].calls[1].q.starting_after, "cs_cl4");
  for (const { r } of runs.slice(0, 2)) {
    assert.strictEqual(r.error, undefined);
    assert.deepStrictEqual([r.data.mrr, r.data.subscribers.total, r.data.oneTime, r.data.labs], [209, 6, null, []]);
  }
  const done = runs[2].r.data;
  assert.deepStrictEqual({ ...done, checkedAt: EXPECTED.checkedAt }, EXPECTED);
  assert.strictEqual(JSON.parse(fs.readFileSync(cache, "utf8")).sessions.length, 15);
});

test("a session page that fails mid-read keeps the pages before it and carries on from there next run", async () => {
  const cache = tmpCache();
  const s = fakeStripe({ pageSize: 3, failOn: (p, q) => p === "checkout/sessions" && q.starting_after === "cs_lm2" });
  const r = await creatorLab({ stripe: s.get, hub: fakeHub().get, cache, now: NOW, pagesPerRun: 10 });
  assert.match(r.error, /^stripe: stripe 503 on checkout\/sessions$/);
  assert.strictEqual(r.data.mrr, null, "no last good Stripe numbers yet");
  assert.strictEqual(r.data.next.length, 4);
  const c = JSON.parse(fs.readFileSync(cache, "utf8"));
  assert.deepStrictEqual([c.sessions.length, c.backfill], [5, { after: "cs_lm2" }], "two pages, less the subscription-mode session");
  const s2 = fakeStripe({ pageSize: 3 });
  const ok = await creatorLab({ stripe: s2.get, hub: fakeHub().get, cache, now: NOW + M, pagesPerRun: 10 });
  assert.strictEqual(ok.error, undefined);
  assert.strictEqual(s2.calls.filter((x) => x.p === "checkout/sessions")[1].q.starting_after, "cs_lm2");
  assert.deepStrictEqual({ ...ok.data, checkedAt: EXPECTED.checkedAt }, EXPECTED);
});

test("Stripe down: its last good numbers stay, with an error, and it is retried the next run; the hub still reads", async () => {
  const cache = tmpCache();
  await creatorLab({ stripe: fakeStripe().get, hub: fakeHub().get, cache, now: NOW });
  const s = fakeStripe({ failOn: (p) => p === "subscriptions" }), h = fakeHub();
  const r = await creatorLab({ stripe: s.get, hub: h.get, cache, now: NOW + 40 * M, stripeMaxAgeMs: 15 * M, hubMaxAgeMs: 30 * M });
  assert.strictEqual(r.error, "stripe: stripe 503 on subscriptions");
  assert.deepStrictEqual({ ...r.data, checkedAt: EXPECTED.checkedAt }, EXPECTED);
  assert.strictEqual(h.calls.length, 2, "the hub was due and read");
  const s2 = fakeStripe();
  const again = await creatorLab({ stripe: s2.get, hub: fakeHub().get, cache, now: NOW + 41 * M, stripeMaxAgeMs: 15 * M, hubMaxAgeMs: 30 * M });
  assert.strictEqual(again.error, undefined);
  assert.ok(s2.calls.length > 0, "retried the next minute");
});

test("hub down: the workshops stay; both down with no cache is null", async () => {
  const cache = tmpCache();
  await creatorLab({ stripe: fakeStripe().get, hub: fakeHub().get, cache, now: NOW });
  const r = await creatorLab({ stripe: fakeStripe().get, hub: fakeHub({ fail: true }).get, cache, now: NOW + 40 * M, stripeMaxAgeMs: 15 * M, hubMaxAgeMs: 30 * M });
  assert.strictEqual(r.error, "hub: member.dev 502 on /hubs/:id");
  assert.deepStrictEqual(r.data.next, EXPECTED.next);
  const noHome = async (p) => (p === `/hubs/${HUB_ID}` ? { data: { attributes: { homepage: null } } } : {});
  const r2 = await creatorLab({ stripe: fakeStripe().get, hub: noHome, cache: tmpCache(), now: NOW });
  assert.strictEqual(r2.error, "hub: no home page on the hub");
  assert.deepStrictEqual(r2.data.next, []);
  assert.strictEqual(r2.data.mrr, 209);
  const none = await creatorLab({ stripe: fakeStripe({ failOn: () => true }).get, hub: fakeHub({ fail: true }).get, cache: tmpCache(), now: NOW });
  assert.strictEqual(none.data, null);
  assert.match(none.error, /stripe: stripe 503 on prices\/price_/);
  assert.match(none.error, /hub: member\.dev 502/);
});

test("lastGoodCreatorLab: the data from the cache file, its workshops still dropping off as they end", async () => {
  const cache = tmpCache();
  assert.strictEqual(lastGoodCreatorLab(cache), null, "no cache yet");
  const r = await creatorLab({ stripe: fakeStripe().get, hub: fakeHub().get, cache, now: NOW });
  assert.deepStrictEqual(lastGoodCreatorLab(cache, NOW), r.data);
  assert.strictEqual(lastGoodCreatorLab(cache, Date.parse("2026-12-11T00:00:00Z")).next[0].start, "2027-01-13T20:00:00.000Z");
});

test("workshops: Workshops and Labs, not the membership, bundles, upgrades or the first three workshops", () => {
  assert.deepStrictEqual(["AI Workshop 2: Content Multiplier", "The AI Voice Cloner Workshop", "AI Workshop 3: AI Lead Magnet", "Carousel Lab", "The AI Nurture Lab",
    "AI Workshop 4: Something New", "AI Creator Lab", "You at Scale - Bundle Upgrade", "Own Your Audience Bundle", "The Perfect People Content Plan",
    "Stu McLaren's 80 Proven AI Prompts", "AI Workshop 2: Bundle Upgrade", "Lead Magnet Lab II"].map(isWorkshop),
  [false, false, false, true, true, true, false, false, false, false, false, false, true]);
});
