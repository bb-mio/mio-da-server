"use strict";
// Backup job (launchd com.mioda.git-backup, every 2 minutes). For each repo:
// fetch, push the Air's new commits after a gitleaks scan, report problems
// to #mio-agent-logs, and deploy when `live` moves on repos that opt in.
// Never commits, never force-pushes. Design: docs/plans/2026-10-06-air-github-backup-design.md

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

const path = require("path");
const g = require("./git");
const events = require("./events");
const { run } = require("./sh");

const firstLine = (s) => String(s || "").trim().split("\n")[0].slice(0, 200);

// Fail closed: if gitleaks can't run, nothing is pushed.
function gitleaksScan(repoPath, range) {
  const bin = process.env.GITLEAKS || path.join(process.env.HOME, ".local", "bin", "gitleaks");
  const args = ["git", "--no-banner", "--redact", "--exit-code", "1", "--log-level", "error"];
  if (range) args.push("--log-opts", range);
  args.push(".");
  const r = run(bin, args, { cwd: repoPath, timeoutMs: 180000 });
  if (r.code === 0) return { ok: true };
  if (r.code === 1) {
    return { ok: false, summary: `gitleaks found a possible secret, so nothing was pushed. On the Air: \`cd ~/${path.basename(repoPath)} && gitleaks git --redact -v${range ? ` --log-opts=${range}` : ""} .\`` };
  }
  return { ok: false, summary: `gitleaks couldn't run (${firstLine(r.err || r.out) || `exit ${r.code}`}), so nothing was pushed` };
}

function syncRepo(name, repo, prev = {}, deps = {}) {
  const { now = Date.now, emit = events.emit, scan = gitleaksScan } = deps;
  const p = repo.path;
  const t = now();
  const s = { checkedAt: t, problem: null, lastPushAt: prev.lastPushAt ?? null, lastLiveAttempt: prev.lastLiveAttempt ?? null };

  const f = g.git(p, ["fetch", "--quiet", "origin"], { timeoutMs: 60000 });
  if (f.code !== 0) {
    s.problem = `fetch from GitHub failed: ${firstLine(f.err)}`;
  } else {
    s.branch = g.branch(p);
    s.head = g.rev(p, "main");
    s.headSubject = (g.commits(p, "main", 1)[0] || {}).subject || null;
    s.originMain = g.rev(p, "origin/main");
    const remoteMissing = !s.originMain;
    s.ahead = remoteMissing ? g.count(p, "main") : g.count(p, "origin/main..main");
    s.behind = remoteMissing ? 0 : g.count(p, "main..origin/main");
    s.pending = remoteMissing ? [] : g.commits(p, "main..origin/main", 10);
    s.action = classify({ ahead: s.ahead, behind: s.behind, remoteMissing });

    if (s.action === "push") {
      const scanned = scan(p, remoteMissing ? null : "origin/main..main");
      if (!scanned.ok) s.problem = scanned.summary;
      else {
        const r = g.git(p, ["push", "--quiet", "origin", "main"], { timeoutMs: 120000 });
        if (r.code === 0) Object.assign(s, { lastPushAt: t, originMain: s.head, ahead: 0, action: "in-sync" });
        else s.problem = `push to GitHub failed: ${firstLine(r.err)}`;
      }
    } else if (s.action === "diverged") {
      s.problem = "the Air and GitHub both have new commits on main; on the Air run `git pull --rebase`";
    }

    if (repo.live && !remoteMissing) {
      s.live = g.rev(p, "origin/live");
      const la = s.live
        ? liveAction({ head: s.head, live: s.live, headIsAncestorOfLive: g.isAncestor(p, s.head, s.live), liveIsAncestorOfHead: g.isAncestor(p, s.live, s.head) })
        : "none";
      if (la === "deploy" && s.lastLiveAttempt !== s.live) s.deployRequested = s.live;
      if (la === "diverged" && !s.problem) s.problem = "`live` on GitHub and the Air have both moved; rebase on the Air, then push to live again";
    }
  }

  s.dirty = g.dirtyFiles(p).length;
  const dn = dirtyNotice({ dirty: s.dirty > 0, dirtySince: prev.dirtySince ?? null, lastNoticeAt: prev.lastDirtyNoticeAt ?? null, now: t });
  s.dirtySince = dn.dirtySince;
  s.lastDirtyNoticeAt = dn.lastNoticeAt;
  if (dn.notify) emit({ agent: repo.agent, level: "info", text: `✏️ ${name} has had ${s.dirty} uncommitted file(s) for over a day. GitHub doesn't have that work until it's committed.` });

  // Report a problem only once it has lasted two runs (a lock or network blip clears itself).
  s.problemRuns = s.problem ? (s.problem === prev.problem ? (prev.problemRuns || 1) + 1 : 1) : 0;
  if (s.problemRuns === 2) emit({ agent: repo.agent, level: "fail", text: `⚠️ ${name}: ${s.problem}` });
  if (!s.problem && (prev.problemRuns || 0) >= 2) emit({ agent: repo.agent, level: "info", text: `✅ ${name}: back in sync with GitHub` });
  return s;
}

module.exports = { classify, liveAction, dirtyNotice, gitleaksScan, syncRepo };
