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

function fakeGet({ events = [], disputes = [], charges = {}, fail = null }) {
  const get = async (p) => {
    if (fail) throw new Error(fail);
    if (p === "events") return { data: events, has_more: false };
    if (p === "disputes") return { data: disputes, has_more: false };
    if (p.startsWith("charges/")) return charges[p.slice(8)] || { billing_details: { email: `${p.slice(8)}@example.com` } };
    throw new Error(`unexpected ${p}`);
  };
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
  dd.toRow({ id: "du_3", status: "lost", amount: 4700, reason: "duplicate", submissions: 0 }, "c@example.com"),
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
  assert.deepStrictEqual(b[5].rows[1].slice(0, 4).map((c) => c.text), ["c@example.com", "$47.00", "Duplicate", "Lost, no response"]);
  const link = b[5].rows[1][4].elements[0].elements[0];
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
  assert.match(m.blocks[5].text.text, /c@example\.com · \$47\.00 · Duplicate · Lost, no response · <https:\/\/dashboard\.stripe\.com\/acct_1F7REYBNy8nQkqEa\/disputes\/du_3\|View in Stripe>/);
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

test("emailFor: billing email, then the customer's, then the receipt email", async () => {
  const charges = {
    ch_1: { billing_details: { email: "bill@x.com" }, customer: { email: "cust@x.com" } },
    ch_2: { billing_details: { email: null }, customer: { email: "cust@x.com" } },
    ch_3: { billing_details: {}, customer: "cus_123", receipt_email: "rcpt@x.com" },
    ch_4: { billing_details: {}, customer: null },
  };
  const get = fakeGet({ charges });
  assert.strictEqual(await dd.emailFor(get, "ch_1"), "bill@x.com");
  assert.strictEqual(await dd.emailFor(get, "ch_2"), "cust@x.com");
  assert.strictEqual(await dd.emailFor(get, "ch_3"), "rcpt@x.com");
  assert.strictEqual(await dd.emailFor(get, "ch_4"), "unknown");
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
