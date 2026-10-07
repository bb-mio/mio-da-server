const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
// Before anything reads paths(): this file must never touch the real ~/.mioda-ops.
process.env.OPS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ops-dep-"));
test.after(() => fs.rmSync(process.env.OPS_HOME, { recursive: true, force: true }));
const { makeFixture } = require("./gitFixture");
const { fakeLc } = require("./fakeLc");
const { deploy } = require("./deploy");
const { paths, readJson } = require("./paths");

function setup(t, { live = false, testsPass = true } = {}) {
  const fx = makeFixture();
  t.after(fx.cleanup);
  const seq = [];
  const emitted = [];
  const lc = fakeLc({ seq });
  const repos = { r: { path: fx.air, agent: "tme", live, test: { cmd: "true", args: [] }, restart: [
    { label: "svc.main" },
    { label: "svc.dash", when: /^dashboard\// },
    { label: "svc.ops", when: /^src\/ops\//, last: true },
  ] } };
  const opts = { repos, agents: { tme: { detail: "full" } }, lc, emit: (e) => { emitted.push(e); seq.push("emit"); }, runTests: () => ({ ok: testsPass, out: testsPass ? "ok" : "1 failing" }), sleep: async () => {}, waitMs: 1000, by: "tester" };
  const pushFromOther = (file, msg) => { const o = fx.cloneOther(); const sha = fx.commit(o, file, String(Math.random()), msg); fx.sh(o, "push", "-q", "origin", "main"); return sha; };
  return { fx, seq, emitted, lc, opts, pushFromOther };
}
const head = (fx) => fx.sh(fx.air, "rev-parse", "HEAD");
const lockHeld = () => fs.existsSync(paths().DEPLOY_LOCK);

test("deploy: fast-forwards to GitHub main, restarts, reports the commits", async (t) => {
  const { fx, emitted, lc, opts, pushFromOther } = setup(t);
  const sha = pushFromOther("README.md", "fix pitch wording");
  const r = await deploy("r", opts);
  assert.equal(r.ok, true, r.text);
  assert.equal(head(fx), sha);
  assert.deepEqual(lc.calls, [["kickstart", "svc.main"]], "only jobs whose paths changed");
  assert.match(emitted[0].text, /fix pitch wording/);
  assert.match(emitted[0].text, /svc\.main back up/);
  assert.equal(readJson(paths().DEPLOYS).tme.sha, sha);
  assert.equal(lockHeld(), false);
});

test("deploy: a live-branch report names the commit's author; a manual or button deploy says who ran it", async (t) => {
  for (const [via, who] of [["live branch", "author tester"], ["manual", "by tester"], ["button", "by tester"]]) {
    const { emitted, opts, pushFromOther } = setup(t);
    const sha = pushFromOther("a.txt", "x");
    const r = await deploy("r", { ...opts, via });
    assert.equal(r.ok, true, r.text);
    assert.equal(emitted[0].text.split("\n")[0], `✅ Deployed \`${sha.slice(0, 7)}\` to r (${via}, ${who})`);
  }
});

test("deploy: refuses uncommitted changes", async (t) => {
  const { fx, opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "x");
  const before = head(fx);
  fs.writeFileSync(path.join(fx.air, "wip.txt"), "x");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.equal(r.retry, true, "nothing changed: worth retrying once fixed");
  assert.match(r.text, /uncommitted/);
  assert.equal(head(fx), before);
});

// Every way deploy refuses before the merge, set up after GitHub got a new commit.
const REFUSALS = {
  "not on main": ({ fx }) => fx.sh(fx.air, "checkout", "-q", "-b", "side"),
  "uncommitted changes": ({ fx }) => fs.writeFileSync(path.join(fx.air, "wip.txt"), "x"),
  "fetch failed": ({ fx }) => fx.sh(fx.air, "remote", "set-url", "origin", path.join(fx.root, "gone.git")),
  "diverged": ({ fx }) => fx.commit(fx.air, "b.txt", "x", "on the air"),
  "unknown commit": ({ opts }) => { opts.targetSha = "0123456789abcdef0123456789abcdef01234567"; },
  "older commit": ({ fx, opts }) => { // the Air already runs GitHub's latest; asked for its parent
    fx.sh(fx.air, "pull", "-q", "--ff-only", "origin", "main");
    opts.targetSha = fx.sh(fx.air, "rev-parse", "HEAD~1");
  },
};

test("deploy: every refusal before the merge is retryable, and a live-branch one isn't reported", async (t) => {
  for (const [why, arrange] of Object.entries(REFUSALS)) {
    const ctx = setup(t);
    ctx.pushFromOther("a.txt", "from github");
    arrange(ctx);
    const before = head(ctx.fx);
    const r = await deploy("r", { ...ctx.opts, via: "live branch" });
    assert.equal(r.ok, false, why);
    assert.equal(r.retry, true, `${why}: ${r.text}`);
    assert.equal(ctx.emitted.length, 0, `${why}: the backup job retries and alerts itself`);
    assert.equal(head(ctx.fx), before, why);
    assert.equal(ctx.lc.calls.length, 0, why);
  }
});

test("deploy: an older commit than what's running is refused: deploy only moves forward", async (t) => {
  const { fx, emitted, opts, pushFromOther } = setup(t);
  const old = head(fx);
  const sha = pushFromOther("a.txt", "x");
  await deploy("r", opts);
  assert.equal(head(fx), sha);
  const r = await deploy("r", { ...opts, targetSha: old.slice(0, 7) });
  assert.equal(r.ok, false);
  assert.equal(r.text, `r: not deployed, \`${old.slice(0, 7)}\` is older than what's running (\`${sha.slice(0, 7)}\`). Deploy only moves forward; to roll back, \`git revert\` on GitHub, then deploy`);
  assert.equal(emitted.at(-1).text, r.text, "a person asked for it: reported");
  assert.equal(head(fx), sha);
});

test("deploy: a fetch that collides with the backup job's (cannot lock ref) is tried once more", async (t) => {
  const { fx, opts, pushFromOther } = setup(t);
  const sha = pushFromOther("a.txt", "x");
  const refLock = path.join(fx.air, ".git", "refs", "remotes", "origin", "main.lock");
  fs.writeFileSync(refLock, "");
  let waits = 0;
  opts.sleep = async () => { waits += 1; fs.rmSync(refLock, { force: true }); };
  const r = await deploy("r", opts);
  assert.equal(r.ok, true, r.text);
  assert.equal(head(fx), sha);
  assert.ok(waits >= 1);
});

test("deploy: a fetch that keeps colliding is refused with git's error line", async (t) => {
  const { fx, opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "x");
  fs.writeFileSync(path.join(fx.air, ".git", "refs", "remotes", "origin", "main.lock"), "");
  const r = await deploy("r", opts);
  assert.equal(r.retry, true);
  assert.match(r.text, /^r: not deployed, fetch from GitHub failed: error: cannot lock ref 'refs\/remotes\/origin\/main'/);
});

test("deploy: failing tests roll back and nothing restarts", async (t) => {
  const { fx, lc, emitted, opts, pushFromOther } = setup(t, { testsPass: false });
  const before = head(fx);
  pushFromOther("a.txt", "breaks things");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /tests failed\. Still running `[0-9a-f]{7}`\./);
  assert.match(emitted[0].text, /1 failing/, "TME is full detail: test output included");
  assert.equal(head(fx), before);
  assert.equal(lc.calls.length, 0);
});

test("deploy: a commit made on the Air during the tests isn't rolled back", async (t) => {
  const { fx, lc, opts, pushFromOther } = setup(t, { testsPass: false });
  pushFromOther("a.txt", "breaks things");
  let theirs = null;
  const failing = opts.runTests;
  opts.runTests = (repo) => { theirs = fx.commit(fx.air, "c.txt", "x", "another session's commit"); return failing(repo); };
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /tests failed\. Couldn't roll back to `[0-9a-f]{7}` \(the Air's main moved during the deploy\); nothing was restarted, so the jobs still run it, but these jobs will load the failing code if they restart: svc\.main\. Check ~\/r before deploying again\./);
  assert.equal(head(fx), theirs, "their commit is still on main");
  assert.equal(lc.calls.length, 0);
});

test("deploy: a job that doesn't come back on the new code: rolled back, and the same jobs restarted on the old", async (t) => {
  const { fx, emitted, opts, pushFromOther } = setup(t);
  const prev = head(fx);
  let sha = null;
  opts.lc = fakeLc({ up: (label) => label !== "svc.dash" || head(fx) !== sha });
  opts.waitMs = 50;
  sha = pushFromOther("dashboard/app.js", "bad dashboard change");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.equal(r.rolledBack, true);
  assert.equal(head(fx), prev);
  assert.deepEqual(opts.lc.calls.map((c) => c[1]), ["svc.main", "svc.dash", "svc.main", "svc.dash"], "both went back to the old code");
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].level, "fail");
  const lines = emitted[0].text.split("\n");
  assert.equal(lines[0], `⚠️ r: svc.dash did not come back on \`${sha.slice(0, 7)}\`; rolled back to \`${prev.slice(0, 7)}\` (manual, by tester)`);
  assert.deepEqual(lines.slice(2).map((l) => l.replace(/\d+ s$/, "N s")), [
    "• svc.main back up in N s",
    "• svc.dash did NOT come back up",
    "• after the rollback: svc.main back up in N s",
    "• after the rollback: svc.dash back up in N s",
  ]);
  const rec = readJson(paths().DEPLOYS).tme;
  assert.equal(rec.sha, prev, "recorded as what's running");
  assert.equal(rec.rolledBackFrom, sha);
});

test("deploy: still down after the rollback is said so, and live doesn't move", async (t) => {
  const { fx, emitted, opts, pushFromOther } = setup(t, { live: true });
  const prev = head(fx);
  opts.lc = fakeLc({ up: false });
  opts.waitMs = 20;
  pushFromOther("a.txt", "x");
  const r = await deploy("r", opts);
  assert.equal(r.rolledBack, true);
  assert.equal(head(fx), prev);
  assert.match(emitted[0].text, /\n• after the rollback: svc\.main still down$/);
  assert.throws(() => fx.sh(fx.github, "rev-parse", "--verify", "-q", "refs/heads/live"), "live wasn't moved to a commit that isn't running");
  assert.equal(readJson(paths().DEPLOYS).tme.sha, prev);
});

test("deploy: a job down on the new code with a commit made on the Air meanwhile: no rollback, and the jobs are named", async (t) => {
  const { fx, emitted, opts, pushFromOther } = setup(t);
  const prev = head(fx);
  let theirs = null;
  opts.lc = fakeLc({ up: () => { if (!theirs) theirs = fx.commit(fx.air, "c.txt", "x", "another session's commit"); return false; } });
  opts.waitMs = 20;
  const sha = pushFromOther("a.txt", "x");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.equal(r.rolledBack, undefined);
  assert.equal(head(fx), theirs, "their commit stays");
  assert.equal(opts.lc.calls.length, 1, "nothing restarted again");
  assert.equal(emitted[0].text.split("\n")[0], `⚠️ r: svc.main did not come back on \`${sha.slice(0, 7)}\`; couldn't roll back to \`${prev.slice(0, 7)}\` (the Air's main moved during the deploy). These jobs will load the failing code if they restart: svc.main. Check ~/r. (manual, by tester)`);
  assert.equal(readJson(paths().DEPLOYS).tme.sha, sha);
});

test("deploy: a job launchd hasn't loaded is reported, without rolling back", async (t) => {
  const { fx, emitted, opts, pushFromOther } = setup(t);
  opts.lc = fakeLc({ notLoaded: ["svc.main"] });
  const sha = pushFromOther("a.txt", "x");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.equal(r.rolledBack, undefined);
  assert.equal(head(fx), sha, "the new code didn't cause it, so it stays");
  assert.match(emitted[0].text, /^⚠️ Deployed `[0-9a-f]{7}` to r/);
  assert.match(emitted[0].text, /\n• svc\.main isn't loaded, so it wasn't restarted$/);
  assert.equal(readJson(paths().DEPLOYS).tme.sha, sha);
});

test("deploy: the Air having its own commits stops the deploy with a rebase hint", async (t) => {
  const { fx, opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "from github");
  fx.commit(fx.air, "b.txt", "x", "on the air");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /git pull --rebase/);
});

test("deploy: the Air only being ahead of GitHub is nothing to deploy", async (t) => {
  const { fx, lc, opts } = setup(t);
  const base = head(fx);
  const mine = fx.commit(fx.air, "b.txt", "x", "on the air, not backed up yet");
  const r = await deploy("r", opts);
  assert.equal(r.ok, true, r.text);
  assert.equal(r.text, `r: already running \`${mine.slice(0, 7)}\`, which includes \`${base.slice(0, 7)}\`; nothing to deploy`);
  assert.equal(lc.calls.length, 0);
});

test("deploy: already running is not an error", async (t) => {
  const { opts } = setup(t);
  const r = await deploy("r", opts);
  assert.equal(r.ok, true);
  assert.match(r.text, /already running/);
});

test("deploy: an ops change restarts the Ops bot last, after reporting", async (t) => {
  const { seq, opts, pushFromOther } = setup(t);
  pushFromOther("src/ops/x.js", "ops tweak");
  await deploy("r", opts);
  assert.deepEqual(seq, ["svc.main", "emit", "svc.ops"]);
});

test("deploy: on a live repo, live follows the deployed commit", async (t) => {
  const { fx, opts, pushFromOther } = setup(t, { live: true });
  opts.repos.r.live = true;
  const sha = pushFromOther("a.txt", "x");
  await deploy("r", opts);
  assert.equal(fx.sh(fx.github, "rev-parse", "live"), sha);
});

test("deploy: GitHub moving mid-deploy doesn't change what's merged or pushed to live", async (t) => {
  const { fx, opts, pushFromOther } = setup(t, { live: true });
  const sha = pushFromOther("a.txt", "x");
  let later = null;
  opts.runTests = () => {
    later = pushFromOther("b.txt", "pushed during the tests");
    fx.sh(fx.air, "fetch", "-q", "origin"); // the backup job fetching meanwhile
    return { ok: true, out: "ok" };
  };
  const r = await deploy("r", opts);
  assert.equal(r.ok, true, r.text);
  assert.notEqual(later, sha);
  assert.equal(head(fx), sha);
  assert.equal(fx.sh(fx.github, "rev-parse", "live"), sha);
  assert.equal(r.target, sha);
});

test("deploy: a failed fetch reports git's error line", async (t) => {
  const { fx, opts } = setup(t);
  fx.sh(fx.air, "remote", "set-url", "origin", path.join(fx.root, "gone.git"));
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /^r: not deployed, fetch from GitHub failed: fatal: /);
});

test("deploy: a held lock stops a manual deploy, reported as busy", async (t) => {
  const { emitted, opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "x");
  fs.writeFileSync(paths().DEPLOY_LOCK, JSON.stringify({ pid: process.pid, what: "deploy other" }));
  t.after(() => fs.rmSync(paths().DEPLOY_LOCK, { force: true }));
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.equal(r.busy, true);
  assert.match(r.text, /another deploy is running \(deploy other\)/);
  assert.equal(emitted.length, 1, "a person asked for it: say why it didn't happen");
  assert.equal(emitted[0].level, "fail");
  assert.equal(lockHeld(), true, "the other deploy's lock is left alone");
});

test("deploy: a held lock stops a live-branch deploy quietly (the backup job retries every run)", async (t) => {
  const { emitted, opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "x");
  fs.writeFileSync(paths().DEPLOY_LOCK, JSON.stringify({ pid: process.pid, what: "deploy other" }));
  t.after(() => fs.rmSync(paths().DEPLOY_LOCK, { force: true }));
  const r = await deploy("r", { ...opts, via: "live branch" });
  assert.deepEqual(r, { ok: false, busy: true, text: "r: not deployed, another deploy is running (deploy other)" });
  assert.equal(emitted.length, 0);
});

test("deploy: an error after taking the lock is reported, rolled back, and the lock released", async (t) => {
  const { fx, lc, emitted, opts, pushFromOther } = setup(t);
  const before = head(fx);
  pushFromOther("a.txt", "x");
  opts.runTests = () => { throw new Error("spawn npm ENOENT\nmore detail"); };
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /^r: not deployed, the deploy crashed \(spawn npm ENOENT\)\. Still running `[0-9a-f]{7}`\.$/);
  assert.equal(emitted.length, 1);
  assert.equal(head(fx), before);
  assert.equal(lc.calls.length, 0);
  assert.equal(lockHeld(), false);
});

test("deploy: an error after the tests passed is reported without rolling back", async (t) => {
  const { fx, opts, pushFromOther } = setup(t);
  const sha = pushFromOther("a.txt", "x");
  opts.lc = { ...opts.lc, isDisabled: () => { throw new Error("launchctl exploded"); } };
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /^r: deploy crashed after `[0-9a-f]{7}` passed its tests, so jobs may be partly restarted: launchctl exploded$/);
  assert.equal(head(fx), sha, "the checked commit stays");
  assert.equal(lockHeld(), false);
});

test("deploy: a report that can't be written doesn't stop the deploy", async (t) => {
  const { fx, opts, pushFromOther } = setup(t);
  const sha = pushFromOther("a.txt", "x");
  opts.emit = () => { throw new Error("EACCES: events"); };
  const errors = [];
  t.mock.method(console, "error", (...a) => errors.push(a.join(" ")));
  const r = await deploy("r", opts);
  assert.equal(r.ok, true, r.text);
  assert.equal(head(fx), sha);
  assert.deepEqual(errors, ["r: report not written: EACCES: events"]);
  assert.equal(lockHeld(), false);
});

test("deploy: deploys.json that can't be written is logged; the report stands and the Ops bot still restarts", async (t) => {
  const { emitted, lc, opts, pushFromOther } = setup(t);
  fs.rmSync(paths().DEPLOYS, { recursive: true, force: true });
  fs.mkdirSync(paths().DEPLOYS);
  t.after(() => fs.rmSync(paths().DEPLOYS, { recursive: true, force: true }));
  const errors = [];
  t.mock.method(console, "error", (...a) => errors.push(a.join(" ")));
  pushFromOther("src/ops/x.js", "ops change");
  const r = await deploy("r", opts);
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(emitted.map((e) => e.level), ["info"], "no 'deploy crashed' after the success report");
  assert.deepEqual(lc.calls.map((c) => c[1]), ["svc.main", "svc.ops"]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^r: deploys\.json not written: EISDIR/);
});

test("deploy: an unknown repo throws", async () => {
  await assert.rejects(() => deploy("nope", {}), /unknown repo/);
});

test("deploy: commit subjects and authors are escaped for Slack in the report (a <!channel> subject pings nobody)", async (t) => {
  const { emitted, opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "ping <!channel> & <@U1>");
  const r = await deploy("r", opts);
  assert.equal(r.ok, true, r.text);
  assert.ok(r.text.includes("ping <!channel> & <@U1>"), "the returned text stays plain for the terminal");
  assert.ok(emitted[0].text.includes("ping &lt;!channel&gt; &amp; &lt;@U1&gt;"), emitted[0].text);
  assert.ok(!/<[!@]/.test(emitted[0].text), emitted[0].text);
});

test("deploy: a job whose launchctl timed out is reported as unknown, and nothing is rolled back", async (t) => {
  const { fx, emitted, opts, pushFromOther } = setup(t);
  const { fakeLc } = require("./fakeLc");
  const sha = pushFromOther("a.txt", "x");
  const r = await deploy("r", { ...opts, lc: fakeLc({ unknown: ["svc.main"] }) });
  assert.equal(head(fx), sha, "not rolled back");
  assert.equal(r.rolledBack, undefined);
  assert.ok(emitted[0].text.includes("• svc.main status unknown (launchctl timed out), so it wasn't confirmed back up"), emitted[0].text);
  assert.ok(!/isn't loaded/.test(emitted[0].text));
});
