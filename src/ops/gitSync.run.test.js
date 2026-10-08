const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
// Before anything reads paths(): this file must never touch the real ~/.mioda-ops.
process.env.OPS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ops-run-"));
test.after(() => fs.rmSync(process.env.OPS_HOME, { recursive: true, force: true }));
const { makeFixture } = require("./gitFixture");
const { runOnce } = require("./gitSync");
const { deploy: realDeploy } = require("./deploy");
const { fakeLc } = require("./fakeLc");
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

// The other repo pushes a new commit to main and live. Returns it.
function moveLive(f, file) {
  const other = f.cloneOther();
  const sha = f.commit(other, file, "2", `live moves (${file})`);
  f.sh(other, "push", "-q", "origin", "main", "main:live");
  return sha;
}

test("runOnce: a live deploy that keeps not running alerts on the 2nd try, once, and stops after the 3rd until live moves", async (t) => {
  const { fx, repos, deploys, emitted, logs, opts } = setup(t);
  const sha = goLive(t, fx.r, repos.r);
  opts.deploy = async (name, o) => { deploys.push(o.targetSha); throw new Error("Cannot find module './deploy'"); };
  await runOnce(opts);
  assert.deepEqual(state().r.liveNotRun, { sha, count: 1 });
  assert.equal(state().r.lastLiveAttempt, null, "retried next run");
  assert.equal(emitted.length, 0, "one miss doesn't page");
  assert.ok(logs.some((l) => l.startsWith(`r live deploy ${short(sha)} error: Error: Cannot find module`)), "the stack is logged on the first miss");

  await runOnce(opts);
  assert.deepEqual(emitted, [{ agent: "da", level: "fail", text: `⚠️ r: live deploy of \`${short(sha)}\` couldn't run: Cannot find module './deploy'. One more try next run, then it waits until \`live\` moves.` }]);
  assert.equal(state().r.lastLiveAttempt, null, "still retried after the alert");

  await runOnce(opts);
  assert.equal(state().r.lastLiveAttempt, sha, "the third miss records it as attempted");
  assert.ok(logs.includes(`r live deploy ${short(sha)} didn't run 3 times, not retried until live moves: Cannot find module './deploy'`), logs.join("\n"));
  await runOnce(opts);
  assert.equal(deploys.length, 3, "not retried while live stays put");
  assert.equal(emitted.length, 1, "alerted once");

  const sha2 = moveLive(fx.r, "y.txt");
  await runOnce(opts);
  assert.deepEqual(deploys, [sha, sha, sha, sha2], "a new live commit is tried");
  assert.deepEqual(state().r.liveNotRun, { sha: sha2, count: 1 }, "with a fresh count");
  assert.equal(emitted.length, 1);
});

test("runOnce: a busy deploy lock is retried every run and never counts toward the alert", async (t) => {
  const { fx, repos, deploys, emitted, opts } = setup(t);
  const sha = goLive(t, fx.r, repos.r);
  const answers = ["throw", "busy", "busy", "busy", "busy", "throw"];
  opts.deploy = async (name, o) => {
    deploys.push(o.targetSha);
    if (answers.shift() === "throw") throw new Error("boom");
    return { ok: false, busy: true, text: "r: not deployed, another deploy is running" };
  };
  for (let i = 0; i < 5; i++) await runOnce(opts);
  assert.equal(deploys.length, 5, "tried every run");
  assert.deepEqual(state().r.liveNotRun, { sha, count: 1 }, "busy runs neither count nor reset");
  assert.equal(state().r.lastLiveAttempt, null);
  assert.equal(emitted.length, 0);
  await runOnce(opts);
  assert.equal(emitted.length, 1, "the second real miss alerts");
  assert.match(emitted[0].text, /live deploy of `[0-9a-f]{7}` couldn't run: boom/);
});

test("runOnce: the not-run count resets when a deploy runs or live moves", async (t) => {
  const { fx, repos, deploys, emitted, opts } = setup(t);
  const sha = goLive(t, fx.r, repos.r);
  const answers = ["throw", "ran", "throw", "throw"];
  opts.deploy = async (name, o) => {
    deploys.push(o.targetSha);
    if (answers.shift() === "throw") throw new Error("boom");
    return { ok: false, text: "r: not deployed, tests failed" };
  };
  await runOnce(opts);
  assert.deepEqual(state().r.liveNotRun, { sha, count: 1 });
  await runOnce(opts);
  assert.equal(state().r.liveNotRun, null, "a deploy that ran (even one that failed) clears it");
  assert.equal(state().r.lastLiveAttempt, sha);

  const sha2 = moveLive(fx.r, "y.txt");
  await runOnce(opts);
  assert.deepEqual(state().r.liveNotRun, { sha: sha2, count: 1 });
  const sha3 = moveLive(fx.r, "z.txt");
  await runOnce(opts);
  assert.deepEqual(state().r.liveNotRun, { sha: sha3, count: 1 }, "live moved before the retry: a fresh count");
  assert.deepEqual(deploys, [sha, sha, sha2, sha3]);
  assert.equal(emitted.length, 0, "no commit missed twice");
});

test("runOnce: a live deploy refused before anything changed is retried every run, alerting once on the 2nd refusal", async (t) => {
  const { fx, repos, deploys, emitted, logs, opts } = setup(t);
  const sha = goLive(t, fx.r, repos.r);
  let refusing = true;
  opts.deploy = async (name, o) => {
    deploys.push(o.targetSha);
    return refusing ? { ok: false, retry: true, text: "r: not deployed, the Air has uncommitted changes in r" } : { ok: true };
  };
  await runOnce(opts);
  assert.deepEqual(state().r.liveRefused, { sha, count: 1 });
  assert.equal(state().r.lastLiveAttempt, null, "retried next run");
  assert.equal(emitted.length, 0, "one refusal doesn't page");
  await runOnce(opts);
  assert.deepEqual(emitted, [{ agent: "da", level: "fail", text: `⚠️ r: live deploy of \`${short(sha)}\` is waiting: the Air has uncommitted changes in r. It will deploy on its own once that's fixed.` }]);
  for (let i = 0; i < 4; i++) await runOnce(opts);
  assert.equal(deploys.length, 6, "no cap on refusals: tried every run");
  assert.equal(emitted.length, 1, "alerted once");
  assert.equal(state().r.lastLiveAttempt, null);
  assert.deepEqual(logs.filter((l) => l.includes("refused")), [
    `r live deploy ${short(sha)} refused, retrying next run: the Air has uncommitted changes in r`,
    `r live deploy ${short(sha)} refused, retrying next run: the Air has uncommitted changes in r`,
  ], "logged twice, then quiet");

  refusing = false;
  await runOnce(opts);
  assert.equal(state().r.lastLiveAttempt, sha);
  assert.equal(state().r.liveRefused, null, "reset once it ran");
  await runOnce(opts);
  assert.equal(deploys.length, 7, "done once it ran");
});

test("runOnce: live-deploy and crash alerts are escaped for Slack, so a <!channel> in them can't ping", async (t) => {
  // deploy() throws with "<!channel>" in its error: the not-run alert.
  let { fx, repos, emitted, opts } = setup(t);
  let sha = goLive(t, fx.r, repos.r);
  opts.deploy = async () => { throw new Error("<!channel> & boom"); };
  await runOnce(opts);
  await runOnce(opts);
  assert.deepEqual(emitted.map((e) => e.text), [`⚠️ r: live deploy of \`${short(sha)}\` couldn't run: &lt;!channel&gt; &amp; boom. One more try next run, then it waits until \`live\` moves.`]);

  // deploy() refuses with "<!channel>" in its reason: the waiting alert.
  ({ fx, repos, emitted, opts } = setup(t));
  sha = goLive(t, fx.r, repos.r);
  opts.deploy = async () => ({ ok: false, retry: true, text: "r: not deployed, <!channel> & co are on branch <x>" });
  await runOnce(opts);
  await runOnce(opts);
  assert.deepEqual(emitted.map((e) => e.text), [`⚠️ r: live deploy of \`${short(sha)}\` is waiting: &lt;!channel&gt; &amp; co are on branch &lt;x&gt;. It will deploy on its own once that's fixed.`]);

  // The sync crashes with "<!here>" in the error: the crash alert.
  ({ fx, emitted, opts } = setup(t, ["bad"]));
  opts.scan = () => { throw new Error("<!here>"); };
  fx.bad.commit(fx.bad.air, "a.txt", "1", "work");
  await runOnce(opts);
  await runOnce(opts);
  assert.deepEqual(emitted.map((e) => e.text), ["⚠️ bad: sync crashed: &lt;!here&gt;"]);
  assert.equal(state().bad.problem, "sync crashed: <!here>", "the state keeps it plain");
});

test("runOnce + deploy: a live deploy refused for uncommitted changes goes out once they're gone", async (t) => {
  const { fx, repos, emitted, opts } = setup(t);
  const f = fx.r;
  const sha = goLive(t, f, repos.r);
  Object.assign(repos.r, { test: null, restart: [] });
  opts.deploy = (name, o) => realDeploy(name, { repos, agents: {}, emit: opts.emit, lc: fakeLc(), sleep: async () => {}, ...o });
  fs.writeFileSync(path.join(f.air, "scratch.txt"), "editing");
  await runOnce(opts);
  assert.notEqual(f.sh(f.air, "rev-parse", "HEAD"), sha);
  assert.equal(state().r.lastLiveAttempt, null);
  fs.unlinkSync(path.join(f.air, "scratch.txt"));
  await runOnce(opts);
  assert.equal(f.sh(f.air, "rev-parse", "HEAD"), sha, "deployed on its own");
  assert.equal(state().r.lastLiveAttempt, sha);
  assert.equal(emitted.length, 1, "only the deploy's own report, not the refusal");
  assert.match(emitted[0].text, /^✅ Deployed `[0-9a-f]{7}` to r \(live branch, author Fixture\)/);
});

test("runOnce: a repo whose sync crashes is a problem, alerted on run 2, and recovers like any other", async (t) => {
  const { fx, repos, emitted, logs, opts } = setup(t, ["bad"]);
  const f = fx.bad;
  writeJson(paths().REPOS_STATE, { bad: { lastLiveAttempt: "feedface", liveNotRun: { sha: "feedface", count: 1 }, liveRefused: { sha: "feedface", count: 2 }, lastDirtyNoticeAt: 1 } });
  fs.writeFileSync(path.join(f.air, "wip.txt"), "uncommitted");
  f.commit(f.air, "a.txt", "1", "pushed before the crashes");
  await runOnce(opts);
  const before = state().bad;
  assert.ok(before.lastPushAt);
  assert.ok(before.dirtySince);
  assert.equal(before.lastLiveAttempt, "feedface");
  assert.deepEqual(before.liveNotRun, { sha: "feedface", count: 1 });
  assert.deepEqual(before.liveRefused, { sha: "feedface", count: 2 });
  assert.equal(before.lastDirtyNoticeAt, 1);

  let crashing = true;
  opts.scan = () => { if (crashing) throw new Error("boom"); return { ok: true }; };
  const head = f.commit(f.air, "b.txt", "2", "waits for the crash to clear");
  await runOnce(opts);
  const s1 = state().bad;
  assert.equal(s1.problemKind, "crash");
  assert.equal(s1.problem, "sync crashed: boom");
  assert.equal(s1.problemRuns, 1);
  const kept = ({ lastPushAt, lastLiveAttempt, liveNotRun, liveRefused, dirtySince, lastDirtyNoticeAt }) => ({ lastPushAt, lastLiveAttempt, liveNotRun, liveRefused, dirtySince, lastDirtyNoticeAt });
  assert.deepEqual(kept(s1), kept(before), "what the last run knew is kept");
  assert.equal(emitted.length, 0, "one crash doesn't page");
  assert.ok(logs.some((l) => l.startsWith("bad problem: sync crashed: boom\nError: boom\n    at ")), "the stack is logged once");

  await runOnce(opts);
  assert.equal(state().bad.problemRuns, 2);
  assert.deepEqual(emitted, [{ agent: "da", level: "fail", text: "⚠️ bad: sync crashed: boom" }], "alerted on the second crash");
  await runOnce(opts);
  assert.equal(emitted.length, 1, "alerted once");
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

test("runOnce: an event that can't be written is logged, and the run still saves its state", async (t) => {
  const { fx, logs, opts } = setup(t, ["bad"]);
  fx.bad.commit(fx.bad.air, "a.txt", "1", "work");
  opts.scan = () => { throw new Error("boom"); };
  opts.emit = () => { throw new Error("EACCES: permission denied, mkdir 'events'"); };
  await runOnce(opts);
  await runOnce(opts); // the crash alert is due, and can't be written
  assert.equal(state().bad.problemRuns, 2);
  assert.ok(logs.includes("event not written: EACCES: permission denied, mkdir 'events' | ⚠️ bad: sync crashed: boom"), logs.join("\n"));
});

test("runOnce: a state file that won't parse is kept as .bad and the run starts fresh", async (t) => {
  const { logs, opts } = setup(t);
  const file = paths().REPOS_STATE;
  fs.writeFileSync(file, "{ half a file");
  t.after(() => fs.rmSync(`${file}.bad`, { force: true }));
  const s = await runOnce(opts);
  assert.equal(s.r.action, "in-sync");
  assert.equal(fs.readFileSync(`${file}.bad`, "utf8"), "{ half a file");
  assert.equal(state().r.action, "in-sync", "a good file replaces it");
  assert.ok(logs.includes("repos-state.json didn't parse; kept it as repos-state.json.bad and started fresh"), logs.join("\n"));
});

// The CLI as launchd runs it, but with HOME in a temp dir: the real repo
// folders don't exist there, so nothing is fetched or pushed.
function cli(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ops-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const opsHome = path.join(home, ".mioda-ops");
  const env = { PATH: process.env.PATH, HOME: home, OPS_HOME: opsHome };
  const run = () => spawnSync(process.execPath, [path.join(__dirname, "gitSync.js")], { env, encoding: "utf8", timeout: 60000 });
  return { opsHome, run };
}

test("gitSync CLI: skips the run while another run holds git-backup.lock", (t) => {
  const { opsHome, run } = cli(t);
  fs.mkdirSync(opsHome, { recursive: true });
  fs.writeFileSync(path.join(opsHome, "git-backup.lock"), JSON.stringify({ pid: process.pid, what: "git-backup run", at: new Date().toISOString() }));
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`skipped: another git-backup run is still going \\(pid ${process.pid}, since `));
  assert.equal(r.stdout.trim().split("\n").length, 1, "one log line");
  assert.equal(fs.existsSync(path.join(opsHome, "repos-state.json")), false, "nothing ran");
});

test("gitSync CLI: a run takes git-backup.lock and lets it go", (t) => {
  const { opsHome, run } = cli(t);
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(fs.readFileSync(path.join(opsHome, "repos-state.json"), "utf8"));
  assert.deepEqual(Object.keys(s).sort(), ["mio-da-server", "mio-unsubscribe", "nova-tools", "sales-advisor"]);
  assert.equal(s["nova-tools"].problemKind, "fetch", "no such folder under the temp HOME");
  assert.deepEqual(fs.readdirSync(opsHome).sort(), ["repos-state.json"], "lock released, no temp files");
});
