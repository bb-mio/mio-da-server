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

module.exports = { classify, liveAction, dirtyNotice };
