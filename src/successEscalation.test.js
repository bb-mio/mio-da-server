const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { openStore } = require("./successStore");
const sf = require("./successFacts");
const sd = require("./successDraft");
const se = require("./successEscalation");

const day = (iso) => Math.floor(Date.parse(iso) / 1000);
// The card's labels: workspace emoji, and a word joiner so Slack doesn't link "Membership.io".
const PLAN_LABEL = "*:mio: Membership⁠.io plan*", TME_LABEL = "*:white-tme-logo: TME+*";
// Every text a set of blocks shows (sections, fields, context, header, buttons).
const texts = (blocks) => blocks.flatMap((b) => [b.text && b.text.text, ...(b.fields || []).map((x) => x.text), ...(b.elements || []).map((e) => (e.text && typeof e.text === "object" ? e.text.text : e.text))]).filter((t) => typeof t === "string");
const inv = (id, iso, paid, { total = paid, status = "paid", coupon = null, off = 0, sub = "s1" } = {}) => ({
  id, customerId: "c1", subscriptionId: sub, status, currency: "USD", date: day(iso), paidAt: status === "paid" ? day(iso) : null, paymentDate: paid > 0 ? day(iso) : null,
  total, paid, due: status === "paid" ? 0 : total, credits: 0, writeOff: 0, discounts: coupon ? [{ amount: off, type: "item_level_coupon", coupon, description: "" }] : [], lines: [],
});

// The real case behind the test ticket: 12 months of Grow at 100% off, then $119 charged, now non-renewing.
const DCA = {
  customers: [{ id: "c1", email: "y@example.com", name: "Yvette", url: "https://cb/c1" }],
  subscriptions: [{ id: "s1", customerId: "c1", status: "non_renewing", currency: "USD", planItemPriceId: "grow-notrl-USD-Monthly", planUnitPrice: 119, planAmount: 119, billingPeriod: 1, billingPeriodUnit: "month", addons: [], coupons: [], createdAt: day("2025-11-04T15:00:00Z"), currentTermEnd: day("2026-12-04T15:00:00Z"), nextBillingAt: null, dues: 0 }],
  invoices: [
    inv("105041", "2026-11-04T15:00:00Z", 119),
    ...["2026-06-04", "2026-07-04", "2026-08-04", "2026-09-04", "2026-10-04"].map((d, i) => inv(String(95672 + i), `${d}T15:00:00Z`, 0, { total: 0, coupon: "HLV6O5TO", off: 119 })),
  ],
  credits: [],
  coupons: { HLV6O5TO: { id: "HLV6O5TO", name: "DCA Exclusive | 12 Months of Grow", durationType: "limited_period", durationMonths: 12, discountType: "percentage", percent: 100, amount: null } },
  itemPrices: { "grow-notrl-USD-Monthly": { id: "grow-notrl-USD-Monthly", name: "Grow Offer Plan", price: 119, currency: "USD", period: 1, periodUnit: "month" } },
  errors: [],
};

test("Chargebee facts: an expired 12-month coupon then a full-price charge (the real test ticket)", () => {
  const f = sf.chargebeeFacts(DCA);
  assert.deepStrictEqual(f.net, { USD: 119 });
  assert.equal(f.last.invoice, "105041");
  assert.equal(f.last.amount, 119);
  assert.match(f.plan.label, /^Grow Offer Plan, Monthly, non-renewing \(plan price \$119\.00\)$/);
  assert.match(f.renewal, /Set to cancel at the end of the term on Dec 4, 2026; no further renewal/);
  assert.equal(f.coupons.length, 1);
  assert.match(f.coupons[0].line, /"DCA Exclusive \| 12 Months of Grow" \(100% off, recurring for 12 months\): applied on 5 invoices \(Jun 4, 2026 to Oct 4, 2026\), \$595\.00 off in total/);
  assert.equal(f.coupons[0].oneTime, false);
  assert.match(f.history[0], /^Nov 4, 2026: \$119\.00 paid, invoice 105041/);
  assert.match(f.history[1], /^Jun 4, 2026 to Oct 4, 2026: 5 invoices, \$0\.00 invoiced, nothing charged each, coupon "DCA Exclusive/);
});

test("Chargebee facts: a one-time Black Friday coupon, then a full-price renewal, is not shown as a pricing error (PRD QA)", () => {
  const snap = {
    customers: [{ id: "c1" }],
    subscriptions: [{ id: "s1", customerId: "c1", status: "active", currency: "USD", planItemPriceId: "scale-USD-Yearly", planUnitPrice: 490, billingPeriod: 1, billingPeriodUnit: "year", addons: [], coupons: [{ id: "BF40", appliedCount: 1 }], createdAt: day("2025-11-28T15:00:00Z"), nextBillingAt: day("2027-11-28T15:00:00Z"), dues: 0 }],
    invoices: [inv("1001", "2025-11-28T12:00:00Z", 294, { coupon: "BF40", off: 196 }), inv("2002", "2026-11-28T12:00:00Z", 490)],
    credits: [], errors: [],
    coupons: { BF40: { id: "BF40", name: "Black Friday 40%", durationType: "one_time", discountType: "percentage", percent: 40 } },
    itemPrices: { "scale-USD-Yearly": { name: "Scale", price: 490, period: 1, periodUnit: "year" } },
  };
  const f = sf.chargebeeFacts(snap);
  assert.equal(f.coupons[0].oneTime, true);
  assert.match(f.coupons[0].line, /"Black Friday 40%" \(40% off, one-time\): applied on 1 invoice \(Nov 28, 2025\)/);
  assert.match(f.renewal, /Next billing Nov 28, 2027 at the plan price \$490\.00 \(no recurring coupon on the subscription\)/);
  assert.match(f.history[0], /^Nov 28, 2026: \$490\.00 paid, invoice 2002/);
  assert.match(f.history[1], /^Nov 28, 2025: \$294\.00 paid, coupon "Black Friday 40%" \(40% off, one-time\), invoice 1001/);
  assert.deepStrictEqual(f.net, { USD: 784 });
});

test("Chargebee facts: refunds come off the lifetime net, a recurring coupon makes no renewal-amount claim", () => {
  const snap = { ...DCA, subscriptions: [{ ...DCA.subscriptions[0], status: "active", nextBillingAt: day("2026-12-04T15:00:00Z"), coupons: [{ id: "FOREVER10", appliedCount: 3 }] }],
    credits: [{ id: "CN-1", customerId: "c1", date: day("2026-11-10T15:00:00Z"), total: 119, refunded: 119, status: "refunded", reason: "order_change", invoice: "105041", currency: "USD" }],
    coupons: { ...DCA.coupons, FOREVER10: { id: "FOREVER10", name: "Loyalty", durationType: "forever", discountType: "percentage", percent: 10 } } };
  const f = sf.chargebeeFacts(snap);
  assert.deepStrictEqual(f.net, { USD: 0 });
  assert.match(f.history[0], /^Nov 10, 2026: refund \$119\.00, credit note CN-1 against invoice 105041 \(order change\)/);
  assert.match(f.renewal, /"Loyalty" \(10% off, recurring, no end\) still applies, so check the renewal amount in Chargebee/);
  assert.doesNotMatch(f.renewal, /plan price/);
});

test("coupon status: one-time expires when used; limited ends at its term (or its last use if removed); forever lasts while subscribed", () => {
  const bf = sf.chargebeeFacts({ customers: [{ id: "c1" }], subscriptions: [{ id: "s1", customerId: "c1", status: "active", currency: "USD", planItemPriceId: "p", billingPeriod: 1, billingPeriodUnit: "year", addons: [], coupons: [{ id: "BF40", appliedCount: 1 }, { id: "LOYAL", appliedCount: 3 }, { id: "SIX", appliedCount: 2, applyTill: day("2099-01-01T00:00:00Z") }], nextBillingAt: day("2099-11-28T15:00:00Z"), dues: 0 }],
    invoices: [inv("1001", "2025-11-28T12:00:00Z", 294, { coupon: "BF40", off: 196 })], credits: [], errors: [],
    coupons: { BF40: { id: "BF40", name: "Black Friday 2025 | 40% Off Start", durationType: "one_time", discountType: "percentage", percent: 40 }, LOYAL: { id: "LOYAL", name: "Loyalty", durationType: "forever", discountType: "percentage", percent: 10 }, SIX: { id: "SIX", name: "Six months", durationType: "limited_period", durationMonths: 6, discountType: "percentage", percent: 50 } }, itemPrices: {} });
  const by = Object.fromEntries(bf.coupons.map((c) => [c.id, [c.status, c.until]]));
  assert.deepStrictEqual(by, { BF40: ["Expired", day("2025-11-28T12:00:00Z")], LOYAL: ["Active", null], SIX: ["Active", day("2099-01-01T00:00:00Z")] });
  const dca = sf.chargebeeFacts(DCA).coupons[0];
  assert.deepStrictEqual([dca.status, sf.fmtDate(dca.until)], ["Expired", "Oct 4, 2026"]);
});

test("subscriptions table: the plan and its recurring add-ons, other live plans, Stripe memberships and TME, no price guessed", async () => {
  const snap = { ...DCA, subscriptions: [{ ...DCA.subscriptions[0], status: "active", nextBillingAt: day("2026-12-04T15:00:00Z"), addons: [{ id: "hours-50-USD-Monthly", quantity: 1, amount: 29 }] }],
    itemPrices: { ...DCA.itemPrices, "hours-50-USD-Monthly": { id: "hours-50-USD-Monthly", name: "50 Additional Hours", price: 29, currency: "USD", period: 1, periodUnit: "month" } } };
  const tme = { accounts: [{ key: "tme", label: "TME", customers: 1, paid: 0, charges: 0 }], subscriptions: [{ account: "TME", product: "The Membership Experience Plus", status: "canceled", since: Date.parse("2025-01-20T15:00:00Z"), endedAt: Date.parse("2026-01-20T15:00:00Z") }], possible: [], shared: [], linked: [], partial: [], errors: [] };
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb([{ id: "c1" }], snap), assess: fakeAssess(tme) });
  assert.deepStrictEqual(sd.subscriptionRows(f).map((r) => [r.name, r.price, r.status, r.when]), [
    ["Grow Offer Plan", "$119/month", "🟢 Active", "renews Dec 4, 2026"],
    ["➕ 50 Additional Hours (add-on)", "$29/month", "🟢 Active", "renews Dec 4, 2026"],
    ["TME - The Membership Experience Plus", "", "Cancelled", "ended Jan 20, 2026"],
  ]);
  const card = sd.summaryBlocks({ facts: f, draft: {} }, { table: true });
  const t = texts(card).join("\n");
  assert.doesNotMatch(t, /Other TME|Add-ons:/, "no longer small lines on the card: they're in the table");
  const subsTable = card.find((b) => b.type === "table");
  assert.equal(subsTable.rows[3][1].elements[0].elements[0].text, " ", "a blank cell is a space: Slack refuses an empty one (invalid_attachments on 2026-11-26)");
  assert.match(sd.plainLines(f).join("\n"), /Subscriptions:\n  Grow Offer Plan: \$119\/month, Active, renews Dec 4, 2026\n  50 Additional Hours \(add-on\): \$29\/month, Active, renews Dec 4, 2026\n  TME - The Membership Experience Plus: Cancelled, ended Jan 20, 2026/);
});

test("Stripe facts: TME+ status from TME Stripe subscriptions only; incomplete lookups are Unverified; possible matches not counted", () => {
  const base = { accounts: [{ key: "tme", label: "TME", customers: 2, paid: 8095, charges: 12, lastAt: Date.parse("2026-10-01T15:00:00Z") }, { key: "nr", label: "North Results", customers: 1, paid: 997, charges: 1 }], subscriptions: [], possible: [], shared: [], linked: [], partial: [], errors: [] };
  let s = sf.stripeFacts({ stripe: { ...base, subscriptions: [{ account: "TME", product: "The Membership Experience Plus", status: "active", since: Date.parse("2024-02-01T15:00:00Z") }, { account: "TME", product: "Connect Mastermind", status: "canceled", endedAt: Date.parse("2025-01-01T15:00:00Z") }] } });
  assert.equal(s.tme.status, "Verified active");
  assert.match(s.tme.evidence, /The Membership Experience Plus/);
  assert.deepStrictEqual(s.products, ["Connect Mastermind (canceled, ended Jan 1, 2025)"]);
  s = sf.stripeFacts({ stripe: { ...base, subscriptions: [{ account: "TME", product: "The Membership Experience Plus", status: "canceled", endedAt: Date.parse("2025-06-01T15:00:00Z") }] } });
  assert.equal(s.tme.status, "Historical");
  assert.equal(sf.stripeFacts({ stripe: { ...base, partial: ["TME charges"] } }).tme.status, "Unverified");
  assert.equal(sf.stripeFacts({ stripe: base }).tme.status, "Not found");
  s = sf.stripeFacts({ stripe: { ...base, possible: [{ account: "TME", email: "j@other.com", paid: 500, reason: "same name only" }], shared: [{ account: "North Results", last4: "4242", emails: 6 }] } });
  assert.ok(s.notes.some((n) => /possible other profile j@other\.com \(\$500\.00 net\), same name only, NOT counted\. Needs verification/.test(n)));
  assert.ok(s.notes.some((n) => /card ending 4242 is used by 6 emails/.test(n)));
});

function fakeHubspot(over = {}) {
  return {
    fetchTicket: async (id) => ({ id, subject: "Renewal and Refund Request", stageName: "Waiting on contact", senderEmail: "y@example.com", senderName: "Yvette Erger", body: "", createdAt: "2026-11-21T10:00:00Z", ownerId: "9" }),
    getTicketEmails: async () => [{ from: "y@example.com", direction: "INCOMING_EMAIL", subject: "Refund", text: "I was charged $119 and want a refund.", ts: Date.parse("2026-11-21T10:00:00Z") }],
    contactByEmail: async () => ({ id: "77", properties: { firstname: "Yvette", lastname: "Erger" } }),
    fetchOwners: async () => ({ 9: "zyra@membership.io" }),
    ...over,
  };
}
const fakeCb = (custs = [{ id: "c1" }], snap = DCA) => ({ findCustomersByEmail: async () => custs, billingSnapshot: async () => snap });
const fakeAssess = (stripe) => async () => ({ self: { name: "Yvette Erger", otherEmails: [], tme: 0, outside: [], stripe: stripe || { accounts: [{ key: "tme", label: "TME", customers: 0, paid: 0, charges: 0 }, { key: "nr", label: "North Results", customers: 0, paid: 0, charges: 0 }], subscriptions: [], possible: [], shared: [], linked: [], partial: [], errors: [] } } });

test("gatherFacts: a clean match needs no confirmation and names its sources", async () => {
  const f = await sf.gatherFacts({ ticketId: "51667054454", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
  assert.equal(f.name, "Yvette Erger");
  assert.equal(f.ticket.owner, "zyra@membership.io");
  assert.equal(f.needsConfirm, false);
  assert.deepStrictEqual(f.warnings, []);
  assert.equal(f.correspondence[0].who, "customer");
  assert.deepStrictEqual(f.matched, { chargebee: ["c1"], stripeProfiles: 0, hubspotContact: "77" });
  assert.match(f.sources.join(" | "), /HubSpot: ticket 51667054454, 1 message, contact 77 \| Chargebee: 1 customer \(c1\)/);
});

test("gatherFacts: two Chargebee customers on one email need confirmation; an outage is marked, never filled in", async () => {
  let f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb([{ id: "c1" }, { id: "c2" }]), assess: fakeAssess() });
  assert.equal(f.needsConfirm, true);
  assert.ok(f.verification.some((v) => /2 customers on y@example\.com \(c1, c2\)/.test(v)));
  f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: { findCustomersByEmail: async () => { throw new Error("503"); } }, assess: fakeAssess() });
  assert.equal(f.chargebee.ok, false);
  assert.ok(f.warnings.some((w) => /Chargebee unavailable \(503\)/.test(w)));
  const t = texts(sd.summaryBlocks({ facts: f, draft: { issue: "refund request" } }));
  assert.ok(t.includes(`${PLAN_LABEL}\n_Unknown (Chargebee unavailable)_`));
  assert.ok(t.includes("*💰 Total spend*\n*$0*\n_incomplete: couldn't fully check membership.io_"), "an outage is named, never counted as $0 paid");
  f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot({ getTicketEmails: async () => [] }), cb: fakeCb(), assess: fakeAssess() });
  assert.ok(f.warnings.some((w) => /Couldn't retrieve the conversation/.test(w)));
});

test("the title never contradicts the plan's billing period", () => {
  const monthly = { chargebee: { plan: { period: "Monthly" } } };
  assert.equal(sd.fixPeriod("refund request after the annual renewal", monthly), "refund request after the renewal");
  assert.equal(sd.fixPeriod("refund request after the monthly renewal", { chargebee: { plan: { period: "Yearly" } } }), "refund request after the renewal");
  assert.equal(sd.fixPeriod("annual plan refund", {}), "annual plan refund");
});

test("narrative: JSON parsed and cleaned; a failed model leaves fields for the agent, flagged", async () => {
  const r = sd.parseNarrative('noise {"issue": "refund request after renewal", "request": "The customer says they were charged — and want money back.", "reason": "r", "review_requested": "Refund $119.00 (invoice 105041)?", "request_type": "refund", "customer_asked_for_refund": true} tail');
  assert.equal(r.issue, "refund request after renewal");
  assert.equal(r.request, "The customer says they were charged, and want money back.");
  assert.equal(sd.parseNarrative("not json"), null);
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
  const n = await sd.narrate({ facts: f }, { run: async () => { throw new Error("usage limit"); } });
  assert.equal(n.aiFailed, true);
  assert.match(n.request, /I was charged \$119 and want a refund/);
  assert.equal(n.reason, "");
  const prompt = sd.narrativePrompt({ facts: f, dossier: "DA: renewal on Nov 4" });
  assert.match(prompt, /BILLING FACTS:\nTotal paid \(after refunds\): \$119 \(membership\.io\)\nMembership\.io plan: Grow Offer Plan, \$119\/month, cancels Dec 4, 2026/);
  assert.match(prompt, /Payments \(newest first, one charge per line\):\n  Nov 4, 2026: \$119 membership\.io plan/);
  assert.match(prompt, /Never write ids or reference numbers/);
  assert.match(prompt, /never attribute a refund request the customer didn't make/);
  assert.match(prompt, /INTERNAL ANALYSIS \(our Digital Assistant's notes, not customer statements\):\nDA: renewal on Nov 4/);
  assert.match(prompt, /words copied EXACTLY, character for character, from a CUSTOMER message/);
});

test("an HTML-only email is read from its HTML, without the quoted earlier thread", () => {
  const { htmlToText } = require("./hubspotClient");
  assert.equal(htmlToText('<html><head><style>p{}</style></head><body><div dir="ltr">Hey Zyra,<div><br></div><div>I would not like to continue &amp; I&#39;d like a refund.&nbsp; Thanks</div></div><div class="gmail_quote"><div>On Mon, Zyra wrote:</div><blockquote>We can look into a refund</blockquote></div></body></html>'),
    "Hey Zyra,\n\nI would not like to continue & I'd like a refund. Thanks");
  assert.equal(htmlToText('<p>Please cancel.</p><div id="appendonsend"></div><hr><b>From:</b> Support'), "Please cancel.");
  assert.equal(htmlToText(""), "");
});

test("Reason: a quote must be the customer's own words, not our reply quoted back in theirs", async () => {
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot({ getTicketEmails: async () => [
    { from: "y@example.com", text: "I want my money back.\n\nOn Mon, Nov 24, 2026 at 10:00 AM Zyra <zyra@membership.io>\nwrote:\n> We can look into a refund for you.", ts: 1 },
    { from: "y@example.com", text: "Still waiting.\n> I started hoping to launch an online course.", ts: 2 },
  ] }), cb: fakeCb(), assess: fakeAssess() });
  assert.equal(sd.composeReason([{ quote: "I want my money back" }, { quote: "We can look into a refund for you" }, { quote: "I started hoping to launch an online course" }, { quote: "Still waiting" }], f), '> "I want my money back"\n\n> "Still waiting"');
});

test("Reason: facts with the customer's own words between them; a quote they didn't write is dropped", async () => {
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot({ getTicketEmails: async () => [
    { from: "y@example.com", text: "Hi,  I was charged $119 and   want a refund. I didn’t use it at all.", ts: Date.parse("2026-11-21T10:00:00Z") },
    { from: "zyra@membership.io", text: "We can look into a refund for you.", ts: Date.parse("2026-11-22T10:00:00Z") },
  ] }), cb: fakeCb(), assess: fakeAssess() });
  const parts = [
    { fact: "The 12-month coupon ended in October, then $119 was charged on Nov 4." },
    { quote: "“I was charged $119 and want a refund.”" },   // spacing and curly quotes differ: kept
    { quote: "I didn't use it at all" },                       // straight vs curly apostrophe: kept
    { quote: "This is a scam and I will dispute it" },         // never written: dropped
    { quote: "We can look into a refund for you" },            // our team's words, not the customer's: dropped
    { fact: "Open question: refund the full $119 — or part of it?" },
  ];
  let logged = "";
  assert.equal(sd.composeReason(parts, f, (m) => { logged = m; }), [
    "The 12-month coupon ended in October, then $119 was charged on Nov 4.",
    '> "I was charged $119 and want a refund."',
    "> \"I didn't use it at all\"",
    "Open question: refund the full $119, or part of it?",
  ].join("\n\n"));
  assert.match(logged, /dropped 2 quote/);
  const n = await sd.narrate({ facts: f }, { run: async () => JSON.stringify({ issue: "refund request", request: "The customer asks for a refund.", reason_parts: parts.slice(0, 2), review_requested: "Refund $119?" }) });
  assert.equal(n.reason, 'The 12-month coupon ended in October, then $119 was charged on Nov 4.\n\n> "I was charged $119 and want a refund."');
  assert.equal(n.reason_parts, undefined, "only the composed reason is kept");
});

function storeFile() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "succ-")); return { file: path.join(dir, "s.db"), dir }; }

test("store: one escalation per preview, versioned decisions, notes written once", () => {
  const { file, dir } = storeFile();
  const s = openStore(file);
  try {
    const a = s.create({ id: "E1", draft_id: "d1", ticket_id: "T", initiator: "U1", created_at: 1, snapshot_at: 1, customer_email: "y@example.com", facts: { x: 1 }, draft: { issue: "i" } });
    const b = s.create({ id: "E2", draft_id: "d1", ticket_id: "T", initiator: "U1", created_at: 2 });
    assert.equal(a.created, true); assert.equal(b.created, false); assert.equal(b.esc.id, "E1");
    assert.equal(s.forTicket("T").id, "E1");
    let t = s.transition("E1", 0, "refund_denied", { actor: "K", action: "deny", comment: "no" });
    assert.equal(t.ok, true); assert.equal(t.esc.version, 1);
    t = s.transition("E1", 0, "refund_approved", { actor: "K2", action: "approve" });
    assert.equal(t.ok, false, "a stale version is refused");
    assert.deepStrictEqual(s.decisions("E1").map((d) => [d.action, d.status_from, d.status_to]), [["deny", "pending_review", "refund_denied"]]);
    assert.equal(s.queueNote({ key: "E1:posted", escalation_id: "E1", ticket_id: "T", body: "b" }), true);
    assert.equal(s.queueNote({ key: "E1:posted", escalation_id: "E1", ticket_id: "T", body: "b" }), false);
    s.create({ id: "E3", draft_id: "d3", ticket_id: "T", initiator: "U1", created_at: 3, replaces: "E1" });
    assert.equal(s.forTicket("T").id, "E3", "a replaced escalation isn't the live one");
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

const ESC = { id: "E1", status: "pending_review", version: 0, initiator: "UZYRA", test: false, facts: { chargebee: { invoices: [{ id: "105041", amount: 119, currency: "USD", date: day("2026-11-04T15:00:00Z") }], last: { invoice: "105041" } }, name: "Yvette" }, draft: { issue: "refund request" } };
const vals = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { v: typeof v === "object" ? v : { value: v } }]));

test("decision modals: charge + full/partial amount, required reasons, and an override reason to change a decision", () => {
  let r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "cb|105041|119|USD" } }, f_amount_mode: { selected_option: { value: "full" } } }), ESC);
  assert.deepStrictEqual([r.decision.amount, r.decision.charge_ref, r.decision.status_to], [119, "membership.io plan, Nov 4, 2026 (Chargebee)", "refund_approved"]);
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "cb|105041|119|USD" } }, f_amount_mode: { selected_option: { value: "partial" } }, f_amount: "200" }), ESC);
  assert.match(r.errors.f_amount, /More than the charge/);
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "other" } }, f_amount_mode: { selected_option: { value: "full" } } }), ESC);
  assert.ok(r.errors.f_note && r.errors.f_amount, "another charge needs a description (in the note) and an amount");
  assert.match(sd.readDecision("deny", vals({ f_reason: "" }), ESC).errors.f_reason, /required/);
  r = sd.readDecision("other", vals({ f_response: "Need their invoice", f_category: { selected_option: { value: "Need More Information" } } }), ESC);
  assert.equal(r.decision.status_to, "more_info");
  assert.match(sd.readDecision("deny", vals({ f_reason: "policy" }), { ...ESC, status: "refund_approved" }).errors.f_override, /why/i);
  const view = sd.decisionView({ kind: "approve", esc: { ...ESC, draft: { ...ESC.draft, request_type: "refund" } }, version: 0 });
  const pick = view.blocks.find((b) => b.block_id === "f_charge").element;
  assert.deepStrictEqual([pick.type, pick.initial_options, pick.initial_option], ["multi_static_select", [{ text: { type: "plain_text", text: "⭐ $119 · Nov 4, 2026 · membership.io plan" }, value: "cb|105041|119|USD" }], undefined], "one or more charges; the one in question pre-selected (here the only one), changeable");
  assert.ok(texts(view.blocks).includes("⭐ *Pre-selected:* $119 · Nov 4, 2026 · membership.io plan (the latest charge; the request doesn't name one). Change it if a different charge is being refunded."));
  assert.match(JSON.stringify(view), /No money moves/);
});

test("approve form: full / full with 5% fee / partial in words; one Cancel subscription checkbox; no charge reference", () => {
  const view = sd.decisionView({ kind: "approve", esc: ESC, version: 0 });
  const ids = view.blocks.map((b) => b.block_id).filter(Boolean);
  assert.deepStrictEqual(ids, ["f_charge", "f_amount_mode", "f_amount", "f_cancel", "f_note"]);
  assert.deepStrictEqual(view.blocks.find((b) => b.block_id === "f_amount_mode").element.options.map((o) => [o.text.text, o.value]), [["Full amount", "full"], ["Full amount with 5% fee", "fee"], ["Partial amount (describe below)", "partial"]]);
  const partial = view.blocks.find((b) => b.block_id === "f_amount");
  assert.deepStrictEqual([partial.optional, partial.element.multiline, partial.element.max_length], [true, true, 500], "room for 'the last 3 months'");
  const cancel = view.blocks.find((b) => b.block_id === "f_cancel");
  assert.deepStrictEqual([cancel.optional, cancel.element.type, cancel.element.options.map((o) => o.text.text)], [true, "checkboxes", ["Cancel subscription"]], "unchecked unless picked: a member doesn't always want to cancel");
  const cb = { selected_option: { value: "cb|105041|297|USD" } };
  const esc = { ...ESC, facts: { ...ESC.facts, chargebee: { ...ESC.facts.chargebee, invoices: [{ id: "105041", amount: 297, currency: "USD", date: day("2026-08-20T15:00:00Z"), what: "AI Creator Lab", cancelLink: "https://cb.example/d/subscriptions/s1", cancelLabel: "AI Creator Lab subscription (Chargebee)" }] } } };
  // 5% fee: the customer gets 95% back
  let r = sd.readDecision("approve", vals({ f_charge: cb, f_amount_mode: { selected_option: { value: "fee" } } }), esc);
  assert.deepStrictEqual([r.decision.amount, r.decision.amount_note, r.decision.scope], [282.15, "full $297 minus 5% fee of $14.85", null]);
  assert.equal(sd.decisionReply({ ...r.decision, actor: "UK" }, "UZYRA"), `✅ *Refund approved* · <@UZYRA>\n\n*Refund here:* <${sf.chargebeeInvoiceLink("105041")}|AI Creator Lab, Aug 20, 2026 (Chargebee)>\n\n*Amount:* *$282.15* (full $297 minus 5% fee of $14.85)\n\n*Approved by:* <@UK>`);
  // partial in words, with a dollar figure: the figure is checked against the charge
  r = sd.readDecision("approve", vals({ f_charge: cb, f_amount_mode: { selected_option: { value: "partial" } }, f_amount: "$99, the last 3 months", f_cancel: { selected_options: [{ value: "cancel" }] } }), esc);
  assert.deepStrictEqual([r.decision.amount, r.decision.amount_note, r.decision.scope], [99, "$99, the last 3 months", "Cancel subscription"]);
  assert.equal(sd.decisionReply({ ...r.decision, actor: "UK" }, "UZYRA"), `✅ *Refund and Cancel approved* · <@UZYRA>\n\n*Refund here:* <${sf.chargebeeInvoiceLink("105041")}|AI Creator Lab, Aug 20, 2026 (Chargebee)>\n\n*Cancel here:* <https://cb.example/d/subscriptions/s1|AI Creator Lab subscription (Chargebee)>\n\n*Amount:* *$99* ($99, the last 3 months)\n\n*Approved by:* <@UK>`, "Refund and Cancel first, where to refund and where to cancel, then one line per detail");
  assert.equal(sd.decisionLine({ ...r.decision, actor: "UK" }), "🟢 *Refund and Cancel* approved by <@UK>: *$99* ($99, the last 3 months), 1 charge", "the history is a summary; the links are in the reply");
  // partial in words only: "3" isn't money; whoever refunds works out the amount
  r = sd.readDecision("approve", vals({ f_charge: cb, f_amount_mode: { selected_option: { value: "partial" } }, f_amount: "last 3 months worth" }), esc);
  assert.deepStrictEqual([r.errors, r.decision.amount, r.decision.amount_note], [undefined, null, "last 3 months worth"]);
  assert.equal(sd.decisionReply({ ...r.decision, actor: "UK" }, "UZYRA").split("\n\n")[2], "*Amount:* last 3 months worth");
  assert.match(sd.readDecision("approve", vals({ f_charge: cb, f_amount_mode: { selected_option: { value: "partial" } }, f_amount: "$400 for everything" }), esc).errors.f_amount, /More than the charge \(\$297\)/);
  assert.match(sd.readDecision("approve", vals({ f_charge: cb, f_amount_mode: { selected_option: { value: "partial" } } }), esc).errors.f_amount, /Describe the partial amount/);
  // the other decisions read the same way; typed text can't ping or link
  assert.equal(sd.decisionReply({ action: "deny", actor: "UK", comment: "Past the 14 days <!channel>", status_to: "refund_denied" }, "UZYRA"), "🔴 *Refund denied* · <@UZYRA>\n\n*Reason:* Past the 14 days &lt;!channel&gt;\n\n*Denied by:* <@UK>");
  assert.equal(sd.decisionReply({ action: "other", actor: "UK", comment: "Send their invoice", category: "Need More Information", status_to: "more_info" }), "🟠 *More information needed*\n\n*Response:* Send their invoice\n\n*From:* <@UK>");
});

test("who decides: anyone, openly, including the agent who escalated; re-open only while waiting on more info", () => {
  assert.equal(se.canDecide({ ...ESC, initiator: "UZYRA" }, "UKARLEIGH"), null);
  assert.equal(se.canDecide({ ...ESC, initiator: "UZYRA" }, "UZYRA"), null);
  assert.equal(se.canDecide({ ...ESC, initiator: "UZYRA" }, "USOMEONE"), null);
  assert.equal(se.canDecide({ ...ESC, test: true, initiator: "UTESTER" }, "UOTHER"), null);
  assert.match(se.canReopen({ ...ESC, status: "pending_review" }, "UZYRA"), /waiting on more information/);
  assert.equal(se.canReopen({ ...ESC, status: "more_info" }, "USOMEONE"), null);
  assert.equal(se.APPROVERS, undefined, "no approver list any more");
});

// The Membership.io Stripe account as mioStripe.facts returns it: a Chargebee plan payment (same money as
// Chargebee, never offered here), a live Creator Lab membership, a fully refunded workshop, a declined renewal.
const MIO_LINK = (p) => `https://dashboard.stripe.com/acct_1F7REYBNy8nQkqEa/${p}`;
const MIO_RAW = {
  account: "acct_1F7REYBNy8nQkqEa",
  customers: [{ id: "cus_1", email: "y@example.com" }],
  subscriptions: [],
  charges: [
    { id: "ch_cb", pi: "pi_cb", created: day("2026-11-04T15:00:00Z"), amount: 11900, currency: "usd", status: "succeeded", refunded: 0, disputed: false, source: "chargebee", category: null, what: "membership.io plan payment (Chargebee)", failure: null, link: MIO_LINK("payments/pi_cb") },
    { id: "ch_cl", pi: "pi_cl", created: day("2026-10-03T15:00:00Z"), amount: 2700, currency: "usd", status: "succeeded", refunded: 0, disputed: false, source: "direct", category: "creator_lab", what: "AI Creator Lab Monthly", failure: null, link: MIO_LINK("payments/pi_cl") },
    { id: "ch_ws", pi: "pi_ws", created: day("2026-09-01T15:00:00Z"), amount: 4700, currency: "usd", status: "succeeded", refunded: 4700, disputed: false, source: "direct", category: "creator_lab", what: "Hook Lab workshop", failure: null, link: MIO_LINK("payments/pi_ws") },
    { id: "ch_f", pi: "pi_f", created: day("2026-11-03T15:00:00Z"), amount: 2700, currency: "usd", status: "failed", refunded: 0, disputed: false, source: "direct", category: "creator_lab", what: "AI Creator Lab Monthly", failure: { code: "card_declined", reason: "insufficient_funds", message: "The bank declined" }, link: MIO_LINK("payments/pi_f") },
  ],
  disputes: [], net: { usd: 2700 }, byCategory: { creator_lab: 2700 }, chargebeeCharges: 1,
  creatorLab: { id: "sub_cl", status: "active", live: true, former: false, products: ["AI Creator Lab"], interval: "month", amount: 2700, currency: "usd", created: day("2026-08-03T15:00:00Z"), periodEnd: day("2026-12-03T15:00:00Z"), cancelAtPeriodEnd: false, link: MIO_LINK("subscriptions/sub_cl") },
  v3Plan: null, directNetUsd: 27, errors: [], partial: false,
};
MIO_RAW.failed = [MIO_RAW.charges[3]];
for (const c of MIO_RAW.charges) c.customer = "cus_1";
MIO_RAW.subscriptions = [{ ...MIO_RAW.creatorLab, customer: "cus_1", category: "creator_lab" }];

test("TME / North Results lookup: the newest successful payments keep their ids", () => {
  const r = require("./stripeSpend").recentPayments([
    { id: "ch_a", payment_intent: "pi_a", status: "succeeded", amount: 1000, amount_refunded: 0, currency: "usd", created: 10 },
    { id: "ch_b", payment_intent: { id: "pi_b" }, status: "succeeded", amount: 2000, amount_refunded: 500, currency: "USD", created: 30, description: "TME+ annual" },
    { id: "ch_c", status: "failed", amount: 3000, currency: "usd", created: 40 },
  ]);
  assert.deepStrictEqual(r.map((p) => [p.id, p.pi, p.refunded, p.currency]), [["ch_b", "pi_b", 500, "usd"], ["ch_a", "pi_a", 0, "usd"]]);
});

test("Membership.io Stripe facts: Creator Lab status, refundable direct payments only, Stripe's decline reason", () => {
  const m = sf.mioFacts(MIO_RAW);
  assert.equal(m.creatorLab.short, "Member, $27/month, renews Dec 3, 2026");
  assert.deepStrictEqual(m.payments.map((p) => [p.id, p.amount, p.refundable]), [["pi_cl", 27, 27], ["pi_ws", 47, 0]], "Chargebee's plan payment and the failed one aren't offered");
  assert.equal(m.failed[0].reason, "insufficient funds");
  assert.deepStrictEqual([m.netUsd, m.byCategory], [27, { creator_lab: 27 }]);
  assert.equal(sf.mioFacts(null).ok, false);
});

test("gatherFacts: the Membership.io Stripe lookup is a source, and an outage is a warning, never a guess", async () => {
  let f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), mio: async () => MIO_RAW });
  assert.equal(f.mio.ok, true);
  assert.deepStrictEqual(f.matched.mioStripe, ["cus_1"]);
  assert.ok(f.sources.includes("Membership.io Stripe: 1 customer"));
  // The post: the high-level fields, then the purchase history as a Slack table.
  const blocks = sd.summaryBlocks({ facts: f, draft: { issue: "refund request" } }, { table: true });
  const t = texts(blocks);
  assert.deepStrictEqual(blocks.filter((b) => b.fields).map((b) => b.fields.map((x) => x.text)), [
    ["*👤 Customer*\nYvette Erger\ny@example.com", "*💰 Total spend*\n*$146*"],
    [`${PLAN_LABEL}\nGrow Offer Plan, $119/month, cancels Dec 4, 2026`, `${TME_LABEL}\nNo`],
  ], "two rows, each its own section so Slack spaces them apart; workspace emoji for the plan and TME+");
  const small = blocks.find((b) => b.type === "context" && /^⚠️/.test(b.elements[0].text)).elements[0].text.split("\n");
  assert.deepStrictEqual(small, [`⚠️ Failed payment: Nov 3, 2026 · $27 · <${MIO_LINK("payments/pi_f")}|AI Creator Lab Monthly> · insufficient funds`], "warnings only; coupons have their own table");
  assert.ok(t.includes("👇 Click *Show more* below for the purchase history, the customer's own words and the Approve / Deny buttons."));
  const at = (pred) => blocks.findIndex(pred);
  const tables = blocks.map((b, i) => (b.type === "table" ? i : -1)).filter((i) => i >= 0);
  const cta = at((b) => b.type === "context" && /Show more/.test(b.elements[0].text)), warn = at((b) => b.type === "context" && /^⚠️/.test(b.elements[0].text));
  assert.deepStrictEqual([cta, tables.length, warn > tables[2]], [3 + 1, 3, true], "only the fields and the Show more prompt above the fold; subscriptions, purchases, coupons, then warnings");
  assert.deepStrictEqual(blocks[tables[0]].rows.map((r) => r.map((c) => c.elements[0].elements[0].text)), [
    ["Subscription", "Price", "Status", "Renews / ends"],
    ["Grow Offer Plan", "$119/month", "Cancelling", "cancels Dec 4, 2026"],
    ["AI Creator Lab", "$27/month", "🟢 Active", "renews Dec 3, 2026"],
  ], "everything recurring first: the plan (Chargebee) and the Creator Lab membership (Stripe)");
  const cellText = (c) => c.elements[0].elements[0].text;
  assert.deepStrictEqual(blocks[tables[2]].rows.map((r) => r.map(cellText)), [
    ["Coupon", "Discount", "Status", "Ends / ended"],
    ["DCA Exclusive | 12 Months of Grow", "100% off, recurring for 12 months", "Expired", "Oct 4, 2026"],
  ], "a separate coupons table: removed from the subscription before its 12 months were up, so it ended at its last use");
  assert.ok(texts(blocks).includes("*🏷️ Coupons applied*"));
  assert.ok(t.includes("*🧾 Purchase history*"));
  const tbl = blocks.find((b) => b.type === "table" && b.rows[0][0].elements[0].elements[0].text === "Product");
  const read = (c) => { const e = c.elements[0].elements[0]; return [e.text, e.url || null, Boolean(e.style && e.style.strike), Boolean(e.style && e.style.bold)]; };
  assert.deepStrictEqual(tbl.rows.map((r) => r.map(read)), [
    [["Product", null, false, true], ["Spend", null, false, true], ["Purchased", null, false, true]],
    [["membership.io plan", sf.chargebeeInvoiceLink("105041"), false, false], ["$119", null, false, false], ["Nov 4, 2026", null, false, false]],
    [["AI Creator Lab Monthly", MIO_LINK("payments/pi_cl"), false, false], ["$27", null, false, false], ["Oct 3, 2026", null, false, false]],
    [["Creator Lab - Hook Lab workshop", MIO_LINK("payments/pi_ws"), true, false], ["$47", null, true, false], ["Sep 1, 2026", null, true, false]],
    [["Total", null, false, true], ["$146", null, false, true], ["after refunds", null, false, false]],
  ], "Product | Spend | Purchased, newest first; a refund is struck through across the row; ids only in links");
  assert.deepStrictEqual(tbl.column_settings, [{ is_wrapped: true }, { align: "right" }, { align: "left" }]);
  // The preview (modals can't hold a table): the same history as two-column fields, and the ticket as a field.
  const modal = sd.summaryBlocks({ facts: f, draft: {} });
  assert.ok(!modal.some((b) => b.type === "table"));
  assert.deepStrictEqual(modal.find((b) => b.fields && b.fields[0].text === "*Payments*").fields.slice(-4).map((x) => x.text), [`<${MIO_LINK("payments/pi_ws")}|Creator Lab - Hook Lab workshop> · Sep 1, 2026`, "~$47~ refunded", "*Total*", "*$146* after refunds"]);
  assert.ok(texts(modal).some((x) => x.startsWith("*🎫 Ticket*\n<")));
  assert.ok(!texts(modal).some((x) => x.includes("Show more")), "the preview has no fold, so no Show more prompt");
  const lines = sd.plainLines(f).join("\n");
  assert.match(lines, /Creator Lab: Member, \$27\/month, renews Dec 3, 2026/);
  assert.match(lines, /  Oct 3, 2026: \$27 AI Creator Lab Monthly\n  Sep 1, 2026: \$47 Creator Lab - Hook Lab workshop, refunded/);
  assert.doesNotMatch(lines, /<https|pi_|acct_/, "the model gets no links or ids");
  f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), mio: async () => { throw new Error("vault down"); } });
  assert.equal(f.mio.ok, false);
  assert.ok(f.warnings.some((w) => /Membership\.io Stripe unavailable \(vault down\)/.test(w)));
  assert.match(texts(sd.summaryBlocks({ facts: f, draft: {} }, { table: true })).join("\n"), /\*💰 Total spend\*\n\*\$119\*\n_incomplete: couldn't fully check Creator Lab_/);
});

test("a duplicate charge (same product, amount and day) is stated by code, on the card and to the model", async () => {
  // Orly's case: two $297 AI Creator Lab charges on Aug 20, one refunded (the model once missed the second).
  const raw = { ...MIO_RAW, charges: [
    { ...MIO_RAW.charges[1], id: "ch_a", pi: "pi_a", created: day("2026-08-20T15:00:00Z"), amount: 29700, refunded: 29700, what: "AI Creator Lab", link: MIO_LINK("payments/pi_a") },
    { ...MIO_RAW.charges[1], id: "ch_b", pi: "pi_b", created: day("2026-08-20T15:05:00Z"), amount: 29700, refunded: 0, what: "AI Creator Lab", link: MIO_LINK("payments/pi_b") },
  ], failed: [], byCategory: { creator_lab: 29700 }, directNetUsd: 297 };
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), mio: async () => raw });
  const dup = "2 × $297 AI Creator Lab on Aug 20, 2026 (1 refunded)";
  assert.match(sd.plainLines(f).join("\n"), new RegExp(`Possible duplicate charges \\(same product, amount and day, each a separate charge\\): ${dup.replace(/[$()×]/g, "\\$&")}`));
  assert.ok(!texts(sd.summaryBlocks({ facts: f, draft: {} }, { table: true })).some((x) => x.includes("Possible duplicate")), "on the card the table shows it; the note goes to the model only");
  const noDup = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), mio: async () => MIO_RAW });
  assert.doesNotMatch(sd.plainLines(noDup).join("\n"), /Possible duplicate/);
});

test("a Chargebee invoice is named by its plan and billing period, else its first line", () => {
  const withLines = (lines) => sf.chargebeeFacts({ ...DCA, invoices: [{ ...inv("105041", "2026-11-04T15:00:00Z", 119), lines }] }).invoices[0].what;
  assert.equal(withLines([{ description: "Grow Offer Plan", entityType: "plan_item_price", entityId: "grow-notrl-USD-Monthly", amount: 119 }]), "Grow Offer Plan (Monthly)");
  assert.equal(withLines([{ description: "Audience To Income Summit - All-Access Pass", entityType: "adhoc", entityId: "", amount: 47 }]), "Audience To Income Summit - All-Access Pass");
  assert.equal(withLines([{ description: "Extra hub", entityType: "addon_item_price", entityId: "hub-USD-Yearly" }, { description: "Scale", entityType: "plan_item_price", entityId: "scale-USD-Yearly" }]), "Scale (Yearly) + 1 more");
  assert.equal(withLines([]), null);
});

test("approve: charges grouped by where they're refunded, what's left after refunds, and the refund link", async () => {
  const snap = { ...DCA, invoices: [...DCA.invoices, inv("99001", "2026-05-04T15:00:00Z", 119)], credits: [{ id: "CN-9", customerId: "c1", date: day("2026-05-10T15:00:00Z"), total: 119, refunded: 119, status: "refunded", reason: "order_change", invoice: "99001", currency: "USD" }] };
  const tme = { accounts: [{ key: "tme", label: "TME", customers: 1, paid: 997, charges: 1, recent: [{ id: "ch_t", pi: "pi_t", amount: 99700, refunded: 0, currency: "usd", created: day("2026-02-01T15:00:00Z"), description: "TME+ annual" }] }], subscriptions: [], possible: [], shared: [], linked: [], partial: [], errors: [] };
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb([{ id: "c1" }], snap), assess: fakeAssess(tme), mio: async () => MIO_RAW });
  const esc = { ...ESC, facts: f, draft: { ...ESC.draft, customer_asked_for_refund: true } };
  const el = sd.decisionView({ kind: "approve", esc, version: 0 }).blocks.find((b) => b.block_id === "f_charge").element;
  assert.deepStrictEqual(el.option_groups.map((g) => [g.label.text, g.options.map((o) => o.value)]), [
    ["Membership.io plan: refund in Chargebee", ["cb|105041|119|USD"]],
    ["Creator Lab and other Membership.io Stripe: refund in Stripe", ["st|mio|pi_cl|27|USD"]],
    ["TME Stripe: refund in Stripe", ["st|tme|pi_t|997|USD"]],
    ["Not listed", ["other"]],
  ], "the refunded invoice and the refunded workshop aren't offered");
  assert.equal(el.type, "multi_static_select");

  let r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "cb|105041|119|USD" } }, f_amount_mode: { selected_option: { value: "full" } } }), esc);
  assert.match(r.decision.refund_link, /^https:\/\/[^/]+\/d\/invoices\/105041$/);
  const part = { ...esc, facts: { ...f, chargebee: { ...f.chargebee, invoices: [{ id: "105041", amount: 119, refunded: 112.05, refundable: 6.95, currency: "USD", date: day("2026-11-04T15:00:00Z") }] } } };
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "cb|105041|6.95|USD" } }, f_amount_mode: { selected_option: { value: "full" } } }), part);
  assert.deepStrictEqual([r.decision.amount, r.decision.charge_ref], [6.95, "membership.io plan, Nov 4, 2026, $6.95 left of $119 (Chargebee)"], "a partly refunded invoice says what's left");
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "st|mio|pi_cl|27|USD" } }, f_amount_mode: { selected_option: { value: "full" } } }), esc);
  assert.deepStrictEqual([r.decision.amount, r.decision.charge_ref, r.decision.refund_link], [27, "AI Creator Lab Monthly, Oct 3, 2026 (Stripe)", MIO_LINK("payments/pi_cl")]);
  assert.equal(sd.decisionReply({ ...r.decision, actor: "UANYONE" }, "UZYRA"), `✅ *Refund approved* · <@UZYRA>\n\n*Refund here:* <${MIO_LINK("payments/pi_cl")}|AI Creator Lab Monthly, Oct 3, 2026 (Stripe)>\n\n*Amount:* *$27*\n\n*Approved by:* <@UANYONE>`);
  // Refund and Cancel: the Stripe purchase's subscription, and the Chargebee invoice's subscription
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "st|mio|pi_cl|27|USD" } }, f_amount_mode: { selected_option: { value: "full" } }, f_cancel: { selected_options: [{ value: "cancel" }] } }), esc);
  assert.deepStrictEqual([r.decision.cancel_link, r.decision.cancel_label], [MIO_LINK("subscriptions/sub_cl"), "AI Creator Lab subscription (Stripe)"]);
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "cb|105041|119|USD" } }, f_amount_mode: { selected_option: { value: "full" } }, f_cancel: { selected_options: [{ value: "cancel" }] } }), esc);
  assert.match(r.decision.cancel_link, /\/d\/subscriptions\/s1$/);
  assert.equal(r.decision.cancel_label, "membership.io plan subscription (Chargebee)");
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "cb|105041|119|USD" } }, f_amount_mode: { selected_option: { value: "full" } } }), esc);
  assert.equal(r.decision.cancel_link, undefined, "no cancel link unless Cancel subscription is ticked");
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "st|tme|pi_t|997|USD" } }, f_amount_mode: { selected_option: { value: "partial" } }, f_amount: "1000" }), esc);
  assert.match(r.errors.f_amount, /More than the charge \(\$997\)/);
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "st|tme|pi_t|997|USD" } }, f_amount_mode: { selected_option: { value: "partial" } }, f_amount: "100" }), esc);
  assert.deepStrictEqual([r.decision.amount, r.decision.charge_ref, r.decision.refund_link], [100, "TME+ annual, Feb 1, 2026 (Stripe)", "https://dashboard.stripe.com/acct_1H1zSlHVmxAYi813/payments/pi_t"]);
  r = sd.readDecision("approve", vals({ f_charge: { selected_option: { value: "other" } }, f_amount_mode: { selected_option: { value: "full" } }, f_note: "NR SamCart order 123", f_amount: "50" }), esc);
  assert.equal(r.decision.refund_link, undefined);
  assert.equal(sd.decisionReply({ ...r.decision, actor: "UANYONE" }, "UZYRA"), "✅ *Refund approved* · <@UZYRA>\n\n*Refund here:* NR SamCart order 123 (no direct link, find it in Chargebee or Stripe)\n\n*Amount:* *$50*\n\n*Approved by:* <@UANYONE>");
  const labels = el.option_groups.flatMap((g) => g.options.map((o) => o.text.text));
  assert.deepStrictEqual(labels, ["⭐ $119 · Nov 4, 2026 · membership.io plan", "$27 · Oct 3, 2026 · AI Creator Lab Monthly", "$997 · Feb 1, 2026 · TME+ annual", "Another charge (describe below)"], "the picker shows values, dates and what, no ids; the suggested one starred");
});

test("a refund can cover several charges: their total, one Refund here line each, a Cancel here per subscription", async () => {
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), mio: async () => MIO_RAW });
  const esc = { ...ESC, facts: f };
  const two = { selected_options: [{ value: "cb|105041|119|USD" }, { value: "st|mio|pi_cl|27|USD" }] };
  const cancel = { selected_options: [{ value: "cancel" }] };
  let r = sd.readDecision("approve", vals({ f_charge: two, f_amount_mode: { selected_option: { value: "full" } }, f_cancel: cancel }), esc);
  assert.deepStrictEqual([r.decision.amount, r.decision.charges.length, r.decision.charges.map((c) => c.amount)], [146, 2, [119, 27]]);
  const reply = sd.decisionReply({ ...r.decision, actor: "UK" }, "UZYRA");
  assert.equal(reply, [
    "✅ *Refund and Cancel approved* · <@UZYRA>",
    `*Refund here:*\n• <${sf.chargebeeInvoiceLink("105041")}|membership.io plan, Nov 4, 2026 (Chargebee)> · $119\n• <${MIO_LINK("payments/pi_cl")}|AI Creator Lab Monthly, Oct 3, 2026 (Stripe)> · $27`,
    `*Cancel here:*\n• <${sf.chargebeeInvoiceLink("105041").replace("/invoices/105041", "/subscriptions/s1")}|membership.io plan subscription (Chargebee)>\n• <${MIO_LINK("subscriptions/sub_cl")}|AI Creator Lab subscription (Stripe)>`,
    "*Amount:* *$146* (2 charges)",
    "*Approved by:* <@UK>",
  ].join("\n\n"));
  assert.equal(sd.decisionLine({ ...r.decision, actor: "UK" }), "🟢 *Refund and Cancel* approved by <@UK>: *$146*, 2 charges", "the number of charges, no links");
  assert.match(sd.noteHtml("decision", { id: "E1", facts: f, draft: {}, permalink: null }, { decision: { ...r.decision, actor: "UK" }, names: { UK: "Karleigh" } }), /<p><b>Refund here:<\/b><br>• <a href="[^"]+">membership\.io plan, Nov 4, 2026 \(Chargebee\)<\/a> · \$119<br>• <a href="[^"]+">AI Creator Lab Monthly, Oct 3, 2026 \(Stripe\)<\/a> · \$27<\/p>/);
  // the 5% fee and a partial amount apply to the charges together
  r = sd.readDecision("approve", vals({ f_charge: two, f_amount_mode: { selected_option: { value: "fee" } } }), esc);
  assert.deepStrictEqual([r.decision.amount, r.decision.amount_note], [138.7, "full $146 minus 5% fee of $7.30"]);
  assert.match(sd.readDecision("approve", vals({ f_charge: two, f_amount_mode: { selected_option: { value: "partial" } }, f_amount: "$150" }), esc).errors.f_amount, /More than the charges \(\$146\)/);
  // nothing picked, or a listed charge plus one that isn't
  assert.match(sd.readDecision("approve", vals({ f_charge: { selected_options: [] }, f_amount_mode: { selected_option: { value: "full" } } }), esc).errors.f_charge, /Pick the charge/);
  const plus = sd.readDecision("approve", vals({ f_charge: { selected_options: [{ value: "cb|105041|119|USD" }, { value: "other" }] }, f_amount_mode: { selected_option: { value: "full" } } }), esc);
  assert.ok(plus.errors.f_note && /enter the total/.test(plus.errors.f_amount), "an unlisted charge needs a description and the total");
  // stored and read back from the database as JSON
  const { file, dir } = storeFile();
  const st = openStore(file);
  try {
    st.create({ id: "E1", draft_id: "d1", ticket_id: "T", initiator: "U1" });
    st.transition("E1", 0, "refund_approved", { ...sd.readDecision("approve", vals({ f_charge: two, f_amount_mode: { selected_option: { value: "full" } } }), esc).decision, actor: "UK" });
    assert.match(sd.decisionReply(st.decisions("E1")[0], "UZYRA"), /\*Refund here:\*\n• .+ · \$119\n• .+ · \$27/);
  } finally { st.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("store: an older database gains the refund link column, and decisions keep it", () => {
  const { file, dir } = storeFile();
  const Database = require("better-sqlite3");
  const old = new Database(file);
  old.exec("CREATE TABLE decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, escalation_id TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, status_from TEXT, status_to TEXT, comment TEXT, category TEXT, charge_ref TEXT, amount REAL, currency TEXT, scope TEXT, override_reason TEXT)");
  old.close();
  const s = openStore(file);
  try {
    s.create({ id: "E1", draft_id: "d1", ticket_id: "T", initiator: "U1" });
    s.transition("E1", 0, "refund_approved", { actor: "U2", action: "approve", amount: 27, refund_link: MIO_LINK("payments/pi_cl") });
    assert.equal(s.decisions("E1")[0].refund_link, MIO_LINK("payments/pi_cl"));
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("post: a status-colored card, values first, a history table, no ids in the text; Approve / Deny / Other / Open in HubSpot buttons", async () => {
  const f = await sf.gatherFacts({ ticketId: "51667054454", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
  const esc = { id: "E1", status: "pending_review", initiator: "UZYRA", created_at: Date.now(), snapshot_at: f.at, facts: f, draft: { issue: "refund request after the first full-price month", request: "The customer asks for a refund of $119.", reason: "Coupon ended.", review_requested: "Refund the $119 charge from Nov 4?" } };
  const msg = sd.postMessage(esc, []);
  assert.equal(msg.text, "Hi Karleigh and Success Team, escalating Yvette Erger's refund request after the first full-price month for review.");
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].color, "#EAB308", "pending review is yellow");
  const blocks = msg.attachments[0].blocks, t = texts(blocks);
  assert.equal(blocks[0].type, "header");
  assert.equal(blocks[0].text.text, "🚨 Success Escalation | Yvette Erger");
  assert.equal(t[1], "Refund request after the first full-price month");
  const facts = blocks.filter((b) => b.fields).map((b) => b.fields.map((x) => x.text));
  assert.deepStrictEqual(facts, [["*👤 Customer*\nYvette Erger\ny@example.com", "*💰 Total spend*\n*$119*"], [`${PLAN_LABEL}\nGrow Offer Plan, $119/month, cancels Dec 4, 2026`, `${TME_LABEL}\nNo`]], "two rows of label / value fields");
  assert.ok(!JSON.stringify(msg).includes("Membership.io plan"), "Membership.io in the label can't be auto-linked by Slack");
  assert.equal(blocks.filter((b) => b.type === "table").length, 3, "subscriptions, purchase history and coupons applied");
  for (const s of ["*💬 Customer request*\nThe customer asks for a refund of $119.", "*🔎 Reason*\nCoupon ended.", "*✅ Review requested*\nRefund the $119 charge from Nov 4?"]) assert.ok(t.includes(s), s);
  // the Reason's quote lines render as Slack quotes; customer text can't ping or link
  const q = sd.postMessage({ ...esc, draft: { ...esc.draft, reason: "The coupon ended.\n\n> \"<!channel> I was charged & want a refund\"\n\nOpen question: was it renewed?" } }, []);
  assert.ok(texts(q.attachments[0].blocks).includes("*🔎 Reason*\nThe coupon ended.\n\n> \"&lt;!channel&gt; I was charged &amp; want a refund\"\n\nOpen question: was it renewed?"));
  assert.ok(t.some((x) => /^🟡 \*Pending review\* · escalated by <@UZYRA> · E1 · data as of .* · Checked HubSpot, Chargebee and Stripe$/.test(x)));
  const visible = JSON.stringify(msg).replace(/<https?:[^|>]+\|/g, "<").replace(/"url":"[^"]+"/g, "");
  assert.ok(!/invoice 105041|\$119\.00|\b(pi|ch|acct|cus|sub)_\w/.test(visible), "no ids or .00 amounts in the visible text");
  const buttons = blocks.find((b) => b.type === "actions").elements;
  assert.deepStrictEqual(buttons.map((e) => [e.text.text, e.action_id, e.url || null]), [["Approve Refund", "succ_approve", null], ["Deny Refund", "succ_deny", null], ["Other", "succ_other", null], ["Open in HubSpot", "succ_open_hubspot", f.ticket.url]]);
  const more = sd.postMessage({ ...esc, status: "more_info" }, []).attachments[0];
  assert.equal(more.color, "#F97316");
  assert.ok(more.blocks.find((b) => b.type === "actions").elements.some((e) => e.action_id === "succ_reopen"));
  assert.equal(sd.postMessage({ ...esc, status: "refund_approved" }, []).attachments[0].color, "#16A34A");
  const pv = sd.previewView({ draftId: "d", esc: { ...esc, facts: { ...f, needsConfirm: true } }, where: "<#C1>" });
  assert.ok(pv.blocks.some((b) => b.block_id === "f_confirm" && !b.optional), "an ambiguous match must be confirmed");
  assert.equal(pv.submit.text, "Post escalation");
});

test("card status block goes right above the card's buttons and replaces an older one", () => {
  const blocks = [{ type: "section" }, { type: "context", block_id: "succ_status", elements: [] }, { type: "actions", elements: [] }];
  const out = se.withStatusBlock(blocks, "🚨 new");
  assert.deepStrictEqual(out.map((b) => b.block_id || b.type), ["section", "succ_status", "actions"]);
  assert.equal(out[1].elements[0].text, "🚨 new");
});

test("the escalation switch: test mode by default; a file the switch writes decides; the .env setting is the fallback", () => {
  const { file, dir } = storeFile();
  const sm = require("./successMode");
  const before = process.env.SUCCESS_MODE_FILE;
  process.env.SUCCESS_MODE_FILE = path.join(dir, "mode.json");
  try {
    delete process.env.SUCCESS_ESCALATION;
    assert.equal(sm.mode(), "test");
    process.env.SUCCESS_ESCALATION = "on";
    assert.equal(sm.mode(), "on", "no switch file yet: the .env setting");
    sm.set("test", "Brandon B");
    assert.equal(sm.mode(), "test", "the switch wins over .env");
    assert.equal(se.MODE(), "test");
    sm.set("on", "Brandon B");
    assert.deepStrictEqual([sm.mode(), se.MODE(), sm.read().by], ["on", "on", "Brandon B"]);
  } finally { delete process.env.SUCCESS_ESCALATION; if (before === undefined) delete process.env.SUCCESS_MODE_FILE; else process.env.SUCCESS_MODE_FILE = before; fs.rmSync(dir, { recursive: true, force: true }); }
  void file;
});

test("the switch on the DA's status message in #mio-agent-logs: a line and a button, redrawn on a press", () => {
  const ops = require("./ops/status");
  const s = { key: "da", title: "Mio DA", level: "up", lines: ["🟢 server up"], buttons: ["restart"], targets: {}, pending: [], checkedAt: Date.now() };
  let r = ops.renderAgent({ ...s, escalations: "test" });
  assert.match(r.blocks[0].text.text, /^🟢 \*Mio DA\*\n🚨 Success escalations: 🧪 \*test mode\* \(test cards in DMs only\)\n🟢 server up$/);
  let btn = r.blocks.find((b) => b.type === "actions").elements;
  assert.deepStrictEqual(btn.map((e) => [e.action_id, e.text.text]), [["ops_restart", "Restart"], ["ops_escalations", "Turn escalations on"]]);
  assert.deepStrictEqual(JSON.parse(btn[1].value), { agent: "da", to: "on" });
  assert.match(btn[1].confirm.text.text, /Every new ticket card gets 🚨 Escalate to Success/);
  r = ops.renderAgent({ ...s, escalations: "on" });
  assert.match(r.blocks[0].text.text, /Success escalations: 🟢 \*live\*/);
  assert.equal(r.blocks.find((b) => b.type === "actions").elements[1].text.text, "Turn escalations off");
  const redrawn = ops.withEscalations(ops.renderAgent({ ...s, escalations: "test" }).blocks, "on");
  assert.deepStrictEqual(redrawn, ops.renderAgent({ ...s, escalations: "on" }).blocks, "a press redraws the posted message to the new mode");
  assert.ok(!JSON.stringify(ops.renderAgent({ ...s, key: "tme", title: "TME Support Assistant" })).includes("escalations"), "only on the DA's message");
  assert.ok(!JSON.stringify(ops.buttonsFor({ ...s, level: "stopped", escalations: "test" })).includes("ops_escalations"), "a stopped DA can't answer the button");
});

test("pressing the switch: only the DA's admins; the mode flips at once, the change is told in the DA's thread, the message redrawn", async () => {
  const { dir } = storeFile();
  const before = process.env.SUCCESS_MODE_FILE;
  process.env.SUCCESS_MODE_FILE = path.join(dir, "mode.json");
  try {
    const handlers = {};
    const alerts = [];
    const app = { action: (id, fn) => { handlers[id] = fn; }, view: () => {}, client: null };
    se.register(app, { overrides: { alert: (level, text) => alerts.push([level, text]) } });
    const client = fakeClient();
    const ops = require("./ops/status");
    const posted = ops.renderAgent({ key: "da", title: "Mio DA", level: "up", lines: [], buttons: ["restart"], targets: {}, pending: [], escalations: "test", checkedAt: Date.now() });
    const press = (user, to) => handlers.ops_escalations({ ack: async () => {}, client, action: { value: JSON.stringify({ agent: "da", to }) }, body: { user: { id: user }, channel: { id: "C0C71HWMYP7" }, message: { ts: "5.5", text: "🟢 Mio DA", blocks: posted.blocks } } });
    await press("UNOTADMIN", "on");
    assert.equal(require("./successMode").mode(), "test", "not an admin: nothing changes");
    assert.match(client.calls.find((c) => c[0] === "ephemeral")[1].text, /Not allowed/);
    await press("U07EHN238HZ", "on");
    assert.equal(require("./successMode").mode(), "on");
    assert.equal(se.MODE(), "on", "the escalation flow sees it at once, no restart");
    assert.match(alerts[0][1], /^🚨 Success escalations turned \*on\* by Brandon B: new ticket cards get 🚨 Escalate to Success, and escalations post in <#C075KKQHSHW>\.$/);
    const upd = client.calls.filter((c) => c[0] === "update").pop()[1];
    assert.deepStrictEqual([upd.channel, upd.ts], ["C0C71HWMYP7", "5.5"]);
    assert.match(JSON.stringify(upd.blocks), /Turn escalations off/);
    await press("U07EHN238HZ", "test");
    assert.equal(require("./successMode").mode(), "test");
    assert.match(alerts[1][1], /^🧪 Success escalations back to \*test mode\* by Brandon B/);
  } finally { if (before === undefined) delete process.env.SUCCESS_MODE_FILE; else process.env.SUCCESS_MODE_FILE = before; fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- usage (successUsage.js): a stand-in Nova / PostHog / HubSpot shaped like the real replies ----
const novaField = (attribute, value, name) => ({ attribute, value, name: name || attribute });
const novaRow = (id, fields) => ({ id: { value: id }, fields: Object.entries(fields).map(([k, v]) => novaField(k, v)) });
function fakeUsageNova({ down = false } = {}) {
  const calls = [];
  const nova = async (p) => {
    calls.push(p);
    if (down) throw new Error("Nova: Unauthenticated.");
    if (p.startsWith("/nova-api/users?search=")) return { resources: [novaRow(7, { email: "y@example.com", name: "Yvette" })] };
    if (p.includes("viaResource=users")) return { resources: [novaRow(500, { name: "Other team", "owner->email": "boss@agency.com", role: "admin", quota: 3600, quota_used: 0, created_at: "2024-01-01 10:00:00" }), novaRow(89725, { name: "Yvette's team", "owner->email": "y@example.com", role: "Owner", quota: 900000, quota_used: 94971, created_at: "2025-11-12 18:27:58" })] };
    if (p === "/nova-api/teams/500") return { resource: { fields: [novaField("ComputedField", "cbOTHER", "Chargebee Customer ID")] } };
    if (p === "/nova-api/teams/89725") return { resource: { fields: [novaField("quota", 900000), novaField("quota_used", 94971), novaField("ComputedField", "c1", "Chargebee Customer ID"), novaField("ComputedField", "<p><b>Total Video(s) Uploaded : 83</b> Total Hour(s) : 27 Total Zoom Video(s) Uploaded : 4 Total Zoom Hour(s) Uploaded : 7 Total Vimeo Video(s) Uploaded : 0</p>", "Uploaded Video(s)")] } };
    if (p.startsWith("/nova-api/audiences/count?viaResource=teams&viaResourceId=89725")) return { count: 348 };
    if (p.includes("viaResource=teams&viaResourceId=89725&viaRelationship=hubs")) return { resources: [novaRow(46050, { title: "Ops Course", domain: "training.example.com", paymentgateway: null, created_at: "2026-01-15 22:22:16", updated_at: "2026-02-11 02:14:33", deleted_at: null }), novaRow(43373, { title: "Old hub", domain: null, paymentgateway: "Stripe", created_at: "2025-11-12 18:30:00", updated_at: "2025-12-03 10:00:00", deleted_at: "2026-01-01 10:00:00" })] };
    if (p === "/nova-api/hubs/46050") return { resource: { fields: [novaField("ComputedField", "22040 Seconds", "Total content length")] } };
    if (p === "/nova-api/hubs/43373") return { resource: { fields: [novaField("ComputedField", "720 Seconds", "Total content length")] } };
    throw new Error(`unexpected Nova read ${p}`);
  };
  return { nova, calls };
}
const fakePosthog = async (sql) => { assert.match(sql, /distinct_id = 'y@example\.com'/); assert.match(sql, /timestamp >= now\(\) - INTERVAL 190 DAY/); return { columns: ["day"], rows: [["2026-08-22"], ["2026-10-29"], ["2026-11-26"]] }; };
const fakeHsTickets = { call: async (p) => (p.includes("/associations/tickets") ? { results: [{ toObjectId: 111 }, { toObjectId: 222 }, { toObjectId: 51893655964 }] } : { results: [{ id: "111", properties: { subject: "Renewal question", createdate: "2026-08-25T15:00:00Z" } }, { id: "222", properties: { subject: "Login help", createdate: "2026-01-13T15:00:00Z" } }, { id: "51893655964", properties: { subject: "Cancellation and Refund Request", createdate: "2026-11-26T13:00:00Z" } }] }) };

test("usage: the billed team's members, content, hubs and tenure (Nova), app activity (PostHog), earlier tickets (HubSpot)", async () => {
  const { nova, calls } = fakeUsageNova();
  const u = await require("./successUsage").usageFacts({ email: "Y@example.com", chargebeeIds: ["c1"], contactId: "77", ticketId: "51893655964", ticketAt: Date.parse("2026-11-26T13:00:00Z") }, { nova, posthog: fakePosthog, hs: fakeHsTickets, now: () => Date.parse("2026-11-26T18:00:00Z") });
  assert.deepStrictEqual(u.errors, []);
  assert.equal(u.teams.length, 1, "the team billed on the Chargebee customer, not the other team this login is on");
  const t = u.teams[0];
  assert.deepStrictEqual([t.id, t.billed, t.hoursUsed, t.hoursPlan, t.videos, t.videoSources, t.members], [89725, true, 26.4, 250, 83, [{ source: "Zoom", count: 4 }], 348]);
  assert.deepStrictEqual([t.role, t.owner, t.chargebeeId, u.otherTeams], ["owner", null, "c1", [{ name: "Other team", role: "admin", owner: "boss@agency.com" }]], "her role, and the other account she's on");
  assert.deepStrictEqual(t.hubs.map((h) => [h.title, h.contentHours, Boolean(h.domain), h.payments, h.trashed]), [["Ops Course", 6.1, true, false, false], ["Old hub", 0.2, false, true, true]]);
  assert.deepStrictEqual(u.app.months.map((m) => [m.month, m.days]), [["2026-06", 0], ["2026-07", 0], ["2026-08", 1], ["2026-09", 0], ["2026-10", 1], ["2026-11", 1]]);
  assert.deepStrictEqual([u.app.lastBeforeTicket, u.app.lastAny], ["2026-10-29", "2026-11-26"], "the day they came to cancel isn't counted as use");
  assert.deepStrictEqual([u.tickets.count, u.tickets.latest.map((x) => x.subject)], [2, ["Renewal question", "Login help"]], "this ticket isn't an earlier one");
  assert.ok(calls.every((p) => p.startsWith("/nova-api/")), "Nova reads only");
});

test("usage: a PostHog failure is a short reason, never the query or the customer's email", () => {
  const { cleanPosthogError } = require("./successUsage");
  assert.equal(cleanPosthogError("posthog-ro: PostHog 504: Query has hit the max execution time before completing. See our docs for how to improve your query performance.\n", { message: "Command failed: node posthog-ro.mjs query SELECT ... distinct_id = 'y@example.com'" }), "PostHog took too long");
  assert.equal(cleanPosthogError("", { killed: true }), "PostHog took too long");
  assert.equal(cleanPosthogError("posthog-ro: PostHog 401: invalid key for y@example.com\n", null), "PostHog 401: invalid key for <email>");
  assert.equal(cleanPosthogError("", { message: "Command failed: node posthog-ro.mjs query SELECT toDate(timestamp) FROM events WHERE distinct_id = 'y@example.com'" }), "Command failed: node posthog-ro.mjs query");
});

test("usage: an outage is named, never shown as zero; an unsafe email never reaches the PostHog query", async () => {
  const { nova } = fakeUsageNova({ down: true });
  let asked = 0;
  const u = await require("./successUsage").usageFacts({ email: "o'brien@example.com" }, { nova, posthog: async () => { asked++; return { columns: ["day"], rows: [] }; } });
  assert.equal(asked, 0);
  assert.equal(u.teams.length, 0);
  assert.match(u.errors.join(" "), /account \(Nova\): Nova: Unauthenticated/);
  const rows = sd.usageRows({ usage: { ok: true, ...u } }).rows;
  assert.deepStrictEqual(rows, [{ label: "Account", value: "Unknown (Nova unavailable)" }]);
});

test("usage on the card: a Usage table and a Hubs table first under the fold; the preview and the model get the same", async () => {
  const { nova } = fakeUsageNova();
  const usage = (args) => require("./successUsage").usageFacts(args, { nova, posthog: fakePosthog, hs: fakeHsTickets, now: () => Date.parse("2026-11-26T18:00:00Z") });
  const hub = fakeHubspot({ fetchTicket: async (id) => ({ id, subject: "Cancellation and Refund Request", stageName: "New", senderEmail: "y@example.com", senderName: "Yvette", createdAt: "2026-11-26T13:00:00Z" }) });
  const f = await sf.gatherFacts({ ticketId: "51893655964", hubspot: hub, cb: fakeCb(), assess: fakeAssess(), usage });
  assert.ok(f.sources.some((x) => /^Usage: team 89725 \(Nova\), app activity \(PostHog\), earlier tickets \(HubSpot\)$/.test(x)));
  const blocks = sd.summaryBlocks({ facts: f, draft: {} }, { table: true });
  const read = (c) => { const e = c.elements[0].elements[0]; return e.style && e.style.strike ? `~${e.text}~` : e.text; };
  const tables = blocks.filter((b) => b.type === "table");
  assert.deepStrictEqual(tables[0].rows.map((r) => r.map(read)), [
    ["Also on", "Other team (admin, owner boss@agency.com)"],
    ["Members", "348"],
    ["Content", "26.4 of 250 hrs used · 83 videos (4 from Zoom)"],
    ["Hubs", "1 live, 1 trashed"],
    ["Customer since", "Nov 12, 2025"],
    ["App activity (days active)", "Jun 0 · Jul 0 · Aug 1 · Sep 0 · Oct 1 · Nov 1 · last active before this ticket: Oct 29, 2026"],
    ["Earlier tickets", "2 · latest Aug 25, 2026: Renewal question"],
  ]);
  assert.equal(tables[0].rows[6][1].elements[0].elements[0].url, sf.ticketLink("111"), "the latest earlier ticket links to HubSpot");
  assert.deepStrictEqual(tables[1].rows.map((r) => r.map(read)), [
    ["Hub", "Content", "Custom domain", "Payments", "Last edited"],
    ["Ops Course", "6.1 hrs", "Yes", "No", "Feb 10, 2026"],
    ["~Old hub~", "~0.2 hrs~", "~No~", "~Yes~", "~Dec 3, 2025~"],
  ], "a trashed hub is struck through");
  const order = blocks.map((b) => (b.type === "section" && b.text ? b.text.text : "")).filter((x) => /^\*(📊|🔁|🧾)/.test(x));
  assert.deepStrictEqual(order, ["*📊 Usage*", "*🔁 Subscriptions*", "*🧾 Purchase history*"], "usage first under the fold");
  assert.match(texts(sd.summaryBlocks({ facts: f, draft: {} })).join("\n"), /\*📊 Usage\*\nAlso on: Other team \(admin, owner boss@agency\.com\)\nMembers: 348\nContent: 26\.4 of 250 hrs used/);
  const lines = sd.plainLines(f).join("\n");
  assert.match(lines, /Usage:\n  Also on: Other team \(admin, owner boss@agency\.com\)\n  Members: 348\n  Content: 26\.4 of 250 hrs used · 83 videos \(4 from Zoom\)/);
  assert.match(lines, /  Hub "Old hub" \(trashed\): 0\.2 hrs content, custom domain no, payments set up, last edited Dec 3, 2025/);
  assert.match(sd.narrativePrompt({ facts: f }), /never say they didn't use it unless Usage shows 0 hours, 0 videos and no members/);
  // the lookup failing outright is a warning and an "unknown" row
  const bad = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), usage: async () => { throw new Error("timeout"); } });
  assert.ok(bad.warnings.some((w) => /Usage lookup unavailable \(timeout\)/.test(w)));
  assert.deepStrictEqual(sd.usageRows(bad).rows, [{ label: "Usage", value: "Unknown (the lookup failed)" }]);
});

test("usage: no creator account, but a member of a hub (a Creator Lab customer): named, not 'no account'", async () => {
  const nova = async (p) => {
    if (p.startsWith("/nova-api/users?search=")) return { resources: [] };
    if (p.startsWith("/nova-api/audiences?search=")) return { resources: [novaRow(9, { email: "y@example.com" }), novaRow(10, { email: "someone@else.com" })] };
    if (p.includes("viaResource=audiences&viaResourceId=9&viaRelationship=hubs")) return { resources: [novaRow(1, { title: "AI Creator Lab" })] };
    throw new Error(`unexpected Nova read ${p}`);
  };
  const u = await require("./successUsage").usageFacts({ email: "y@example.com" }, { nova, posthog: async () => ({ columns: ["day"], rows: [] }) });
  assert.deepStrictEqual(u.memberOf, ["AI Creator Lab"]);
  assert.deepStrictEqual(sd.usageRows({ usage: { ok: true, ...u } }).rows[0], { label: "Account", value: "No creator account for this email · member of 1 hub: AI Creator Lab" });
});

test("a very long history is shortened to stay under Slack's 10,000-character table limit; the Total still covers it all", async () => {
  const long = (n, i) => `${String.fromCharCode(65 + i)}`.repeat(n);
  const snap = { ...DCA, invoices: Array.from({ length: 10 }, (_, i) => ({ ...inv(String(70000 + i), `2026-0${(i % 9) + 1}-04T15:00:00Z`, 119), lines: [{ description: long(600, i), entityType: "plan_item_price", entityId: "p-USD-Monthly" }] })) };
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb([{ id: "c1" }], snap), assess: fakeAssess() });
  f.usage = { ok: true, teams: [{ id: 1, name: "T", since: null, hoursUsed: 1, hoursPlan: 50, videos: 1, videoSources: [], members: 2, moreHubs: 0, hubs: Array.from({ length: 6 }, (_, i) => ({ id: i, title: long(500, i), contentHours: 1, domain: null, payments: false, trashed: false, edited: null })) }], memberOf: [], app: null, tickets: null, errors: [] };
  const esc = { id: "E1", status: "pending_review", initiator: "U1", created_at: Date.now(), facts: f, draft: { issue: "refund request" } };
  const blocks = sd.postMessage(esc, []).attachments[0].blocks;
  let n = 0;
  for (const b of blocks.filter((x) => x.type === "table")) for (const r of b.rows) for (const c of r) for (const e of c.elements[0].elements) n += String(e.text || "").length + String(e.url || "").length;
  assert.ok(n <= 9000, `table cells ${n} characters`);
  const purchases = blocks.find((b) => b.type === "table" && b.rows[0][0].elements[0].elements[0].text === "Product");
  assert.equal(purchases.rows.length, 1 + 6 + 1, "header, 6 purchases, Total");
  assert.ok(texts(blocks).includes("and 4 older purchases, included in the total"));
  assert.equal(blocks.find((b) => b.type === "table" && b.rows[0][0].elements[0].elements[0].text === "Hub").rows.length, 1 + 3);
  const normal = sd.postMessage({ ...esc, facts: { ...f, usage: null, chargebee: { ...f.chargebee, invoices: f.chargebee.invoices.map((i) => ({ ...i, what: "Grow" })) } } }, []).attachments[0].blocks;
  assert.equal(normal.find((b) => b.type === "table" && b.rows[0][0].elements[0].elements[0].text === "Product").rows.length, 1 + 10 + 1, "a normal card still shows up to 12");
});

// A fake Slack Web API that records calls.
function fakeClient() {
  const calls = [];
  const rec = (name, ret) => async (a) => { calls.push([name, a]); return typeof ret === "function" ? ret(a) : ret; };
  return {
    calls,
    chat: { postMessage: rec("post", (a) => ({ channel: a.channel, ts: String(1000 + calls.length) })), update: rec("update", {}), getPermalink: rec("permalink", { permalink: "https://slack/p/1" }), postEphemeral: rec("ephemeral", {}) },
    conversations: { open: rec("open", { channel: { id: "D1" } }), history: rec("history", { messages: [{ text: "card", attachments: [{ color: "#16A34A", fallback: "f", blocks: [{ type: "section" }, { type: "actions", elements: [] }] }] }] }), replies: rec("replies", { messages: [] }) },
    users: { info: rec("users", { user: { profile: { real_name: "Brandon B" } } }) },
    auth: { test: rec("auth", { user_id: "UDA", bot_id: "BDA" }) },
  };
}

test("live flow: post once, sync the card and thread, note written once and retried on failure", async () => {
  const { file, dir } = storeFile();
  const s = openStore(file);
  se.useStore(s);
  try {
    const f = await sf.gatherFacts({ ticketId: "T1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
    let fail = true;
    const notes = [];
    const d = { log: () => {}, alert: () => {}, createNote: async (o) => { notes.push(o); if (fail) throw new Error("HubSpot 502"); return { id: "N1" }; } };
    const client = fakeClient();
    const { esc } = s.create({ id: "E1", draft_id: "d1", ticket_id: "T1", initiator: "UZYRA", created_at: Date.now(), snapshot_at: f.at, source_channel: "C0BER0XHD2S", source_ts: "9.1", card_channel: "C0BER0XHD2S", card_ts: "9.1", customer_email: f.email, facts: f, draft: { issue: "refund request", request: "r", reason: "x", review_requested: "y" } });
    const posted = await se.postEscalation(client, esc, d);
    assert.equal(posted.target_channel, "C075KKQHSHW");
    assert.equal(posted.permalink, "https://slack/p/1");
    const posts = client.calls.filter((c) => c[0] === "post");
    assert.equal(posts[0][1].channel, "C075KKQHSHW");
    assert.match(posts[1][1].text, /Success escalation E1: 🟡 \*Pending review\* · <https:\/\/slack\/p\/1\|View escalation>/);
    assert.equal(posts[1][1].thread_ts, "9.1");
    const cardUpdate = client.calls.find((c) => c[0] === "update" && c[1].ts === "9.1" && c[1].attachments);
    assert.equal(cardUpdate[1].attachments[0].color, "#16A34A");
    assert.deepStrictEqual(cardUpdate[1].attachments[0].blocks.map((b) => b.block_id || b.type), ["section", "succ_status", "actions"]);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].ticketId, "T1");
    assert.equal(s.note("E1:posted").status, "pending");
    fail = false;
    await se.retryNotes(d);
    await se.retryNotes(d);
    assert.equal(notes.length, 2, "retried once, then done");
    assert.equal(s.note("E1:posted").status, "done");
    // an approval updates the post, pings the agent who escalated with where to refund, updates the status line, notes it once
    const link = "https://searchie.chargebee.com/d/invoices/105041";
    const t = s.transition("E1", 0, "refund_approved", { actor: "UKARLEIGH", action: "approve", charge_ref: "membership.io plan, Nov 4, 2026 (Chargebee)", amount: 119, currency: "USD", refund_link: link });
    await se.afterDecision(client, t.esc, s.decisions("E1").slice(-1)[0], d);
    const reply = client.calls.filter((c) => c[0] === "post" && /^✅/.test(c[1].text || "")).pop()[1];
    assert.equal(client.calls.filter((c) => c[0] === "post").pop()[1].text, `📝 Note sent to HubSpot - <${f.ticket.url}|Open ticket>`, "one line in Slack once the note is in HubSpot");
    assert.equal(reply.text, `✅ *Refund approved* · <@UZYRA>\n\n*Refund here:* <${link}|membership.io plan, Nov 4, 2026 (Chargebee)>\n\n*Amount:* *$119*\n\n*Approved by:* <@UKARLEIGH>`);
    assert.equal(reply.thread_ts, posted.message_ts);
    const refreshed = client.calls.filter((c) => c[0] === "update" && c[1].ts === posted.message_ts).pop();
    assert.equal(refreshed[1].attachments[0].color, "#16A34A", "the card turns green on approval");
    assert.match(JSON.stringify(refreshed[1].attachments), /🟢 \*Refund\* approved by <@UKARLEIGH>: \*\$119\*, 1 charge/, "the card's decision history: a summary without links");
    assert.ok(client.calls.some((c) => c[0] === "update" && c[1].ts === s.get("E1").status_ts && /Refund approved, pending processing/.test(c[1].text)));
    assert.equal(notes.length, 3);
    assert.equal(notes[2].body, [
      "<p><b>Refund approved (E1)</b></p>",
      `<p><b>Refund here:</b> <a href="${link}">membership.io plan, Nov 4, 2026 (Chargebee)</a></p>`,
      "<p><b>Amount:</b> <b>$119</b></p>",
      "<p><b>Approved by:</b> Brandon B</p>",
      "<p><a href=\"https://slack/p/1\">Open the escalation in Slack</a></p>",
      "<p><i>Internal: never share spend or approval details with the customer.</i></p>",
    ].join(""), "the note: a title, the same few labelled lines, the link once");
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("test flow: posts in the tester's DM and shows HubSpot notes instead of writing them", async () => {
  const { file, dir } = storeFile();
  const s = openStore(file);
  se.useStore(s);
  try {
    const f = await sf.gatherFacts({ ticketId: "T1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
    let wrote = 0;
    const d = { log: () => {}, alert: () => {}, createNote: async () => { wrote++; return { id: "N" }; } };
    const client = fakeClient();
    const { esc } = s.create({ id: "E9", draft_id: "d9", ticket_id: "T1", test: true, initiator: "UBRANDON", created_at: Date.now(), snapshot_at: f.at, facts: f, draft: { issue: "refund request", request: "r", reason: "x", review_requested: "y" } });
    const posted = await se.postEscalation(client, esc, d);
    assert.equal(posted.target_channel, "D1");
    assert.equal(wrote, 0);
    const note = client.calls.filter((c) => c[0] === "post").pop()[1];
    assert.equal(note.text, `📝 Test: note not sent to HubSpot - <${f.ticket.url}|Open ticket>`);
    assert.match(client.calls.find((c) => c[0] === "post")[1].text, /^🧪 \*Test\* \(your DM only; nothing is written to HubSpot\)\. Hi Karleigh/);
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a failed post leaves no record behind, so the next click isn't a duplicate", async () => {
  const { file, dir } = storeFile();
  const s = openStore(file);
  se.useStore(s);
  try {
    const client = fakeClient();
    client.chat.postMessage = async (a) => { if (a.attachments) throw Object.assign(new Error("x"), { data: { error: "not_in_channel" } }); client.calls.push(["post", a]); return { ts: "1" }; };
    const f = await sf.gatherFacts({ ticketId: "T1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
    const { esc } = s.create({ id: "E5", draft_id: "d5", ticket_id: "T1", initiator: "U1", created_at: 1, source_channel: "C1", source_ts: "1.1", facts: f, draft: { issue: "i" } });
    assert.equal(await se.postEscalation(client, esc, { log: () => {} }), null);
    assert.equal(s.forTicket("T1"), null);
    assert.match(client.calls.find((c) => c[0] === "post")[1].text, /I'm not a member of <#C075KKQHSHW>/);
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- 🧩 Features (successFeatures.js): their setup, read as the team's owner ----
// The least a card needs: the real test ticket's Chargebee billing, nothing else.
const baseCardFacts = () => ({ at: Date.now(), ticket: { id: "1", url: sf.ticketLink("1") }, name: "Yvette Erger", email: "y@example.com", correspondence: [], chargebee: sf.chargebeeFacts(DCA), stripe: null, mio: null, usage: null, features: null, deals: null, warnings: [], verification: [], sources: [], matched: {} });
// What owner-read hands back for a team with two readable hubs and one on another team (files already redacted).
function featureFixture(dir) {
  const save = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, JSON.stringify(body)); return f; };
  const H1 = "AAAAAAAAAA", H2 = "BBBBBBBBBB";
  const reads = [
    { path: "hubs/{hub}?include=esp", hub: H1, file: save("01.json", { data: { esp: { mail_host: "smtp.example.com", mail_password: "[redacted]", is_enabled: true, credentials_failed_at: "2026-10-02T12:00:00.000000Z" }, hub_switchers: [{ id: 1 }], has_mobile_app: false } }) },
    { path: "hubs/{hub}?include=esp", hub: H2, file: save("02.json", { data: { esp: null, hub_switchers: [], has_mobile_app: true } }) },
    { path: "hubs/{hub}/attributes", hub: H1, file: save("03.json", { total: 3, data: [{}, {}, {}] }) },
    { path: "hubs/{hub}/attributes", hub: H2, file: save("04.json", { total: 0, data: [] }) },
    { path: "hubs/{hub}/discussion-category", hub: H1, file: save("05.json", { data: [{ is_default: true, access_level: "public" }, { is_default: false, access_level: "secret", segment_id: 5 }] }) },
    { path: "hubs/{hub}/discussion-category", hub: H2, file: save("06.json", { data: [{ is_default: true, access_level: "public" }] }) },
    { path: "hubs/{hub}/email-templates", hub: H1, error: "HTTP 500" },
    { path: "hubs/{hub}/email-templates", hub: H2, file: save("07.json", { data: [] }) },
    { path: "segments?limit=100", file: save("08.json", { total: 3, data: [
      { title: "VIP buyers", audiences_count: 12, created_at: "2026-03-01T12:00:00.000000Z", updated_at: "2026-09-14T12:00:00.000000Z", groups: [{ conditions: [{ condition: "tags" }, { condition: "27049" }] }] },
      { title: "Week 2 drip", audiences_count: 0, created_at: "2026-04-01T12:00:00.000000Z", updated_at: null, groups: [{ conditions: [{ condition: "date_registered" }] }] },
      { title: "Paid", audiences_count: 4, created_at: "2026-05-01T12:00:00.000000Z", groups: [{ conditions: [{ condition: "plans" }] }] }] }) },
    { path: "webhooks?limit=100", file: save("09.json", { data: [
      { url: "https://hooks.zapier.com/hooks/catch/1/abc", secret: "[redacted]", enabled: true, created_at: "2026-07-01T12:00:00Z", events: [{ event: "segment.audience.added" }] },
      { url: "https://hooks.zapier.com/hooks/catch/1/def", enabled: false, created_at: "2026-08-20T12:00:00Z", events: [] },
      { url: "https://hook.us1.make.com/xyz", enabled: true, created_at: "2026-06-01T12:00:00Z", events: [{ event: "audience.activity.added" }, { event: "hub.audience.onboarding_completed" }] }] }) },
    { path: "data/attributes?limit=100", file: save("10.json", { total: 33, data: [{ created_at: "2026-02-01T12:00:00Z" }] }) },
    { path: "achievements?limit=100", file: save("11.json", { total: 3, data: [{ enabled: true }, { enabled: false }, { enabled: false }] }) },
    { path: "playlists?limit=100", truncated: true, file: save("12.json", { total: 216, data: [{ scheduled_at: "2026-12-01 00:00:00", segments: [] }, { scheduled_at: null, segments: [{ id: 1 }] }] }) },
    { path: "team-invitations?limit=100", file: save("13.json", { data: [{ email: "owner@example.com", status: "accepted", last_seen_at: new Date(Date.now() - 5 * 864e5).toISOString() }, { email: "va@example.com", status: "accepted", last_seen_at: "2025-01-01T12:00:00Z" }, { email: "new@example.com", status: "pending" }] }) },
    { path: "audience/imports?limit=100", file: save("14.json", { total: 2, data: [{ status: "done", created_at: "2026-08-12T14:38:39.000000Z" }, { status: "failed", created_at: "2026-05-01T12:00:00Z" }] }) },
    { path: "connections", file: save("15.json", { data: [{ type: "zoom" }, { type: "local" }, { type: "graph" }, { type: "convertkit" }] }) },
    { path: "widgets", file: save("16.json", { total: 0, data: [] }) },
  ];
  return { ok: true, seconds: 9, hub: { id: 1, hash: H1 }, hubs: [{ id: 1, hash: H1, title: "Ops Course", readable: true }, { id: 2, hash: H2, title: "Members", readable: true }, { id: 3, hash: "CCCCCCCCCC", title: "Other", readable: false }], reads };
}
const ENTITLEMENTS = [["Segmenting", "true"], ["Audience Attributes", "true"], ["Achievements", "true"], ["Discussions", "true"], ["Custom Email Host", "true"], ["Custom Hub Onboarding", "true"], ["Team Accounts", "5"], ["Widgets", "Unlimited"], ["Hub Switcher", "true"], ["Playlist Scheduling", "true"], ["Send Email", "true"], ["Copilot", "false"]]
  .map(([feature_name, value]) => ({ feature_name, value, is_enabled: true })).concat([{ feature_name: "Webhooks", value: "true", is_enabled: false }]);

test("features: their setup counted from the owner's reads; no titles, emails, URLs or secrets kept", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feat-"));
  try {
    const x = require("./successFeatures").summarize(featureFixture(dir), (f) => JSON.parse(fs.readFileSync(f, "utf8")));
    assert.deepStrictEqual(x.segments, { count: 3, more: false, withMembers: 2, rules: ["tags", "member attributes", "signup date (drip)", "paid plans"], drip: 1, last: Date.parse("2026-09-14T12:00:00Z") });
    assert.deepStrictEqual([x.zapier.count, x.zapier.on, x.zapier.last], [2, 1, Date.parse("2026-08-20T12:00:00Z")], "Zapier hooks are zaps, not webhooks");
    assert.deepStrictEqual([x.webhooks.count, x.webhooks.on, x.webhooks.to, x.webhooks.events], [1, 1, { make: 1 }, ["member activity", "onboarding done"]]);
    assert.deepStrictEqual([x.attributes.count, x.achievements, x.playlists], [33, { count: 3, on: 1, more: false }, { count: 216, read: 2, scheduled: 1, locked: 1 }]);
    assert.deepStrictEqual([x.seats, x.imports], [{ count: 2, pending: 1, active30: 1 }, { count: 2, failed: 1, last: Date.parse("2026-08-12T14:38:39Z") }]);
    assert.deepStrictEqual([x.sources, x.kit, x.zapierApp, x.widgets], [["Zoom", "OneDrive"], true, false, { count: 0 }]);
    assert.deepStrictEqual(x.emailHost, [{ hub: "Ops Course", set: true, enabled: true, failingSince: Date.parse("2026-10-02T12:00:00Z") }, { hub: "Members", set: false, enabled: false, failingSince: null }]);
    assert.deepStrictEqual([x.switcher, x.mobileApp, x.questions, x.spaces, x.emails], [1, 1, { count: 3, hubs: 1 }, { count: 3, made: 1, secret: 1, locked: 1 }, { count: 0 }]);
    assert.deepStrictEqual([x.hubs, x.skippedHubs, x.errors], [2, 1, ["hub emails"]], "the hub on another team and the failed read are named, not counted as zero");
    assert.doesNotMatch(JSON.stringify(x), /hooks\.zapier|make\.com|catch|smtp\.example|redacted|@example|VIP buyers|Week 2|"Paid"/, "only counts and kinds leave the summary");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("features: one row per feature set up, the plan beside it, and one row for what the plan has that they never set up", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feat-"));
  try {
    const sfe = require("./successFeatures");
    const x = sfe.summarize(featureFixture(dir), (f) => JSON.parse(fs.readFileSync(f, "utf8")));
    const f = { features: { ok: true, ...x, plan: sfe.planFeatures(ENTITLEMENTS) } };
    const r = sd.featureRows(f);
    assert.deepStrictEqual(r.rows.map((x) => [x.label, x.value, x.plan]), [
      ["Segments", "3 segments, 2 with members · rules on tags, member attributes, signup date (drip), paid plans · last change Sep 14, 2026", "✓"],
      ["Automations", "1 drip segment (by signup date) · 1 scheduled playlist · Kit connected", "✓"],
      ["Zapier", "2 zaps (1 on) · last added Aug 20, 2026", ""],
      ["Webhooks", "1 webhook (1 on), 1 to Make · on member activity, onboarding done · last added Jun 1, 2026", "✗ Not in plan"],
      ["Segment-locked content", "1 playlist+, 1 space", "✓"],
      ["Audience attributes", "33 attributes · last added Feb 1, 2026", "✓"],
      ["Onboarding questions", "3 questions on 1 hub", "✓"],
      ["Achievements", "1 on, of 3", "✓"],
      ["Community spaces", "1 space made (1 secret)", "✓"],
      ["Custom email host", "⚠️ failing since Oct 2, 2026 (Ops Course)", "✓"],
      ["Member imports", "2 imports (1 failed) · last Aug 12, 2026", ""],
      ["Team seats", "2 people, 1 invite pending · 1 active in the last 30 days", "5"],
      ["Import sources", "Zoom, OneDrive", ""],
      ["Hub switcher", "on 1 hub", "✓"],
      ["Mobile app", "on 1 hub", ""],
    ]);
    assert.deepStrictEqual(r.unused, ["Hub emails", "Widgets"], "in the plan, never set up; a feature neither used nor in the plan isn't listed");
    assert.equal(r.note, "🧩 1 hub on another team not read · couldn't read hub emails");
    // On the card: under Usage, before Subscriptions, as a three-column table with the "Not set up" row last.
    const esc = { id: "E1", status: "pending_review", initiator: "U1", created_at: Date.now(), facts: { ...baseCardFacts(), ...f }, draft: { issue: "refund request" } };
    const blocks = sd.postMessage(esc, []).attachments[0].blocks;
    const heads = blocks.map((b) => (b.type === "section" && b.text ? b.text.text : "")).filter((t) => /^\*(📊|🧩|🔁|🧾)/.test(t));
    assert.deepStrictEqual(heads, ["*🧩 Features used*", "*🔁 Subscriptions*", "*🧾 Purchase history*"], "right under Usage (none here), before the billing tables");
    const read = (c) => c.elements[0].elements.map((e) => e.text).join("");
    const table = blocks.find((b) => b.type === "table" && read(b.rows[0][0]) === "Feature");
    assert.deepStrictEqual(table.rows[0].map(read), ["Feature", "Their setup", "Plan"]);
    assert.deepStrictEqual(table.rows[table.rows.length - 1].map(read), ["Not set up", "Hub emails, Widgets", "✓ in plan"]);
    assert.ok(table.rows.every((row) => row.every((c) => read(c).length > 0)), "no empty cell (Slack refuses them)");
    assert.ok(texts(blocks).includes("🧩 1 hub on another team not read · couldn't read hub emails"));
    // For the model: the same lines, and it may cite them.
    const lines = sd.plainLines(esc.facts).join("\n");
    assert.match(lines, /Features they set up \(read from their account\):\n  Segments: 3 segments, 2 with members/);
    assert.match(lines, /  Webhooks: .* \[plan: ✗ Not in plan\]/);
    assert.match(lines, /In their plan but never set up: Hub emails, Widgets/);
    assert.match(sd.narrativePrompt({ facts: esc.facts }), /use only the Usage and Features lines/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("features: read as the owner of the billed team's live hubs, files deleted after; failures are a short reason; a switch turns it off", async () => {
  const sfe = require("./successFeatures");
  const team = { id: 89725, name: "Ops", hubs: [{ id: 1, title: "Ops Course" }, { id: 2, title: "Old", trashed: true }, { id: 3, title: "Members" }, { id: 4, title: "A" }, { id: 5, title: "B" }, { id: 6, title: "C" }] };
  let seen = null;
  const ok = await sfe.featureFacts({ team }, { run: async (hubs, dir) => { seen = { hubs, dir }; const res = featureFixture(dir); res.hubs = res.hubs.slice(0, 2); return res; } });
  assert.deepStrictEqual(seen.hubs, [1, 3, 4, 5], "live hubs only, at most 4");
  assert.equal(fs.existsSync(seen.dir), false, "the owner's raw reads are deleted");
  assert.deepStrictEqual([ok.ok, ok.segments.count, ok.emailHost[0].hub], [true, 3, "Ops Course"]);
  // a file outside the run's folder is never read
  const outside = await sfe.featureFacts({ team }, { run: async (hubs, dir) => ({ ok: true, hub: { id: 1, hash: "AAAAAAAAAA" }, reads: [{ path: "segments?limit=100", file: "/etc/hosts" }] }) });
  assert.deepStrictEqual([outside.segments, outside.errors], [undefined, ["segments", "webhooks", "attributes", "achievements", "playlists", "team seats", "imports", "import sources", "widgets", "hub settings", "onboarding questions", "spaces", "hub emails"]], "unreadable, so named, not zero");
  const cases = [
    ["hub AAAA isn't readable as its owner (HTTP 403); the owner's active team may be another team, and switching it would change the customer's account, so stop here", "their account is switched to another team"],
    ["Nova session expired: run node ~/mio-da-server/src/novaReauth.js auto", "the Nova sign-in had expired"],
    ["CRITICAL: still impersonating — run node ~/mio-da-server/src/novaReauth.js auto before anything else", "the sign-out check failed (Nova needs a re-login)"],
    ["timed out", "it took too long"],
    ["Nova hub 12: HTTP 500 for team owner@example.com", "the lookup failed"],
  ];
  for (const [error, reason] of cases) assert.deepStrictEqual(await sfe.featureFacts({ team }, { run: async () => ({ ok: false, error }) }), { ok: false, reason, error }, error);
  assert.equal(sfe.reasonOf("hubs 1, 2 are on different teams: one team per run"), "their hubs are on different accounts");
  assert.deepStrictEqual(await sfe.featureFacts({ team: { hubs: [{ id: 2, trashed: true }] } }, { run: async () => assert.fail("no read without a live hub") }), { ok: false, reason: "no live hub to read" });
  process.env.SUCCESS_FEATURES = "off";
  try { assert.equal((await sfe.featureFacts({ team }, { run: async () => assert.fail("switched off") })).off, true); } finally { delete process.env.SUCCESS_FEATURES; }
  // On the card: a failure is one grey line; switched off shows nothing.
  assert.ok(texts(sd.summaryBlocks({ facts: { ...baseCardFacts(), features: { ok: false, reason: "the Nova sign-in had expired" } }, draft: {} }, { table: true })).includes("🧩 Features: couldn't read their setup (the Nova sign-in had expired)."));
  assert.ok(!texts(sd.summaryBlocks({ facts: { ...baseCardFacts(), features: { ok: false, off: true, reason: "x" } }, draft: {} }, { table: true })).some((t) => /Features/.test(t)));
});

test("features: gatherFacts reads them for the billed team once usage finds it, with the plan's entitlements from its subscription", async () => {
  let asked = null, sub = null;
  const usage = async () => ({ teams: [{ id: 7, billed: false, hubs: [] }, { id: 89725, billed: true, name: "Ops", hubs: [{ id: 1, title: "Ops Course" }] }], memberOf: [], app: null, tickets: null, errors: [] });
  const features = async ({ team }) => { asked = team.id; return { ok: true, hubs: 1, segments: { count: 2, more: false, withMembers: 1, rules: ["tags"], drip: 0, last: null }, errors: [] }; };
  const cb = { ...fakeCb(), entitlements: async (id) => { sub = id; return ENTITLEMENTS; } };
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb, assess: fakeAssess(), usage, features });
  assert.deepStrictEqual([asked, sub, f.features.ok, f.features.plan.segmenting, f.features.plan.webhooks], [89725, "s1", true, "true", undefined]);
  assert.ok(f.sources.some((s) => /^Features: their setup, read as the team's owner \(Nova, 1 hub\), plan entitlements \(Chargebee\)$/.test(s)));
  // the plan unknown (no subscription read): the Plan column says "?" rather than guessing
  const g = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), usage, features });
  assert.equal(g.features.plan, null);
  assert.equal(sd.featureRows(g).rows[0].plan, "?");
  // a features failure never stops the card
  const h = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), usage, features: async () => { throw new Error("boom"); } });
  assert.deepStrictEqual([h.features.ok, h.features.reason], [false, "the lookup failed"]);
});

// ---- the preview as a reply in the ticket card's thread (Brandon, 2026-11-26: "move it to a reply in the message so
// that the Support agent is not interrupted by a Slack popup") ----
function threadFlowRig(overrides = {}) {
  const { file, dir } = storeFile();
  const s = openStore(file);
  se.useStore(s);
  const handlers = {}, views = {};
  const app = { action: (id, fn) => { handlers[id] = fn; }, view: (id, fn) => { views[id] = fn; }, client: null };
  const narrate = async () => ({ issue: "refund request after the renewal", request: "The customer asks for a refund.", reason: "Charged $119 after the free year.", review_requested: "Refund the $119 charge from Nov 4, 2026?" });
  se.register(app, { overrides: { hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), mio: null, usage: null, features: null, narrate, createNote: async () => ({ id: "N1" }), alert: () => {}, ...overrides } });
  const client = fakeClient();
  client.views = { open: async (a) => { client.calls.push(["views.open", a]); return { view: { id: "V1" } }; } };
  const click = (id, value, { user = "UAGENT", ts = "9.1", thread_ts } = {}) => handlers[id]({ ack: async () => {}, client, body: { user: { id: user }, channel: { id: "CTICKETS" }, trigger_id: "TRIG", message: { ts, ...(thread_ts ? { thread_ts } : {}) }, actions: [{ value }] } });
  const submit = (id, view, user = "UAGENT") => views[id]({ ack: async () => {}, client, body: { user: { id: user }, view }, view });
  const lastUpdate = (ts) => client.calls.filter((c) => c[0] === "update" && (!ts || c[1].ts === ts)).pop()[1];
  return { s, dir, client, click, submit, lastUpdate, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const actionsOf = (msg) => msg.blocks.find((b) => b.type === "actions").elements;

test("Escalate to Success: no popup; the preview is a reply in the card's thread, posted from there, and becomes the status line", async () => {
  const r = threadFlowRig();
  try {
    await r.click("success_escalate", JSON.stringify({ t: "T1", test: 1 }));
    assert.ok(!r.client.calls.some((c) => c[0] === "views.open"), "no popup on the click");
    const loading = r.client.calls.find((c) => c[0] === "post")[1];
    assert.deepStrictEqual([loading.channel, loading.thread_ts], ["CTICKETS", "9.1"], "a reply in the card's thread");
    assert.match(loading.text, /^⏳ <@UAGENT> is escalating this to Success\. .*you can keep working, the preview appears here\.$/);
    const preview = r.lastUpdate();
    assert.equal(preview.channel, "CTICKETS");
    assert.match(preview.blocks[0].text.text, /^🚨 <@UAGENT>, the Success escalation is ready\. Nothing is posted until you click \*Post escalation\*: it will post to your DMs \(test\)\./);
    assert.deepStrictEqual(actionsOf(preview).map((e) => [e.text.text, e.action_id, e.style || ""]), [["Post escalation", "succ_preview_post", "primary"], ["✏️ Edit first", "succ_preview_edit", ""], ["Cancel", "succ_preview_cancel", ""]]);
    assert.ok(!actionsOf(preview)[0].confirm, "a clean account match needs no confirm box");
    const card = preview.attachments[0].blocks;
    assert.equal(card[0].type, "header", "the card exactly as it will post");
    assert.ok(!card.some((b) => b.block_id === "succ_actions" || b.block_id === "succ_meta"), "without Approve / Deny or the status line");
    const draftId = actionsOf(preview)[0].value;
    const at = { ts: preview.ts, thread_ts: "9.1" };

    await r.click("succ_preview_post", draftId, { ...at, user: "UOTHER" });
    assert.match(r.client.calls.filter((c) => c[0] === "ephemeral").pop()[1].text, /^Only <@UAGENT>, who started this escalation, can post, edit or cancel it\.$/);
    assert.equal(r.s.forTicket("T1", true), null, "someone else's click posts nothing");

    await r.click("succ_preview_edit", draftId, at);
    const form = r.client.calls.find((c) => c[0] === "views.open")[1];
    assert.deepStrictEqual([form.trigger_id, form.view.callback_id], ["TRIG", "success_post"], "the form only when asked for");

    await r.click("succ_preview_post", draftId, at);
    const esc = r.s.forTicket("T1", true);
    assert.ok(esc && esc.message_ts, "posted");
    assert.equal(esc.target_channel, "D1", "a test goes to the agent's DMs");
    assert.equal(esc.status_ts, preview.ts, "the preview reply is now the status line");
    const status = r.lastUpdate(preview.ts);
    assert.match(status.text, /^🚨 Success escalation ESC-\w+: 🟡 \*Pending review\* · <https:\/\/slack\/p\/1\|View escalation>$/);
    assert.deepStrictEqual([status.blocks, status.attachments], [[], []], "its card and buttons are gone");

    const posts = r.client.calls.filter((c) => c[0] === "post").length;
    await r.click("succ_preview_post", draftId, at);
    await r.submit("success_post", { private_metadata: JSON.stringify({ draftId }), state: { values: {} } });
    assert.equal(r.client.calls.filter((c) => c[0] === "post").length, posts, "a second Post, or the form after it, posts nothing");
    assert.match(r.client.calls.filter((c) => c[0] === "ephemeral").pop()[1].text, /^Already posted: <https:\/\/slack\/p\/1\|View escalation>$/);
    assert.match(r.lastUpdate(preview.ts).text, /^🚨 Success escalation/, "and the status line stays");

    // Escalate again: already escalated, said in the thread, with Update / New / Leave it.
    await r.click("success_escalate", JSON.stringify({ t: "T1", test: 1 }));
    assert.ok(!r.client.calls.some((c) => c[0] === "views.open" && c[1].view.callback_id === "success_dup"), "still no popup");
    const dup = r.client.calls.filter((c) => c[0] === "post").pop()[1];
    assert.equal(dup.thread_ts, "9.1");
    assert.match(dup.text, /^🚨 This ticket was already escalated to Success .* by <@UAGENT>: 🟡 \*Pending review\* · <https:\/\/slack\/p\/1\|View escalation>\.$/);
    assert.deepStrictEqual(actionsOf(dup).map((e) => e.action_id), ["succ_dup_update", "succ_dup_new", "succ_dup_cancel"]);
    const dupValue = actionsOf(dup)[0].value, dupTs = String(1000 + r.client.calls.findIndex((c) => c[1] === dup) + 1); // fakeClient: ts = 1000 + calls so far
    // Update: the same reply turns into a preview in update mode; posting it updates the escalation in place.
    await r.click("succ_dup_update", dupValue, { ts: dupTs, thread_ts: "9.1" });
    const upd = r.lastUpdate(dupTs);
    assert.deepStrictEqual(actionsOf(upd).map((e) => e.text.text), ["Update escalation", "✏️ Edit first", "Cancel"]);
    await r.click("succ_preview_post", actionsOf(upd)[0].value, { ts: dupTs, thread_ts: "9.1" });
    assert.equal(r.s.decisions(esc.id).slice(-1)[0].action, "update");
    assert.match(r.lastUpdate(dupTs).text, /^🔄 <@UAGENT> updated the Success escalation with fresh data · <https:\/\/slack\/p\/1\|View escalation>\.$/);
    // New escalation…: a small form for the reason (pre-set to "new"), and the preview comes back in the thread.
    await r.click("succ_dup_new", dupValue, { ts: dupTs, thread_ts: "9.1" });
    const dform = r.client.calls.filter((c) => c[0] === "views.open").pop()[1].view;
    assert.equal(dform.callback_id, "success_dup");
    assert.equal(dform.blocks[1].element.initial_option.value, "new");
    await r.submit("success_dup", { private_metadata: dform.private_metadata, state: { values: { f_choice: { v: { selected_option: { value: "new" } } }, f_new_reason: { v: { value: "Customer sent a second charge" } } } } });
    const again = r.lastUpdate(dupTs);
    assert.equal(actionsOf(again)[0].text.text, "Post escalation", "a new preview, on the same reply");
    // Cancel
    await r.click("succ_preview_cancel", actionsOf(again)[0].value, { ts: dupTs, thread_ts: "9.1" });
    assert.equal(r.lastUpdate(dupTs).text, "✖️ <@UAGENT> cancelled the Success escalation. Nothing was posted.");
  } finally { r.done(); }
});

test("thread preview: an ambiguous account match is confirmed on Post (no ids shown); a failed build says so in the reply", async () => {
  const two = threadFlowRig({ cb: fakeCb([{ id: "c1" }, { id: "c2" }]) });
  try {
    await two.click("success_escalate", JSON.stringify({ t: "T2", test: 1 }));
    const post = actionsOf(two.lastUpdate())[0];
    assert.equal(post.confirm.title.text, "Check the account match");
    assert.match(post.confirm.text.text, /^Chargebee: 2 customers on y@example\.com; totals combine them\. Confirm they're all this customer\.\n\nPost only if that is right\.$/);
    assert.deepStrictEqual([post.confirm.confirm.text, post.confirm.deny.text], ["They match, post", "Go back"]);
    assert.doesNotMatch(JSON.stringify(two.lastUpdate().blocks), /\bc1\b|\bc2\b/, "no customer ids in the preview's text");
  } finally { two.done(); }
  const bad = threadFlowRig({ hubspot: { ...fakeHubspot(), fetchTicket: async () => { throw new Error("HubSpot 503"); } }, narrate: async () => { throw new Error("model down"); } });
  try {
    await bad.click("success_escalate", JSON.stringify({ t: "T3", test: 1 }));
    assert.match(bad.lastUpdate().text, /^⚠️ Couldn't build the Success escalation \(model down\)\. Nothing was posted; click 🚨 Escalate to Success again in a minute\.$/);
    assert.deepStrictEqual([bad.lastUpdate().blocks, bad.lastUpdate().attachments], [[], []]);
  } finally { bad.done(); }
});


// ---- who is writing in (Brandon, 2026-11-26: "if the escalated account is a team member or associated with a
// different account") ----
test("account: a team admin writing in for the owner's account: named on the card, the owner's billing through the team, confirmed before posting", async () => {
  assert.deepStrictEqual([["Owner", "x@a.com", "y@a.com"], ["admin", "boss@a.com", "y@a.com"], ["", "y@a.com", "y@a.com"], ["", "boss@a.com", "y@a.com"]].map(([role, owner, email]) => require("./successUsage").roleOf({ f: { role, "owner->email": owner } }, email)), ["owner", "admin", "owner", "member"]);
  const team = (o) => ({ id: 500, name: "Agency team", billed: false, role: "admin", owner: "boss@agency.com", chargebeeId: "cbOTHER", since: null, hoursUsed: 3, hoursPlan: 250, videos: 4, videoSources: [], members: 12, hubs: [], moreHubs: 0, ...o });
  const usage = (t, others = []) => async () => ({ teams: [t], otherTeams: others, memberOf: [], app: null, tickets: null, errors: [] });
  let asked = null;
  const cbNone = { findCustomersByEmail: async () => [], billingSnapshot: async (ids) => { asked = ids; return DCA; } };
  const f = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: cbNone, assess: fakeAssess(), usage: usage(team()) });
  assert.deepStrictEqual(asked, ["cbOTHER"], "no Chargebee account of their own: the team's, the owner's");
  assert.deepStrictEqual([f.account.role, f.account.team, f.account.owner, f.account.billing, f.chargebee.throughTeam, f.needsConfirm], ["admin", "Agency team", "boss@agency.com", "owner", true, true]);
  assert.deepStrictEqual(f.verification.filter((v) => /^(Account|Chargebee):/.test(v)), [
    "Account: y@example.com is a team admin on Agency team, not its owner; the owner is boss@agency.com. Billing and refunds belong to the owner's account. Confirm the owner asked for this.",
    "Chargebee: no account on y@example.com; the billing shown is the team owner's, boss@agency.com, found through the team. Needs verification.",
  ], "and the earlier 'no customer found' line is gone");
  const blocks = sd.summaryBlocks({ facts: f, draft: {} }, { table: true });
  const fields = blocks.filter((b) => b.fields).flatMap((b) => b.fields.map((x) => x.text));
  assert.equal(fields[0], "*👤 Customer*\nYvette Erger\ny@example.com\n👥 Team admin on Agency team, owner boss@agency.com");
  assert.match(fields[1], /\n_the team owner's account_$/);
  assert.deepStrictEqual(sd.usageRows(f).rows[0], { label: "Account role", value: "Team admin on Agency team, not the owner · owner boss@agency.com · billing shown is the owner's" });
  assert.match(sd.plainLines(f).join("\n"), /  Account role: Team admin on Agency team, not the owner/);
  assert.match(sd.narrativePrompt({ facts: f }), /never call them the account owner or say they paid/);
  const post = sd.previewReply({ draftId: "d", esc: { id: null, test: true, facts: f, draft: { issue: "refund request" }, initiator: "U1", status: "pending_review", created_at: Date.now() }, where: "x" }).blocks.find((b) => b.type === "actions").elements[0];
  assert.match(post.confirm.text.text, /^Account: y@example\.com is a team admin on Agency team, not its owner; the owner is boss@agency\.com\./, "the email isn't dropped like an id");

  // With a Chargebee account of their own that isn't the team's: their billing, flagged.
  const g = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), usage: usage(team()) });
  assert.deepStrictEqual([g.account.billing, g.chargebee.throughTeam, g.needsConfirm], ["their own", undefined, true]);
  assert.ok(g.verification.includes("Chargebee: the billing shown is y@example.com's own Chargebee account, not the team's; the team is billed to its owner. Needs verification."));
  // They pay for it without owning it: said, not blocked.
  const h = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), usage: usage(team({ billed: true, chargebeeId: "c1" })) });
  assert.deepStrictEqual([h.account.billing, h.needsConfirm], ["theirs", false]);
  assert.equal(sd.usageRows(h).rows[0].value, "Team admin on Agency team, not the owner · owner boss@agency.com · they pay for it");
  // An owner whose team is billed to another Chargebee customer, and who is on another account too.
  const o = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), usage: usage(team({ role: "owner", owner: null, chargebeeId: "cbZ" }), [{ name: "Client hub", role: "admin", owner: "client@x.com" }, { name: "Side project", role: "owner", owner: null }]) });
  assert.deepStrictEqual([o.account.billing, o.needsConfirm], ["another account", true]);
  assert.deepStrictEqual(sd.usageRows(o).rows.slice(0, 2), [
    { label: "Account role", value: "Owner · this team is billed to another Chargebee customer than the one on their email" },
    { label: "Also on", value: "Client hub (admin, owner client@x.com); Side project (owner)" },
  ]);
  assert.ok(!sd.summaryBlocks({ facts: o, draft: {} }, { table: true }).filter((b) => b.fields).some((b) => b.fields.some((x) => /👥/.test(x.text))), "an owner gets no role line");
  // The plain owner: nothing added.
  const plainOwner = await sf.gatherFacts({ ticketId: "1", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), usage: usage(team({ role: "owner", owner: null, billed: true, chargebeeId: "c1" })) });
  assert.deepStrictEqual([plainOwner.needsConfirm, sd.usageRows(plainOwner).rows[0].label], [false, "Members"]);
});

// ---- "@Mio DA escalate this" (Brandon, 2026-11-26: "Most cases the agent will actually ping the DA to do an
// 'escalate' action because they cant see the Escalate to Success button because its obscured by Show More") ----
test("escalate by mention: what counts as asking for one (the real asks from the log), and what doesn't", () => {
  const yes = ["escalate to billing team for a refund request", "check billing and generate an escalation", "please generate an escalation for refund approval.", "draft escalation thread", "draft escalation", "Draft an escalation I can  take internally, listing the data you found", "escalate this", "can you escalate this to success?", "Escalate", "Hey, please escalate. Customer wants a refund", "do a success escalation"];
  const no = ["make a response saying that it's has already been escalated", "status on SRCH-7686? is it worth escalating or any recent progress?", "should we escalate this?", "do we need an escalation?", "escalate to dev", "escalate this bug to engineering", "draft a reply saying we escalated it", "what is the escalation process?", "is this worth an escalation?", "write a response about the escalation", "has this been escalated already?", ""];
  assert.deepStrictEqual(yes.filter((t) => !se.escalateIntent(t)), [], "missed");
  assert.deepStrictEqual(no.filter((t) => se.escalateIntent(t)), [], "wrongly taken as an escalation");
});

test("escalate by mention: in a ticket thread, the DA's 'Requesting' line becomes the preview, with the agent's words and the thread's analysis", async () => {
  const { file, dir } = storeFile();
  const s = openStore(file);
  se.useStore(s);
  const before = process.env.SUCCESS_MODE_FILE;
  process.env.SUCCESS_MODE_FILE = path.join(dir, "mode.json");
  try {
    const link = "https://app.hubspot.com/contacts/123/record/0-5/51884270370";
    const thread = [
      { ts: "9.1", bot_id: "BDA", text: "New ticket", blocks: [{ type: "section", text: { type: "mrkdwn", text: `<${link}|Ticket>` } }, { type: "actions", elements: [{ type: "button", action_id: "success_escalate", value: "51884270370" }] }] },
      { ts: "9.2", bot_id: "BDA", text: "The customer was charged $119 on Nov 4 after the free year ended." },
      { ts: "9.3", user: "UAGENT", text: "<@UDA> escalate to billing team for a refund request" },
    ];
    let dossier = null;
    const overrides = { hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess(), mio: null, usage: null, features: null, alert: () => {}, narrate: async (a) => { dossier = a.dossier; return { issue: "refund request", request: "r", reason: "x", review_requested: "y" }; } };
    const client = fakeClient();
    client.conversations.replies = async () => ({ messages: thread });
    const at = { channel: "CSUP", ts: "9.4" };
    const ask = "escalate to billing team for a refund request";
    const run = (c = client) => se.fromMention({ client: c, channel: "CSUP", rootTs: "9.1", user: "UAGENT", ask, at, overrides });

    assert.equal(await run(), false, "escalations in test mode: not handled, the DA answers as usual");
    assert.equal(client.calls.length, 0);
    require("./successMode").set("on", "test");

    assert.equal(await run(), true);
    const updates = client.calls.filter((c) => c[0] === "update" && c[1].ts === "9.4").map((c) => c[1]);
    assert.match(updates[0].text, /^⏳ <@UAGENT> is escalating this to Success\./);
    const preview = updates[updates.length - 1];
    assert.equal(actionsOf(preview)[0].action_id, "succ_preview_post", "the 'Requesting Mio DA' line is now the preview");
    const dr = s.getDraft(actionsOf(preview)[0].value);
    assert.deepStrictEqual([dr.ticketId, dr.user, dr.test, dr.card, dr.source, dr.preview], ["51884270370", "UAGENT", false, { channel: "CSUP", ts: "9.1" }, { channel: "CSUP", ts: "9.1" }, at], "the ticket card at the root keeps its status line");
    assert.match(dossier, /The customer was charged \$119 on Nov 4/);
    assert.match(dossier, /THE AGENT ASKED: escalate to billing team for a refund request$/);

    // Already escalated: the notice, with Update / New / Leave it, in the same place.
    s.create({ id: "E9", draft_id: "d9", ticket_id: "51884270370", initiator: "UKARLEIGH", created_at: Date.now(), snapshot_at: Date.now(), facts: { ticket: { url: link } }, draft: {} });
    s.setFields("E9", { permalink: "https://slack/p/9", message_ts: "1.1", target_channel: "C075KKQHSHW" });
    const c2 = fakeClient();
    c2.conversations.replies = async () => ({ messages: thread });
    assert.equal(await run(c2), true);
    const notice = c2.calls.filter((c) => c[0] === "update").pop()[1];
    assert.match(notice.text, /^🚨 This ticket was already escalated to Success .* by <@UKARLEIGH>: .*<https:\/\/slack\/p\/9\|View escalation>\.$/);
    assert.deepStrictEqual(actionsOf(notice).map((e) => e.action_id), ["succ_dup_update", "succ_dup_new", "succ_dup_cancel"]);
    assert.equal(JSON.parse(actionsOf(notice)[0].value).n, ask, "the agent's ask rides along to Update");

    // No HubSpot ticket in the thread: said, nothing built.
    const c3 = fakeClient();
    c3.conversations.replies = async () => ({ messages: [{ ts: "9.1", user: "UAGENT", text: "customer wants a refund" }] });
    assert.equal(await run(c3), true);
    assert.equal(c3.calls.filter((c) => c[0] === "update").pop()[1].text, "🚨 I can't find a HubSpot ticket in this thread, and a Success escalation needs one. Paste the ticket link here and ask me again.");
  } finally { if (before === undefined) delete process.env.SUCCESS_MODE_FILE; else process.env.SUCCESS_MODE_FILE = before; fs.rmSync(dir, { recursive: true, force: true }); }
});


// ---- the charge in question, pre-selected in the Approve form (Karleigh, 2026-11-30: "can we have one highlighted so
// i know what one you guys are specifically looking for? ... a suggested one first but the option to change it") ----
test("approve: the charge the escalation is about is pre-selected and starred; the approver can still change it", () => {
  const charges = {
    chargebee: { invoices: [
      { id: "105041", amount: 119, currency: "USD", date: day("2026-11-04T15:00:00Z"), what: "Grow Monthly" },
      { id: "104000", amount: 119, currency: "USD", date: day("2026-10-04T15:00:00Z"), what: "Grow Monthly" },
      { id: "103000", amount: 119, currency: "USD", date: day("2026-09-04T15:00:00Z"), what: "Grow Monthly" },
    ] },
    mio: { payments: [{ id: "pi_cl", amount: 297, refunded: 0, refundable: 297, currency: "USD", date: day("2026-11-20T15:00:00Z"), what: "AI Creator Lab bundle upgrade" }] },
    name: "Yvette",
  };
  const form = (draft) => {
    const v = sd.decisionView({ kind: "approve", esc: { ...ESC, facts: charges, draft: { issue: "refund request", request_type: "refund", ...draft } }, version: 0 });
    const el = v.blocks.find((b) => b.block_id === "f_charge").element;
    return { picked: (el.initial_options || []).map((o) => o.value), starred: el.option_groups.flatMap((g) => g.options).filter((o) => o.text.text.startsWith("⭐ ")).map((o) => o.value), line: texts(v.blocks).find((t) => t.startsWith("⭐ *Pre-selected:*")) || null, el };
  };
  // 1. Named in Review requested (amount + date), even when a newer charge exists.
  let r = form({ review_requested: "Refund the $119 charge from Oct 4, 2026 for Grow Monthly?" });
  assert.deepStrictEqual([r.picked, r.starred], [["cb|104000|119|USD"], ["cb|104000|119|USD"]]);
  assert.equal(r.line, "⭐ *Pre-selected:* $119 · Oct 4, 2026 · Grow Monthly (named in the review requested). Change it if a different charge is being refunded.");
  assert.deepStrictEqual(r.el.initial_options, r.el.option_groups[0].options.filter((o) => o.value === "cb|104000|119|USD"), "Slack needs the very same option objects");
  // a long month name and a fee amount next to the charge's own amount
  r = form({ review_requested: "Refund $282.15 (the full $297 minus a 5% fee) of the November 20, 2026 Creator Lab charge?" });
  assert.deepStrictEqual(r.picked, ["st|mio|pi_cl|297|USD"]);
  // 2. The model's refund_charges when the review sums several ("the last 3 months").
  r = form({ review_requested: "Refund $357 for the last 3 months of Grow?", refund_charges: [{ amount: 119, date: "Nov 4, 2026" }, { amount: 119, date: "Oct 4, 2026" }, { amount: 119, date: "Sep 4, 2026" }] });
  assert.deepStrictEqual(r.picked, ["cb|105041|119|USD", "cb|104000|119|USD", "cb|103000|119|USD"]);
  assert.match(r.line, /\(the charges the request is about\)\./);
  // An amount alone: the newest charge with it ("the $119 monthly charge" with three of them: Nov 4).
  assert.deepStrictEqual(form({ review_requested: "Refund the $297 upgrade?" }).picked, ["st|mio|pi_cl|297|USD"]);
  assert.deepStrictEqual(form({ review_requested: "Refund the $119 monthly charge?" }).picked, ["cb|105041|119|USD"]);
  // 3. Nothing matches a real charge (an invented one): for a refund request, the latest charge, said so.
  r = form({ review_requested: "Refund the $450 charge from Nov 4, 2026?", refund_charges: [{ amount: 450, date: "Nov 4, 2026" }] });
  assert.deepStrictEqual(r.picked, ["st|mio|pi_cl|297|USD"], "never a charge that isn't in the list");
  assert.match(r.line, /\(the latest charge; the request doesn't name one\)\./);
  // Not a refund request and no charge named (a plan change: ESC-MX3RI8GVFD05, 23 charges): nothing pre-selected, said so.
  r = form({ request_type: "upgrade", customer_asked_for_refund: false, review_requested: "Success needs to decide whether to recommend moving Bonny from her legacy Business plan to a current plan." });
  assert.deepStrictEqual([r.picked, r.starred, r.line], [[], [], null]);
  const v2 = sd.decisionView({ kind: "approve", esc: { ...ESC, facts: charges, draft: { issue: "plan change", request_type: "upgrade", review_requested: "Move her to a current plan?" } }, version: 0 });
  assert.ok(texts(v2.blocks).includes("Nothing pre-selected: this request doesn't name a charge to refund."));
  // Nothing refundable: no suggestion, no line.
  const none = sd.decisionView({ kind: "approve", esc: { ...ESC, facts: { name: "Y" }, draft: { issue: "x" } }, version: 0 });
  assert.equal(none.blocks.find((b) => b.block_id === "f_charge").element.initial_options, undefined);
  assert.ok(!texts(none.blocks).some((t) => /Pre-selected/.test(t)));
  // The model's picks are kept as amount + date only.
  const n = sd.parseNarrative(JSON.stringify({ issue: "refund request", request: "r", refund_charges: [{ amount: "119", date: "Nov 4, 2026", id: "105041" }, { amount: 0, date: "x" }, "junk"] }));
  assert.deepStrictEqual(n.refund_charges, [{ amount: 119, date: "Nov 4, 2026" }]);
  assert.match(sd.narrativePrompt({ facts: { correspondence: [], warnings: [], verification: [], ticket: {}, chargebee: null } }), /refund_charges: the charge or charges a refund would cover/);
});

// ---- the paying account on the sender's company domain (Brandon, 2026-12-08: "the DA escalated the wrong user";
// Babyem wrote in from info@, whose own Chargebee account was a Business plan cancelled in 2021; the plan renewing that
// week was on emma@) ----
function babyem(seen) {
  const hubspot = fakeHubspot({
    fetchTicket: async (id) => ({ id, subject: "Support Form - Ticket from Marina", stageName: "New", senderEmail: "info@babyem.co.uk", senderName: "Marina", body: "", createdAt: "2026-12-07T13:46:04Z" }),
    getTicketEmails: async () => [{ from: "info@babyem.co.uk", subject: "Renewal", text: "Our annual plan (US$2,090 a year) is due to renew on 10 December 2026.", ts: Date.parse("2026-12-07T13:46:04Z") }],
    contactByEmail: async (e) => { seen.contact = e; return { id: "949", properties: { firstname: "Marina", lastname: "Kovač" } }; },
  });
  const cb = { findCustomersByEmail: async (e) => (e === "info@babyem.co.uk" ? [{ id: "old" }] : []), billingSnapshot: async (ids) => { seen.snapshot = ids; return DCA; } };
  const assess = async (e) => { seen.assess = e; return fakeAssess()(e); };
  const usage = async (a) => { seen.usage = a; return { teams: [], otherTeams: [], memberOf: [], errors: [] }; };
  const mio = async (emails) => { seen.mio = emails; return null; };
  return { hubspot, cb, assess, usage, mio };
}

test("gatherFacts: the paying account on the sender's domain is read, the sender stays the customer, and a person confirms the link", async () => {
  const seen = {};
  const payer = async (email, own, cb, ctx) => { seen.payer = [email, own.map((c) => c.id), ctx.senderName, ctx.correspondence.length, ctx.dossier]; return { domain: "babyem.co.uk", checked: 7, tier: "domain", found: [{ email: "emma@babyem.co.uk", name: "Emma Dewey", how: "another address on babyem.co.uk", customers: [{ id: "c1" }] }] }; };
  const f = await sf.gatherFacts({ ticketId: "52375596143", ...babyem(seen), payer, dossier: "DA notes" });
  assert.deepStrictEqual(seen.payer, ["info@babyem.co.uk", ["old"], "Marina Kovač", 1, "DA notes"]);
  // The sender is still the customer: name, email, HubSpot contact.
  assert.equal(f.email, "info@babyem.co.uk");
  assert.equal(f.name, "Marina Kovač");
  assert.equal(seen.contact, "info@babyem.co.uk");
  // Billing, Stripe, Creator Lab and usage are the paying account's.
  assert.deepStrictEqual(seen.snapshot, ["c1"]);
  assert.equal(f.chargebee.via, "emma@babyem.co.uk");
  assert.equal(seen.assess, "emma@babyem.co.uk");
  assert.deepStrictEqual(seen.mio, ["emma@babyem.co.uk"]);
  assert.equal(seen.usage.email, "emma@babyem.co.uk");
  assert.deepStrictEqual(seen.usage.chargebeeIds, ["c1"]);
  assert.deepStrictEqual(f.payer, { email: "emma@babyem.co.uk", name: "Emma Dewey", how: "another address on babyem.co.uk", sender: "info@babyem.co.uk" });
  assert.equal(f.needsConfirm, true);
  assert.equal(f.verification[0], "Account: info@babyem.co.uk wrote in, but its own Chargebee account has no live plan. The live plan shown is on emma@babyem.co.uk, another address on babyem.co.uk. Confirm info@babyem.co.uk writes for that account before posting.");
  assert.match(f.sources.join(" | "), /Paying account: emma@babyem\.co\.uk, another address on babyem\.co\.uk; 7 addresses checked/);
  // The card names it under the sender; the model is told whose billing it is; the preview's check keeps the address.
  const card = texts(sd.summaryBlocks({ facts: f, draft: { issue: "renewal questions" } }));
  assert.ok(card.some((x) => x.includes("info@babyem.co.uk") && x.includes("💳 Billing shown is emma@babyem.co.uk, Emma Dewey: another address on babyem.co.uk; the sender's own account has no live plan")));
  assert.match(sd.narrativePrompt({ facts: f }), /PAYING ACCOUNT: emma@babyem\.co\.uk\. BILLING FACTS and Usage are this account's/);
  const pv = texts(sd.previewReply({ draftId: "d", esc: { id: null, test: true, facts: f, draft: { issue: "renewal questions" }, initiator: "U1", status: "pending_review", created_at: Date.now() }, where: "x" }).blocks);
  assert.ok(pv.some((x) => /The live plan shown is on emma@babyem\.co\.uk/.test(x)));
});

test("gatherFacts: several live plans on the domain, or a failed domain lookup, keep the sender's billing; the first is flagged", async () => {
  let seen = {};
  const two = async () => ({ domain: "babyem.co.uk", checked: 7, tier: "domain", found: [{ email: "emma@babyem.co.uk", how: "another address on babyem.co.uk", customers: [{ id: "c1" }] }, { email: "tech@babyem.co.uk", how: "another address on babyem.co.uk", customers: [{ id: "c9" }] }] });
  const f = await sf.gatherFacts({ ticketId: "1", ...babyem(seen), payer: two });
  assert.equal(f.payer, undefined);
  assert.deepStrictEqual(seen.snapshot, ["old"]);
  assert.equal(seen.assess, "info@babyem.co.uk");
  assert.equal(f.needsConfirm, true);
  assert.equal(f.verification[0], "Account: info@babyem.co.uk wrote in, but its own Chargebee account has no live plan. Live plans for this request are on emma@babyem.co.uk, another address on babyem.co.uk; tech@babyem.co.uk, another address on babyem.co.uk. Confirm which account this is about; the billing shown is info@babyem.co.uk's own.");
  seen = {};
  const g = await sf.gatherFacts({ ticketId: "1", ...babyem(seen), payer: async () => { throw new Error("HubSpot 429"); } });
  assert.equal(g.payer, undefined);
  assert.deepStrictEqual(seen.snapshot, ["old"]);
  assert.ok(g.warnings.includes("Account lookup unavailable (HubSpot 429)"));
  // No match on the domain: nothing changes, nothing is flagged for it.
  seen = {};
  const h = await sf.gatherFacts({ ticketId: "1", ...babyem(seen), payer: async () => null });
  assert.ok(!h.verification.some((v) => /^Account: /.test(v)));
});

test("gatherFacts: nothing points to another account and the sender paid nothing lately: a person checks (an assistant or VA?)", async () => {
  // A lapsed Chargebee account, last paid well over a year before the ticket.
  let seen = {};
  const none = async () => ({ domain: null, checked: 2, tier: null, found: [] });
  const later = () => Date.parse("2028-06-01T12:00:00Z");
  const f = await sf.gatherFacts({ ticketId: "1", ...babyem(seen), payer: none, now: later });
  assert.equal(f.needsConfirm, true);
  assert.equal(f.verification.slice(-1)[0], "Account: info@babyem.co.uk has no live plan, and nothing has been billed to it since Nov 4, 2026, and nothing in the ticket points to the account they write for. Confirm it's their own account; if they write for someone else, an assistant or VA, mention me with the owner's email or hub address to escalate again.");
  // No Chargebee account at all (a VA on Gmail, say).
  seen = {};
  const b = babyem(seen);
  const g = await sf.gatherFacts({ ticketId: "1", ...b, cb: { ...b.cb, findCustomersByEmail: async () => [] }, payer: none });
  assert.match(g.verification.slice(-1)[0], /^Account: info@babyem\.co\.uk has no membership\.io plan, and nothing in the ticket points to the account they write for\. Confirm/);
  // Paid recently (a former customer asking about their own last charge): no flag.
  seen = {};
  const h = await sf.gatherFacts({ ticketId: "1", ...babyem(seen), payer: none, now: () => Date.parse("2026-12-08T12:00:00Z") });
  assert.ok(!h.verification.some((v) => /^Account: /.test(v)));
});

// ---- successAccount: an assistant, a VA or a colleague writing for the owner (Brandon, 2026-12-08: "Also consider those
// who are VA's or team accounts. They may not share the same email address domain or they may not be a team member, or
// administrator of a hub of the owner's.") ----
const sa = require("./successAccount");
const lk = require("./lookup");
// A Chargebee, Nova and HubSpot world: who has a live plan, which hubs and teams exist.
function world({ live = {}, customers = {}, teams = [], hubs = [], users = [], domain = [], extract = null } = {}) {
  const calls = { nova: [], hs: 0, extract: [], fetch: [] };
  const cb = {
    findCustomersByEmail: async (e) => customers[e] || (live[e] ? [{ id: `cus_${e}` }] : []),
    liveSubscriptions: async (ids) => ids.filter((i) => Object.keys(live).some((e) => live[e] && (customers[e] || [{ id: `cus_${e}` }]).some((c) => c.id === i))).map((i) => ({ id: `sub_${i}` })),
    findCustomersByName: async () => [],
  };
  const res = (rows) => ({ resources: rows.map((r) => ({ id: { value: r.id }, fields: Object.entries(r.f).map(([attribute, value]) => ({ attribute, value })) })) });
  const nova = async (path) => {
    calls.nova.push(path);
    const q = decodeURIComponent((path.match(/search=([^&]*)/) || [])[1] || "").toLowerCase();
    if (path.startsWith("/nova-api/teams?")) return res(teams.filter((t) => t.f.name.toLowerCase().includes(q)));
    if (path.startsWith("/nova-api/users?")) return res(users.filter((u) => u.f.name.toLowerCase().includes(q)));
    if (path.startsWith("/nova-api/hubs?")) return res(hubs.filter((h) => `${h.f.title} ${h.f.domain || ""}`.toLowerCase().includes(q)));
    const id = (path.match(/^\/nova-api\/hubs\/(\d+)$/) || [])[1];
    const h = id && hubs.find((x) => String(x.id) === id);
    return h ? { resource: { fields: Object.entries(h.f).map(([attribute, value]) => ({ attribute, value })) } } : { message: "not found" };
  };
  const hs = { call: async () => { calls.hs++; return { results: domain.map((e) => ({ properties: { email: e } })) }; } };
  const fetchHub = async (host) => { calls.fetch.push(host); const h = hubs.find((x) => x.sub === host); return h ? h.id : null; };
  const ex = extract ? async (prompt) => { calls.extract.push(prompt); return extract; } : null;
  return { calls, deps: { cb, nova, hs, fetchHub, extract: ex } };
}
const msg = (text) => [{ who: "customer", text }];

test("successAccount: clues are emails and hub addresses, never ours, the sender's or a common site", () => {
  const t = sa.texts({ ticket: { subject: "Renewal" }, correspondence: [{ who: "customer", text: "hi" }, { who: "us", text: "help@membership.io" }], dossier: "DA saw jane@coach.com\n\nTHE AGENT ASKED: escalate, owner is Jane@Coach.com" });
  assert.deepStrictEqual(t, { agent: "escalate, owner is Jane@Coach.com", customer: "Renewal\n\nhi", notes: "DA saw jane@coach.com\n\n" });
  const c = sa.cluesIn("From va@gmail.com about jane@coach.com. (cc help@membership.io, noreply@stripe.com) Hub: https://coachjane.membership.io/login, app.membership.io, https://members.coachjane.com and https://www.youtube.com/x https://calendly.com/y", "va@gmail.com");
  assert.deepStrictEqual(c, { emails: ["jane@coach.com"], mio: ["coachjane.membership.io"], custom: ["members.coachjane.com"] });
  assert.equal(lk.hubIdOf(lk.hubHash(30051)), 30051);
  assert.equal(lk.hubIdOf("notahash12"), null);
});

test("successAccount: a VA on Gmail names the owner's hub; it leads to the hub's owner and their live plan", async () => {
  const w = world({ live: { "jane@coach.com": true }, hubs: [{ id: 4242, sub: "coachjane.membership.io", f: { title: "Coach Jane Academy", user: "Jane(jane@coach.com)", domain: "members.coachjane.com" } }] });
  let r = await sa.payingAccount({ email: "va@gmail.com", own: [], correspondence: msg("I'm Jane's VA. Our hub is coachjane.membership.io, can we pause the renewal?") }, w.deps);
  assert.deepStrictEqual(w.calls.fetch, ["coachjane.membership.io"]);
  assert.deepStrictEqual(r.found.map((x) => [x.email, x.how]), [["jane@coach.com", "owner of the hub coachjane.membership.io, named in the customer's message"]]);
  assert.equal(r.tier, "message");
  assert.equal(w.calls.hs, 0, "Gmail: no company-domain search");
  // A custom domain: Nova's hub domain, matched exactly.
  r = await sa.payingAccount({ email: "va@gmail.com", own: [], correspondence: msg("Members log in at https://members.coachjane.com/login") }, w.deps);
  assert.deepStrictEqual(r.found.map((x) => x.how), ["owner of the hub members.coachjane.com, named in the customer's message"]);
});

test("successAccount: a VA names the business or the owner; a small model reads the names, kept only if copied exactly", async () => {
  const w = world({
    live: { "jane@coach.com": true },
    teams: [{ id: 7, f: { name: "Coach Jane Academy", "owner->email": "jane@coach.com" } }, { id: 8, f: { name: "Coach Jane Academy Old", "owner->email": "old@coach.com" } }],
    extract: '{"businesses": ["Coach Jane Academy", "Made Up Ltd"], "people": ["Sam Writer"]}',
  });
  const r = await sa.payingAccount({ email: "sam@agency.co", own: [], correspondence: msg("Hi, Sam Writer here. I manage Coach Jane Academy's membership for Jane. When does the plan renew?"), senderName: "Sam Writer" }, w.deps);
  assert.match(w.calls.extract[0], /the writer is Sam Writer, sam@agency\.co/);
  assert.match(w.calls.extract[0], /MESSAGES:\nHi, Sam Writer here\./);
  assert.ok(!w.calls.nova.some((p) => /Made%20Up/.test(p)), "a name not in the message is dropped");
  assert.ok(!w.calls.nova.some((p) => /Sam%20Writer/.test(p)), "the writer's own name is dropped");
  assert.deepStrictEqual(r.found.map((x) => [x.email, x.how]), [["jane@coach.com", 'owner of the team "Coach Jane Academy", named in the customer\'s message']]);
  assert.equal(r.tier, "names");
  assert.deepStrictEqual(sa.parseNames('{"businesses": ["coach jane academy"], "people": []}', "I work for Coach  Jane Academy", { senderName: null }), { businesses: ["coach jane academy"], people: [] });
  assert.deepStrictEqual(sa.parseNames("no json", "x", {}), { businesses: [], people: [] });
});

test("successAccount: the agent's word beats the customer's domain; a sender who pays, or no clue, finds nothing", async () => {
  const w = world({ live: { "jane@coach.com": true, "boss@babyem.co.uk": true }, domain: ["boss@babyem.co.uk"], extract: '{"businesses": [], "people": []}' });
  let r = await sa.payingAccount({ email: "info@babyem.co.uk", own: [], correspondence: msg("Question about our renewal"), dossier: "notes\n\nTHE AGENT ASKED: escalate this, the account is jane@coach.com" }, w.deps);
  assert.deepStrictEqual(r.found.map((x) => [x.email, x.how]), [["jane@coach.com", "named by the agent"]]);
  assert.equal(w.calls.hs, 0, "the domain is never searched once the agent named the account");
  // Without the agent's word, the domain finds the colleague.
  r = await sa.payingAccount({ email: "info@babyem.co.uk", own: [], correspondence: msg("Question about our renewal") }, w.deps);
  assert.deepStrictEqual(r.found.map((x) => [x.email, x.how]), [["boss@babyem.co.uk", "another address on babyem.co.uk"]]);
  assert.equal(r.domain, "babyem.co.uk");
  // The sender pays: nothing is looked up.
  const before = w.calls.extract.length;
  assert.equal(await sa.payingAccount({ email: "jane@coach.com", own: [{ id: "cus_jane@coach.com" }], correspondence: msg("x") }, w.deps), null);
  assert.equal(w.calls.extract.length, before);
  // Gmail, no clue anywhere: an empty answer (gatherFacts flags it for a person).
  r = await sa.payingAccount({ email: "va@gmail.com", own: [], correspondence: msg("Can you tell me when we renew?") }, w.deps);
  assert.deepStrictEqual([r.found, r.tier], [[], null]);
  // Two accounts named: both come back, for a person to pick.
  r = await sa.payingAccount({ email: "va@gmail.com", own: [], correspondence: msg("It's either jane@coach.com or boss@babyem.co.uk") }, w.deps);
  assert.deepStrictEqual(r.found.map((x) => x.email).sort(), ["boss@babyem.co.uk", "jane@coach.com"]);
});

test("mention on an escalated ticket: the agent's ask rides along to Update, where it can name the owner's account", async () => {
  const seen = {};
  const r = threadFlowRig({ narrate: async (a) => { seen.dossier = a.dossier; return { issue: "renewal", request: "r", reason: "x", review_requested: "y" }; } });
  try {
    r.s.create({ id: "E7", draft_id: "d7", ticket_id: "T1", test: 1, initiator: "UAGENT", created_at: Date.now(), snapshot_at: Date.now(), facts: { ticket: {} }, draft: {} });
    r.client.conversations.replies = async () => ({ messages: [{ ts: "9.2", bot_id: "BDA", text: "DA analysis" }] });
    const value = JSON.stringify({ t: "T1", test: 1, e: "E7", card: null, source: { channel: "CTICKETS", ts: "9.1" }, n: "update it, the owner is jane@coach.com" });
    await r.click("succ_dup_update", value, { ts: "9.5", thread_ts: "9.1" });
    assert.equal(seen.dossier, "DA analysis\n\nTHE AGENT ASKED: update it, the owner is jane@coach.com");
  } finally { r.done(); }
});

// ---- Karleigh's check mark (Brandon, 2026-12-21: "if karleigh reacts with a check mark because of other reasons just
// mark the request with a Blue quote block") ----
test("check mark: Karleigh's ✅ on a still-open escalation turns its bar blue; removing it, or a decided one, keeps the status color", async () => {
  const { file, dir } = storeFile();
  const s = openStore(file);
  se.useStore(s);
  try {
    const base = { draft: { issue: "plan downgrade" }, facts: { ticket: { url: "https://app.hubspot.com/x" }, warnings: [], verification: [], correspondence: [] }, initiator: "UAGENT", snapshot_at: Date.now() };
    s.create({ ...base, id: "E1", draft_id: "d1", ticket_id: "T1", created_at: Date.now() - 3000 });
    s.setFields("E1", { target_channel: "CSUCC", message_ts: "100.1" });
    s.create({ ...base, id: "E2", draft_id: "d2", ticket_id: "T2", created_at: Date.now() - 2000 });
    s.setFields("E2", { target_channel: "CSUCC", message_ts: "100.2" });
    s.create({ ...base, id: "E3", draft_id: "d3", ticket_id: "T3", created_at: Date.now() - 1000 });
    s.setFields("E3", { target_channel: "CSUCC", message_ts: "100.3" });
    s.transition("E3", 0, "refund_approved", { actor: "UKARLEIGH", action: "approve" });
    let reactions = { "100.1": [{ name: "white_check_mark", users: ["U044W8RLJ0K"] }], "100.2": [{ name: "white_check_mark", users: ["U252RG108"] }], "100.3": [{ name: "white_check_mark", users: ["U044W8RLJ0K"] }] };
    const updates = [], reads = [];
    const client = {
      conversations: { history: async (a) => { reads.push(a); return { messages: Object.entries(reactions).filter(([ts]) => Number(ts) >= Number(a.oldest) && Number(ts) <= Number(a.latest)).map(([ts, r]) => ({ ts, reactions: r })), has_more: false }; } },
      chat: { update: async (a) => { updates.push(a); return {}; } },
    };
    const d = { log: () => {} };
    assert.equal(await se.sweepChecks(client, d), 1);
    assert.equal(reads.length, 1, "one history read for the channel");
    assert.deepStrictEqual([reads[0].channel, reads[0].oldest, reads[0].latest], ["CSUCC", "99.1", "101.2"], "only the open escalations' range (E3 is decided)");
    assert.equal(s.get("E1").checked_by, "U044W8RLJ0K");
    assert.equal(s.get("E2").checked_by, null, "someone else's check mark doesn't count");
    assert.deepStrictEqual([updates[0].ts, updates[0].attachments[0].color], ["100.1", sd.CHECKED_COLOR]);
    // Nothing changed: nothing re-posted.
    assert.equal(await se.sweepChecks(client, d), 0);
    // She takes it back: the bar returns to pending yellow.
    reactions = { ...reactions, "100.1": [] };
    assert.equal(await se.sweepChecks(client, d), 1);
    assert.equal(s.get("E1").checked_by, null);
    assert.equal(updates.slice(-1)[0].attachments[0].color, "#EAB308");
    // A decided escalation keeps its decision's color even if ticked.
    assert.equal(sd.barColor({ ...s.get("E3"), checked_by: "U044W8RLJ0K" }), "#16A34A");
    // A test escalation in a DM: the initiator's check mark counts, so it can be tried there.
    assert.equal(se.checkedBy({ test: 1, initiator: "UAGENT" }, [{ name: "heavy_check_mark", users: ["UAGENT"] }]), "UAGENT");
    assert.equal(se.checkedBy({ test: 0, initiator: "UAGENT" }, [{ name: "heavy_check_mark", users: ["UAGENT"] }]), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- downgrade requests (Brandon, 2026-12-21: support uses Escalate to Success for downgrades; "Plan + timing" on
// Approve; the card shows what they'd lose) ----
const DG_PLANS = {
  creator: { hours: "0", hubs: "1", "team accounts": "1" },
  start: { hours: "50", hubs: "1", "team accounts": "1", "send email": "true", widgets: "Unlimited" },
  grow: { hours: "250", hubs: "3", "team accounts": "5", segmenting: "true", "send email": "true", widgets: "Unlimited" },
  scale: { hours: "500", hubs: "10", "team accounts": "5", segmenting: "true", webhooks: "true", "send email": "true", widgets: "Unlimited" },
};
async function downgradeEsc({ downgrade_to = "Start", features = true } = {}) {
  const f = await sf.gatherFacts({ ticketId: "52435462817", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
  f.plans = DG_PLANS;
  f.chargebee.plan.link = "https://cb.example/d/subscriptions/s1";
  f.usage = { ok: true, teams: [{ id: 1, name: "Georgina's team", billed: true, role: "owner", since: Date.parse("2024-01-10"), hoursUsed: 12, hoursPlan: 500, videos: 40, videoSources: [], members: 120, hubs: [{ id: 11, title: "A", contentSeconds: 3600 }, { id: 12, title: "B", contentSeconds: 0 }], moreHubs: 0 }], otherTeams: [], memberOf: [], errors: [] };
  f.features = features ? { ok: true, hubs: 2, plan: { ...DG_PLANS.scale }, segments: { count: 4, more: false, withMembers: 2, rules: [], drip: 0, last: null }, webhooks: { count: 2, on: 2, to: {}, events: [], last: null }, seats: { count: 3, pending: 0, active30: 2 }, errors: [] } : { ok: false, reason: "the lookup failed" };
  return { id: "ESC-DG", status: "pending_review", version: 0, initiator: "UAGENT", test: false, created_at: Date.now(), snapshot_at: Date.now(), facts: f, draft: { issue: "plan downgrade questions", request: "r", reason: "x", review_requested: "y", request_type: "downgrade", downgrade_to } };
}

test("downgrade: the model names the request and the plan; the card has downgrade buttons and what they'd lose on that plan", async () => {
  const n = sd.parseNarrative('{"issue": "plan downgrade", "request": "The customer asks to move to Start.", "request_type": "downgrade", "downgrade_to": "Start"}');
  assert.deepStrictEqual([n.request_type, n.downgrade_to], ["downgrade", "Start"]);
  const esc = await downgradeEsc();
  assert.match(sd.narrativePrompt({ facts: esc.facts }), /request_type downgrade: the customer asks to move to a lower membership\.io plan/);
  const post = sd.postMessage(esc);
  const actions = post.attachments[0].blocks.find((b) => b.type === "actions").elements;
  assert.deepStrictEqual(actions.slice(0, 3).map((e) => [e.text.text, e.action_id]), [["Approve Downgrade", "succ_approve"], ["Deny Downgrade", "succ_deny"], ["Other", "succ_other"]]);
  const loss = texts(post.attachments[0].blocks).find((x) => /On Start, they'd lose/.test(x));
  assert.equal(loss, "*⬇️ On Start, they'd lose*\n• Segments (4 segments, 2 with members)\n• Webhooks (2 webhooks (2 on))\n• Hubs: 2 now, Start allows 1\n• Team seats: 3 people, Start allows 1");
  // A refund escalation keeps the refund buttons and no loss section.
  const refund = sd.postMessage({ ...esc, draft: { ...esc.draft, request_type: "refund" } });
  assert.equal(refund.attachments[0].blocks.find((b) => b.type === "actions").elements[0].text.text, "Approve Refund");
  assert.ok(!texts(refund.attachments[0].blocks).some((x) => /they'd lose|take away/.test(x)));
});

test("downgrade: no plan named lists each lower plan; setup unreadable still checks hubs, hours and seats", async () => {
  const esc = await downgradeEsc({ downgrade_to: "" });
  assert.deepStrictEqual(sd.targetPlans(esc.facts), ["creator", "start", "grow"]);
  const all = sd.downgradeBlocks(esc)[0].text.text;
  assert.match(all, /^\*⬇️ What a lower plan would take away\*\n• \*Creator \(free\):\* Segments; Webhooks; Hubs: 2 now, Creator \(free\) allows 1; Upload hours: 12 used, Creator \(free\) includes 0; Team seats: 3 people, Creator \(free\) allows 1\n• \*Start:\* Segments; Webhooks; Hubs: 2 now, Start allows 1; Team seats: 3 people, Start allows 1\n/);
  assert.match(all, /\n• \*Grow:\* Webhooks$/);
  const blind = await downgradeEsc({ features: false });
  assert.equal(sd.downgradeBlocks(blind)[0].text.text, "*⬇️ On Start, they'd lose*\n• Hubs: 2 now, Start allows 1\n_Their setup couldn't be read, so only hubs, hours and seats are checked._");
});

test("downgrade: Approve takes the plan and when; the agent gets the subscription link; Deny is a downgrade denial", async () => {
  const esc = await downgradeEsc();
  const view = sd.decisionView({ kind: "approve", esc, version: 0 });
  assert.equal(view.title.text, "Approve downgrade");
  const plan = view.blocks.find((b) => b.block_id === "f_plan").element;
  assert.deepStrictEqual(plan.options.map((o) => o.value), ["creator", "start", "grow"]);
  assert.equal(plan.initial_option.value, "start", "the plan the customer asked for is pre-picked");
  const when = view.blocks.find((b) => b.block_id === "f_timing").element.options.map((o) => o.text.text);
  assert.deepStrictEqual(when, ["Now, with credit for the unused time", "At renewal (Dec 4, 2026)"]);
  const vals = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { v: typeof v === "string" ? { selected_option: { value: v } } : v }]));
  assert.deepStrictEqual(sd.readDecision("approve", vals({}), esc).errors, { f_plan: "Pick the plan they move to.", f_timing: "Pick when the downgrade happens." });
  const r = sd.readDecision("approve", vals({ f_plan: "start", f_timing: "renewal" }), esc).decision;
  assert.deepStrictEqual([r.status_to, r.category, r.scope, r.amount_note, r.refund_link], ["downgrade_approved", "Start", "renewal", "at renewal on Dec 4, 2026", "https://cb.example/d/subscriptions/s1"]);
  const reply = sd.decisionReply({ ...r, actor: "UKARLEIGH" }, "UAGENT");
  assert.match(reply, /^✅ \*Downgrade approved\* · <@UAGENT>/);
  assert.match(reply, /Move to:\* \*Start\*/);
  assert.match(reply, /When:\* at renewal on Dec 4, 2026/);
  assert.match(reply, /<https:\/\/cb\.example\/d\/subscriptions\/s1\|the subscription in Chargebee>/);
  assert.equal(sd.decisionLine({ ...r, actor: "UKARLEIGH" }), "🟢 *Downgrade* to Start approved by <@UKARLEIGH>: at renewal on Dec 4, 2026");
  assert.equal(sd.decisionView({ kind: "deny", esc, version: 0 }).title.text, "Deny downgrade");
  const dn = sd.readDecision("deny", { f_reason: { v: { value: "Keep Scale until renewal" } } }, esc).decision;
  assert.equal(dn.status_to, "downgrade_denied");
  assert.equal(sd.decisionLine({ ...dn, actor: "UKARLEIGH" }), "🔴 <@UKARLEIGH> denied the downgrade. Reason: Keep Scale until renewal");
  assert.equal(sd.barColor({ status: "downgrade_approved" }), "#16A34A");
});

// ---- decisions written as thread replies (Brandon, 2026-12-22: "can be marked according to comment + check mark ...
// use a touch of Grok to help you identify") ----
const sr = require("./successReplies");

test("thread replies: Grok's answer is checked; Slack text becomes plain words without emails or links", () => {
  const v = sr.parseVerdict('Here you go:\n```json\n{"decision":"refund_approved","confidence":"92","message":2,"summary":"Refund $109 and cancel.","charges":[1,1,"x",99],"amount":"$1,225.50","fee":true,"cancel":true,"downgrade_to":"Grow yearly","timing":"soon","category":""}\n```');
  assert.deepStrictEqual([v.decision, v.confidence, v.message, v.charges, v.amount, v.fee, v.cancel, v.downgrade_to, v.timing], ["refund_approved", 92, 2, [1], 1225.5, true, true, "grow", "unknown"]);
  assert.equal(sr.parseVerdict('{"decision":"approve"}'), null, "only the listed decisions");
  assert.equal(sr.parseVerdict("no json here"), null);
  assert.equal(sr.plainText("<@U01J778ALH1> Refund approved for Kevin ($109), see <https://searchie.chargebee.com/d/x|searchie.chargebee.com/d/…> and <mailto:k@x.com|k@x.com> &amp; k@x.com *Sent using* <@U0BSDRHD4V9>", (id) => (id === "U01J778ALH1" ? "Sam" : "Build")),
    "@Sam Refund approved for Kevin ($109), see [link] and [email] & [email]");
  const prompt = sr.buildPrompt({ request: { type: "refund", issue: "refund after renewal" }, charges: ["$109.00 · Dec 18, 2026 · Pro"], checked: true, status: "Pending review",
    lines: [{ n: 1, who: "Karleigh", decider: true, isNew: true, at: "Dec 21, 3:54 PM ET", text: "Refund approved" }] });
  assert.match(prompt, /\[1\] \$109\.00 · Dec 18, 2026 · Pro/);
  assert.match(prompt, /The decider's check mark on the post: yes/);
  assert.match(prompt, /\[1\] Karleigh \(DECIDER\) \[NEW\], Dec 21, 3:54 PM ET: Refund approved/);
  assert.match(prompt, /Do not search the web/);
});

test("thread replies: Karleigh's reply is read by Grok and recorded as her decision; the card, the thread and the read mark follow", async () => {
  const { file, dir } = storeFile();
  const s = openStore(file);
  se.useStore(s);
  try {
    const f = await sf.gatherFacts({ ticketId: "52435462817", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
    const now = Date.now(), sec = (ms) => (ms / 1000).toFixed(6);
    const base = { facts: f, draft: { issue: "refund after renewal", request: "r", reason: "x", review_requested: "Approve a refund?", request_type: "refund" }, initiator: "UAGENT", snapshot_at: now };
    const mk = (id, ts, n) => { s.create({ ...base, id, draft_id: `d${id}`, ticket_id: `T${id}`, created_at: now - n * 1000 }); s.setFields(id, { target_channel: "CSUCC", message_ts: ts }); };
    mk("E1", "100.1", 5); mk("E2", "100.2", 4); mk("E3", "100.3", 3); mk("E4", "100.4", 2); mk("E5", "100.5", 1);
    const K = "U044W8RLJ0K";
    const recent = sec(now - 60000), r2 = sec(now - 59000), r3 = sec(now - 58000), r4 = sec(now - 57000), old = sec(now - 2 * 86400000);
    const threads = {
      // Approved, with a cancel, by Karleigh via the Build app.
      "100.1": [{ ts: "100.1", user: "UDA" }, { ts: "100.11", user: "UDA", text: "📝 Note sent to HubSpot" }, { ts: recent, user: K, bot_id: "BBUILD", text: "Refund approved for Kevin ($119). Please also cancel his subscription *Sent using* <@U0BSDRHD4V9>" }],
      // A question to the agent: more information.
      "100.2": [{ ts: "100.2", user: "UDA" }, { ts: r2, user: K, text: "<@UAGENT> did she ask for a refund?" }],
      // Only an agent wrote: Grok isn't asked.
      "100.3": [{ ts: "100.3", user: "UDA" }, { ts: r3, user: "UAGENT", text: "marking as approved for full $119" }],
      // Grok isn't sure: nothing changes.
      "100.4": [{ ts: "100.4", user: "UDA" }, { ts: r4, user: K, text: "hmm let me think" }],
      // An old reply (the DA was down): still answered in the thread, like any other.
      "100.5": [{ ts: "100.5", user: "UDA" }, { ts: old, user: K, text: "no refund, they used the account all year" }],
    };
    const latest = (ts) => threads[ts].slice(-1)[0].ts;
    const asked = [], posted = [], updates = [], replyReads = [];
    const client = {
      auth: { test: async () => ({ user_id: "UDA" }) },
      users: { info: async ({ user }) => ({ user: { profile: { real_name: { [K]: "Karleigh", UAGENT: "Sam", U0BSDRHD4V9: "Build" }[user] || user } } }) },
      conversations: {
        history: async () => ({ messages: Object.keys(threads).map((ts) => ({ ts, reactions: ts === "100.1" ? [{ name: "white_check_mark", users: [K] }] : [], reply_count: threads[ts].length - 1, latest_reply: latest(ts) })), has_more: false }),
        replies: async ({ ts }) => { replyReads.push(ts); return { messages: threads[ts], has_more: false }; },
      },
      chat: { update: async (a) => { updates.push(a); return {}; }, postMessage: async (a) => { posted.push(a); return { ts: "200.1" }; } },
    };
    const verdicts = {
      "100.1": { decision: "refund_approved", confidence: 95, message: 1, summary: "Refund $119 and cancel.", charges: [1], amount: 119, fee: false, cancel: true, downgrade_to: "", timing: "unknown", category: "" },
      "100.2": { decision: "more_info", confidence: 90, message: 1, summary: "Asks if she asked for a refund.", charges: [], amount: null, fee: false, cancel: false, downgrade_to: "", timing: "unknown", category: "" },
      "100.4": { decision: "refund_approved", confidence: 40, message: 1, summary: "Unclear.", charges: [], amount: null, fee: false, cancel: false, downgrade_to: "", timing: "unknown", category: "" },
      "100.5": { decision: "refund_denied", confidence: 88, message: 1, summary: "No refund.", charges: [], amount: null, fee: false, cancel: false, downgrade_to: "", timing: "unknown", category: "" },
    };
    const classify = async (input) => { asked.push(input); const ts = Object.keys(threads).find((t) => threads[t].some((m) => input.lines.some((l) => l.ts === m.ts && m.ts !== t))); return { verdict: verdicts[ts] }; };
    const d = { log: () => {} };
    await se.sweepChecks(client, d, now, { classify });

    assert.equal(asked.length, 4, "Grok reads only threads with a reply from Karleigh");
    const a1 = asked.find((x) => x.lines[0].text.startsWith("Refund approved"));
    assert.deepStrictEqual([a1.checked, a1.lines.length, a1.lines[0].who, a1.lines[0].decider, a1.lines[0].isNew], [true, 1, "Karleigh", true, true], "the DA's own replies aren't sent; her check mark is");
    assert.equal(a1.lines[0].text, "Refund approved for Kevin ($119). Please also cancel his subscription");
    assert.equal(a1.charges[0], "$119 · Nov 4, 2026 · membership.io plan");

    const e1 = s.get("E1"), d1 = s.decisions("E1")[0];
    assert.equal(e1.status, "refund_approved");
    assert.deepStrictEqual([d1.actor, d1.action, d1.via, d1.via_ts, d1.amount, d1.scope], [K, "approve", "thread", recent, 119, "Cancel subscription"]);
    assert.match(d1.charge_ref, /Nov 4, 2026 \(Chargebee\)$/);
    assert.equal(e1.reply_read_ts, recent);
    const card = updates.find((u) => u.ts === "100.1" && u.attachments[0].color === "#16A34A");
    assert.ok(card, "the card turns green");
    assert.ok(texts(card.attachments[0].blocks).some((t) => /Refund and Cancel\* approved by <@U044W8RLJ0K> in the thread: \*\$119\*, 1 charge/.test(t)));
    const r1 = posted.find((p) => p.thread_ts === "100.1" && /Refund and Cancel approved/.test(p.text));
    assert.match(r1.text, /^✅ \*Refund and Cancel approved\* · <@UAGENT>/, "the agent is pinged with the refund link");
    assert.match(r1.text, /\*Approved by:\* Karleigh \(reply in the thread\)/, "Karleigh is named, not pinged");
    assert.ok(!/<@U044W8RLJ0K>/.test(r1.text));
    assert.match(r1.text, /Marked from the reply above/);

    assert.equal(s.get("E2").status, "more_info");
    const reply2 = posted.find((p) => p.thread_ts === "100.2" && /More information needed/.test(p.text));
    assert.ok(reply2 && !/<@UAGENT>/.test(reply2.text.split("\n")[0]), "her reply already @-mentions the agent: no second ping");

    assert.equal(s.get("E3").status, "pending_review");
    assert.equal(s.get("E3").reply_read_ts, r3, "read, nothing to decide");
    assert.equal(s.get("E4").status, "pending_review", "not sure enough: unchanged");
    assert.equal(s.get("E4").reply_read_ts, r4);

    assert.equal(s.get("E5").status, "refund_denied");
    assert.ok(posted.some((p) => p.thread_ts === "100.5" && /^🔴 \*Refund denied\* · <@UAGENT>/.test(p.text)), "a reply read late still gets the thread reply");
    assert.ok(updates.some((u) => u.ts === "100.5" && u.attachments[0].color === "#DC2626"));

    // Next sweep: nothing new, no thread is read again.
    replyReads.length = 0; asked.length = 0;
    await se.sweepChecks(client, d, now + 1000, { classify });
    assert.deepStrictEqual([replyReads.length, asked.length], [0, 0]);

    // A later reply on the more-info one: read again, and it moves on.
    const later = sec(now + 5000);
    threads["100.2"].push({ ts: later, user: K, text: "ok yes refund minus 5%" });
    verdicts["100.2"] = { ...verdicts["100.2"], decision: "refund_approved", message: 2, charges: [1], fee: true, summary: "Refund minus 5%." };
    await se.sweepChecks(client, d, now + 6000, { classify });
    const e2 = s.get("E2"), d2 = s.decisions("E2").slice(-1)[0];
    assert.equal(e2.status, "refund_approved");
    assert.deepStrictEqual([d2.amount, d2.amount_note, d2.comment], [113.05, "full $119 minus 5% fee of $5.95", "ok yes refund minus 5%"]);
    assert.equal(asked.slice(-1)[0].lines.filter((l) => l.isNew).length, 1, "only the new reply is marked new");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("thread replies: Grok down leaves it unread and retries later; a dry run writes nothing; a downgrade reply takes the plan", async () => {
  const { file, dir } = storeFile();
  const s = openStore(file);
  se.useStore(s);
  try {
    const now = Date.now(), recent = ((now - 1000) / 1000).toFixed(6);
    const esc = await downgradeEsc();
    s.create({ ...esc, id: "G1", draft_id: "dG1", ticket_id: "TG1" });
    s.setFields("G1", { target_channel: "CSUCC", message_ts: "300.1" });
    const client = {
      auth: { test: async () => ({ user_id: "UDA" }) },
      users: { info: async () => ({ user: { profile: { real_name: "Karleigh" } } }) },
      conversations: {
        history: async () => ({ messages: [{ ts: "300.1", reactions: [], reply_count: 1, latest_reply: recent }], has_more: false }),
        replies: async () => ({ messages: [{ ts: "300.1", user: "UDA" }, { ts: recent, user: "U044W8RLJ0K", text: "Downgrade approved, move them to Grow at renewal" }] }),
      },
      chat: { update: async () => ({}), postMessage: async () => ({ ts: "1" }) },
    };
    let calls = 0;
    const logs = [];
    await se.sweepChecks(client, { log: (m) => logs.push(m) }, now, { classify: async () => { calls++; return { error: "Grok: timed out after 120s" }; } });
    assert.equal(s.get("G1").reply_read_ts, null, "not marked read");
    assert.ok(logs.some((l) => /wasn't read \(Grok: timed out/.test(l)));
    await se.sweepChecks(client, { log: () => {} }, now + 60000, { classify: async () => { calls++; return { error: "x" }; } });
    assert.equal(calls, 1, "no retry within 10 minutes");
    const v = { decision: "downgrade_approved", confidence: 90, message: 1, summary: "Grow at renewal.", charges: [], amount: null, fee: false, cancel: false, downgrade_to: "grow", timing: "renewal", category: "" };
    const results = [];
    await se.sweepChecks(client, { log: () => {} }, now + 11 * 60000, { dry: true, results, classify: async () => ({ verdict: v }) });
    assert.equal(results[0].outcome, "would mark");
    assert.deepStrictEqual([s.get("G1").status, s.get("G1").reply_read_ts], ["pending_review", null], "a dry run writes nothing");
    await se.sweepChecks(client, { log: () => {} }, now + 12 * 60000, { classify: async () => ({ verdict: v }) });
    const dec = s.decisions("G1").slice(-1)[0];
    assert.deepStrictEqual([s.get("G1").status, dec.category, dec.scope, dec.amount_note, dec.refund_link, dec.via], ["downgrade_approved", "Grow", "renewal", "at renewal on Dec 4, 2026", "https://cb.example/d/subscriptions/s1", "thread"]);
    // Alternative and more-info readings map to Other, with her words as the response.
    const alt = sd.replyDecision({ decision: "alternative", category: "Reactivate legacy plan", charges: [] }, esc, { text: "let's reactivate her" });
    assert.deepStrictEqual([alt.action, alt.status_to, alt.category, alt.comment], ["other", "alternative", "Reactivate legacy plan", "let's reactivate her"]);
    assert.equal(sd.replyDecision({ decision: "none" }, esc), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("thread replies: an approval always carries direct links; no matched charge links the customer in Chargebee, a cancel the subscription", async () => {
  const f = await sf.gatherFacts({ ticketId: "52435462817", hubspot: fakeHubspot(), cb: fakeCb(), assess: fakeAssess() });
  f.chargebee.plan.link = "https://cb.example/d/subscriptions/s1";
  const cust = f.chargebee.customers[0].url;
  assert.ok(cust);
  const esc = { facts: f, draft: { request_type: "refund" } };
  const v = { decision: "refund_approved", confidence: 90, message: 1, summary: "", charges: [], amount: 500, fee: false, cancel: true, downgrade_to: "", timing: "unknown", category: "" };
  const dec = sd.replyDecision(v, esc, { text: "Refund approved, $500, and cancel" });
  assert.deepStrictEqual([dec.refund_link, dec.cancel_link], [cust, "https://cb.example/d/subscriptions/s1"]);
  assert.match(dec.charge_ref, / in Chargebee \(find the charge there\)$/);
  const reply = sd.decisionReply({ ...dec, actor: "UK" }, "UAGENT", () => "Karleigh");
  assert.match(reply, /^✅ \*Refund and Cancel approved\* · <@UAGENT>/);
  assert.ok(reply.includes(`*Refund here:* <${cust}|`), "the refund link");
  assert.ok(reply.includes("*Cancel here:* <https://cb.example/d/subscriptions/s1|"), "the cancel link");
  assert.ok(!/no direct link|find it in Chargebee or Stripe/.test(reply));
  // A matched charge keeps its own invoice and subscription links.
  const matched = sd.replyDecision({ ...v, charges: [1], amount: 119 }, esc, { text: "ok" });
  assert.match(matched.refund_link, /\/d\/invoices\/105041$/);
  // A downgrade with no subscription link: the customer.
  f.chargebee.plan.link = null;
  const dg = sd.replyDecision({ ...v, decision: "downgrade_approved", downgrade_to: "start", cancel: false }, esc, { text: "ok" });
  assert.deepStrictEqual([dg.refund_link, dg.category], [cust, "Start"]);
  // A button decision is left as it is (it names its charge itself).
  assert.equal(sd.withLinks({ action: "approve", status_to: "refund_approved", charge_ref: "NR order 1" }, esc).refund_link, undefined);
});
