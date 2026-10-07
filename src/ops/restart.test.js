const test = require("node:test");
const assert = require("node:assert");
const { restartAndWait } = require("./restart");
const { fakeLc } = require("./fakeLc");
const noSleep = async () => {};

test("restartAndWait: waits for a new pid that stays up", async () => {
  const lc = fakeLc();
  const r = await restartAndWait("svc", { lc, sleep: noSleep, waitMs: 1000 });
  assert.equal(r.ok, true);
  assert.deepEqual(lc.calls, [["kickstart", "svc"]]);
});

test("restartAndWait: a stopped job is left alone", async () => {
  const lc = fakeLc({ disabled: ["svc"] });
  const r = await restartAndWait("svc", { lc, sleep: noSleep });
  assert.equal(r.skipped, "stopped");
  assert.equal(lc.calls.length, 0);
});

test("restartAndWait: reports failure when the job never comes back", async () => {
  const lc = fakeLc({ up: false });
  const r = await restartAndWait("svc", { lc, sleep: noSleep, waitMs: 20 });
  assert.equal(r.ok, false);
});

test("restartAndWait: a job that keeps crashing (a new pid every look) never counts as up", async () => {
  let pid = 100;
  const lc = { ...fakeLc(), print: () => ({ loaded: true, state: "running", pid: (pid += 1) }) };
  const r = await restartAndWait("svc", { lc, sleep: noSleep, waitMs: 20 });
  assert.equal(r.ok, false);
});

test("restartAndWait: a job launchd hasn't loaded is reported at once, without waiting", async () => {
  const lc = fakeLc({ notLoaded: ["svc"] });
  const t0 = Date.now();
  const r = await restartAndWait("svc", { lc, sleep: noSleep, waitMs: 2000 });
  assert.deepEqual(r, { label: "svc", ok: false, notLoaded: true });
  assert.ok(Date.now() - t0 < 1000, "didn't wait out waitMs");
});

test("restartAndWait: a launchctl timeout is unknown, not 'not loaded'", async () => {
  const lc = fakeLc({ unknown: ["svc"] });
  const r = await restartAndWait("svc", { lc, sleep: noSleep, waitMs: 2000 });
  assert.deepEqual(r, { label: "svc", ok: false, notLoaded: false, unknown: true });
  // Kickstart worked, but every look after it timed out.
  let first = true;
  const lc2 = { ...fakeLc(), print: () => (first ? ((first = false), { loaded: true, state: "running", pid: 5 }) : { loaded: null }) };
  const r2 = await restartAndWait("svc", { lc: lc2, sleep: noSleep, waitMs: 20 });
  assert.deepEqual(r2, { label: "svc", ok: false, unknown: true });
});
