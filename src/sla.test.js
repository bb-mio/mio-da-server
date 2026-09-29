const test = require("node:test");
const assert = require("node:assert");
const { businessMinutesBetween, toEst, slaStatusFor, breachReply, fmtOverdueBusiness } = require("./sla");

const e = (iso) => toEst(new Date(iso));

test("business minutes skip nights and weekends (Mon-Fri 9-5 ET)", () => {
  assert.equal(businessMinutesBetween(e("2026-10-02T16:00:00Z"), e("2026-10-05T14:00:00Z")), 360); // Fri 12:00 → Mon 10:00 = 5h + 1h
  assert.equal(businessMinutesBetween(e("2026-10-01T13:00:00Z"), e("2026-10-01T14:30:00Z")), 90);  // same day
  assert.equal(businessMinutesBetween(e("2026-10-01T20:00:00Z"), e("2026-10-02T14:00:00Z")), 120); // Thu 16:00 → Fri 10:00
  assert.equal(businessMinutesBetween(e("2026-10-03T14:00:00Z"), e("2026-10-04T20:00:00Z")), 0);   // all weekend
  assert.equal(businessMinutesBetween(e("2026-10-02T14:00:00Z"), e("2026-10-01T14:00:00Z")), 0);   // backwards
});

test("overdue wording is business time", () => {
  assert.equal(fmtOverdueBusiness(45), "overdue by 45 business minutes");
  assert.equal(fmtOverdueBusiness(60), "overdue by 1 business hour");
  assert.equal(fmtOverdueBusiness(360), "overdue by 6 business hours");
  assert.equal(fmtOverdueBusiness(390), "overdue by 6.5 business hours");
});

test("a breach over the weekend reads in business hours, not 70h", () => {
  // Created Tue Sep 29 13:00 EDT, P3 = 24 business hours → due Fri Oct 2 13:00. Checked Mon Oct 5 10:00:
  // Fri 13-17 (4h) + Mon 9-10 (1h) = 5 business hours overdue (wall clock would say 69h).
  const r = slaStatusFor({ createdAt: "2026-09-29T17:00:00Z", hsPriority: "MEDIUM", acv: null }, new Date("2026-10-05T14:00:00Z"));
  assert.equal(r.status, "breached");
  assert.equal(r.overdueBusinessMinutes, 300);
  assert.match(breachReply({ ...r, mention: "<@U1>" }), /was due .*, overdue by 5 business hours\)/);
  assert.doesNotMatch(breachReply({ ...r, mention: "<@U1>" }), /69h/);
});

test("the 75% warning is 75% of BUSINESS time, so it lands inside business hours", () => {
  // Tue Sep 29 13:00 EDT, P3 24 business hours → due Fri 13:00. 75% = 18 business hours = Thu 15:00.
  // (Wall-clock 75% would be Thu 19:00, after hours.)
  const at = (iso) => slaStatusFor({ createdAt: "2026-09-29T17:00:00Z", hsPriority: "MEDIUM", acv: null }, new Date(iso)).status;
  assert.equal(at("2026-10-01T18:59:00Z"), "ok");      // Thu 14:59
  assert.equal(at("2026-10-01T19:00:00Z"), "warning"); // Thu 15:00
  assert.equal(at("2026-10-02T16:59:00Z"), "warning"); // Fri 12:59
  assert.equal(at("2026-10-02T17:00:00Z"), "breached");
});
