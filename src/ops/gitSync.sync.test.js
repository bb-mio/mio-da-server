const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { makeFixture } = require("./gitFixture");
const { syncRepo } = require("./gitSync");

function setup(t, opts) {
  const fx = makeFixture(opts);
  t.after(fx.cleanup);
  const emitted = [];
  const scans = [];
  const deps = { emit: (e) => emitted.push(e), scan: (p, range) => { scans.push(range); return { ok: true }; }, now: () => Date.now() };
  return { fx, emitted, scans, deps, repo: { path: fx.air, agent: "da", live: false } };
}

test("syncRepo: in sync does nothing", (t) => {
  const { deps, repo, scans } = setup(t);
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.action, "in-sync");
  assert.equal(s.ahead, 0);
  assert.equal(s.problem, null);
  assert.equal(scans.length, 0);
});

test("syncRepo: Air ahead is scanned, then pushed", (t) => {
  const { fx, deps, repo, scans } = setup(t);
  const sha = fx.commit(fx.air, "a.txt", "1", "air work");
  const s = syncRepo("r", repo, {}, deps);
  assert.deepEqual(scans, ["origin/main..main"]);
  assert.equal(s.action, "in-sync");
  assert.ok(s.lastPushAt);
  assert.equal(fx.sh(fx.github, "rev-parse", "main"), sha);
});

test("syncRepo: a secret blocks the push and alerts on the second run, once", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  deps.scan = () => ({ ok: false, summary: "gitleaks found a possible secret, so nothing was pushed" });
  fx.commit(fx.air, "a.txt", "1", "oops");
  const s1 = syncRepo("r", repo, {}, deps);
  assert.match(s1.problem, /gitleaks/);
  assert.equal(emitted.length, 0, "a one-off blip doesn't page");
  const s2 = syncRepo("r", repo, s1, deps);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].level, "fail");
  syncRepo("r", repo, s2, deps);
  assert.equal(emitted.length, 1, "no repeat while the problem stays the same");
  assert.notEqual(fx.sh(fx.github, "rev-parse", "main"), fx.sh(fx.air, "rev-parse", "main"));
});

test("syncRepo: GitHub ahead lists the pending commits and pushes nothing", (t) => {
  const { fx, deps, repo } = setup(t);
  const other = fx.cloneOther();
  fx.commit(other, "b.txt", "2", "rashid fix");
  fx.sh(other, "push", "-q", "origin", "main");
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.action, "behind");
  assert.equal(s.behind, 1);
  assert.equal(s.pending[0].subject, "rashid fix");
  assert.equal(s.problem, null);
});

test("syncRepo: diverged is a problem, reported after two runs", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  const other = fx.cloneOther();
  fx.commit(other, "b.txt", "2", "from the mac");
  fx.sh(other, "push", "-q", "origin", "main");
  fx.commit(fx.air, "c.txt", "3", "on the air");
  const s1 = syncRepo("r", repo, {}, deps);
  assert.equal(s1.action, "diverged");
  assert.match(s1.problem, /pull --rebase/);
  syncRepo("r", repo, s1, deps);
  assert.equal(emitted.filter((e) => e.level === "fail").length, 1);
});

test("syncRepo: recovery after a reported problem says so", (t) => {
  const { deps, repo, emitted } = setup(t);
  syncRepo("r", repo, { problem: "push to GitHub failed: x", problemRuns: 2 }, deps);
  assert.equal(emitted.length, 1);
  assert.match(emitted[0].text, /back in sync/);
});

test("syncRepo: first push of a new repo scans the whole history", (t) => {
  const { fx, deps, repo, scans } = setup(t, { pushed: false });
  const s = syncRepo("r", repo, {}, deps);
  assert.deepEqual(scans, [null]);
  assert.equal(s.action, "in-sync");
  assert.equal(fx.sh(fx.github, "rev-parse", "main"), fx.sh(fx.air, "rev-parse", "main"));
});

test("syncRepo: live ahead requests a deploy, but not twice for the same commit", (t) => {
  const { fx, deps, repo } = setup(t);
  repo.live = true;
  const other = fx.cloneOther();
  const sha = fx.commit(other, "c.txt", "3", "go live");
  fx.sh(other, "push", "-q", "origin", "main");
  fx.sh(other, "push", "-q", "origin", "main:live");
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.deployRequested, sha);
  const s2 = syncRepo("r", repo, { ...s, lastLiveAttempt: sha }, deps);
  assert.equal(s2.deployRequested, undefined);
});

test("syncRepo: uncommitted files are counted", (t) => {
  const { fx, deps, repo } = setup(t);
  fs.writeFileSync(path.join(fx.air, "wip.txt"), "x");
  assert.equal(syncRepo("r", repo, {}, deps).dirty, 1);
});
