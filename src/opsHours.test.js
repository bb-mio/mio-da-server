const test = require("node:test");
const assert = require("node:assert");
const { canPostNow } = require("./opsHours");

test("Mon-Fri 08:00-18:00 America/New_York (EDT)", () => {
  assert.equal(canPostNow(new Date("2026-09-28T11:59:00Z")), false); // Mon 07:59 EDT
  assert.equal(canPostNow(new Date("2026-09-28T12:00:00Z")), true);  // Mon 08:00
  assert.equal(canPostNow(new Date("2026-09-28T21:59:00Z")), true);  // Mon 17:59
  assert.equal(canPostNow(new Date("2026-09-28T22:00:00Z")), false); // Mon 18:00
});

test("weekends are off", () => {
  assert.equal(canPostNow(new Date("2026-10-03T16:00:00Z")), false); // Sat noon
  assert.equal(canPostNow(new Date("2026-10-04T16:00:00Z")), false); // Sun noon
});

test("winter (EST) uses the same wall clock", () => {
  assert.equal(canPostNow(new Date("2026-12-07T12:30:00Z")), false); // Mon 07:30 EST
  assert.equal(canPostNow(new Date("2026-12-07T13:30:00Z")), true);  // Mon 08:30 EST
});
