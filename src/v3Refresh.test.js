// src/v3Refresh.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { refresh } = require("./v3Refresh");

const dirs = [];
function root(withOld = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3r-"));
  dirs.push(dir);
  if (withOld) { fs.mkdirSync(path.join(dir, "generated")); fs.writeFileSync(path.join(dir, "generated", "admin-map.md"), "OLD"); }
  return dir;
}
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const okSteps = {
  docs: async (d) => { fs.mkdirSync(path.join(d, "docs")); fs.writeFileSync(path.join(d, "docs", "index.md"), "# Home"); return { pages: 1 }; },
  adminMap: async (d) => { fs.writeFileSync(path.join(d, "admin-map.md"), "NEW"); return { sha: "abc" }; },
};

test("success swaps the new pack in, stamps REFRESHED_AT, leaves no temp folders, no alert", async () => {
  const dir = root();
  const alerts = [];
  const r = await refresh({ root: dir, steps: okSteps, now: () => Date.parse("2026-10-24T07:30:00Z"), alert: (...a) => alerts.push(a) });
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, "generated", "admin-map.md"), "utf8"), "NEW");
  assert.equal(fs.readFileSync(path.join(dir, "generated", "REFRESHED_AT"), "utf8").trim(), "2026-10-24T07:30:00.000Z");
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
  assert.equal(alerts.length, 0);
});

test("a failing step keeps yesterday's pack and alerts once", async () => {
  const dir = root();
  const alerts = [];
  const r = await refresh({ root: dir, steps: { ...okSteps, adminMap: async () => { throw new Error("GitHub 401"); } }, alert: (...a) => alerts.push(a) });
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(path.join(dir, "generated", "admin-map.md"), "utf8"), "OLD");
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0][0], "fail");
  assert.match(alerts[0][1], /adminMap: GitHub 401/);
});

test("first run (no previous pack) works", async () => {
  const dir = root(false);
  assert.equal((await refresh({ root: dir, steps: okSteps, alert: () => {} })).ok, true);
  assert.ok(fs.existsSync(path.join(dir, "generated", "docs", "index.md")));
});

test("leftover temp and old folders from a crashed run are cleaned up", async () => {
  const dir = root();
  fs.mkdirSync(path.join(dir, "generated.tmp-999"));
  fs.writeFileSync(path.join(dir, "generated.tmp-999", "x"), "x");
  fs.mkdirSync(path.join(dir, "generated.old"));
  const r = await refresh({ root: dir, steps: okSteps, alert: () => {} });
  assert.equal(r.ok, true);
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
});

test("a crash between the two renames is recovered from generated.old", async () => {
  const dir = root(false);
  fs.mkdirSync(path.join(dir, "generated.old"));
  fs.writeFileSync(path.join(dir, "generated.old", "admin-map.md"), "OLD");
  const r = await refresh({ root: dir, steps: { docs: async () => { throw new Error("boom"); } }, alert: () => {} });
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(path.join(dir, "generated", "admin-map.md"), "utf8"), "OLD");
});

test("an alert that throws does not make refresh throw", async () => {
  const dir = root();
  const r = await refresh({ root: dir, steps: { docs: async () => { throw new Error("nope"); } }, alert: () => { throw new Error("slack down"); } });
  assert.equal(r.ok, false);
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
});

test("a long error message is truncated in the alert", async () => {
  const dir = root();
  const alerts = [];
  await refresh({ root: dir, steps: { docs: async () => { throw new Error("x".repeat(2000)); } }, alert: (...a) => alerts.push(a) });
  assert.ok(alerts[0][1].length < 500);
});

test("a fresh lock makes refresh skip without touching anything or alerting", async () => {
  const dir = root();
  fs.writeFileSync(path.join(dir, ".refresh.lock"), "123 now");
  const alerts = [];
  let ran = false;
  const r = await refresh({ root: dir, steps: { docs: async () => { ran = true; } }, alert: (...a) => alerts.push(a) });
  assert.deepStrictEqual(r, { ok: false, skipped: true });
  assert.equal(ran, false);
  assert.equal(alerts.length, 0);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), [".refresh.lock", "generated"]);
  assert.equal(fs.readFileSync(path.join(dir, "generated", "admin-map.md"), "utf8"), "OLD");
});

test("a lock older than 2 hours is taken over and removed afterwards", async () => {
  const dir = root();
  const lock = path.join(dir, ".refresh.lock");
  fs.writeFileSync(lock, "123 old");
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  fs.utimesSync(lock, old, old);
  const r = await refresh({ root: dir, steps: okSteps, alert: () => {} });
  assert.equal(r.ok, true);
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
});

test("the lock is released after a failure too", async () => {
  const dir = root();
  await refresh({ root: dir, steps: { docs: async () => { throw new Error("x"); } }, alert: () => {} });
  assert.ok(!fs.existsSync(path.join(dir, ".refresh.lock")));
});
