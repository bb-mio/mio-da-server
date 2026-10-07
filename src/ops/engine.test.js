const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
// Before anything reads paths(): this file must never touch the real ~/.mioda-ops.
process.env.OPS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ops-engine-"));
test.after(() => fs.rmSync(process.env.OPS_HOME, { recursive: true, force: true }));
delete process.env.OPS_ADMIN_IDS;
delete process.env.OPS_TME_IDS;
const { noteTransition, tick, loadState } = require("./engine");
const { paths, readJson, writeJson } = require("./paths");
const { AGENTS } = require("./repos");

const NOW = Date.parse("2026-10-07T15:00:00Z");
const fresh = () => ({ levels: {}, downRuns: {}, downSince: {} });
const snap = (level, extra = {}) => ({ title: "TME Support Assistant", level, reason: level === "down" ? "sales-advisor not loaded" : null, ...extra });

test("engine: down needs two checks in a row; the alert is the watcher's, in the down app's thread", () => {
  const state = fresh();
  const emitted = [];
  const emit = (e) => emitted.push(e);
  noteTransition(state, "tme", snap("down"), { emit, now: NOW });
  assert.equal(emitted.length, 0, "one down check is a restart in progress");
  noteTransition(state, "tme", snap("down"), { emit, now: NOW + 60e3 });
  assert.deepEqual(emitted, [{ agent: "tme", publisher: "da", level: "fail", text: "🔴 TME Support Assistant is down: sales-advisor not loaded" }]);
  noteTransition(state, "tme", snap("down"), { emit, now: NOW + 120e3 });
  assert.equal(emitted.length, 1, "announced once");
  noteTransition(state, "tme", snap("up"), { emit, now: NOW + 60e3 + 3 * 60e3 });
  assert.deepEqual(emitted[1], { agent: "tme", publisher: "da", level: "info", text: "🟢 TME Support Assistant is back up (down 4m)" }, "timed from the first failed check");
  noteTransition(state, "tme", snap("up"), { emit, now: NOW + 600e3 });
  assert.equal(emitted.length, 2);
  assert.deepEqual(state.downSince, {});
});

test("engine: the DA's alerts are posted by TME", () => {
  const state = fresh();
  const emitted = [];
  for (let i = 0; i < 2; i++) noteTransition(state, "da", snap("down", { title: "Mio DA", reason: "server not loaded" }), { emit: (e) => emitted.push(e), now: NOW + i * 60e3 });
  assert.equal(emitted[0].agent, "da");
  assert.equal(emitted[0].publisher, "tme");
});

test("engine: no down alert while a deploy holds the lock; it comes after if still down", () => {
  const state = fresh();
  const emitted = [];
  const emit = (e) => emitted.push(e);
  noteTransition(state, "tme", snap("down"), { emit, deployRunning: true, now: NOW });
  noteTransition(state, "tme", snap("down"), { emit, deployRunning: true, now: NOW + 60e3 });
  assert.equal(emitted.length, 0);
  noteTransition(state, "tme", snap("down"), { emit, deployRunning: false, now: NOW + 120e3 });
  assert.equal(emitted.length, 1);
  // A deploy restart: one down check, then up. Nothing said.
  const quiet = fresh();
  noteTransition(quiet, "tme", snap("down"), { emit, now: NOW });
  noteTransition(quiet, "tme", snap("up"), { emit, now: NOW + 60e3 });
  assert.equal(emitted.length, 1);
});

test("engine: down then stopped over SSH says stopped, not back up; degraded counts as back up", () => {
  const emitted = [];
  const emit = (e) => emitted.push(e);
  const a = fresh();
  for (let i = 0; i < 2; i++) noteTransition(a, "tme", snap("down"), { emit, now: NOW + i * 60e3 });
  noteTransition(a, "tme", snap("stopped"), { emit, now: NOW + 180e3 });
  assert.equal(emitted.length, 2);
  assert.match(emitted[1].text, /^⏸️ TME Support Assistant was stopped/);
  emitted.pop();
  const b = fresh();
  for (let i = 0; i < 2; i++) noteTransition(b, "tme", snap("down"), { emit, now: NOW + i * 60e3 });
  noteTransition(b, "tme", snap("degraded"), { emit, now: NOW + 180e3 });
  assert.match(emitted[2].text, /back up/);
});

test("engine: a failed alert write never stops the status", () => {
  const state = fresh();
  const emit = () => { throw new Error("EACCES"); };
  for (let i = 0; i < 2; i++) noteTransition(state, "tme", snap("down"), { emit, now: NOW + i * 60e3 });
  assert.equal(state.levels.tme, "down");
});

// A gather stand-in: the shape snapshotAgent needs, everything up.
function upInput(key) {
  const a = AGENTS[key];
  const running = { info: { loaded: true, state: "running", pid: 10, lastExit: "0" }, disabled: false, startedAt: NOW - 3600e3 };
  const services = {};
  for (const l of a.services) services[l] = running;
  const scheduled = {};
  for (const l of a.scheduled || []) scheduled[l] = { info: { loaded: true, lastExit: "0" }, lastRunAt: NOW - 600e3 };
  const repo = { head: "a".repeat(40), originMain: "a".repeat(40), branch: "main", ahead: 0, behind: 0, dirty: 0, problem: null, pending: [], checkedAt: NOW - 60e3 };
  const repos = {};
  for (const r of a.repos) repos[r] = repo;
  return {
    services, scheduled, repos, flagSet: false, toolUptime: {}, deploy: null,
    hb: { pid: 1, startedAt: new Date(NOW - 3600e3).toISOString(), ts: new Date(NOW - 5e3).toISOString(), parts: { slack: { connected: true } } },
    host: key === "da" ? { bootAt: NOW - 86400e3, freeBytes: 100e9 } : null,
    offsite: key === "da" ? { at: new Date(NOW - 3600e3).toISOString() } : null,
  };
}

test("engine: tick writes one status file per agent with what its publisher needs", () => {
  const state = fresh();
  const lc = { disabledSet: () => new Set() };
  const written = tick(state, { now: NOW, lc, emit: () => {}, gatherFn: (key) => upInput(key), deployRunning: () => false });
  assert.deepEqual(written, ["da", "tme"]);
  const tme = readJson(path.join(paths().STATUS_DIR, "tme.json"));
  assert.equal(tme.agent, "tme");
  assert.equal(tme.channel, "C0C71HWMYP7");
  assert.equal(tme.level, "up");
  assert.equal(tme.checkedAt, NOW);
  assert.deepEqual(tme.allowed, ["U07EHN238HZ"]);
  assert.deepEqual(tme.mentions, ["U07EHN238HZ"]);
  assert.equal(tme.watcher, "da");
  assert.deepEqual(tme.repos, ["sales-advisor"]);
  assert.match(tme.hash, /^[0-9a-f]{40}$/);
  assert.match(tme.blocks[0].text.text, /^🟢 \*TME Support Assistant\*/);
  assert.equal(tme.text, "🟢 TME Support Assistant");
  const da = readJson(path.join(paths().STATUS_DIR, "da.json"));
  assert.equal(da.watcher, "tme");
  assert.match(da.blocks[0].text.text, /🖥️ \*Air\*/);
  assert.equal(fs.statSync(path.join(paths().STATUS_DIR, "da.json")).mode & 0o777, 0o600);
  assert.deepEqual(readJson(paths().ENGINE_STATE).levels, { da: "up", tme: "up" });
});

test("engine: one agent that throws doesn't blank the others", () => {
  fs.rmSync(paths().STATUS_DIR, { recursive: true, force: true });
  const lc = { disabledSet: () => { throw new Error("launchctl gone"); } };
  const gatherFn = (key) => { if (key === "da") throw new Error("boom"); return upInput(key); };
  const written = tick(fresh(), { now: NOW, lc, emit: () => {}, gatherFn, deployRunning: () => false });
  assert.deepEqual(written, ["tme"]);
  assert.ok(fs.existsSync(path.join(paths().STATUS_DIR, "tme.json")));
  assert.ok(!fs.existsSync(path.join(paths().STATUS_DIR, "da.json")));
});

test("engine: a down agent over two ticks raises one alert in the events spool", () => {
  const events = require("./events");
  const state = fresh();
  const down = (key) => {
    const i = upInput(key);
    if (key === "tme") i.services["com.mioda.sales-advisor"] = { info: { loaded: false }, disabled: false };
    return i;
  };
  const opts = { lc: { disabledSet: () => new Set() }, gatherFn: down, deployRunning: () => false };
  tick(state, { ...opts, now: NOW });
  tick(state, { ...opts, now: NOW + 60e3 });
  const p = events.pending({ publisher: "da" });
  assert.equal(p.length, 1);
  assert.deepEqual({ agent: p[0].event.agent, level: p[0].event.level, text: p[0].event.text }, { agent: "tme", level: "fail", text: "🔴 TME Support Assistant is down: sales-advisor not loaded" });
  assert.equal(events.pending({ publisher: "tme" }).length, 0, "a down app can't post its own alert");
  assert.equal(readJson(path.join(paths().STATUS_DIR, "tme.json")).level, "down");
});

test("engine: loadState keeps saved state and ignores junk", () => {
  writeJson(paths().ENGINE_STATE, { levels: { tme: "down" }, downRuns: "x", downSince: { tme: 5 } });
  assert.deepEqual(loadState(), { levels: { tme: "down" }, downRuns: {}, downSince: { tme: 5 } });
  fs.writeFileSync(paths().ENGINE_STATE, "{nope");
  assert.deepEqual(loadState(), fresh());
});

test("engine: an app stopped over SSH, and started again, is announced by its watcher in its thread", () => {
  const state = fresh();
  const emitted = [];
  const emit = (e) => emitted.push(e);
  noteTransition(state, "tme", snap("stopped"), { emit, now: NOW });
  assert.equal(emitted.length, 0, "already stopped when the engine first looked: no transition seen");
  noteTransition(state, "tme", snap("up"), { emit, now: NOW + 60e3 });
  assert.deepEqual(emitted, [{ agent: "tme", publisher: "da", level: "info", text: "▶️ TME Support Assistant is running again" }]);
  noteTransition(state, "tme", snap("stopped"), { emit, now: NOW + 120e3 });
  assert.deepEqual(emitted[1], { agent: "tme", publisher: "da", level: "info", text: "⏸️ TME Support Assistant was stopped (not via Slack); its status message is frozen until it starts again" });
  noteTransition(state, "tme", snap("stopped"), { emit, now: NOW + 180e3 });
  assert.equal(emitted.length, 2, "said once");
  const da = fresh();
  noteTransition(da, "da", snap("up", { title: "Mio DA" }), { emit, now: NOW });
  noteTransition(da, "da", snap("stopped", { title: "Mio DA" }), { emit, now: NOW + 60e3 });
  assert.deepEqual([emitted[2].agent, emitted[2].publisher], ["da", "tme"]);
});

test("engine: only a live deploy lock holds back a down alert (a dead pid or a pre-boot lock is stale)", (t) => {
  const { deployLocked } = require("./engine");
  t.after(() => fs.rmSync(paths().DEPLOY_LOCK, { force: true }));
  const { spawnSync } = require("child_process");
  const deadPid = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  const cases = [
    [{ pid: process.pid, what: "deploy sales-advisor", at: new Date().toISOString() }, true],
    [{ pid: Number(deadPid), what: "deploy sales-advisor", at: new Date().toISOString() }, false],
    [{ pid: process.pid, what: "deploy sales-advisor", at: new Date(Date.now() - (os.uptime() + 3600) * 1000).toISOString() }, false],
  ];
  for (const [lock, live] of cases) {
    writeJson(paths().DEPLOY_LOCK, lock);
    assert.equal(deployLocked(), live, JSON.stringify(lock));
    // Through tick, with the real lock check: two down checks alert unless the lock is live.
    const state = fresh();
    const emitted = [];
    const down = (key) => { const i = upInput(key); if (key === "tme") i.services["com.mioda.sales-advisor"] = { info: { loaded: false }, disabled: false }; return i; };
    const opts = { lc: { disabledSet: () => new Set() }, gatherFn: down, emit: (e) => emitted.push(e) };
    tick(state, { ...opts, now: NOW });
    tick(state, { ...opts, now: NOW + 60e3 });
    assert.equal(emitted.length, live ? 0 : 1, JSON.stringify(lock));
  }
  fs.rmSync(paths().DEPLOY_LOCK, { force: true });
  assert.equal(deployLocked(), false, "no lock file");
});
