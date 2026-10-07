"use strict";
// Deploy one Air repo: fast-forward to a commit that is on GitHub, npm install
// if the lockfile changed, run the tests, roll back if anything fails, then
// restart only that repo's launchd jobs and report to #mio-agent-logs.
// Used by ~/bin/deploy, the backup job (live branch) and the Deploy button.
const fs = require("fs");
const g = require("./git");
const events = require("./events");
const lcReal = require("./launchctl");
const { run, cleanEnv } = require("./sh");
const { acquire } = require("./lock");
const { restartAndWait, delay } = require("./restart");
const { paths, readJson, writeJson } = require("./paths");
const { gitError, why } = require("./gitSync");
const { redactSecrets } = require("../secrets");

const short = (s) => String(s || "").slice(0, 7);
// Slack mrkdwn: the report carries text we didn't write (commit subjects and
// authors, git's error lines, log tails, a Slack name), and a "<!channel>" in
// any of it would ping everyone. Same escaping as status.js. The returned
// text (printed by ~/bin/deploy, kept by the backup job) stays plain.
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const tail = (s, n) => String(s || "").trim().split("\n").slice(-n).join("\n");

function readTail(file, bytes = 64 * 1024) {
  try {
    const fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(bytes, size));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch { return ""; }
}

function defaultTests(repo) {
  const r = run(repo.test.cmd, repo.test.args, { cwd: repo.path, env: cleanEnv(), timeoutMs: 15 * 60 * 1000 });
  return { ok: r.code === 0, out: `${r.out}\n${r.err}` };
}

// --no-save: installs from the lockfile without rewriting it, so a deploy
// never leaves package-lock.json uncommitted (that would block the next one).
const npmInstall = (dir) => run("npm", ["install", "--no-save", "--no-audit", "--no-fund"], { cwd: dir, env: cleanEnv(), timeoutMs: 10 * 60 * 1000 });

function recordDeploy(agent, entry) {
  const all = readJson(paths().DEPLOYS, {});
  all[agent] = entry;
  writeJson(paths().DEPLOYS, all);
}

async function deploy(name, opts = {}) {
  const {
    targetSha = null, via = "manual", by = process.env.USER || "brandon",
    repos = require("./repos").REPOS, agents = require("./repos").AGENTS || {},
    emit = events.emit, lc = lcReal, runTests = defaultTests, waitMs = 60000, sleep = delay,
  } = opts;
  const repo = repos[name];
  if (!repo) throw new Error(`unknown repo: ${name}`);
  const agent = agents[repo.agent] || {};
  const full = agent.detail === "full";
  const code = (s) => (full && String(s).trim() ? "\n```" + redactSecrets(s) + "```" : "");
  // Report to the agent's thread. A report that can't be written never stops a deploy.
  const say = (level, text) => {
    try { emit({ agent: repo.agent, level, text: esc(text) }); } catch (e) { console.error(`${name}: report not written: ${why(e)}`); }
    return { ok: level !== "fail", text };
  };
  // Refused before anything changed: worth retrying once the cause is fixed. The
  // backup job retries a live-branch deploy every run and alerts on its own, so
  // that one isn't reported here (it would repeat every 2 minutes).
  const refuse = (text) => (via === "live branch" ? { ok: false, retry: true, text } : { ...say("fail", text), retry: true });

  const lock = acquire(`deploy ${name}`);
  if (!lock.ok) {
    const text = `${name}: not deployed, another deploy is running${lock.heldBy ? ` (${lock.heldBy.what})` : ""}`;
    // The backup job retries a live deploy every run while the lock is held;
    // a report each time would fill the thread during a long deploy.
    return via === "live branch" ? { ok: false, busy: true, text } : { ...say("fail", text), busy: true };
  }
  // From here on nothing throws past the lock: an error is reported and returned.
  let undo = null; // set while the folder holds new code that hasn't passed its checks
  let checked = null; // the commit, once it passed them
  try {
    const p = repo.path;
    if (g.branch(p) !== "main") return refuse(`${name}: not deployed, the Air isn't on main`);
    if (g.dirtyFiles(p).length) return refuse(`${name}: not deployed, the Air has uncommitted changes in ${name}`);
    const fetch = () => g.git(p, ["fetch", "--quiet", "--prune", "--no-auto-maintenance", "origin"], { timeoutMs: 60000 });
    let f = fetch();
    if (f.code !== 0 && /cannot lock ref/i.test(f.err)) { // the backup job fetching at the same moment
      await sleep(2000);
      f = fetch();
    }
    if (f.code !== 0) return refuse(`${name}: not deployed, fetch from GitHub failed: ${gitError(f.err)}`);

    // Every ref is read once, here. From now on only these SHAs are used, so a
    // fetch or push landing mid-deploy can't change what's checked, merged or pushed.
    const originMain = g.rev(p, "origin/main");
    const liveTip = repo.live ? g.rev(p, "origin/live") : null;
    const target = targetSha ? g.rev(p, targetSha) : originMain;
    const prev = g.rev(p, "HEAD");
    if (!target) return refuse(`${name}: not deployed, ${targetSha ? `unknown commit ${targetSha}` : "GitHub has no main"}`);
    const within = (tip) => Boolean(tip) && g.isAncestor(p, target, tip);
    if (!within(originMain) && !within(liveTip)) return refuse(`${name}: not deployed, \`${short(target)}\` isn't on GitHub`);
    if (target === prev) return say("info", `${name}: already running \`${short(prev)}\`, nothing to deploy`);
    if (g.isAncestor(p, target, prev)) {
      if (targetSha) {
        return refuse(`${name}: not deployed, \`${short(target)}\` is older than what's running (\`${short(prev)}\`). Deploy only moves forward; to roll back, \`git revert\` on GitHub, then deploy`);
      }
      // GitHub's main is behind the Air: the backup job pushes the Air's commits within minutes.
      return say("info", `${name}: already running \`${short(prev)}\`, which includes \`${short(target)}\`; nothing to deploy`);
    }
    if (!g.isAncestor(p, prev, target)) {
      return refuse(`${name}: not deployed, the Air has commits GitHub doesn't. On the Air: \`cd ~/${name} && git pull --rebase\`, then deploy again`);
    }

    const changed = g.changedFiles(p, prev, target);
    const list = g.commits(p, `${prev}..${target}`, 10);
    const lockChanged = changed.includes("package-lock.json");
    const restarts = (repo.restart || []).filter((s) => !s.when || changed.some((file) => s.when.test(file)));
    const labels = (xs) => xs.map((x) => x.label).join(", ");
    // When a rollback is refused, these load the failing code the next time they start.
    const exposed = `these jobs will load the failing code if they restart: ${labels(restarts)}`;
    // Back to prev. Returns why it couldn't, or null. A commit someone made on
    // the Air meanwhile is left alone rather than reset away.
    const rollback = () => {
      if (g.rev(p, "HEAD") !== target) return "the Air's main moved during the deploy";
      const r = g.git(p, ["reset", "--quiet", "--keep", prev]);
      if (r.code !== 0) return gitError(r.err) || `git exit ${r.code}`;
      if (lockChanged && npmInstall(p).code !== 0) return "npm install of its lockfile failed";
      return null;
    };
    const notDeployed = (what, detail = "") => {
      undo = null;
      const failed = rollback();
      const back = failed
        ? `Couldn't roll back to \`${short(prev)}\` (${failed}); nothing was restarted, so the jobs still run it${restarts.length ? `, but ${exposed}` : ""}. Check ~/${name} before deploying again.`
        : `Still running \`${short(prev)}\`.`;
      return say("fail", `${name}: not deployed, ${what}. ${back}` + detail);
    };

    const m = g.git(p, ["merge", "--ff-only", "--quiet", target]);
    if (m.code !== 0) return refuse(`${name}: not deployed, fast-forward failed: ${gitError(m.err)}`);
    undo = (e) => notDeployed(`the deploy crashed (${why(e)})`);
    if (lockChanged) {
      const i = npmInstall(p);
      if (i.code !== 0) return notDeployed("npm install failed", code(tail(i.err || i.out, 20)));
    }
    if (repo.test) {
      const t = runTests(repo);
      if (!t.ok) return notDeployed("tests failed", code(tail(t.out, 25)));
    }
    undo = null;
    checked = target;

    // Restart the jobs on the new code. A job that doesn't come back sends the
    // new code back out, like a failed test: roll back, then restart the same
    // jobs on the old code. A job launchd hasn't loaded isn't the new code's
    // doing, so it's reported and nothing is rolled back.
    const restartAll = async (xs) => {
      const out = [];
      for (const x of xs) out.push(await restartAndWait(x.label, { lc, waitMs, sleep }));
      return out;
    };
    const results = await restartAll(restarts.filter((x) => !x.last));
    // Not loaded, or launchctl timed out: not the new code's doing, so reported, not rolled back.
    const down = results.filter((r) => !r.ok && !r.notLoaded && !r.unknown);
    let refused = null; // why a rollback couldn't happen
    let again = null; // the same jobs restarted on the old code, after a rollback
    if (down.length) {
      refused = rollback();
      if (!refused) again = await restartAll(results.filter((r) => !r.skipped && !r.notLoaded && !r.unknown));
    }
    const rolledBack = Boolean(again);

    // `live` says what should be running: it only moves when nothing went down.
    let liveNote = "";
    if (!down.length && repo.live && liveTip !== target) {
      const r = g.git(p, ["push", "--quiet", "origin", `${target}:refs/heads/live`], { timeoutMs: 60000 });
      if (r.code !== 0) liveNote = `\n⚠️ couldn't move \`live\` on GitHub to match: ${gitError(r.err)}`;
    }

    const ok = results.every((r) => r.ok);
    // For a live-branch deploy `by` is the commit's author (the backup job
    // passes git's %an), not someone who ran the deploy.
    const who = `(${via}, ${via === "live branch" ? "author" : "by"} ${by})`;
    const line = (r, after = "") => `• ${after}${r.label} ${r.skipped ? "not restarted: it's stopped"
      : r.notLoaded ? "isn't loaded, so it wasn't restarted"
        : r.unknown ? "status unknown (launchctl timed out), so it wasn't confirmed back up"
          : r.ok ? `back up in ${r.secs} s` : after ? "still down" : "did NOT come back up"}`;
    const lines = [
      !down.length ? `${ok ? "✅" : "⚠️"} Deployed \`${short(target)}\` to ${name} ${who}`
        : `⚠️ ${name}: ${labels(down)} did not come back on \`${short(target)}\`; ` + (rolledBack
          ? `rolled back to \`${short(prev)}\` ${who}`
          : `couldn't roll back to \`${short(prev)}\` (${refused}). T${exposed.slice(1)}. Check ~/${name}. ${who}`),
      ...list.map((c) => `• \`${c.sha}\` ${c.subject} (${c.author})`),
      ...results.map((r) => line(r)),
      ...(again || []).map((r) => line(r, "after the rollback: ")),
    ];
    const out = say(ok ? "info" : "fail", lines.join("\n") + liveNote + (agent.log ? code(tail(readTail(agent.log), 15)) : ""));

    // Nothing below may contradict that report: failures are logged, not thrown.
    // Later, with the Success Assistant: also tell its thread when a DA deploy restarted com.mioda.server.
    try {
      recordDeploy(repo.agent, { sha: rolledBack ? prev : target, by, via, at: new Date().toISOString(), ...(rolledBack ? { rolledBackFrom: target } : {}) });
    } catch (e) { console.error(`${name}: deploys.json not written: ${why(e)}`); }
    // Last, after the report: the Ops bot restarting itself onto the new code
    // (after a rollback it never left the old code). A stopped job stays stopped.
    if (!rolledBack) {
      for (const s of restarts.filter((x) => x.last)) {
        try { if (!lc.isDisabled(s.label)) lc.kickstart(s.label); } catch (e) { console.error(`${name}: ${s.label} not restarted: ${why(e)}`); }
      }
    }
    return { ...out, ok, target, ...(rolledBack ? { rolledBack: true } : {}) };
  } catch (e) {
    if (undo) return undo(e);
    return say("fail", checked
      ? `${name}: deploy crashed after \`${short(checked)}\` passed its tests, so jobs may be partly restarted: ${why(e)}`
      : `${name}: deploy crashed: ${why(e)}`);
  } finally {
    lock.release();
  }
}

module.exports = { deploy };

// node src/ops/deploy.js <repo>[@sha] ... [--by name] [--via how]
if (require.main === module) {
  const args = process.argv.slice(2);
  const flag = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : null; };
  const by = flag("--by") || undefined;
  const via = flag("--via") || "manual";
  if (!args.length) {
    console.error(`usage: deploy <repo>[@sha] ... [--by name] [--via how]\nrepos: ${Object.keys(require("./repos").REPOS).join(", ")}`);
    process.exit(2);
  }
  (async () => {
    let failed = 0;
    for (const a of args) {
      const [name, sha] = a.split("@");
      const r = await deploy(name, { targetSha: sha || null, by, via });
      console.log(r.text);
      if (!r.ok) failed++;
    }
    process.exit(failed ? 1 : 0);
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
