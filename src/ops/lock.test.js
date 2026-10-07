const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { acquire } = require("./lock");

const tmpLock = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "deploy.lock");
};

test("lock: second acquire fails while the first holder is alive", (t) => {
  const file = tmpLock(t);
  const a = acquire("deploy x", { file });
  assert.equal(a.ok, true);
  const b = acquire("deploy y", { file });
  assert.equal(b.ok, false);
  assert.equal(b.heldBy.what, "deploy x");
  assert.equal(b.heldBy.pid, process.pid);
  a.release();
  assert.equal(acquire("deploy z", { file }).ok, true);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["deploy.lock"], "no temp files left behind");
});

test("lock: a lock left by a dead process is taken over", (t) => {
  const file = tmpLock(t);
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, what: "crashed deploy" }));
  assert.equal(acquire("deploy x", { file }).ok, true);
});

test("lock: a lock taken before the last boot is stale even if its pid is in use again", (t) => {
  const file = tmpLock(t);
  const beforeBoot = new Date(Date.now() - os.uptime() * 1000 - 3600e3).toISOString();
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, what: "deploy before a reboot", at: beforeBoot }));
  assert.equal(acquire("deploy x", { file }).ok, true);
});

test("lock: an unreadable lock or one with pid 0 is stale", (t) => {
  const file = tmpLock(t);
  fs.writeFileSync(file, "not json");
  assert.equal(acquire("deploy x", { file }).ok, true);
  fs.writeFileSync(file, JSON.stringify({ pid: 0, what: "bad pid" })); // kill(0, 0) would hit our own group
  assert.equal(acquire("deploy y", { file }).ok, true);
});

test("lock: release leaves a lock someone else holds alone", (t) => {
  const file = tmpLock(t);
  const a = acquire("deploy x", { file });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, what: "someone else" }));
  a.release();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).what, "someone else");
});
