const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { acquire, takeOver } = require("./lock");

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

test("lock: a taker that judged an old lock stale doesn't remove the lock another taker just took", (t) => {
  const file = tmpLock(t);
  const stale = JSON.stringify({ pid: 999999, what: "crashed deploy" });
  fs.writeFileSync(file, stale);
  // Taker B read `stale` and judged it dead; before B acts, taker A takes over.
  const a = acquire("deploy a", { file });
  assert.equal(a.ok, true);
  const mine = fs.readFileSync(file, "utf8");
  assert.equal(takeOver(file, stale), false, "B finds a different lock and puts it back");
  assert.equal(fs.readFileSync(file, "utf8"), mine, "A's lock is untouched");
  assert.equal(acquire("deploy b", { file }).ok, false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["deploy.lock"], "nothing left aside");
  fs.writeFileSync(file, stale);
  assert.equal(takeOver(file, stale), true, "the stale lock itself is moved away");
  assert.equal(fs.existsSync(file), false);
});

test("lock: two processes taking over the same stale lock at once: exactly one wins", async (t) => {
  const file = tmpLock(t);
  const script = `const { acquire } = require(${JSON.stringify(path.join(__dirname, "lock.js"))});
    const until = Number(process.argv[2]);
    while (Date.now() < until) {} // start together
    const r = acquire("taker", { file: ${JSON.stringify(file)} });
    console.log(r.ok ? "ok" : "busy");
    setTimeout(() => {}, 400); // hold it (alive) while the other one tries`;
  for (let round = 0; round < 5; round++) {
    fs.writeFileSync(file, JSON.stringify({ pid: 999999, what: "crashed deploy" }));
    const until = String(Date.now() + 300);
    const outs = await Promise.all([0, 1].map(() => new Promise((resolve) => {
      const c = spawn(process.execPath, ["-e", script, until], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      c.stdout.on("data", (d) => { out += d; });
      c.on("close", () => resolve(out.trim()));
    })));
    assert.deepEqual(outs.sort(), ["busy", "ok"], `round ${round}`);
    fs.rmSync(file, { force: true });
  }
});

test("lock: liveHolder names a live holder, and null for a free, unreadable, dead or pre-boot lock", (t) => {
  const { liveHolder } = require("./lock");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-lock-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "deploy.lock");
  assert.equal(liveHolder(file), null);
  fs.writeFileSync(file, "{nope");
  assert.equal(liveHolder(file), null);
  const now = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, what: "deploy x", at: now }));
  assert.deepEqual(liveHolder(file), { pid: process.pid, what: "deploy x", at: now });
  fs.writeFileSync(file, JSON.stringify({ pid: 0, what: "deploy x", at: now }));
  assert.equal(liveHolder(file), null);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, what: "deploy x", at: new Date(Date.now() - (os.uptime() + 3600) * 1000).toISOString() }));
  assert.equal(liveHolder(file), null);
});
