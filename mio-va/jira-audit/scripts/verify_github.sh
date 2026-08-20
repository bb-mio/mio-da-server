#!/usr/bin/env bash
# verify_github.sh — verify whether SRCH ticket(s) have a REAL merged fix in the searchie repo.
#
# Usage:  ./verify_github.sh SRCH-1234 [SRCH-5678 ...]
#         REPO_DIR=/path/to/srch_repo ./verify_github.sh SRCH-1234
#
# Why: gh search is UNRELIABLE on this repo (Bitbucket migration → ticket keys live in
# branch names, not indexed well). The authoritative check is the git log across ALL
# branches. Does a blobless clone once (history only, seconds), then per key reports:
#   ALL      = commit on any branch mentions the key
#   ON-MAIN  = merged into origin/master (the real "shipped" signal)
#   BRANCH   = a ticket-named branch exists but did NOT merge (work started, not shipped)
#
# CRITICAL: absence of a key match does NOT prove "not fixed" — fixes ship under a
# DIFFERENT ticket key (e.g. SRCH-6389 fixed under SRCH-7365). After running this,
# ALSO grep master by FEATURE/root-cause terms and read the component on master:
#   git -C "$REPO_DIR" log origin/master -i --grep="magic.link"
#   git -C "$REPO_DIR" ls-tree -r --name-only origin/master | grep -i <feature>
#   git -C "$REPO_DIR" show origin/master:path/to/Component.vue
# NOTE: not `set -e` — a non-matching grep (exit 1) must not abort the whole run.
set -uo pipefail
REPO_DIR="${REPO_DIR:-$PWD/srch_repo}"
REPO_URL="https://github.com/searchie-inc/searchie.git"

if [ ! -d "$REPO_DIR/.git" ]; then
  echo ">> blobless clone (history only) -> $REPO_DIR"
  # Auth for the private repo: GITHUB_TOKEN env (DA server) → gh CLI token (laptop) → ambient git creds
  TOKEN="${GITHUB_TOKEN:-$(gh auth token 2>/dev/null || true)}"
  if [ -n "$TOKEN" ]; then
    git clone --filter=blob:none --no-checkout "https://x-access-token:${TOKEN}@github.com/searchie-inc/searchie.git" "$REPO_DIR"
  else
    git clone --filter=blob:none --no-checkout "$REPO_URL" "$REPO_DIR"
  fi
fi
default="$(git -C "$REPO_DIR" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@refs/remotes/origin/@@')"
default="${default:-master}"

for k in "$@"; do
  echo "========== $k =========="
  all="$(git -C "$REPO_DIR" log --all --oneline --grep="$k" 2>/dev/null | head -8)"
  [ -n "$all" ] && echo "$all" | sed 's/^/  ALL: /' || echo "  (no commit mentions on any branch)"
  onmain="$(git -C "$REPO_DIR" log "origin/$default" --oneline --grep="$k" 2>/dev/null | head -4)"
  [ -n "$onmain" ] && echo "$onmain" | sed 's/^/  ON-MAIN: /'
  br="$(git -C "$REPO_DIR" branch -r 2>/dev/null | grep -i "$k" | head -5)"
  [ -n "$br" ] && echo "$br" | sed 's/^/  BRANCH(unmerged?): /'
done
echo
echo ">> Reminder: also match by FEATURE (fixes land under other ticket keys), and read the"
echo ">> actual code on origin/$default before concluding fixed vs not. A code read that shows"
echo ">> a fallback is still NOT proof — live-replicate ambiguous bugs via /mio-da."
