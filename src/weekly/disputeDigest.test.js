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
