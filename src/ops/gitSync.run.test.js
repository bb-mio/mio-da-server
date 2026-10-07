const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
// Before anything reads paths(): this file must never touch the real ~/.mioda-ops.
process.env.OPS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ops-run-"));
test.after(() => fs.rmSync(process.env.OPS_HOME, { recursive: true, force: true }));
const { makeFixture } = require("./gitFixture");
const { runOnce } = require("./gitSync");
const { paths, readJson, writeJson } = require("./paths");

const state = () => readJson(paths().REPOS_STATE, {});
const short = (sha) => sha.slice(0, 7);

// One fixture per repo name, a fresh state file, and recorders for what runOnce does.
function setup(t, names = ["r"]) {
  fs.rmSync(paths().REPOS_STATE, { force: true });
  const fx = {};
  const repos = {};
  for (const name of names) {
    fx[name] = makeFixture();
    t.after(fx[name].cleanup);
    repos[name] = { path: fx[name].air, agent: "da", live: false };
  }
  const emitted = [];
  const logs = [];
  const deploys = [];
  const opts = {
    repos,
    emit: (e) => emitted.push(e),
    scan: () => ({ ok: true }),
    log: (...words) => logs.push(words.join(" ")),
    deploy: async (name, o) => { deploys.push({ name, ...o }); return { ok: true }; },
  };
  return { fx, repos, emitted, logs, deploys, opts };
}
const tip = (f) => f.sh(f.github, "rev-parse", "main");

// Someone moves `live` on GitHub ahead of the Air. Returns the live commit.
function goLive(t, f, repo) {
  repo.live = true;
  const other = f.cloneOther();
  const sha = f.commit(other, "x.txt", "1", "go live");
  f.sh(other, "push", "-q", "origin", "main");
  f.sh(other, "push", "-q", "origin", "main:live");
  return sha;
}

test("runOnce: writes state and runs a live deploy once, even if it fails", async (t) => {
  const { fx, repos, deploys, opts } = setup(t);
  const sha = goLive(t, fx.r, repos.r);
  opts.deploy = async (name, o) => { deploys.push({ name, ...o }); return { ok: false }; };
  await runOnce(opts);
  assert.deepEqual(deploys, [{ name: "r", targetSha: sha, via: "live branch", by: "Fixture" }]);
  await runOnce(opts);
  assert.equal(deploys.length, 1, "a failed live deploy isn't retried until live moves again");
  assert.equal(state().r.lastLiveAttempt, sha);
});

test("runOnce: a busy deploy (another deploy holds the lock) is retried on the next run", async (t) => {
  const { fx, repos, deploys, logs, opts } = setup(t);
  const sha = goLive(t, fx.r, repos.r);
  const answers = [{ ok: false, busy: true, text: "r: not deployed, another deploy is running" }, { ok: true }];
  opts.deploy = async (name, o) => { deploys.push(o.targetSha); return answers.shift(); };
  await runOnce(opts);
  assert.equal(state().r.lastLiveAttempt, null, "the attempt is taken back");
  assert.ok(logs.some((l) => l === `r live deploy ${short(sha)} waits: another deploy is running; retrying next run`), logs.join("\n"));
  await runOnce(opts);
  assert.deepEqual(deploys, [sha, sha]);
  assert.equal(state().r.lastLiveAttempt, sha);
  await runOnce(opts);
  assert.equal(deploys.length, 2, "done once it ran");
});

test("runOnce: a deploy that throws is retried on the next run and doesn't stop the run", async (t) => {
  const { fx, repos, deploys, logs, opts } = setup(t);
  const sha = goLive(t, fx.r, repos.r);
  let throws = true;
  opts.deploy = async (name, o) => {
    deploys.push(o.targetSha);
    if (throws) throw new Error("deploy blew up\nsecond line");
    return { ok: true };
  };
  await runOnce(opts);
  assert.equal(state().r.lastLiveAttempt, null);
  assert.ok(logs.includes(`r live deploy ${short(sha)} didn't run, retrying next run: deploy blew up`), logs.join("\n"));
  throws = false;
  await runOnce(opts);
  assert.deepEqual(deploys, [sha, sha]);
  assert.equal(state().r.lastLiveAttempt, sha);
});

// Until Batch C adds src/ops/deploy.js, the backup job runs on the Air without it.
const HAS_DEPLOY = fs.existsSync(path.join(__dirname, "deploy.js"));
test("runOnce: without deploy.js, a live deploy is logged as not run and retried", { skip: HAS_DEPLOY && "deploy.js exists; the thrown-deploy test covers this now" }, async (t) => {
  const { fx, repos, logs, opts } = setup(t);
  const sha = goLive(t, fx.r, repos.r);
  delete opts.deploy;
  const s = await runOnce(opts);
  assert.equal(s.r.problem, null, "the backup itself is fine");
  assert.equal(state().r.lastLiveAttempt, null);
  assert.ok(logs.includes(`r live deploy ${short(sha)} didn't run, retrying next run: Cannot find module './deploy'`), logs.join("\n"));
});

test("runOnce: a repo whose sync crashes is a problem, alerted on run 2, and recovers like any other", async (t) => {
  const { fx, repos, emitted, logs, opts } = setup(t, ["bad"]);
  const f = fx.bad;
  writeJson(paths().REPOS_STATE, { bad: { lastLiveAttempt: "feedface", lastDirtyNoticeAt: 1 } });
  fs.writeFileSync(path.join(f.air, "wip.txt"), "uncommitted");
  f.commit(f.air, "a.txt", "1", "pushed before the crashes");
  await runOnce(opts);
  const before = state().bad;
  assert.ok(before.lastPushAt);
  assert.ok(before.dirtySince);
  assert.equal(before.lastLiveAttempt, "feedface");
  assert.equal(before.lastDirtyNoticeAt, 1);

  let crashing = true;
  opts.scan = () => { if (crashing) throw new Error("boom"); return { ok: true }; };
  const head = f.commit(f.air, "b.txt", "2", "waits for the crash to clear");
  await runOnce(opts);
  const s1 = state().bad;
  assert.equal(s1.problemKind, "crash");
  assert.equal(s1.problem, "sync crashed: boom");
  assert.equal(s1.problemRuns, 1);
  const kept = ({ lastPushAt, lastLiveAttempt, dirtySince, lastDirtyNoticeAt }) => ({ lastPushAt, lastLiveAttempt, dirtySince, lastDirtyNoticeAt });
  assert.deepEqual(kept(s1), kept(before), "what the last run knew is kept");
  assert.equal(emitted.length, 0, "one crash doesn't page");
  assert.ok(logs.some((l) => l.startsWith("bad problem: sync crashed: boom\nError: boom\n    at ")), "the stack is logged once");

  await runOnce(opts);
  assert.equal(state().bad.problemRuns, 2);
  await runOnce(opts);
  assert.deepEqual(emitted, [{ agent: "da", level: "fail", text: "⚠️ bad: sync crashed: boom" }], "alerted once");
  assert.equal(logs.filter((l) => l.startsWith("bad problem:")).length, 1);

  crashing = false;
  await runOnce(opts);
  assert.equal(state().bad.problemKind, null);
  assert.equal(tip(f), head);
  assert.deepEqual(emitted.map((e) => e.text), ["⚠️ bad: sync crashed: boom", "✅ bad: back in sync with GitHub"]);
});

test("runOnce: the other repos are still backed up when one crashes", async (t) => {
  const { fx, emitted, logs, opts } = setup(t, ["bad", "good"]);
  fx.bad.commit(fx.bad.air, "a.txt", "1", "bad work");
  const head = fx.good.commit(fx.good.air, "a.txt", "1", "good work");
  opts.scan = (p) => { if (p === fx.bad.air) throw new Error("boom"); return { ok: true }; };
  await runOnce(opts);
  const s = state();
  assert.equal(s.bad.problemKind, "crash");
  assert.equal(s.good.action, "in-sync");
  assert.equal(s.good.problem, null);
  assert.equal(tip(fx.good), head);
  assert.ok(logs.includes(`good pushed ${short(head)}`), logs.join("\n"));
  assert.equal(emitted.length, 0);
});
