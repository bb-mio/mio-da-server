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
  const seen = {};
  const deps = { emit: (e) => emitted.push(e), scan: (p, range, originMain) => { scans.push(range); seen.originMain = originMain; return { ok: true }; }, now: () => Date.now() };
  return { fx, emitted, scans, seen, deps, repo: { path: fx.air, agent: "da", live: false } };
}
const tip = (fx) => fx.sh(fx.github, "rev-parse", "main");
const LEAK = { ok: false, kind: "leak", summary: "gitleaks found a possible secret, so nothing was pushed" };
// GitHub personal access token shape, built at runtime so this file has no token in it.
const fakeToken = () => "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const fails = (emitted) => emitted.filter((e) => e.level === "fail");

test("syncRepo: in sync does nothing", (t) => {
  const { deps, repo, scans } = setup(t);
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.action, "in-sync");
  assert.equal(s.ahead, 0);
  assert.equal(s.problem, null);
  assert.equal(s.problemKind, null);
  assert.equal(scans.length, 0);
});

test("syncRepo: Air ahead is scanned, then pushed", (t) => {
  const { fx, deps, repo, scans, seen } = setup(t);
  const base = tip(fx);
  const sha = fx.commit(fx.air, "a.txt", "1", "air work");
  const s = syncRepo("r", repo, {}, deps);
  assert.deepEqual(scans, [`${base}..${sha}`]);
  assert.equal(seen.originMain, base, "the scan gets GitHub's main, for its reviewed allowlist");
  assert.equal(s.action, "in-sync");
  assert.ok(s.lastPushAt);
  assert.equal(tip(fx), sha);
});

test("syncRepo: a commit made during the scan waits for the next run's scan", (t) => {
  const { fx, deps, repo, scans } = setup(t);
  const base = tip(fx);
  const first = fx.commit(fx.air, "a.txt", "1", "scanned work");
  let late = null;
  deps.scan = (p, range) => {
    scans.push(range);
    if (!late) late = fx.commit(fx.air, "b.txt", "2", "landed during the scan");
    return { ok: true };
  };
  const s1 = syncRepo("r", repo, {}, deps);
  assert.equal(tip(fx), first, "only the scanned commit is on GitHub");
  const s2 = syncRepo("r", repo, s1, deps);
  assert.deepEqual(scans, [`${base}..${first}`, `${first}..${late}`]);
  assert.equal(tip(fx), late);
  assert.equal(s2.action, "in-sync");
});

test("syncRepo: a secret blocks the push and alerts on the second run, once", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  deps.scan = () => LEAK;
  fx.commit(fx.air, "a.txt", "1", "oops");
  const s1 = syncRepo("r", repo, {}, deps);
  assert.match(s1.problem, /gitleaks/);
  assert.equal(s1.problemKind, "leak");
  assert.equal(emitted.length, 0, "a one-off blip doesn't page");
  const s2 = syncRepo("r", repo, s1, deps);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].level, "fail");
  syncRepo("r", repo, s2, deps);
  assert.equal(emitted.length, 1, "no repeat while the problem stays the same");
  assert.notEqual(tip(fx), fx.sh(fx.air, "rev-parse", "main"));
});

test("syncRepo: a leak, then gitleaks failing to run, are two problems with two alerts", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  fx.commit(fx.air, "a.txt", "1", "oops");
  deps.scan = () => LEAK;
  let s = syncRepo("r", repo, {}, deps);
  s = syncRepo("r", repo, s, deps);
  deps.scan = () => ({ ok: false, kind: "scan-error", summary: "gitleaks couldn't run (exit 1), so nothing was pushed" });
  s = syncRepo("r", repo, s, deps);
  assert.equal(s.problemKind, "scan-error");
  assert.equal(s.problemRuns, 1);
  syncRepo("r", repo, s, deps);
  assert.deepEqual(fails(emitted).map((e) => e.text), [`⚠️ r: ${LEAK.summary}`, "⚠️ r: gitleaks couldn't run (exit 1), so nothing was pushed"]);
});

test("syncRepo: a push changing the gitleaks allowlist is scanned, then held for a human", (t) => {
  for (const file of [".gitleaks.toml", ".gitleaksignore"]) {
    const { fx, deps, repo, scans } = setup(t);
    const base = tip(fx);
    fx.commit(fx.air, file, "[extend]\nuseDefault = true\n", "loosen the scan");
    const head = fx.commit(fx.air, "a.txt", "1", "more work");
    const s = syncRepo("r", repo, {}, deps);
    assert.equal(s.problemKind, "allowlist-change", file);
    assert.equal(s.problem, "this push changes the gitleaks allowlist; the scan with GitHub's rules is clean, push it by hand after reviewing the allowlist change");
    assert.deepEqual(scans, [`${base}..${head}`]);
    assert.equal(tip(fx), base);
  }
});

test("syncRepo: a held allowlist change that also carries a token is reported as the leak", (t) => {
  const { fx, deps, repo } = setup(t);
  // A stand-in scanner that only flags token-shaped text in the outgoing commits.
  deps.scan = (p, range) => (fx.sh(p, "log", "-p", range).includes("ghp_") ? LEAK : { ok: true });
  const base = tip(fx);
  fx.commit(fx.air, ".gitleaks.toml", "[extend]\nuseDefault = true\n[[allowlists]]\npaths = ['''cfg\\.js''']\n", "allow cfg.js");
  fx.commit(fx.air, "cfg.js", `const token = "${fakeToken()}";\n`, "token");
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.problemKind, "leak");
  assert.equal(s.problem, LEAK.summary);
  assert.equal(tip(fx), base);
});

test("syncRepo: if git can't tell whether the allowlist changed, nothing is pushed and it says so", (t) => {
  const { fx, deps, repo } = setup(t);
  const base = tip(fx);
  const head = fx.commit(fx.air, "a.txt", "1", "work");
  deps.scan = () => {
    fs.rmSync(path.join(fx.air, ".git", "objects", head.slice(0, 2), head.slice(2))); // git can no longer read head
    return { ok: true };
  };
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.problemKind, "git");
  assert.match(s.problem, /^couldn't tell whether this push changes the gitleaks allowlist: fatal: /);
  assert.equal(tip(fx), base);
});

test("syncRepo: a first push whose head has a .gitleaks.toml is held after a clean scan", (t) => {
  const { fx, deps, repo, scans } = setup(t, { pushed: false });
  const head = fx.commit(fx.air, ".gitleaks.toml", "[extend]\nuseDefault = true\n", "allowlist");
  const s = syncRepo("r", repo, {}, deps);
  assert.deepEqual(scans, [head]);
  assert.equal(s.problemKind, "allowlist-change");
  assert.throws(() => fx.sh(fx.github, "rev-parse", "--verify", "main"), "GitHub still has no main");
});

test("syncRepo: a push rejected because GitHub moved during the scan is a push problem, never forced", (t) => {
  const { fx, deps, repo } = setup(t);
  const other = fx.cloneOther();
  fx.commit(fx.air, "a.txt", "1", "air");
  let mac = null;
  deps.scan = () => {
    mac = fx.commit(other, "b.txt", "2", "mac");
    fx.sh(other, "push", "-q", "origin", "main");
    return { ok: true };
  };
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.problemKind, "push");
  assert.match(s.problem, /^push to GitHub failed: ! \[rejected\]/);
  assert.equal(tip(fx), mac);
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
  assert.equal(s1.problemKind, "diverged");
  assert.match(s1.problem, /rebase the Air's commits onto GitHub before the next deploy/);
  assert.doesNotMatch(s1.problem, /pull --rebase/, "no command that fails with uncommitted tracked files");
  syncRepo("r", repo, s1, deps);
  assert.equal(fails(emitted).length, 1);
});

test("syncRepo: a failed fetch is a fetch problem with git's error line", (t) => {
  const { fx, deps, repo } = setup(t);
  fx.sh(fx.air, "remote", "set-url", "origin", path.join(fx.root, "missing.git"));
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.problemKind, "fetch");
  assert.match(s.problem, /^fetch from GitHub failed: fatal: /);
  assert.notEqual(s.action, "in-sync");
});

test("syncRepo: an alert carrying git's error line is escaped for Slack, so a <!channel> in it can't ping", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  fx.sh(fx.air, "remote", "set-url", "origin", path.join(fx.root, "<!channel> & co.git"));
  const s1 = syncRepo("r", repo, {}, deps);
  assert.match(s1.problem, /^fetch from GitHub failed: fatal: .*<!channel> & co\.git/, "the state keeps git's line plain");
  const s2 = syncRepo("r", repo, s1, deps);
  assert.equal(s2.problem, s1.problem);
  assert.equal(fails(emitted).length, 1);
  const { text } = fails(emitted)[0];
  assert.ok(text.startsWith("⚠️ r: fetch from GitHub failed: fatal: "), text);
  assert.match(text, /&lt;!channel&gt; &amp; co\.git/);
  assert.doesNotMatch(text, /[<>]|&(?!amp;|lt;|gt;)/, "no bare & < > left");
});

test("syncRepo: the uncommitted-files notice is escaped for Slack too", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  fs.writeFileSync(path.join(fx.air, "wip.txt"), "x");
  syncRepo("r<!here>", repo, { dirtySince: 1 }, deps);
  assert.deepEqual(emitted.map((e) => e.text), ["✏️ r&lt;!here&gt; has had 1 uncommitted file(s) for over a day. GitHub doesn't have that work until it's committed."]);
});

test("syncRepo: the same kind of problem with different wording alerts on run 2", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  fx.sh(fx.air, "remote", "set-url", "origin", path.join(fx.root, "one.git"));
  const s1 = syncRepo("r", repo, {}, deps);
  fx.sh(fx.air, "remote", "set-url", "origin", path.join(fx.root, "two.git"));
  const s2 = syncRepo("r", repo, s1, deps);
  assert.notEqual(s1.problem, s2.problem);
  assert.equal(s2.problemRuns, 2);
  assert.equal(fails(emitted).length, 1);
});

test("syncRepo: recovery after a reported problem says so", (t) => {
  const { deps, repo, emitted } = setup(t);
  syncRepo("r", repo, { problem: "push to GitHub failed: x", problemKind: "push", problemRuns: 2, alerted: true }, deps);
  assert.equal(emitted.length, 1);
  assert.match(emitted[0].text, /back in sync/);
});

test("syncRepo: reported problem, then a different one for a run, then clear: recovery is still posted", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  const other = fx.cloneOther();
  fx.commit(other, "b.txt", "2", "from the mac");
  fx.sh(other, "push", "-q", "origin", "main");
  fx.commit(fx.air, "c.txt", "3", "on the air");
  let s = syncRepo("r", repo, {}, deps);
  s = syncRepo("r", repo, s, deps); // diverged, reported
  fx.sh(fx.air, "remote", "set-url", "origin", path.join(fx.root, "missing.git"));
  s = syncRepo("r", repo, s, deps); // fetch fails for one run
  assert.equal(s.problemKind, "fetch");
  fx.sh(fx.air, "remote", "set-url", "origin", fx.github);
  fx.sh(fx.air, "reset", "-q", "--hard", "origin/main");
  s = syncRepo("r", repo, s, deps);
  assert.equal(s.problemKind, null);
  assert.deepEqual(emitted.map((e) => e.level), ["fail", "info"]);
  assert.match(emitted[1].text, /back in sync/);
});

test("syncRepo: no local main is a problem, never in sync", (t) => {
  const { fx, deps, repo } = setup(t);
  fx.sh(fx.air, "branch", "-m", "main", "trunk");
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.problemKind, "no-main");
  assert.notEqual(s.action, "in-sync");
});

test("syncRepo: first push of a new repo scans the whole history", (t) => {
  const { fx, deps, repo, scans, seen } = setup(t, { pushed: false });
  const head = fx.sh(fx.air, "rev-parse", "main");
  const s = syncRepo("r", repo, {}, deps);
  assert.deepEqual(scans, [head]);
  assert.equal(seen.originMain, null);
  assert.equal(s.action, "in-sync");
  assert.equal(tip(fx), head);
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

test("syncRepo: a new live commit after a failed attempt requests a deploy again", (t) => {
  const { fx, deps, repo } = setup(t);
  repo.live = true;
  const other = fx.cloneOther();
  const failed = fx.commit(other, "c.txt", "3", "go live");
  fx.sh(other, "push", "-q", "origin", "main:live");
  const s1 = syncRepo("r", repo, { lastLiveAttempt: failed }, deps);
  assert.equal(s1.deployRequested, undefined);
  const fix = fx.commit(other, "d.txt", "4", "fix the deploy");
  fx.sh(other, "push", "-q", "origin", "main:live");
  assert.equal(syncRepo("r", repo, s1, deps).deployRequested, fix);
});

test("syncRepo: live and the Air both moved is a live-diverged problem", (t) => {
  const { fx, deps, repo } = setup(t);
  repo.live = true;
  const other = fx.cloneOther();
  fx.commit(other, "x.txt", "x", "live only");
  fx.sh(other, "push", "-q", "origin", "main:live");
  fx.commit(fx.air, "y.txt", "y", "air only");
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.problemKind, "live-diverged");
  assert.equal(s.deployRequested, undefined);
});

test("syncRepo: a live branch deleted on GitHub is forgotten", (t) => {
  const { fx, deps, repo } = setup(t);
  repo.live = true;
  const other = fx.cloneOther();
  fx.commit(other, "c.txt", "3", "go live");
  fx.sh(other, "push", "-q", "origin", "main:live");
  assert.ok(syncRepo("r", repo, {}, deps).deployRequested);
  fx.sh(other, "push", "-q", "origin", ":live");
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.live, null);
  assert.equal(s.deployRequested, undefined);
});

test("syncRepo: uncommitted files are counted", (t) => {
  const { fx, deps, repo } = setup(t);
  fs.writeFileSync(path.join(fx.air, "wip.txt"), "x");
  assert.equal(syncRepo("r", repo, {}, deps).dirty, 1);
});
