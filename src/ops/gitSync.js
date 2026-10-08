"use strict";
// Backup job (launchd com.mioda.git-backup, every 2 minutes). For each repo:
// fetch, push the Air's new commits after a gitleaks scan, report problems
// to #mio-agent-logs, and deploy when `live` moves on repos that opt in.
// Never commits, never force-pushes. Design: docs/plans/2026-10-06-air-github-backup-design.md
const fs = require("fs");
const os = require("os");
const path = require("path");
const g = require("./git");
const events = require("./events");
const { run } = require("./sh");
const { paths, writeJson } = require("./paths");
// Slack mrkdwn: every alert below carries text we didn't write (git's and
// gitleaks' error lines, deploy reasons), and a "<!channel>" in any of it would
// ping everyone. So each emitted text is escaped, as in status.js and deploy.js;
// the state file keeps it plain (status.js escapes it when it shows it).
const { esc } = require("./status");

// What to do with a repo, from counts relative to origin/main.
// remoteMissing = GitHub has no main yet (first push).
function classify({ ahead, behind, remoteMissing }) {
  if (remoteMissing) return "push";
  if (ahead > 0 && behind > 0) return "diverged";
  if (ahead > 0) return "push";
  if (behind > 0) return "behind";
  return "in-sync";
}

function liveAction({ head, live, headIsAncestorOfLive, liveIsAncestorOfHead }) {
  if (!live || live === head) return "none";
  if (headIsAncestorOfLive) return "deploy";
  if (liveIsAncestorOfHead) return "none"; // committed on the Air after the last deploy
  return "diverged";
}

// Uncommitted work isn't on GitHub. Say so once a day after it's been there a day.
function dirtyNotice({ dirty, dirtySince, lastNoticeAt, now, ageMs = 24 * 3600e3 }) {
  if (!dirty) return { dirtySince: null, lastNoticeAt: null, notify: false };
  const since = dirtySince ?? now;
  const notify = now - since >= ageMs && (lastNoticeAt == null || now - lastNoticeAt >= ageMs);
  return { dirtySince: since, lastNoticeAt: notify ? now : (lastNoticeAt ?? null), notify };
}

const plain = (s) => String(s || "").replace(/\u001b\[[0-9;]*m/g, "").trim();
const firstLine = (s) => plain(s).split("\n")[0].trim().slice(0, 200);
const why = (e) => firstLine(e && e.message ? e.message : e);
// The line of git's stderr that says what went wrong, rather than "To <url>" or a hint.
function gitError(s) {
  const lines = plain(s).split("\n");
  return (lines.find((l) => /^(error|fatal|remote:|\s*!\s*\[)/.test(l)) || lines[0]).trim().slice(0, 200);
}
// gitleaks logs "4:01PM ERR <message>"; keep the message.
const gitleaksError = (s) => firstLine(plain(s).replace(/^\d{1,2}:\d{2}[AP]M\s+[A-Z]{3}\s+/gm, ""));

// Once on GitHub, these loosen the scan for every later push, so a person pushes them.
const ALLOWLIST_FILES = [".gitleaks.toml", ".gitleaksignore"];
const DEFAULT_RULES = "[extend]\nuseDefault = true\n";

// Fail closed: nothing is pushed unless gitleaks ran cleanly. The rules are
// GitHub's reviewed .gitleaks.toml (at originMain), never the working tree's;
// .gitleaksignore files and gitleaks:allow comments don't count. gitleaks gets
// the git dir as its source because it reads <source>/.gitleaksignore whatever
// --gitleaks-ignore-path says. It exits 0 when its own `git log` fails, so a
// clean run is exit 0 with nothing on stderr; a finding is exit 99.
// Returns { ok: true } or { ok: false, kind: "leak" | "scan-error", summary }.
function gitleaksScan(repoPath, range, originMain) {
  const bin = process.env.GITLEAKS || path.join(process.env.HOME || os.homedir(), ".local", "bin", "gitleaks");
  const scanError = (summary) => ({ ok: false, kind: "scan-error", summary });
  const couldnt = (why) => scanError(`gitleaks couldn't run (${why}), so nothing was pushed`);
  const gitDir = g.git(repoPath, ["rev-parse", "--absolute-git-dir"]);
  if (gitDir.code !== 0) return couldnt(gitError(gitDir.err) || `git exit ${gitDir.code}`);
  if (fs.existsSync(path.join(gitDir.out, ".gitleaksignore"))) {
    return scanError("a .gitleaksignore inside .git would hide findings; remove it (nothing was pushed)");
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ops-gitleaks-"));
  try {
    const reviewed = originMain ? g.git(repoPath, ["show", `${originMain}:.gitleaks.toml`]) : null;
    const hasReviewed = Boolean(reviewed && reviewed.code === 0);
    const config = path.join(tmp, "gitleaks.toml");
    fs.writeFileSync(config, hasReviewed ? `${reviewed.out}\n` : DEFAULT_RULES, { mode: 0o600 });
    const noIgnores = path.join(tmp, "ignore");
    fs.mkdirSync(noIgnores, { mode: 0o700 });
    const args = ["git", "--no-banner", "--redact", "--exit-code", "99", "--log-level", "error",
      "--config", config, "--gitleaks-ignore-path", noIgnores, "--ignore-gitleaks-allow"];
    if (range) args.push("--log-opts", range);
    args.push(gitDir.out);
    const r = run(bin, args, { cwd: tmp, timeoutMs: 180000 });
    if (r.code === 99) {
      // The same scan for the person looking into it: GitHub's rules, the git dir
      // as source, and no ignore files (gitleaks reads ./.gitleaksignore unless
      // --gitleaks-ignore-path points elsewhere).
      const gitleaks = hasReviewed ? `git show ${originMain}:.gitleaks.toml > $TMPDIR/gl.toml; gitleaks git -c $TMPDIR/gl.toml` : "gitleaks git";
      const cmd = `cd ~/${path.basename(repoPath)} && ${gitleaks} --gitleaks-ignore-path /dev/null --ignore-gitleaks-allow --redact -v${range ? ` --log-opts=${range}` : ""} "$(git rev-parse --absolute-git-dir)"`;
      return { ok: false, kind: "leak", summary: `gitleaks found a possible secret, so nothing was pushed. On the Air: \`${cmd}\`` };
    }
    if (r.code === 0 && !r.err) return { ok: true };
    return couldnt(gitleaksError(r.err || r.out) || `exit ${r.code}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The allowlist files this push changes (on a first push, any that head has).
function allowlistDiff(p, from, to) {
  return from
    ? g.git(p, ["diff", "--name-only", from, to, "--", ...ALLOWLIST_FILES])
    : g.git(p, ["ls-tree", "--name-only", to, "--", ...ALLOWLIST_FILES]);
}

// Scan exactly origin/main..head as looked up, then push that same head, so a
// commit made during the scan waits for the next run. Every push is scanned
// with GitHub's rules first, so a held allowlist change can't hide a leak.
// Returns [kind, text] or null.
function pushMain(p, s, outgoing, scan) {
  const scanned = scan(p, outgoing, s.originMain);
  if (!scanned.ok) return [scanned.kind || "scan-error", scanned.summary];
  const allowlist = allowlistDiff(p, s.originMain, s.head);
  if (allowlist.code !== 0) { // fail closed
    return ["git", `couldn't tell whether this push changes the gitleaks allowlist: ${gitError(allowlist.err) || `git exit ${allowlist.code}`}`];
  }
  if (allowlist.out) {
    return ["allowlist-change", "this push changes the gitleaks allowlist; the scan with GitHub's rules is clean, push it by hand after reviewing the allowlist change"];
  }
  const r = g.git(p, ["push", "--quiet", "origin", `${s.head}:refs/heads/main`], { timeoutMs: 120000 });
  if (r.code !== 0) return ["push", `push to GitHub failed: ${gitError(r.err)}`];
  Object.assign(s, { lastPushAt: s.checkedAt, originMain: s.head, ahead: 0, action: "in-sync" });
  return null;
}

// Fetch, compare, push or request a deploy. Fills in s; returns [kind, text] or null.
function syncMain(repo, s, scan) {
  const p = repo.path;
  const f = g.git(p, ["fetch", "--quiet", "--prune", "--no-auto-maintenance", "origin"], { timeoutMs: 60000 });
  if (f.code !== 0) return ["fetch", `fetch from GitHub failed: ${gitError(f.err)}`];
  s.branch = g.branch(p);
  s.head = g.rev(p, "main");
  s.originMain = g.rev(p, "origin/main");
  if (!s.head) return ["no-main", "the Air has no `main` branch, so nothing can be pushed"];
  s.headSubject = (g.commits(p, s.head, 1)[0] || {}).subject || null;
  const remoteMissing = !s.originMain;
  const outgoing = remoteMissing ? s.head : `${s.originMain}..${s.head}`;
  s.ahead = g.count(p, outgoing);
  s.behind = remoteMissing ? 0 : g.count(p, `${s.head}..${s.originMain}`);
  s.pending = remoteMissing ? [] : g.commits(p, `${s.head}..${s.originMain}`, 10);
  if (s.ahead == null || s.behind == null) return ["git", "git couldn't compare main with GitHub's main"];
  s.action = classify({ ahead: s.ahead, behind: s.behind, remoteMissing });

  let problem = null;
  if (s.action === "push") problem = pushMain(p, s, outgoing, scan);
  else if (s.action === "diverged") {
    problem = ["diverged", "the Air and GitHub both have new commits on main; rebase the Air's commits onto GitHub before the next deploy"];
  }

  if (repo.live && !remoteMissing) {
    s.live = g.rev(p, "origin/live");
    const la = s.live
      ? liveAction({ head: s.head, live: s.live, headIsAncestorOfLive: g.isAncestor(p, s.head, s.live), liveIsAncestorOfHead: g.isAncestor(p, s.live, s.head) })
      : "none";
    if (la === "deploy" && s.lastLiveAttempt !== s.live) s.deployRequested = s.live;
    if (la === "diverged" && !problem) problem = ["live-diverged", "`live` on GitHub and the Air have both moved; rebase on the Air, then push to live again"];
  }
  return problem;
}

function syncRepo(name, repo, prev = {}, deps = {}) {
  const { now = Date.now, emit = events.emit, scan = gitleaksScan } = deps;
  const t = now();
  const s = {
    checkedAt: t, problem: null, problemKind: null, lastPushAt: prev.lastPushAt ?? null,
    lastLiveAttempt: prev.lastLiveAttempt ?? null, liveNotRun: prev.liveNotRun ?? null, liveRefused: prev.liveRefused ?? null,
  };
  const problem = syncMain(repo, s, scan);
  if (problem) [s.problemKind, s.problem] = problem;

  s.dirty = g.dirtyFiles(repo.path).length;
  const dn = dirtyNotice({ dirty: s.dirty > 0, dirtySince: prev.dirtySince ?? null, lastNoticeAt: prev.lastDirtyNoticeAt ?? null, now: t });
  s.dirtySince = dn.dirtySince;
  s.lastDirtyNoticeAt = dn.lastNoticeAt;
  if (dn.notify) emit({ agent: repo.agent, level: "info", text: esc(`✏️ ${name} has had ${s.dirty} uncommitted file(s) for over a day. GitHub doesn't have that work until it's committed.`) });
  return applyProblem(name, repo, prev, s, emit);
}

// Alert once a kind of problem has lasted two runs (a lock or network blip
// clears itself; the wording can change between runs). After an alert, say
// so when everything clears, even if another problem came and went first.
// Fills in s.problemRuns and s.alerted from s.problemKind and the last run.
function applyProblem(name, repo, prev, s, emit) {
  s.problemRuns = s.problemKind ? (s.problemKind === prev.problemKind ? (prev.problemRuns || 1) + 1 : 1) : 0;
  s.alerted = Boolean(prev.alerted && s.problemKind);
  if (s.problemRuns === 2) {
    emit({ agent: repo.agent, level: "fail", text: esc(`⚠️ ${name}: ${s.problem}`) });
    s.alerted = true;
  }
  if (!s.problemKind && prev.alerted) emit({ agent: repo.agent, level: "info", text: esc(`✅ ${name}: back in sync with GitHub`) });
  return s;
}

// syncRepo threw: a "crash" problem, alerted and cleared like any other,
// keeping what the last run knew about pushes, live deploys and uncommitted files.
function crashState(name, repo, prev, err, { now = Date.now, emit = events.emit } = {}) {
  const s = {
    checkedAt: now(), problem: `sync crashed: ${why(err)}`, problemKind: "crash",
    lastPushAt: prev.lastPushAt ?? null, lastLiveAttempt: prev.lastLiveAttempt ?? null,
    liveNotRun: prev.liveNotRun ?? null, liveRefused: prev.liveRefused ?? null,
    dirtySince: prev.dirtySince ?? null, lastDirtyNoticeAt: prev.lastDirtyNoticeAt ?? null,
  };
  return applyProblem(name, repo, prev, s, emit);
}

// Counts one more miss of this kind (s[key]) for the live commit sha; a new
// commit starts over. Reset (null) once a deploy runs.
function bump(s, key, sha) {
  const count = (s[key] && s[key].sha === sha ? s[key].count : 0) + 1;
  s[key] = { sha, count };
  return count;
}

// deploy.js wouldn't load, or deploy() threw: the live deploy of sha didn't run.
// Counted per live commit in s.liveNotRun. The second try in a row alerts once;
// after the third, the commit is recorded as attempted and waits until `live` moves.
function liveNotRun(name, repo, s, sha, before, err, { emit, log }) {
  const short = sha.slice(0, 7);
  const tries = bump(s, "liveNotRun", sha);
  if (tries === 1 && err && err.stack) log(name, "live deploy", short, "error:", err.stack);
  if (tries === 2) {
    emit({ agent: repo.agent, level: "fail", text: esc(`⚠️ ${name}: live deploy of \`${short}\` couldn't run: ${why(err)}. One more try next run, then it waits until \`live\` moves.`) });
  }
  if (tries < 3) {
    s.lastLiveAttempt = before;
    log(name, "live deploy", short, "didn't run, retrying next run:", why(err));
  } else {
    log(name, "live deploy", short, `didn't run ${tries} times, not retried until live moves:`, why(err));
  }
}

// deploy() refused before changing anything (not on main, uncommitted changes,
// fetch failed, ...). It deploys on its own once that's fixed, so it's retried
// every run with no cap. Counted in s.liveRefused; the second refusal in a row
// alerts once, with the reason, and the log goes quiet after that.
function liveRefused(name, repo, s, sha, before, text, { emit, log }) {
  const short = sha.slice(0, 7);
  const tries = bump(s, "liveRefused", sha);
  const prefix = `${name}: not deployed, `;
  const reason = String(text || "refused").startsWith(prefix) ? text.slice(prefix.length) : String(text || "refused");
  if (tries === 2) {
    emit({ agent: repo.agent, level: "fail", text: esc(`⚠️ ${name}: live deploy of \`${short}\` is waiting: ${reason}. It will deploy on its own once that's fixed.`) });
  }
  s.lastLiveAttempt = before;
  if (tries <= 2) log(name, "live deploy", short, "refused, retrying next run:", reason);
}

const logLine = (...words) => console.log(new Date().toISOString(), ...words);

// An event that can't be written (say the events folder isn't writable) is
// logged instead: it must never stop a run before the state is saved.
const safeEmit = (emit, log) => (event) => {
  try { return emit(event); } catch (e) {
    log("event not written:", why(e), "|", firstLine(event.text));
    return null;
  }
};

// The last run's state. A file that won't parse is kept as <file>.bad, and
// this run starts fresh (alerts may repeat once; nothing else depends on it).
function readState(file, log) {
  if (!fs.existsSync(file)) return {};
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {}
  let kept;
  try { fs.copyFileSync(file, `${file}.bad`); kept = `kept it as ${path.basename(file)}.bad`; }
  catch (e) { kept = `couldn't keep a copy (${why(e)})`; }
  log(`${path.basename(file)} didn't parse; ${kept} and started fresh`);
  return {};
}

// One run of the backup job: sync every repo (a repo that throws never stops
// the others), save the state, then run the live deploys it asked for.
// deploy.js loads only when a deploy is due. Another deploy holding the lock
// (busy) is retried every run, however long it takes, and so is a refusal
// before anything changed (see liveRefused); deploy.js failing to load or
// throwing is retried too, but alerts and gives up (see liveNotRun).
async function runOnce({ repos = require("./repos").REPOS, deploy, log = logLine, ...deps } = {}) {
  const file = paths().REPOS_STATE;
  const prev = readState(file, log);
  const emit = safeEmit(deps.emit || events.emit, log);
  const next = {};
  for (const [name, repo] of Object.entries(repos)) {
    const was = prev[name] || {};
    let s;
    let crash = null;
    try { s = syncRepo(name, repo, was, { ...deps, emit }); }
    catch (e) { crash = e; s = crashState(name, repo, was, e, { ...deps, emit }); }
    next[name] = s;
    if (s.lastPushAt && s.lastPushAt !== was.lastPushAt) log(name, "pushed", String(s.head).slice(0, 7));
    if (s.problemKind && s.problemRuns === 1) log(name, "problem:", crash ? `${s.problem}\n${crash.stack || crash}` : s.problem);
  }
  writeJson(file, next);

  for (const [name, s] of Object.entries(next)) {
    if (!s.deployRequested) continue;
    const sha = s.deployRequested;
    const short = sha.slice(0, 7);
    const before = s.lastLiveAttempt;
    s.lastLiveAttempt = sha;
    writeJson(file, next); // saved first: a deploy that takes this process down isn't retried forever
    const by = g.git(repos[name].path, ["log", "-1", "--format=%an", sha]).out || "unknown";
    log(name, "live deploy", short);
    let r;
    let err = null;
    try {
      r = await (deploy || require("./deploy").deploy)(name, { targetSha: sha, via: "live branch", by });
    } catch (e) {
      err = e;
    }
    if (err) liveNotRun(name, repos[name], s, sha, before, err, { emit, log });
    else if (r && r.busy) {
      s.lastLiveAttempt = before;
      log(name, "live deploy", short, "waits: another deploy is running; retrying next run");
    } else if (r && r.retry) liveRefused(name, repos[name], s, sha, before, r.text, { emit, log });
    else {
      s.liveNotRun = null;
      s.liveRefused = null;
      log(name, "live deploy", short, r && r.ok ? "done" : "failed");
    }
    writeJson(file, next);
  }
  return next;
}

module.exports = { classify, liveAction, dirtyNotice, gitleaksScan, syncRepo, applyProblem, runOnce, gitError, why };

// launchd com.mioda.git-backup runs this every 2 minutes. Its own lock keeps a
// manual run from overlapping a launchd run (separate from the deploy lock).
if (require.main === module) {
  const lock = require("./lock").acquire("git-backup run", { file: paths().BACKUP_LOCK });
  if (!lock.ok) {
    const h = lock.heldBy;
    logLine(`skipped: another git-backup run is still going${h ? ` (pid ${h.pid}, since ${h.at})` : ""}`);
  } else {
    runOnce().then(lock.release, (e) => {
      lock.release();
      console.error(new Date().toISOString(), "git-backup crashed:", e.stack || e.message);
      process.exit(1);
    });
  }
}
