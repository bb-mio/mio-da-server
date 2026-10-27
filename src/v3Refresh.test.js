// src/v3Refresh.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { refresh, swapIn, opsAlert } = require("./v3Refresh");

function deadPid() { return spawnSync(process.execPath, ["-e", ""]).pid; }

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
  const tmpd = path.join(dir, `generated.tmp-${deadPid()}`);
  fs.mkdirSync(tmpd);
  fs.writeFileSync(path.join(tmpd, "x"), "x");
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
  const part = alerts[0][1].match(/swap|docs: (x+)$/);
  assert.ok(part && part[1].length <= 300);
});

test("a fresh lock makes refresh skip without touching anything or alerting", async () => {
  const dir = root();
  fs.writeFileSync(path.join(dir, ".refresh.lock"), `${process.ppid} now`);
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
  fs.writeFileSync(lock, `${process.ppid} old`);
  const r = await refresh({ root: dir, steps: okSteps, now: () => Date.now() + 3 * 3600 * 1000, alert: () => {} });
  assert.equal(r.ok, true);
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
});

test("the lock is released after a failure too", async () => {
  const dir = root();
  await refresh({ root: dir, steps: { docs: async () => { throw new Error("x"); } }, alert: () => {} });
  assert.ok(!fs.existsSync(path.join(dir, ".refresh.lock")));
});

test("swapIn rolls back when the second rename fails", () => {
  const dir = root();
  const tmp = path.join(dir, "generated.tmp-1");
  fs.mkdirSync(tmp);
  let n = 0;
  const fsx = { ...fs, rmSync: fs.rmSync, existsSync: fs.existsSync, renameSync: (a, b) => { if (++n === 2) throw new Error("rename failed"); return fs.renameSync(a, b); } };
  assert.throws(() => swapIn(tmp, path.join(dir, "generated"), fsx), /rename failed/);
  assert.equal(fs.readFileSync(path.join(dir, "generated", "admin-map.md"), "utf8"), "OLD");
  assert.ok(!fs.existsSync(path.join(dir, "generated.old")));
});

test("steps as a function runs in setup: a throw there is the one-alert failure path", async () => {
  const dir = root();
  const alerts = [];
  const r = await refresh({ root: dir, steps: () => { throw new Error("GITHUB_TOKEN not set"); }, alert: (...a) => alerts.push(a) });
  assert.equal(r.ok, false);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /setup: GITHUB_TOKEN not set/);
  assert.equal(fs.readFileSync(path.join(dir, "generated", "admin-map.md"), "utf8"), "OLD");
});

test("a root that cannot be created fails through the alert path, not a throw", async () => {
  const dir = root(false);
  const file = path.join(dir, "afile");
  fs.writeFileSync(file, "x");
  const alerts = [];
  const r = await refresh({ root: path.join(file, "sub"), steps: okSteps, alert: (...a) => alerts.push(a) });
  assert.equal(r.ok, false);
  assert.equal(alerts.length, 1);
});

test("opsAlert escapes Slack specials and survives a throwing emit", () => {
  const got = [];
  opsAlert((e) => got.push(e))("fail", "<!channel> & co");
  assert.deepStrictEqual(got, [{ agent: "da", level: "fail", text: "&lt;!channel&gt; &amp; co" }]);
  assert.doesNotThrow(() => opsAlert(() => { throw new Error("x"); })("fail", "t"));
});

test("a live other pid's fresh lock is respected", async () => {
  const dir = root();
  fs.writeFileSync(path.join(dir, ".refresh.lock"), `${process.ppid} t\n`);
  const r = await refresh({ root: dir, steps: okSteps, alert: () => {} });
  assert.deepStrictEqual(r, { ok: false, skipped: true });
});

test("a dead pid's fresh lock is taken over", async () => {
  const dir = root();
  fs.writeFileSync(path.join(dir, ".refresh.lock"), `${deadPid()} t\n`);
  const r = await refresh({ root: dir, steps: okSteps, alert: () => {} });
  assert.equal(r.ok, true);
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
});

test("finishing does not remove a lock now owned by another pid", async () => {
  const dir = root();
  const lock = path.join(dir, ".refresh.lock");
  const steps = { docs: async () => { fs.writeFileSync(lock, `${process.ppid} stolen\n`); return {}; } };
  const r = await refresh({ root: dir, steps, alert: () => {} });
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(lock));
  assert.match(fs.readFileSync(lock, "utf8"), /stolen/);
});

test("another live pid's temp folder is left alone", async () => {
  const dir = root();
  const theirs = path.join(dir, `generated.tmp-${process.ppid}`);
  fs.mkdirSync(theirs);
  const r = await refresh({ root: dir, steps: okSteps, alert: () => {} });
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(theirs));
});

test("docsStep: carries the docs over when they're under 6 hours old, crawls when older or missing", async (t) => {
  const { docsStep } = require("./v3Refresh");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "v3ds-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gen = path.join(root, "generated");
  fs.mkdirSync(path.join(gen, "docs"), { recursive: true });
  fs.writeFileSync(path.join(gen, "docs", "index.md"), "# old docs");
  fs.writeFileSync(path.join(gen, "DOCS_AT"), "2026-10-27T10:00:00.000Z\n");
  let crawls = 0;
  const crawl = async (out) => { crawls++; fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(path.join(out, "index.md"), "# new docs"); return { pages: 1 }; };
  const t1 = path.join(root, "tmp1"); fs.mkdirSync(t1);
  const r1 = await docsStep({ dir: t1, gen, now: () => Date.parse("2026-10-27T12:00:00Z"), crawl });
  assert.equal(r1.carried, true);
  assert.equal(crawls, 0);
  assert.equal(fs.readFileSync(path.join(t1, "docs", "index.md"), "utf8"), "# old docs");
  assert.equal(fs.readFileSync(path.join(t1, "DOCS_AT"), "utf8").trim(), "2026-10-27T10:00:00.000Z");
  const t2 = path.join(root, "tmp2"); fs.mkdirSync(t2);
  await docsStep({ dir: t2, gen, now: () => Date.parse("2026-10-27T17:00:00Z"), crawl });
  assert.equal(crawls, 1);
  assert.equal(fs.readFileSync(path.join(t2, "docs", "index.md"), "utf8"), "# new docs");
  assert.equal(fs.readFileSync(path.join(t2, "DOCS_AT"), "utf8").trim(), "2026-10-27T17:00:00.000Z");
});
