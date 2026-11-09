const test = require("node:test");
const assert = require("node:assert");
const { winReason, daysLeft, deadlineLine, normalizeReason, matchCharge, cancelMentions, CANCEL_ASK, THEIR_CLAIM, refundFacts, unquote, billingHistory, couponFreePeriod, subCancelFacts, fraudFacts, ipFacts, pdfPages, checkLimits, PLAN, SLOT } = require("./dispute");

test("Stripe's 'Why should you win?' gets a suggested option from the reason and the facts", () => {
  assert.strictEqual(winReason({ reason: "fraudulent" }).option, "The purchase was made by the rightful cardholder");
  assert.strictEqual(winReason({ reason: "fraudulent", refunded: true }).option, "The cardholder was refunded");
  assert.strictEqual(winReason({ reason: "subscription_canceled", cancelledAfter: true }).option, "The refund or cancellation request was made after the date allowed by your terms");
  assert.strictEqual(winReason({ reason: "subscription_canceled" }).option, "The transaction was non-refundable");
  assert.strictEqual(winReason({ reason: "product_not_received" }).option, "The cardholder received the product or service");
  assert.strictEqual(winReason({ reason: "credit_not_processed", noRefundTerms: true }).option, "The transaction was non-refundable");
  // Content Multiplier's page promises a refund: don't claim it was non-refundable.
  assert.strictEqual(winReason({ reason: "credit_not_processed", noRefundTerms: false }).option, "The cardholder received the product or service");
});

test("the respond-by date: days left, urgent near the end, and passed", () => {
  const now = Date.parse("2026-10-28T15:00:00Z");
  assert.strictEqual(daysLeft("2026-11-02", now), 5);
  assert.match(deadlineLine("2026-11-02", now), /RESPOND BY 2026-11-02: 5 days left$/);
  assert.match(deadlineLine("2026-10-29", now), /1 day left ⚠️ urgent/);
  assert.match(deadlineLine("2026-10-28", now), /TODAY ⚠️ urgent/);
  assert.match(deadlineLine("2026-10-20", now), /HAS PASSED/);
  assert.strictEqual(deadlineLine(null, now), null);
});

// Lisa Olinger's case: refunds refused as already disputed, then our email said it was refunded.
test("refunds are matched to the charge by refunded_txn_id; a charge_disputed refusal and a refund promise are caught", () => {
  const txs = [
    { type: "refund", status: "failure", refunded_txn_id: "txn_charge", error_code: "charge_disputed", date: 50, error_text: "has been charged back" },
    { type: "refund", status: "failure", refunded_txn_id: "txn_charge", error_code: "charge_disputed", date: 49 },
    { type: "refund", status: "success", refunded_txn_id: "txn_other", date: 10 },
  ];
  const ourEmails = [
    { ts: 60e3, text: "No problem. A refund for $490.00 has been issued to your card, and should reflect within 5 to 10 days." },
    { ts: 55e3, text: "If it isn't for you, we'll refund the full $490 to your original payment method." },
    { ts: 5e3, text: "I've also processed a refund of the $49 charge." }, // before this charge: not about it
  ];
  const f = refundFacts({ txs, chargeTxnId: "txn_charge", chargeAt: 40, ourEmails });
  assert.strictEqual(f.done.length, 0);
  assert.deepStrictEqual(f.refused.map((t) => t.date), [49, 50]);
  assert.deepStrictEqual(f.promised.map((m) => m.ts), [60e3]);
  assert.strictEqual(refundFacts({ txs, chargeTxnId: "txn_other", chargeAt: 0 }).done.length, 1);
});

test("an offer to refund is told apart from saying the refund was made, and from a refusal", () => {
  const at = 1000;
  const f = refundFacts({ chargeAt: at, ourEmails: [
    { ts: 2e6, text: "I've escalated your case to my supervisor, and we've reviewed your request. We're happy to process a full refund for you." }, // Kim
    { ts: 3e6, text: "If membership.io isn't something you need right now, just let us know and we’ll refund the full $490 to your original payment method." }, // Lisa (curly apostrophe)
    { ts: 4e6, text: "Based on the account history, we are unable to approve a refund for the historical subscription charges." }, // Catherine: a refusal
    { ts: 5e6, text: "A refund for $490.00 has been issued to your card." }, // said it was done
  ] });
  assert.deepStrictEqual(f.offered.map((m) => m.ts), [2e6, 3e6]);
  assert.deepStrictEqual(f.promised.map((m) => m.ts), [5e6]);
});

test("the customer's own claim is recognised in their words", () => {
  for (const s of [
    "I never went through with this purchase, and never received anything further",
    "I didn't finish signing up because it took too much time",
    "I didn’t finish signing up because it took too much time", // Kim's real email: a curly apostrophe
    "Your company is not listed as Stu McLaren. Isn't that fraudulent?",
    "I did not give consent or authorization for this payment. Unauthorized Charge",
  ]) assert.ok(THEIR_CLAIM.test(s), s);
  assert.ok(!THEIR_CLAIM.test("Thanks so much, the workshop was great!"));
});

test("asking for a refund isn't asking to cancel", () => {
  assert.ok(!CANCEL_ASK.test("my credit card was charged $49 just now. Please refund this amount as I have 12 months included."));
  assert.ok(CANCEL_ASK.test("Please cancel my subscription"));
  assert.ok(CANCEL_ASK.test("Remove me from the program"));
});

test("a fraud claim is answered by the card's history: sign-up IP match and Visa CE 3.0 window", () => {
  const day = 86400, charge = 1000 * day;
  const card = { ip_address: "183.87.123.74", created_at: 600 * day, card: { brand: "visa" } };
  // 30 days back (too recent), 130 and 200 (inside 120 to 365), 400 (too old)
  const prior = [30, 130, 200, 400].map((n) => ({ date: charge - n * day }));
  const f = fraudFacts({ card, signupIp: "183.87.123.74", prior, chargeAt: charge });
  assert.match(f[0], /same IP as the sign-up \(183\.87\.123\.74/);
  assert.match(f[1], /Visa Compelling Evidence 3\.0: 2 earlier payments/);
  // a different sign-up IP and a Mastercard: nothing claimed
  assert.deepStrictEqual(fraudFacts({ card: { ...card, card: { brand: "mastercard" } }, signupIp: "9.9.9.9", prior, chargeAt: charge }), []);
});

test("a reply loses the earlier email quoted under it, and nothing else", () => {
  const reply = "Hey there Catherine,\nWe can't refund this.\nBest regards,\nOn Saturday, August 8, 2026, 3:41:01 p.m. -0400, Catherine Hands <c@x.com> wrote:\n>Dear Support,\n>\n>Please refund me.";
  assert.strictEqual(unquote(reply), "Hey there Catherine,\nWe can't refund this.\nBest regards,");
  assert.strictEqual(unquote("Hi,\n> quoted line\nmy answer"), "Hi,\nmy answer");
  assert.strictEqual(unquote("No quotes here.\nOn the plan page you'll find it."), "No quotes here.\nOn the plan page you'll find it.");
});

test("Stripe reason codes and the dashboard's words map to one reason", () => {
  assert.strictEqual(normalizeReason("subscription_canceled"), "subscription_canceled");
  assert.strictEqual(normalizeReason("Subscription canceled"), "subscription_canceled");
  assert.strictEqual(normalizeReason("Product not received"), "product_not_received");
  assert.strictEqual(normalizeReason("debit_not_authorized"), "fraudulent");
  assert.strictEqual(normalizeReason("Unrecognized"), "unrecognized");
  assert.strictEqual(normalizeReason("Credit not processed"), "credit_not_processed");
  assert.strictEqual(normalizeReason("duplicate"), "duplicate");
  assert.strictEqual(normalizeReason("customer_initiated"), "general");
  assert.strictEqual(normalizeReason("banana"), null);
  assert.strictEqual(normalizeReason(""), null);
});

test("every reason starts with the receipt, and every file maps to a Stripe slot (one file per slot)", () => {
  for (const [r, p] of Object.entries(PLAN)) {
    assert.strictEqual(p.files[0], "receipt", r);
    assert.strictEqual(new Set(p.files).size, p.files.length, `${r} repeats a slot`);
    for (const f of p.files) assert.ok(SLOT[f], `${r}: ${f}`);
  }
});

test("the disputed charge is a successful payment of exactly that amount, nearest the date", () => {
  const day = 86400, at = 1793000000;
  const txs = [
    { id: "far", type: "payment", status: "success", amount: 7004, currency_code: "AUD", date: at + 10 * day },
    { id: "failed", type: "payment", status: "failure", amount: 7004, currency_code: "AUD", date: at },
    { id: "refund", type: "refund", status: "success", amount: 7004, currency_code: "AUD", date: at },
    { id: "other-amount", type: "payment", status: "success", amount: 7000, currency_code: "AUD", date: at },
    { id: "near", type: "payment", status: "success", amount: 7004, currency_code: "AUD", date: at + day },
    { id: "nearest", type: "payment", status: "success", amount: 7004, currency_code: "AUD", date: at - 3600 },
  ];
  assert.deepStrictEqual(matchCharge(txs, { cents: 7004, at }).map((t) => t.id), ["nearest", "near"]);
  assert.deepStrictEqual(matchCharge(txs, { cents: 7004, at, currency: "usd" }), []);
  assert.deepStrictEqual(matchCharge(txs, { cents: 7004, at, currency: "aud" }).map((t) => t.id), ["nearest", "near"]);
});

test("cancel and refund talk is caught on any thread, ordinary support isn't", () => {
  const hits = cancelMentions([
    { subject: "Re: coaching", text: "Please remove me from the program" },
    { subject: "Billing", text: "I want a refund for last month" },
    { subject: "Question", text: "How do I add a playlist to my hub?" },
    { subject: "Charge", text: "I've opened a dispute with my bank" },
  ]);
  assert.deepStrictEqual(hits.map((h) => h.subject), ["Re: coaching", "Billing", "Charge"]);
});

// Catherine Hands's shape: two $0 invoices under a coupon, then paid ones, then a cancellation.
const CATHERINE = {
  sub: { created_at: 100, cancel_schedule_created_at: 900, cancelled_at: 950 },
  invoices: [
    { id: "1", subscription_id: "s", date: 100, total: 0, currency_code: "USD", discounts: [{ description: "Lloyd - 60 Days Free" }] },
    { id: "2", subscription_id: "s", date: 200, total: 0, currency_code: "USD", discounts: [{ description: "Lloyd - 60 Days Free" }] },
    { id: "3", subscription_id: "s", date: 300, total: 11900, currency_code: "USD", status: "paid", discounts: [] },
    { id: "9", subscription_id: "other", date: 400, total: 500, currency_code: "USD", status: "paid" },
  ],
  txs: [{ type: "payment", status: "success", masked_card_number: "************1016", linked_invoices: [{ invoice_id: "3" }] }],
};

test("the billing history comes from the customer's own records, this subscription only, oldest first", () => {
  const h = billingHistory({ ...CATHERINE, credits: [], subscriptionId: "s" }).map((r) => r.what);
  assert.deepStrictEqual(h, [
    "Subscribed",
    "Invoice 1: 0.00 USD (coupon: Lloyd - 60 Days Free)",
    "Invoice 2: 0.00 USD (coupon: Lloyd - 60 Days Free)",
    "Invoice 3: 119.00 USD, paid by card ending 1016",
    "Cancellation requested",
    "Subscription ended",
  ]);
});

test("a free period given by a coupon is found, with the first real charge; none when there isn't one", () => {
  const f = couponFreePeriod(CATHERINE.invoices, "s");
  assert.deepStrictEqual(f, { count: 2, coupons: ["Lloyd - 60 Days Free"], from: 100, firstPaid: 300, firstAmount: "119.00 USD" });
  assert.strictEqual(couponFreePeriod([{ subscription_id: "s", date: 1, total: 0, discounts: [] }], "s"), null);
});

test("the subscription record's cancellation dates are weighed against the charge date", () => {
  const charge = 1000;
  assert.match(subCancelFacts({ status: "cancelled", cancel_schedule_created_at: 900, cancelled_at: 1100 }, charge).hurts[0], /requested .* before this charge/);
  assert.match(subCancelFacts({ status: "cancelled", cancelled_at: 950 }, charge).hurts[0], /cancelled on .* before this charge/);
  assert.match(subCancelFacts({ status: "cancelled", cancelled_at: 1500 }, charge).helps[0], /after this charge/);
  assert.match(subCancelFacts({ status: "non_renewing", cancel_schedule_created_at: 1200 }, charge).helps[0], /requested on .* after this charge/);
  assert.match(subCancelFacts({ status: "active" }, charge).helps[0], /still active .* no cancellation/);
  assert.deepStrictEqual(subCancelFacts({ status: "paused" }, charge), { helps: [], hurts: [] });
  assert.deepStrictEqual(subCancelFacts(null, charge), { helps: [], hurts: [] });
});

test("IPs come only from the customer's own records: the card used first, then sign-up, no repeats", () => {
  const ips = ipFacts({
    tx: { payment_source_id: "pm_used" },
    paymentSources: [{ id: "pm_old", ip_address: "9.9.9.9", created_at: 1 }, { id: "pm_used", ip_address: "1.2.3.4", created_at: 2 }],
    subscription: { created_from_ip: "1.2.3.4", created_at: 2 },
    customer: { created_from_ip: "5.6.7.8", created_at: 1 },
    // Chargebee's events list ignores customer_id: an event passed in is another customer's, and its IP must not appear.
    events: [{ event_type: "subscription_created", occurred_at: 2, content: { subscription: { created_from_ip: "6.6.6.6" } } }],
  });
  assert.ok(!ips.some((x) => x.ip === "6.6.6.6"));
  assert.deepStrictEqual(ips.map((x) => [x.ip, x.where]), [
    ["1.2.3.4", "card used for this charge, when it was added"],
    ["1.2.3.4", "subscription sign-up"],
    ["5.6.7.8", "account sign-up"],
    ["9.9.9.9", "another card on file, when added"],
  ]);
});

test("PDF pages are counted without the page tree, and Stripe's limits are flagged", () => {
  assert.strictEqual(pdfPages("<< /Type /Pages /Count 2 >> << /Type /Page >> << /Type/Page >>"), 2);
  assert.deepStrictEqual(checkLimits([{ bytes: 1e6, pages: 3 }, { bytes: 1e6, pages: 4 }]).warnings, []);
  const big = checkLimits([{ bytes: 4e6, pages: 15 }, { bytes: 1e6, pages: 6 }]);
  assert.strictEqual(big.warnings.length, 2);
  assert.match(big.warnings[0], /4\.5 MB/);
  assert.match(big.warnings[1], /19/);
});
