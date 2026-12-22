const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dd = require("./disputeDigest");

const ms = (s) => Date.parse(s);
const sec = (s) => Date.parse(s) / 1000;
const dispute = (id, status, amount, { reason = "fraudulent", submissions = 1, reversal = null } = {}) => ({
  id, status, amount, currency: "usd", reason, charge: `ch_${id}`, evidence_details: { submission_count: submissions },
  balance_transactions: reversal
    ? [{ reporting_category: "dispute", created: sec("2026-10-01T12:00:00Z") }, { reporting_category: "dispute_reversal", created: sec(reversal) }]
    : [] });
const closed = (d, at) => ({ type: "charge.dispute.closed", created: sec(at), data: { object: d } });
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dd-")), "state.json");

function fakeGet({ events = [], disputes = [], charges = {}, byId = {}, sessions = {}, failPaths = [], fail = null }) {
  const get = async (p, params = []) => {
    get.calls.push(p);
    if (failPaths.includes(p)) throw new Error(`stripe 404 on ${p}`);
    if (fail) throw new Error(fail);
    if (p === "events") return { data: events, has_more: false };
    if (p === "disputes") return { data: disputes, has_more: false };
    if (p.startsWith("disputes/")) {
      const id = p.slice(9);
      return byId[id] || { id, status: "lost", reason: "fraudulent", evidence: {}, evidence_details: { submission_count: 1 } };
    }
    if (p.startsWith("charges/")) return charges[p.slice(8)] || { billing_details: { email: `${p.slice(8)}@example.com` } };
    if (p === "checkout/sessions") {
      const pi = (params.find(([k]) => k === "payment_intent") || [])[1];
      return { data: sessions[pi] ? [sessions[pi]] : [] };
    }
    throw new Error(`unexpected ${p}`);
  };
  get.calls = [];
  return get;
}
function sender(results = []) {
  const f = async (payload) => {
    f.sent.push(payload);
    return results.shift() || { ok: true, status: 200, body: "ok" };
  };
  f.sent = [];
  return f;
}
const quiet = () => {};

// ---- dates ----
test("monthWindow: Eastern month, half-open, labelled like Brandon's header", () => {
  const w = dd.monthWindow("2026-11");
  assert.strictEqual(w.startMs, ms("2026-11-01T04:00:00Z")); // midnight EDT (DST ends at 2 AM that day)
  assert.strictEqual(w.endMs, ms("2026-12-01T05:00:00Z")); // midnight EST
  assert.strictEqual(w.label, "November 1, 2026 to December 1, 2026");
  assert.strictEqual(dd.monthWindow("2026-12").label, "December 1, 2026 to January 1, 2027");
});

test("toDateWindow: the 1st of this month to now", () => {
  const now = ms("2026-12-21T17:00:00Z");
  const w = dd.toDateWindow(now);
  assert.deepStrictEqual(w, { startMs: ms("2026-12-01T05:00:00Z"), endMs: now, label: "December 1, 2026 to December 21, 2026" });
});

test("prevYm / nextYm cross the year", () => {
  assert.strictEqual(dd.prevYm("2027-01"), "2026-12");
  assert.strictEqual(dd.nextYm("2026-12"), "2027-01");
  assert.strictEqual(dd.prevYm("2026-12"), "2026-11");
});

// ---- capture ----
test("capture, seeding run: events date exactly, wins fall back to the reversal, other history stays undated", () => {
  const now = ms("2026-12-21T13:00:00Z");
  const A = dispute("du_A", "lost", 4700), B = dispute("du_B", "won", 49000, { reversal: "2026-11-09T10:00:00Z" });
  const C = dispute("du_C", "lost", 3900), D = dispute("du_D", "under_review", 11900), W = dispute("du_W", "warning_closed", 11900);
  const s = dd.capture(dd.emptyState(now), { events: [closed(A, "2026-12-02T15:00:00Z")], disputes: [A, B, C, D, W] }, now);
  assert.strictEqual(s.firstMonth, "2026-12");
  assert.strictEqual(s.decided.du_A.decidedAt, ms("2026-12-02T15:00:00Z"));
  assert.strictEqual(s.decided.du_B.decidedAt, ms("2026-11-09T10:00:00Z"));
  assert.strictEqual(s.decided.du_C.decidedAt, null);
  assert.ok(!s.decided.du_D && !s.decided.du_W);
  assert.strictEqual(s.seededAt, now);
  assert.ok(!("email" in s.decided.du_A), "no customer email on disk");
});

test("capture, later run: an undated new decision gets this run's time; recorded dates never move", () => {
  const t0 = ms("2026-12-21T13:00:00Z"), t1 = ms("2026-12-22T13:00:00Z");
  const A = dispute("du_A", "lost", 4700);
  const s = dd.capture(dd.emptyState(t0), { events: [closed(A, "2026-12-02T15:00:00Z")], disputes: [A] }, t0);
  const E = dispute("du_E", "lost", 800, { submissions: 0 });
  dd.capture(s, { events: [closed(A, "2026-12-03T15:00:00Z")], disputes: [A, E] }, t1);
  assert.strictEqual(s.decided.du_A.decidedAt, ms("2026-12-02T15:00:00Z"));
  assert.strictEqual(s.decided.du_E.decidedAt, t1);
});

test("capture: a later event dates a dispute that was recorded undated", () => {
  const t0 = ms("2026-12-21T13:00:00Z"), t1 = ms("2026-12-22T13:00:00Z");
  const L = dispute("du_L", "lost", 2500);
  const s = dd.capture(dd.emptyState(t0), { events: [], disputes: [L] }, t0);
  assert.strictEqual(s.decided.du_L.decidedAt, null);
  dd.capture(s, { events: [closed(L, "2026-12-15T15:00:00Z")], disputes: [L] }, t1);
  assert.strictEqual(s.decided.du_L.decidedAt, ms("2026-12-15T15:00:00Z"));
});

test("capture: firstMonth is the month recording actually begins, not when the empty state was made", () => {
  const s = dd.capture(dd.emptyState(ms("2026-11-30T13:00:00Z")), { events: [], disputes: [] }, ms("2026-12-01T13:00:00Z"));
  assert.strictEqual(s.firstMonth, "2026-12");
});

test("decidedIn: 23:30 ET on the last day is that month; 00:10 ET on the 1st is the next", () => {
  const s = dd.emptyState(ms("2026-12-21T13:00:00Z"));
  s.decided = {
    du_late: { status: "lost", amount: 1, decidedAt: ms("2026-12-01T04:30:00Z") },
    du_early: { status: "won", amount: 1, decidedAt: ms("2026-12-01T05:10:00Z") },
    du_old: { status: "lost", amount: 1, decidedAt: null },
  };
  assert.deepStrictEqual(dd.decidedIn(s, dd.monthWindow("2026-11")).map((r) => r.id), ["du_late"]);
  assert.deepStrictEqual(dd.decidedIn(s, dd.monthWindow("2026-12")).map((r) => r.id), ["du_early"]);
});

test("pendingCount counts open disputes and inquiries only", () => {
  const ds = ["needs_response", "under_review", "warning_needs_response", "warning_under_review", "won", "lost", "warning_closed", "prevented"]
    .map((st, i) => dispute(`du_${i}`, st, 100));
  assert.strictEqual(dd.pendingCount(ds), 4);
});

// ---- message ----
test("labels: verdict, reason, money", () => {
  assert.strictEqual(dd.verdict({ status: "won", submissions: 1 }), "Won");
  assert.strictEqual(dd.verdict({ status: "lost", submissions: 1 }), "Lost, evidence sent");
  assert.strictEqual(dd.verdict({ status: "lost", submissions: 0 }), "Lost, no response");
  assert.strictEqual(dd.reasonLabel("subscription_canceled"), "Subscription canceled");
  assert.strictEqual(dd.reasonLabel("brand_new_reason"), "Brand new reason");
  assert.strictEqual(dd.money(122688), "$1,226.88");
});

const rows = [
  dd.toRow({ id: "du_1", status: "won", amount: 11900, reason: "fraudulent", submissions: 1 }, "a@example.com"),
  dd.toRow({ id: "du_2", status: "won", amount: 49000, reason: "fraudulent", submissions: 1 }, "b@example.com"),
  dd.toRow({ id: "du_3", status: "lost", amount: 4700, reason: "duplicate", submissions: 0 }, "c@example.com", ["Only the auto-filled details were sent.", "Not sent: why it isn't a duplicate, the other charge."]),
];

test("message: Brandon's layout, wins and losses sorted by amount, two tables", () => {
  const m = dd.message({ label: "November 1, 2026 to December 1, 2026", pending: 6, rows });
  const b = m.blocks;
  assert.strictEqual(b[0].text.text, "Stripe Disputes - November 1, 2026 to December 1, 2026");
  assert.strictEqual(b[1].text.text, "Currently Opened/Pending: 6");
  assert.strictEqual(b[2].text.text, "*Win: 2 of 3 (67%) - $609.00 recovered*");
  assert.strictEqual(b[3].type, "table");
  assert.deepStrictEqual(b[3].rows.slice(1).map((r) => r[0].text), ["b@example.com", "a@example.com"]);
  assert.strictEqual(b[4].text.text, "*Loss: 1 of 3 (33%) - $47.00 refunded*");
  assert.deepStrictEqual(b[5].rows[1].slice(0, 5).map((c) => c.text), ["c@example.com", "$47.00", "-", "Duplicate", "Lost, no response"]);
  const link = b[5].rows[1][7].elements[0].elements[0];
  assert.deepStrictEqual(link, { type: "link", url: "https://dashboard.stripe.com/acct_1F7REYBNy8nQkqEa/disputes/du_3", text: "View in Stripe" });
  assert.match(m.text, /2 won, 1 lost, 6 pending/);
});

test("message: an empty side says so; an empty month is 0 of 0", () => {
  const m = dd.message({ label: "x", pending: 5, rows: rows.slice(2) });
  assert.strictEqual(m.blocks[3].type, "context");
  assert.match(m.blocks[3].elements[0].text, /No disputes won/);
  const e = dd.message({ label: "x", pending: 0, rows: [] });
  assert.strictEqual(e.blocks[2].text.text, "*Win: 0 of 0 (0%) - $0.00 recovered*");
});

test("message fallback: lines with a clickable link, no tables", () => {
  const m = dd.message({ label: "x", pending: 1, rows }, { tables: false });
  assert.ok(!m.blocks.some((b) => b.type === "table"));
  assert.match(m.blocks[5].text.text, /c@example\.com · \$47\.00 · - · Duplicate · Lost, no response · Only the auto-filled details were sent\. Not sent: why it isn't a duplicate, the other charge\. · - · <https:\/\/dashboard\.stripe\.com\/acct_1F7REYBNy8nQkqEa\/disputes\/du_3\|View in Stripe>/);
  assert.match(m.blocks[3].text.text, /b@example\.com · \$490\.00 · - · Fraudulent · Won · - · <https/); // wins get no reasons
});

test("summary: the win and loss percentages always add up to 100", () => {
  const won = dd.toRow({ id: "du_w", status: "won", amount: 100, reason: "fraudulent", submissions: 1 }, "w@example.com");
  const lost = Array.from({ length: 7 }, (_, i) =>
    dd.toRow({ id: `du_l${i}`, status: "lost", amount: 100, reason: "fraudulent", submissions: 1 }, `l${i}@example.com`));
  const s = dd.summary([won, ...lost]);
  assert.match(s.winLine, /^Win: 1 of 8 \(13%\) - /);
  assert.match(s.lossLine, /^Loss: 7 of 8 \(87%\) - /);
});

// ---- delivery ----
test("deliver: a refused message is sent once more as lines; ok, network errors and 5xx are not", async () => {
  const s1 = sender([{ ok: false, status: 400, body: "invalid_blocks" }, { ok: true, status: 200, body: "ok" }]);
  const r1 = await dd.deliver(s1, { n: 1 }, { n: 2 });
  assert.deepStrictEqual(s1.sent, [{ n: 1 }, { n: 2 }]);
  assert.ok(r1.ok && r1.fellBack && r1.firstError === "invalid_blocks");
  for (const first of [{ ok: true, status: 200, body: "ok" }, { ok: false, status: 0, body: "x" }, { ok: false, status: 503, body: "x" },
    { ok: false, status: 200, body: "" }]) {
    const s = sender([first]);
    await dd.deliver(s, { n: 1 }, { n: 2 });
    assert.strictEqual(s.sent.length, 1);
  }
});

test("postWebhook: only 200 + 'ok' is success", async () => {
  const fetchOk = async () => ({ ok: true, status: 200, text: async () => "ok" });
  const fetchBad = async () => ({ ok: false, status: 400, text: async () => "invalid_blocks" });
  assert.deepStrictEqual(await dd.postWebhook("https://hooks.example/x", {}, fetchOk), { ok: true, status: 200, body: "ok" });
  assert.deepStrictEqual(await dd.postWebhook("https://hooks.example/x", {}, fetchBad), { ok: false, status: 400, body: "invalid_blocks" });
});

test("postWebhook: a network error or timeout is a failed send (status 0), not a throw", async () => {
  const fetchThrows = async () => { throw new Error("fetch failed"); };
  assert.deepStrictEqual(await dd.postWebhook("https://hooks.example/x", {}, fetchThrows), { ok: false, status: 0, body: "fetch failed" });
});

// ---- Stripe reads ----
test("listAll follows has_more with starting_after", async () => {
  const pages = { "": { data: [{ id: "a" }, { id: "b" }], has_more: true }, b: { data: [{ id: "c" }], has_more: false } };
  const seen = [];
  const get = async (p, params) => {
    const after = (params.find(([k]) => k === "starting_after") || [, ""])[1];
    seen.push(after);
    return pages[after];
  };
  assert.deepStrictEqual((await dd.listAll(get, "disputes")).map((d) => d.id), ["a", "b", "c"]);
  assert.deepStrictEqual(seen, ["", "b"]);
});

test("chargeFacts: email order, Chargebee detection, direct-sale product, charge time", async () => {
  const charges = {
    ch_1: { created: 1764000000, billing_details: { email: "bill@x.com" }, customer: { email: "cust@x.com" }, description: "Lead Magnet Lab II" },
    ch_2: { billing_details: { email: null }, customer: { email: "cust@x.com" }, metadata: { sku: "bundle_upgrade" } },
    ch_3: { billing_details: {}, customer: "cus_123", receipt_email: "rcpt@x.com", description: "ChargeBee customer: 16B (rcpt@x.com)" },
    ch_4: { billing_details: {}, customer: null, payment_intent: "pi_4" },
  };
  const get = fakeGet({ charges });
  assert.deepStrictEqual(await dd.chargeFacts(get, "ch_1"),
    { email: "bill@x.com", chargebee: false, product: "Lead Magnet Lab II", paymentIntent: null, createdMs: 1764000000000 });
  assert.strictEqual((await dd.chargeFacts(get, "ch_2")).product, "Bundle upgrade");
  const cb = await dd.chargeFacts(get, "ch_3");
  assert.strictEqual(cb.email, "rcpt@x.com");
  assert.strictEqual(cb.chargebee, true);
  assert.strictEqual(cb.product, null, "a Chargebee charge's description is never a plan");
  assert.deepStrictEqual(await dd.chargeFacts(get, "ch_4"), { email: "unknown", chargebee: false, product: null, paymentIntent: "pi_4", createdMs: 0 });
});

test("listAll: an unexpected Stripe response is an error", async () => {
  await assert.rejects(dd.listAll(async () => ({}), "disputes"), /unexpected response on disputes/);
});

test("stripeGet: vault URLs for both reads; a missing vault is checked on each call, not at creation", async () => {
  const saved = process.env.BILLING_VAULT_URL;
  try {
    process.env.BILLING_VAULT_URL = "http://vault.test";
    const urls = [];
    const fakeFetch = async (u) => {
      urls.push(String(u));
      return { ok: true, json: async () => ({ data: [], has_more: false }) };
    };
    const nowMs = ms("2026-12-21T13:00:00Z");
    await dd.fetchStripe(dd.stripeGet(fakeFetch), nowMs);
    const since = Math.floor(nowMs / 1000) - 30 * 86400;
    assert.ok(urls.includes(`http://vault.test/stripe/mio/v1/events?type=charge.dispute.closed&created%5Bgte%5D=${since}&limit=100`), urls.join("\n"));
    assert.ok(urls.includes("http://vault.test/stripe/mio/v1/disputes?limit=100"), urls.join("\n"));
    delete process.env.BILLING_VAULT_URL;
    const get = dd.stripeGet(fakeFetch); // creating it doesn't throw
    await assert.rejects(get("disputes"), /billing vault/);
  } finally {
    if (saved === undefined) delete process.env.BILLING_VAULT_URL;
    else process.env.BILLING_VAULT_URL = saved;
  }
});

// ---- run ----
function seeded(statePath, decided, extra = {}) {
  dd.saveState(statePath, { ...dd.emptyState(ms("2026-12-21T13:00:00Z")), seededAt: ms("2026-12-21T13:00:00Z"), decided, ...extra });
}
const DEC = {
  du_A: { status: "lost", amount: 4700, reason: "fraudulent", submissions: 1, charge: "ch_A", decidedAt: ms("2026-12-02T15:00:00Z") },
  du_B: { status: "won", amount: 49000, reason: "fraudulent", submissions: 1, charge: "ch_B", decidedAt: ms("2026-12-10T15:00:00Z") },
};
const JAN1 = ms("2027-01-01T13:00:00Z");

test("run, scheduled on the 1st: posts last month once, marks it posted, the next run skips", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const hook = sender(), dm = sender();
  const get = fakeGet({ disputes: [dispute("du_P", "under_review", 100)] });
  const r1 = await dd.run({ nowMs: JAN1, get, sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r1.action, "posted");
  assert.strictEqual(hook.sent.length, 1);
  assert.strictEqual(hook.sent[0].blocks[0].text.text, "Stripe Disputes - December 1, 2026 to January 1, 2027");
  assert.strictEqual(hook.sent[0].blocks[1].text.text, "Currently Opened/Pending: 1");
  assert.ok(dd.loadState(statePath).posted["2026-12"]);
  const r2 = await dd.run({ nowMs: JAN1 + 3600e3, get, sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r2.action, "skip");
  assert.strictEqual(hook.sent.length, 1);
  assert.strictEqual(dm.sent.length, 0);
});

test("run never posts a month from before the job started recording", async () => {
  const statePath = tmpState(); // no file: the first run seeds; firstMonth = 2026-12
  const hook = sender();
  const r = await dd.run({ nowMs: ms("2026-12-22T13:00:00Z"), get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "skip");
  assert.strictEqual(hook.sent.length, 0);
  assert.strictEqual(dd.loadState(statePath).firstMonth, "2026-12");
});

test("run: a failed post is not marked posted; from the 4th, Brandon gets one DM", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const fail = () => sender([{ ok: false, status: 404, body: "no_service" }, { ok: false, status: 404, body: "no_service" }]);
  const dm = sender();
  const r1 = await dd.run({ nowMs: JAN1, get: fakeGet({}), sendWebhook: fail(), sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r1.action, "failed");
  assert.ok(!dd.loadState(statePath).posted["2026-12"]);
  assert.strictEqual(dm.sent.length, 0, "not late yet on the 1st");
  const day4 = ms("2027-01-04T13:00:00Z");
  await dd.run({ nowMs: day4, get: fakeGet({}), sendWebhook: fail(), sendDm: dm, statePath, log: quiet });
  await dd.run({ nowMs: day4 + 86400e3, get: fakeGet({}), sendWebhook: fail(), sendDm: dm, statePath, log: quiet });
  assert.strictEqual(dm.sent.length, 1);
  assert.match(dm.sent[0].text, /December 1, 2026 to January 1, 2027.*no_service/);
});

test("run: a Stripe/vault failure on a due month also counts toward the late DM", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const dm = sender();
  const r = await dd.run({ nowMs: ms("2027-01-05T13:00:00Z"), get: fakeGet({ fail: "stripe 502 on events" }), sendWebhook: sender(), sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r.action, "failed");
  assert.strictEqual(dm.sent.length, 1);
});

test("run --dry and --dm never touch the webhook or mark a month posted", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const hook = sender(), dm = sender();
  const dry = await dd.run({ args: ["--dry", "--month", "2026-12"], nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(dry.action, "dry");
  const viaDm = await dd.run({ args: ["--dm", "--month", "2026-12"], nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(viaDm.action, "dm");
  assert.strictEqual(hook.sent.length, 0);
  assert.strictEqual(dm.sent.length, 1);
  assert.ok(!dd.loadState(statePath).posted["2026-12"]);
});

test("run --capture records and never posts; --to-date refuses to run unattended", async () => {
  const statePath = tmpState();
  const hook = sender();
  const r = await dd.run({ args: ["--capture"], nowMs: JAN1, get: fakeGet({ disputes: [dispute("du_X", "lost", 100)] }), sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "captured");
  assert.strictEqual(hook.sent.length, 0);
  await assert.rejects(dd.run({ args: ["--to-date"], nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet }), /--to-date/);
});

test("run --month alone refuses: it would post a test month to the team and mark it posted", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const hook = sender();
  await assert.rejects(dd.run({ args: ["--month", "2026-12"], nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet }), /only go with --dry or --dm/);
  assert.strictEqual(hook.sent.length, 0);
});

test("run --month rejects a month that doesn't exist", async () => {
  const statePath = tmpState();
  await assert.rejects(dd.run({ args: ["--dry", "--month", "2026-13"], nowMs: JAN1, get: fakeGet({}), sendWebhook: sender(), sendDm: sender(), statePath, log: quiet }), /YYYY-MM/);
});

test("run: a network error on the webhook is a failed send and counts toward the late DM", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const dm = sender();
  // The real webhook path, with fetch rejecting: it must come back as { ok: false, status: 0, body: "fetch failed" }.
  const hook = (payload) => dd.postWebhook("https://hooks.example/x", payload, async () => { throw new Error("fetch failed"); });
  const r = await dd.run({ nowMs: ms("2027-01-05T13:00:00Z"), get: fakeGet({}), sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r.action, "failed");
  assert.match(r.error, /webhook 0 fetch failed/);
  assert.strictEqual(dm.sent.length, 1);
});

test("run: the late DM counts as sent only when Slack accepts it", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const fail = () => sender([{ ok: false, status: 404, body: "no_service" }, { ok: false, status: 404, body: "no_service" }]);
  const dm = sender([{ ok: false, status: 400, body: "x" }]); // the first DM fails, later ones succeed
  for (const day of ["2027-01-04", "2027-01-05", "2027-01-06"]) {
    await dd.run({ nowMs: ms(`${day}T13:00:00Z`), get: fakeGet({}), sendWebhook: fail(), sendDm: dm, statePath, log: quiet });
  }
  assert.strictEqual(dm.sent.length, 2); // Jan 4 failed and was retried, Jan 5 succeeded, Jan 6 sent nothing
});

test("run: a first run that fails before recording never makes the month before recording due", async () => {
  const statePath = tmpState(); // no file
  const hook = sender(), dm = sender();
  const r1 = await dd.run({ nowMs: ms("2026-11-30T13:00:00Z"), get: fakeGet({ fail: "stripe 502" }), sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r1.action, "failed");
  assert.strictEqual(dm.sent.length, 0);
  const r2 = await dd.run({ nowMs: ms("2026-12-01T13:00:00Z"), get: fakeGet({}), sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r2.action, "skip");
  assert.strictEqual(hook.sent.length, 0);
  assert.strictEqual(dd.loadState(statePath).firstMonth, "2026-12");
});

test("run rejects an unknown argument instead of treating it as a scheduled run", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const hook = sender();
  await assert.rejects(dd.run({ args: ["--dry-run"], nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet }), /unknown argument/);
  assert.strictEqual(hook.sent.length, 0);
});

test("run: a scheduled run takes the oldest unposted month first, so a missed month isn't lost", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC); // December never posted
  const hook = sender();
  const at = (day) => dd.run({ nowMs: ms(`${day}T13:00:00Z`), get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual((await at("2027-02-01")).action, "posted");
  assert.strictEqual(hook.sent[0].blocks[0].text.text, "Stripe Disputes - December 1, 2026 to January 1, 2027");
  assert.strictEqual((await at("2027-02-02")).action, "posted");
  assert.strictEqual(hook.sent[1].blocks[0].text.text, "Stripe Disputes - January 1, 2027 to February 1, 2027");
  assert.strictEqual((await at("2027-02-03")).action, "skip");
  assert.strictEqual(hook.sent.length, 2);
});

test("run --dry with no state file builds in memory and writes nothing", async () => {
  const statePath = tmpState(); // nothing written
  const r = await dd.run({ args: ["--dry"], nowMs: JAN1, get: fakeGet({}), sendWebhook: sender(), sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "dry");
  assert.strictEqual(fs.existsSync(statePath), false);
});

test("run: tables refused with a 4xx are posted as lines and recorded as fellBack", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const hook = sender([{ ok: false, status: 400, body: "invalid_blocks" }, { ok: true, status: 200, body: "ok" }]);
  const r = await dd.run({ nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "posted");
  assert.strictEqual(hook.sent.length, 2);
  assert.strictEqual(dd.loadState(statePath).posted["2026-12"].fellBack, true);
});

test("run: a corrupt state file is an error, left as it is, and nothing is posted", async () => {
  const statePath = tmpState();
  fs.writeFileSync(statePath, "{not json");
  const hook = sender();
  await assert.rejects(dd.run({ nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet }), SyntaxError);
  assert.strictEqual(fs.readFileSync(statePath, "utf8"), "{not json");
  assert.strictEqual(hook.sent.length, 0);
});

test("run: a month that stays stuck DMs Brandon once per month, not once ever", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const fail = () => sender([{ ok: false, status: 404, body: "no_service" }, { ok: false, status: 404, body: "no_service" }]);
  const dm = sender();
  for (const day of ["2027-01-01", "2027-01-04", "2027-01-05", "2027-02-01", "2027-02-04", "2027-02-05"]) {
    await dd.run({ nowMs: ms(`${day}T13:00:00Z`), get: fakeGet({}), sendWebhook: fail(), sendDm: dm, statePath, log: quiet });
  }
  assert.strictEqual(dm.sent.length, 2);
  assert.match(dm.sent[1].text, /December 1, 2026 to January 1, 2027.*waiting behind it/);
  const s = dd.loadState(statePath);
  assert.deepStrictEqual(s.posted, {});
  assert.deepStrictEqual(Object.keys(s.lateAlerted).sort(), ["2026-12", "2027-01"]);
});

// ---- possible loss reasons ----
const lostDispute = (reason, evidence, { brand = "visa", submissions = 1, ce3 = null } = {}) => ({
  id: "du_L", status: "lost", reason, evidence,
  evidence_details: { submission_count: submissions,
    enhanced_eligibility: ce3 ? { visa_compelling_evidence_3: { status: ce3, required_actions: [] } } : {} },
  payment_method_details: { card: { brand } } });
const AUTO = { customer_email_address: "x@example.com", customer_name: "X", customer_purchase_ip: "1.2.3.4", product_description: "Plan" };
const FULL = "Full evidence sent; the bank still sided with the customer.";

test("lossReasons: no evidence sent stops there", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("fraudulent", {}, { submissions: 0 })), ["No evidence was sent before the deadline."]);
});

test("lossReasons: Visa fraud, not CE 3.0 qualified, auto-filled only", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("fraudulent", { ...AUTO, billing_address: "1 Main St" })), [
    "Didn't qualify for Visa Compelling Evidence 3.0.",
    "Only the auto-filled details were sent.",
    "Not sent: usage history, customer emails, receipt.",
  ]);
});

test("lossReasons: the CE 3.0 line needs a Visa fraud-type claim that isn't qualified", () => {
  assert.ok(!dd.lossReasons(lostDispute("fraudulent", AUTO, { ce3: "qualified" })).some((r) => /Compelling Evidence/.test(r)));
  assert.ok(!dd.lossReasons(lostDispute("fraudulent", AUTO, { brand: "mastercard" })).some((r) => /Compelling Evidence/.test(r)));
  assert.strictEqual(dd.lossReasons(lostDispute("unrecognized", AUTO))[0], "Didn't qualify for Visa Compelling Evidence 3.0.");
});

test("lossReasons: lists only the recommended evidence that's missing", () => {
  const r = dd.lossReasons(lostDispute("subscription_canceled",
    { ...AUTO, cancellation_policy_disclosure: "Shown at checkout", cancellation_rebuttal: "No cancel request", access_activity_log: "Logins" }));
  assert.deepStrictEqual(r, ["Not sent: cancellation policy."]);
});

test("lossReasons: full evidence says the bank still sided with the customer", () => {
  const r = dd.lossReasons(lostDispute("subscription_canceled",
    { ...AUTO, cancellation_policy: "file_1", cancellation_rebuttal: "No cancel request", access_activity_log: "Logins" }));
  assert.deepStrictEqual(r, [FULL]);
});

test("lossReasons: either field covers an item; enhanced_evidence and empty values don't count", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("duplicate", { ...AUTO, duplicate_charge_explanation: "Two plans", duplicate_charge_id: "ch_2" })), [FULL]);
  const r = dd.lossReasons(lostDispute("credit_not_processed",
    { ...AUTO, refund_policy: "", customer_communication: null, enhanced_evidence: { visa_compelling_evidence_3: {} } }));
  assert.deepStrictEqual(r, ["Only the auto-filled details were sent.", "Not sent: why no refund was given, refund policy, customer emails."]);
});

test("lossReasons: an unlisted dispute type checks customer emails and a receipt", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("general", { ...AUTO, receipt: "file_r" }, { brand: "amex" })), ["Not sent: customer emails."]);
});

test("message: the Loss table has a Possible reasons column and a note; the Win table doesn't", () => {
  const b = dd.message({ label: "x", pending: 0, rows }).blocks;
  const names = (t) => t.rows[0].map((c) => c.elements[0].elements[0].text);
  assert.deepStrictEqual(names(b[3]), ["Customer", "Amount", "Plan", "Reason", "Verdict", "Tickets", "Link"]);
  assert.deepStrictEqual(names(b[5]), ["Customer", "Amount", "Plan", "Reason", "Verdict", "Possible reasons", "Tickets", "Link"]);
  assert.strictEqual(b[5].rows[1][5].text, "Only the auto-filled details were sent. Not sent: why it isn't a duplicate, the other charge.");
  assert.deepStrictEqual(b[5].column_settings[5], { is_wrapped: true });
  assert.strictEqual(b[6].type, "context");
  assert.match(b[6].elements[0].text, /Possible reasons come from the evidence we sent; Stripe doesn't share the bank's reasoning/);
  const noLoss = dd.message({ label: "x", pending: 0, rows: rows.slice(0, 2) }).blocks;
  assert.strictEqual(noLoss.length, 6, "no note without losses");
});

test("run: each lost dispute is read once for its possible reasons; wins aren't", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC); // du_A lost (Visa fraud), du_B won
  const hook = sender();
  const byId = { du_A: { id: "du_A", status: "lost", reason: "fraudulent", payment_method_details: { card: { brand: "visa" } },
    evidence: { customer_email_address: "a@x.com", customer_purchase_ip: "1.2.3.4" }, evidence_details: { submission_count: 1 } } };
  const get = fakeGet({ byId });
  const r = await dd.run({ nowMs: JAN1, get, sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "posted");
  assert.deepStrictEqual(get.calls.filter((p) => p.startsWith("disputes/")), ["disputes/du_A"]);
  const lossTable = hook.sent[0].blocks[5];
  assert.strictEqual(lossTable.rows[1][5].text,
    "Didn't qualify for Visa Compelling Evidence 3.0. Only the auto-filled details were sent. Not sent: usage history, customer emails, receipt.");
});

test("lossReasons: nothing filled isn't 'only the auto-filled details'", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("general", {}, { brand: "amex" })), ["Not sent: customer emails, receipt."]);
});

test("lossReasons: product unacceptable and product not received", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("product_unacceptable", { ...AUTO, access_activity_log: "Logins" })),
    ["Not sent: why no refund was given, customer emails."]);
  assert.deepStrictEqual(dd.lossReasons(lostDispute("product_not_received", { ...AUTO, receipt: "file_r" }, { brand: "diners" })),
    ["Not sent: usage history, proof of delivery."]);
});

test("lossReasons: missing pieces don't throw; an unreadable dispute says so", () => {
  assert.deepStrictEqual(dd.lossReasons({ reason: "fraudulent", evidence_details: { submission_count: 1 } }),
    ["Not sent: usage history, customer emails, receipt."]);
  assert.deepStrictEqual(dd.lossReasons({}), ["Couldn't read the evidence from Stripe."]);
  assert.deepStrictEqual(dd.lossReasons(null), ["Couldn't read the evidence from Stripe."]);
});

test("message fallback: a long Loss list splits into sections under Slack's limit", () => {
  const visaFraud = ["Didn't qualify for Visa Compelling Evidence 3.0.", "Only the auto-filled details were sent.",
    "Not sent: usage history, customer emails, receipt."];
  const many = Array.from({ length: 12 }, (_, i) => {
    const n = String(i).padStart(2, "0");
    return dd.toRow({ id: `du_${n}`, status: "lost", amount: 4700, reason: "fraudulent", submissions: 1 },
      `long-customer-name-${n}@example-domain.com`, visaFraud);
  });
  const b = dd.message({ label: "x", pending: 0, rows: many }, { tables: false }).blocks;
  const lossAt = b.findIndex((x) => x.type === "section" && /^\*Loss: /.test(x.text.text));
  const sections = b.slice(lossAt + 1, -1);
  assert.ok(sections.length > 1, `expected more than one section, got ${sections.length}`);
  for (const s of sections) assert.ok(s.type === "section" && s.text.text.length <= 2900, `section is ${s.text.text.length} characters`);
  assert.strictEqual(sections.reduce((n, s) => n + s.text.text.split("\n").length, 0), 12);
  const last = b[b.length - 1];
  assert.strictEqual(last.type, "context");
  assert.match(last.elements[0].text, /Possible reasons come from the evidence we sent/);
});

test("run: a failed dispute read shows a note in its cell and doesn't block the post", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const hook = sender();
  const r = await dd.run({ nowMs: JAN1, get: fakeGet({ failPaths: ["disputes/du_A"] }), sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "posted");
  assert.strictEqual(hook.sent[0].blocks[5].rows[1][5].text, "Couldn't read the evidence from Stripe.");
});

function fakeCb({ txs = {}, invoices = {}, fail = false } = {}) {
  const cbGet = async (p, params = {}) => {
    cbGet.calls.push(p);
    if (fail) throw new Error("chargebee 503 on " + p);
    if (p === "transactions") return { list: txs[params["id_at_gateway[is]"]] ? [{ transaction: txs[params["id_at_gateway[is]"]] }] : [] };
    if (p.startsWith("invoices/")) return { invoice: invoices[decodeURIComponent(p.slice(9))] };
    throw new Error(`unexpected ${p}`);
  };
  cbGet.calls = [];
  return cbGet;
}

test("planFor: Chargebee plan line, direct-sale product, Checkout line item, and failures", async () => {
  const cbGet = fakeCb({
    txs: { ch_cb: { linked_invoices: [{ invoice_id: "inv_1" }] }, ch_noinv: { linked_invoices: [] } },
    invoices: { inv_1: { line_items: [{ entity_type: "addon_item_price", description: "Extra hours" },
      { entity_type: "plan_item_price", description: "Grow Offer Plan" }] } },
  });
  const get = fakeGet({ sessions: { pi_9: { line_items: { data: [{ description: "AI Creator Lab - Founder Annual" }] } } } });
  const ctx = { get, cbGet };
  assert.strictEqual(await dd.planFor(ctx, { chargebee: true }, "ch_cb"), "Grow Offer Plan");
  assert.strictEqual(await dd.planFor(ctx, { chargebee: true }, "ch_noinv"), "-");
  assert.strictEqual(await dd.planFor({ get, cbGet: null }, { chargebee: true }, "ch_cb"), "-");
  assert.strictEqual(await dd.planFor(ctx, { chargebee: false, product: "Lead Magnet Lab II" }, "ch_x"), "Lead Magnet Lab II");
  assert.strictEqual(await dd.planFor(ctx, { chargebee: false, product: null, paymentIntent: "pi_9" }, "ch_x"), "AI Creator Lab - Founder Annual");
  assert.strictEqual(await dd.planFor(ctx, { chargebee: false, product: null, paymentIntent: null }, "ch_x"), "-");
  assert.strictEqual(await dd.planFor({ get, cbGet: fakeCb({ fail: true }) }, { chargebee: true }, "ch_cb"), "Couldn't read the plan");
});

test("chargebeeGet: vault URL with the query, and a lazy vault check", async () => {
  const saved = process.env.BILLING_VAULT_URL;
  try {
    process.env.BILLING_VAULT_URL = "http://vault.test";
    const urls = [];
    const fakeFetch = async (u) => { urls.push(u); return { ok: true, json: async () => ({ list: [] }) }; };
    await dd.chargebeeGet(fakeFetch)("transactions", { "id_at_gateway[is]": "ch_1", limit: "1" });
    assert.deepStrictEqual(urls, ["http://vault.test/chargebee/api/v2/transactions?id_at_gateway%5Bis%5D=ch_1&limit=1"]);
    delete process.env.BILLING_VAULT_URL;
    const get = dd.chargebeeGet(fakeFetch);
    await assert.rejects(get("transactions"), /billing vault/);
  } finally {
    if (saved === undefined) delete process.env.BILLING_VAULT_URL; else process.env.BILLING_VAULT_URL = saved;
  }
});

const T = (id, subject, iso) => ({ id, subject, createdMs: Date.parse(iso) });
test("hubspotFor: contact link, tickets from 60 days before the charge, newest first, 2 shown, clipped", async () => {
  const charge = Date.parse("2026-12-01T15:00:00Z");
  const hub = {
    contactId: async (email) => (email === "a@x.com" ? "101" : null),
    tickets: async () => [
      T("1", "Too old", "2026-09-30T12:00:00Z"),
      T("2", "Please cancel my subscription before the next renewal date", "2026-11-08T15:00:00Z"),
      T("3", "Refund?", "2026-12-03T15:00:00Z"),
      T("4", "Login help", "2026-11-20T15:00:00Z"),
    ],
  };
  const h = await dd.hubspotFor(hub, "a@x.com", charge);
  assert.strictEqual(h.contactUrl, "https://app.hubspot.com/contacts/23365482/record/0-1/101");
  assert.deepStrictEqual(h.tickets, [
    { label: "Dec 3, 2026: Refund?", url: "https://app.hubspot.com/contacts/23365482/record/0-5/3" },
    { label: "Nov 20, 2026: Login help", url: "https://app.hubspot.com/contacts/23365482/record/0-5/4" },
  ]);
  assert.strictEqual(h.more, 1);
  assert.strictEqual(h.note, null);
  const clipped = await dd.hubspotFor({ ...hub, tickets: async () => [T("2", "Please cancel my subscription before the next renewal date", "2026-11-08T15:00:00Z")] }, "a@x.com", charge);
  assert.strictEqual(clipped.tickets[0].label, "Nov 8, 2026: Please cancel my subscription before th…");
});

test("hubspotFor: no contact, no nearby tickets, a failed read, and no reader", async () => {
  const charge = Date.parse("2026-12-01T15:00:00Z");
  const empty = { contactUrl: null, tickets: [], more: 0 };
  assert.deepStrictEqual(await dd.hubspotFor({ contactId: async () => null }, "b@x.com", charge), { ...empty, note: "No HubSpot contact" });
  assert.deepStrictEqual(await dd.hubspotFor({ contactId: async () => "7" }, "unknown", charge), { ...empty, note: "No HubSpot contact" });
  const none = await dd.hubspotFor({ contactId: async () => "7", tickets: async () => [] }, "b@x.com", charge);
  assert.deepStrictEqual(none, { contactUrl: "https://app.hubspot.com/contacts/23365482/record/0-1/7", tickets: [], more: 0, note: "None near the charge" });
  assert.deepStrictEqual(await dd.hubspotFor({ contactId: async () => { throw new Error("hubspot 500"); } }, "b@x.com", charge), { ...empty, note: "Couldn't read HubSpot" });
  assert.deepStrictEqual(await dd.hubspotFor(null, "b@x.com", charge), { ...empty, note: "-" });
});

test("hubspotReader: contact search, then the contact's tickets with subject and created date", async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push([url, opts.method, opts.body ? JSON.parse(opts.body) : null]);
    if (url.endsWith("/contacts/search")) return { ok: true, json: async () => ({ results: [{ id: 55 }] }) };
    if (url.includes("/associations/tickets")) return { ok: true, json: async () => ({ results: [{ toObjectId: 9 }] }) };
    if (url.endsWith("/tickets/batch/read")) return { ok: true, json: async () => ({ results: [{ id: "9", properties: { subject: "Refund", createdate: "2026-11-08T15:00:00.000Z" } }] }) };
    throw new Error(url);
  };
  const hub = dd.hubspotReader({ token: "t", fetchImpl: fakeFetch });
  assert.strictEqual(await hub.contactId("a@x.com"), "55");
  assert.deepStrictEqual(await hub.tickets("55"), [{ id: "9", subject: "Refund", createdMs: Date.parse("2026-11-08T15:00:00Z") }]);
  assert.deepStrictEqual(calls[0][2].filterGroups[0].filters[0], { propertyName: "email", operator: "EQ", value: "a@x.com" });
  assert.strictEqual(calls[1][0], "https://api.hubapi.com/crm/v4/objects/contacts/55/associations/tickets?limit=100");
  assert.deepStrictEqual(calls[2][2].inputs, [{ id: "9" }]);
  await assert.rejects(dd.hubspotReader({ token: "" }).contactId("a@x.com"), /HUBSPOT_TOKEN/);
});

test("table: Customer links to HubSpot, Plan shows, Tickets list links with +N more, or a note", () => {
  const withHub = dd.toRow({ id: "du_h", status: "won", amount: 11900, reason: "fraudulent", submissions: 1 }, "a@x.com", [], {
    plan: "Grow Offer Plan", contactUrl: "https://app.hubspot.com/contacts/23365482/record/0-1/101",
    tickets: [{ label: "Dec 3, 2026: Refund?", url: "https://h/t/3" }, { label: "Nov 20, 2026: Login help", url: "https://h/t/4" }], more: 1, note: null });
  const noHub = dd.toRow({ id: "du_n", status: "won", amount: 4700, reason: "fraudulent", submissions: 1 }, "b@x.com", [], { plan: "Creator", note: "No HubSpot contact" });
  const t = dd.message({ label: "x", pending: 0, rows: [withHub, noHub] }).blocks[3];
  const [cust, , plan, , , tickets] = t.rows[1];
  assert.deepStrictEqual(cust.elements[0].elements, [{ type: "link", url: "https://app.hubspot.com/contacts/23365482/record/0-1/101", text: "a@x.com" }]);
  assert.strictEqual(plan.text, "Grow Offer Plan");
  assert.deepStrictEqual(tickets.elements[0].elements, [
    { type: "link", url: "https://h/t/3", text: "Dec 3, 2026: Refund?" }, { type: "text", text: "\n" },
    { type: "link", url: "https://h/t/4", text: "Nov 20, 2026: Login help" }, { type: "text", text: "\n+1 more" }]);
  assert.deepStrictEqual(t.rows[2][0], { type: "raw_text", text: "b@x.com" });
  assert.deepStrictEqual(t.rows[2][5], { type: "raw_text", text: "No HubSpot contact" });
});

test("fallback lines: plan and tickets included, Slack mrkdwn escaped, | removed from link labels", () => {
  const r = dd.toRow({ id: "du_e", status: "won", amount: 100, reason: "fraudulent", submissions: 1 }, "a&b@x.com", [], {
    plan: "Plan <Pro>", contactUrl: "https://h/c/1", tickets: [{ label: "Dec 3, 2026: A|B <c>", url: "https://h/t/1" }], more: 0, note: null });
  const text = dd.message({ label: "x", pending: 0, rows: [r] }, { tables: false }).blocks[3].text.text;
  assert.strictEqual(text, "• <https://h/c/1|a&amp;b@x.com> · $1.00 · Plan &lt;Pro&gt; · Fraudulent · Won · <https://h/t/1|Dec 3, 2026: A/B &lt;c&gt;> · <https://dashboard.stripe.com/acct_1F7REYBNy8nQkqEa/disputes/du_e|View in Stripe>");
});

test("run: rows carry the plan and HubSpot details; readers are optional", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC); // du_A lost (ch_A), du_B won (ch_B)
  const hook = sender();
  const charges = { ch_A: { billing_details: { email: "a@x.com" }, description: "ChargeBee customer: 1 (a@x.com)", created: 1764600000 },
    ch_B: { billing_details: { email: "b@x.com" }, description: "Lead Magnet Lab II", created: 1764600000 } };
  const cbGet = fakeCb({ txs: { ch_A: { linked_invoices: [{ invoice_id: "inv_A" }] } },
    invoices: { inv_A: { line_items: [{ entity_type: "plan_item_price", description: "Start Offer Plan" }] } } });
  const hubspot = { contactId: async (e) => (e === "a@x.com" ? "11" : null),
    tickets: async () => [{ id: "77", subject: "Cancel please", createdMs: 1764600000000 + 86400e3 }] };
  const r = await dd.run({ nowMs: JAN1, get: fakeGet({ charges }), cbGet, hubspot, sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "posted");
  const [win, loss] = [hook.sent[0].blocks[3], hook.sent[0].blocks[5]];
  assert.strictEqual(loss.rows[1][2].text, "Start Offer Plan");
  assert.strictEqual(loss.rows[1][0].elements[0].elements[0].url, "https://app.hubspot.com/contacts/23365482/record/0-1/11");
  assert.match(loss.rows[1][6].elements[0].elements[0].text, /: Cancel please$/);
  assert.strictEqual(win.rows[1][2].text, "Lead Magnet Lab II");
  assert.deepStrictEqual(win.rows[1][5], { type: "raw_text", text: "No HubSpot contact" });
});

test("hubspotReader: pages ticket associations past 100, batch-reads 100 at a time, searches the email lower-cased", async () => {
  const calls = [];
  const assocIds = (from, n) => Array.from({ length: n }, (_, i) => ({ toObjectId: from + i }));
  const fakeFetch = async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push([url, body]);
    if (url.endsWith("/contacts/search")) return { ok: true, json: async () => ({ results: [{ id: 55 }] }) };
    if (url.includes("/associations/tickets")) {
      return { ok: true, json: async () => (url.includes("after=a1") ? { results: assocIds(101, 30) }
        : { results: assocIds(1, 100), paging: { next: { after: "a1" } } }) };
    }
    if (url.endsWith("/tickets/batch/read")) {
      return { ok: true, json: async () => ({ results: body.inputs.map(({ id }) => ({ id, properties: { subject: `T${id}`, createdate: "2026-11-08T15:00:00.000Z" } })) }) };
    }
    throw new Error(url);
  };
  const hub = dd.hubspotReader({ token: "t", fetchImpl: fakeFetch });
  await hub.contactId("A@X.com");
  assert.strictEqual(calls[0][1].filterGroups[0].filters[0].value, "a@x.com");
  const tickets = await hub.tickets("55");
  assert.strictEqual(tickets.length, 130);
  const assoc = calls.filter(([u]) => u.includes("/associations/tickets"));
  assert.strictEqual(assoc.length, 2);
  assert.match(assoc[1][0], /after=a1/);
  assert.deepStrictEqual(calls.filter(([u]) => u.endsWith("/tickets/batch/read")).map(([, b]) => b.inputs.length), [100, 30]);
});

test("hubspotReader: a ticket subject's whitespace is collapsed", async () => {
  const fakeFetch = async (url) => {
    if (url.includes("/associations/tickets")) return { ok: true, json: async () => ({ results: [{ toObjectId: 9 }] }) };
    if (url.endsWith("/tickets/batch/read")) {
      return { ok: true, json: async () => ({ results: [{ id: "9", properties: { subject: "Refund \n  please\t now", createdate: "2026-11-08T15:00:00.000Z" } }] }) };
    }
    throw new Error(url);
  };
  const [t] = await dd.hubspotReader({ token: "t", fetchImpl: fakeFetch }).tickets("55");
  assert.strictEqual(t.subject, "Refund please now");
});

test("best-effort failures warn with the cause, never the email", async () => {
  const warned = [];
  const warn = (m) => warned.push(m);
  assert.strictEqual(await dd.planFor({ get: fakeGet({}), cbGet: fakeCb({ fail: true }), warn }, { chargebee: true }, "ch_cb"), "Couldn't read the plan");
  assert.strictEqual(warned.length, 1);
  assert.match(warned[0], /plan for ch_cb: chargebee 503/);
  const hub = { contactId: async () => { throw new Error("hubspot 500"); } };
  const h = await dd.hubspotFor(hub, "a@x.com", Date.parse("2026-12-01T15:00:00Z"), warn);
  assert.strictEqual(h.note, "Couldn't read HubSpot");
  assert.strictEqual(warned.length, 2);
  assert.match(warned[1], /hubspot: hubspot 500/);
  assert.ok(warned.every((m) => !m.includes("@")), warned.join("\n"));
});

test("chargeFacts: a generic Stripe subscription description isn't a product", async () => {
  const get = fakeGet({ charges: {
    ch_s: { billing_details: { email: "a@x.com" }, description: "Subscription creation", metadata: { sku: "bundle_upgrade" } },
    ch_t: { billing_details: { email: "a@x.com" }, description: "Subscription creation" },
  } });
  assert.strictEqual((await dd.chargeFacts(get, "ch_s")).product, "Bundle upgrade");
  assert.strictEqual((await dd.chargeFacts(get, "ch_t")).product, null);
});

test("planFor: the plan line wins over a plan setup fee", async () => {
  const cbGet = fakeCb({ txs: { ch_cb: { linked_invoices: [{ invoice_id: "inv_s" }] } },
    invoices: { inv_s: { line_items: [{ entity_type: "plan_setup", description: "Setup fee" },
      { entity_type: "plan_item_price", description: "Grow Offer Plan" }] } } });
  assert.strictEqual(await dd.planFor({ get: fakeGet({}), cbGet }, { chargebee: true }, "ch_cb"), "Grow Offer Plan");
});
