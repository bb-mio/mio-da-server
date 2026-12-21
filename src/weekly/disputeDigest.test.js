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
