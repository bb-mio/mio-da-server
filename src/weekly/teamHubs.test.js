const test = require("node:test");
const assert = require("node:assert");
const { hubCounts, totalHubs } = require("./teamHubs");

test("hub counts: one Nova run for every team, blanks and junk skipped, total across teams", async () => {
  const calls = [];
  const r = await hubCounts(["1", "2", 2, "1", "3", null, "", "abc", undefined], {
    run: async (ids) => (calls.push(ids), { counts: { 1: 3, 2: 1, 3: 10 }, failed: [] }),
  });
  assert.deepEqual(calls, [["1", "2", "3"]], "a single call with the unique team ids");
  assert.equal(r.failed, 0);
  assert.equal(r.error, undefined);
  assert.equal(totalHubs(r.counts), 14);
  assert.equal(r.counts.get("3"), 10);
});

test("hub counts: a few lasting failures are reported; too many make it an error (no partial total)", async () => {
  const ids = Array.from({ length: 100 }, (_, i) => String(i + 1));
  const counts = Object.fromEntries(ids.map((id) => [id, 1]));
  delete counts["7"];
  const one = await hubCounts(ids, { run: async () => ({ counts, failed: ["7"], lastError: "HTTP 500" }) });
  assert.equal(one.failed, 1);
  assert.equal(one.error, undefined);
  const many = await hubCounts(ids, { run: async () => ({ counts: {}, failed: ids.slice(0, 10), lastError: "HTTP 500" }) });
  assert.match(many.error, /^10 of 100 team lookups failed \(HTTP 500\)$/);
});

test("hub counts: a lapsed Nova session is an error, not a zero", async () => {
  const r = await hubCounts(["1"], { run: async () => { throw new Error("Session lapsed (2FA challenge)"); } });
  assert.match(r.error, /Session lapsed/);
  assert.equal(r.counts.size, 0);
});

test("hub counts: no teams means no Nova call", async () => {
  let called = false;
  const r = await hubCounts([null, ""], { run: async () => { called = true; return { counts: {}, failed: [] }; } });
  assert.equal(called, false);
  assert.equal(totalHubs(r.counts), 0);
});
