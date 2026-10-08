#!/bin/bash
# Rebuild the Air's agents on another Mac from GitHub plus a nightly backup made by
# scripts/air-backup.sh (on Brandon's Mac: ~/Backups/mio-air/YYYY-MM-DD/air.tgz).
#
#   restore.sh <air.tgz | backup-dir> [--root DIR] [--start [--dry-run]]
#     backup-dir   a folder of YYYY-MM-DD/ subfolders: uses the newest one that has air.tgz
#     --root DIR   restore under DIR instead of $HOME (a test restore; it never starts anything)
#     --start      then install the com.mioda.* launchd jobs and start them. Real machine
#                  only: refused with --root, and refused while a .env still has an empty
#                  value or a path a job needs is missing. Asks you to confirm the Air is off.
#     --dry-run    with --start: the same checks, and what would start; installs nothing
#
# Tokens and logins are NEVER restored (the backup has none): this makes blank .env files
# from the backup's names-only env-keys/ and prints a checklist of what to add by hand.
# Safe to run again: an existing clone, .env, data/state.db, queue, .ssh/config or
# LaunchAgents plist is left as is. RESTORE.md has the whole procedure.
#
# Archive layout (scripts/air-backup.sh is the source of truth):
#   files/<home-relative path>  mio-da-server/data, mio-unsubscribe/queue, .ssh/config,
#                               Library/LaunchAgents/com.mioda.*.plist
#   state.db, SCRUB.txt         the scrubbed state.db copy and its redaction counts
#   bundles/<repo>.bundle       git bundle --all of each repo
#   uncommitted/<repo>/<path>   the Air's modified/untracked files;
#                               MANIFEST.txt: repo<TAB>path<TAB>size, or why it wasn't copied
#   env-keys/<repo>.keys        .env variable names; LOGINS.txt: the login files the Air had
set -euo pipefail
umask 077

REPOS="mio-da-server sales-advisor nova-tools mio-unsubscribe"
GH=https://github.com/bb-mio
PLIST_HOME=/Users/brandon          # the launchd jobs hardcode this home

say() { printf '%s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'restore: %s\n' "$*" >&2; exit 1; }
section() { printf '\n== %s\n' "$*"; }
usage() { echo "usage: restore.sh <air.tgz | backup-dir> [--root DIR] [--start [--dry-run]]" >&2; exit 2; }
cloned() { case "$CLONED" in *" $1 "*) return 0 ;; esac; return 1; }
# Login-looking EnvironmentVariables names in a launchd plist (names only, never values).
plist_logins() {
  local env
  env=$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables' "$1" 2>/dev/null) || return 0
  printf '%s\n' "$env" | sed -n 's/^[[:space:]]*\([A-Za-z_][A-Za-z0-9_]*\) = .*/\1/p' |
    grep -iE 'PASS|TOKEN|SECRET|CREDENTIAL|(^|_)KEY($|_)' || true
}

SRC="" ROOT="" START=0 DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --root) { [ $# -ge 2 ] && [ -n "$2" ]; } || usage; ROOT=$2; shift 2 ;;
    --start) START=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage ;;
    -*) echo "restore: unknown option $1" >&2; usage ;;
    *) [ -z "$SRC" ] || usage; SRC=$1; shift ;;
  esac
done
[ -n "$SRC" ] || usage
if [ "$DRY" = 1 ] && [ "$START" = 0 ]; then echo "restore: --dry-run only goes with --start" >&2; exit 2; fi
if [ "$START" = 1 ] && [ "$DRY" = 0 ] && [ -n "$ROOT" ]; then
  echo "REFUSED: --start installs and starts launchd jobs on THIS machine, so it never runs with --root (a test restore). Nothing was done. (--start --dry-run --root DIR runs the checks.)" >&2
  exit 2
fi
command -v git >/dev/null || die "git is missing: xcode-select --install (RESTORE.md, step 1)"

TEST=0
if [ -n "$ROOT" ]; then
  TEST=1
  mkdir -p "$ROOT"
  ROOT=$(cd "$ROOT" && pwd)
  if [ "$(cd "$ROOT" && pwd -P)" = "$(cd "$HOME" && pwd -P)" ]; then die "--root is your home folder: leave --root out for a real restore"; fi
else
  ROOT=$HOME
  if [ "$HOME" != "$PLIST_HOME" ]; then warn "the launchd jobs hardcode $PLIST_HOME but your home is $HOME (RESTORE.md, step 1)"; fi
fi

ARCHIVE=""
if [ -d "$SRC" ]; then
  for d in "$SRC"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]; do
    if [ -s "$d/air.tgz" ]; then ARCHIVE="$d/air.tgz"; fi   # glob order = date order: the last one wins
  done
  [ -n "$ARCHIVE" ] || die "no YYYY-MM-DD/air.tgz under $SRC"
elif [ -f "$SRC" ]; then
  ARCHIVE=$SRC
else
  die "$SRC: no such file or folder"
fi
ARCHIVE="$(cd "$(dirname "$ARCHIVE")" && pwd)/$(basename "$ARCHIVE")"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/air-restore.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
trap 'exit 130' INT TERM HUP
X="$TMP/x"
mkdir "$X"
tar -xzf "$ARCHIVE" -C "$X" || die "cannot extract $ARCHIVE"
for need in state.db SCRUB.txt uncommitted/MANIFEST.txt env-keys files bundles; do
  [ -e "$X/$need" ] || die "$ARCHIVE has no $need: not an air-backup.sh archive"
done
say "Restoring $ARCHIVE into $ROOT$([ "$TEST" = 1 ] && echo ' (test root)')"

# 1. Clones: GitHub first, the backup's bundle if GitHub fails. The bundle's branches
#    are kept as air-backup/* so a commit only the Air had is never lost. main is put
#    where the Air ran: live for a repo deployed through it, else the bundle's HEAD
#    when GitHub's main contains it (otherwise main stays, with a warning).
section "Repos"
CLONED=" "
for r in $REPOS; do
  d="$ROOT/$r" b="$X/bundles/$r.bundle"
  if [ -d "$d/.git" ]; then say "$r: already cloned in $d, left as is"; continue; fi
  if [ -e "$d" ] && [ -n "$(ls -A "$d")" ]; then die "$d exists but isn't a git clone: move it away and run again"; fi
  github=0
  if GIT_TERMINAL_PROMPT=0 git clone -q "$GH/$r.git" "$d" 2>"$TMP/clone.err"; then
    github=1 from="GitHub"
    if [ -f "$b" ]; then
      git -C "$d" fetch -q "$b" '+refs/heads/*:refs/remotes/air-backup/*' HEAD 2>/dev/null || warn "$r: couldn't read the backup's bundle"
    fi
  else
    say "$r: GitHub clone failed ($(head -1 "$TMP/clone.err")), cloning the backup's bundle instead"
    rm -rf "$d"
    [ -f "$b" ] || die "$r: the backup has no bundle either"
    git clone -q "$b" "$d" || die "$r: the bundle clone failed too"
    git -C "$d" remote set-url origin "$GH/$r.git"
    from="the backup's bundle (origin is GitHub: git fetch once it's reachable)"
  fi
  CLONED="$CLONED$r "
  # What the Air was running when the backup ran (the bundle's HEAD).
  air=$(git -C "$d" bundle list-heads "$b" HEAD 2>/dev/null | awk 'NR == 1 { print $1 }') || air=""
  echo "$air" > "$TMP/airhead.$r"
  head=$(git -C "$d" rev-parse HEAD)
  note=""
  if [ "$github" = 1 ] && git -C "$d" rev-parse -q --verify refs/remotes/origin/live >/dev/null; then
    git -C "$d" reset -q --hard refs/remotes/origin/live   # deploys move live: it's what was in service
    from="GitHub, main set to live (the commit in service)"
  elif [ "$github" = 1 ] && [ -n "$air" ] && [ "$air" != "$head" ] &&
       git -C "$d" merge-base --is-ancestor "$air" HEAD 2>/dev/null; then
    ahead=$(git -C "$d" rev-list --count "$air..HEAD")
    git -C "$d" reset -q --hard "$air"
    note="restored at the Air's running commit ${air:0:7}; GitHub is $ahead commit(s) ahead (git pull to catch up)"
  fi
  say "$r: cloned from $from: $(git -C "$d" log -1 --format='%h %s' | cut -c1-90)"
  head=$(git -C "$d" rev-parse HEAD)
  if [ -n "$note" ]; then
    say "   $note"
  elif [ -z "$air" ]; then
    warn "$r: the bundle has no HEAD, so what the Air had checked out is unknown"
  elif [ "$air" = "$head" ]; then
    say "   the same commit the Air had checked out"
  elif git -C "$d" merge-base --is-ancestor "$air" HEAD 2>/dev/null; then
    say "   the Air had ${air:0:7} checked out, $(git -C "$d" rev-list --count "$air..HEAD") commit(s) older"
  else
    warn "$r: the Air had ${air:0:7} checked out, which isn't in this checkout (its branches are kept as air-backup/*): review before --start"
  fi
done

# 2. State: data/ (no logs, state.db, srch_repo, watch or zapier session: see the backup),
#    the scrubbed state.db, the unsubscribe queue. Never over existing state.
section "State"
D="$ROOT/mio-da-server/data"
if [ ! -d "$ROOT/mio-da-server" ]; then
  warn "no mio-da-server clone: state not restored"
elif [ -e "$D/state.db" ]; then
  say "mio-da-server/data/state.db already exists: data/ left as is (move it away to restore it again)"
else
  mkdir -p "$D"
  if [ -d "$X/files/mio-da-server/data" ]; then cp -Rp "$X/files/mio-da-server/data/." "$D/"; fi
  cp -p "$X/state.db" "$D/state.db"
  say "mio-da-server/data: $(find "$D" -type f | wc -l | tr -d ' ') files, including the scrubbed state.db"
fi
Q="$ROOT/mio-unsubscribe/queue"
if [ ! -d "$X/files/mio-unsubscribe/queue" ]; then
  say "mio-unsubscribe/queue: not in the backup"
elif [ ! -d "$ROOT/mio-unsubscribe" ]; then
  warn "no mio-unsubscribe clone: queue not restored"
elif [ -e "$Q" ]; then
  say "mio-unsubscribe/queue already exists, left as is"
else
  cp -Rp "$X/files/mio-unsubscribe/queue" "$Q"
  say "mio-unsubscribe/queue: $(find "$Q" -type f | wc -l | tr -d ' ') files"
fi

# 3. The Air's uncommitted files, over the clones made by this run.
section "Uncommitted files (uncommitted/MANIFEST.txt)"
n=0 SKIPPED=" "
while IFS=$'\t' read -r r p what; do
  [ -n "$r" ] || continue
  if ! cloned "$r"; then
    say "skipped (the clone was already there): $r/$p"
    case "$SKIPPED" in *" $r "*) ;; *) SKIPPED="$SKIPPED$r " ;; esac
    continue
  fi
  case "/$p/" in */../*|//*) warn "unsafe path in MANIFEST.txt, skipped: $r/$p"; continue ;; esac
  case "$what" in ''|*[!0-9]*) say "not restored ($what): $r/$p"; continue ;; esac
  if [ ! -f "$X/uncommitted/$r/$p" ]; then say "not restored (missing from the archive): $r/$p"; continue; fi
  mkdir -p "$(dirname "$ROOT/$r/$p")"
  cp -p "$X/uncommitted/$r/$p" "$ROOT/$r/$p"
  n=$((n + 1))
  say "restored $r/$p"
  air=$(cat "$TMP/airhead.$r" 2>/dev/null) || air=""
  if [ -n "$air" ] && git -C "$ROOT/$r" cat-file -e "$air^{commit}" 2>/dev/null &&
     ! git -C "$ROOT/$r" diff --quiet "$air" HEAD -- "$p" 2>/dev/null; then
    warn "$r/$p also changed in git after the Air's ${air:0:7}, and the Air's copy replaced it: git -C $ROOT/$r diff ${air:0:7} HEAD -- $p"
  fi
done < "$X/uncommitted/MANIFEST.txt"
say "$n file(s) restored"
for r in $SKIPPED; do
  say "To lay the Air's $r files over your clone by hand (check git status there first):"
  say "  t=\$(mktemp -d) && tar -xzf '$ARCHIVE' -C \"\$t\" uncommitted/$r && cp -Rp \"\$t/uncommitted/$r/.\" '$ROOT/$r/' && rm -rf \"\$t\""
done

# 4. Blank .env files from the names-only key lists. Never over an existing .env.
section "Blank .env files"
for kf in "$X"/env-keys/*.keys; do
  [ -f "$kf" ] || continue
  r=$(basename "$kf" .keys)
  e="$ROOT/$r/.env"
  case " $REPOS " in *" $r "*) ;; *) warn "env-keys/$r.keys is for an unknown repo, skipped"; continue ;; esac
  if [ ! -d "$ROOT/$r" ]; then warn "$r isn't cloned: no .env made"; continue; fi
  if [ -e "$e" ]; then say "$r/.env exists, not touched"; continue; fi
  { grep -E '^[A-Za-z_][A-Za-z0-9_]*$' "$kf" || true; } | sed 's/$/=/' > "$TMP/env.new"
  (set -C; cat "$TMP/env.new" > "$e")   # set -C: never clobber
  chmod 600 "$e"
  say "$r/.env: created, mode 600, $(grep -c '=' "$e" | tr -d ' ') blank keys"
done

# 5. ~/.ssh/config: only into a test root. Never over the real one.
section ".ssh/config"
if [ ! -f "$X/files/.ssh/config" ]; then
  say "not in the backup"
elif [ "$TEST" = 1 ]; then
  if [ -e "$ROOT/.ssh/config" ]; then
    say "$ROOT/.ssh/config exists, left as is"
  else
    mkdir -p "$ROOT/.ssh" && chmod 700 "$ROOT/.ssh"
    cp -p "$X/files/.ssh/config" "$ROOT/.ssh/config" && chmod 600 "$ROOT/.ssh/config"
    say "restored to $ROOT/.ssh/config (test root; ~/.ssh/config is never touched)"
  fi
else
  say "not put over yours. The Air's copy: tar -xzOf '$ARCHIVE' files/.ssh/config"
  say "Merge what you need by hand; the gh-<repo> aliases come with the deploy keys (RESTORE.md)."
fi

# 6. npm ci where there's a lockfile (fresh clones, or no node_modules yet).
section "npm ci"
for r in $REPOS; do
  d="$ROOT/$r"
  [ -f "$d/package-lock.json" ] || continue
  if ! cloned "$r" && [ -d "$d/node_modules" ]; then say "$r: node_modules already there, skipped"; continue; fi
  if ! command -v npm >/dev/null; then warn "npm not found: install Node (RESTORE.md, step 1), then npm ci in $r"; continue; fi
  if (cd "$d" && npm ci --no-audit --no-fund --loglevel=error) > "$TMP/npm.log" 2>&1; then
    say "$r: npm ci ok"
  else
    warn "npm ci failed in $r: fix it before starting services. Last lines:"
    tail -5 "$TMP/npm.log" | sed 's/^/    /' >&2
  fi
done

# 7. The checklist: everything to add by hand. Names only.
section "CHECKLIST: add these by hand (no token or login was restored)"
say "1. Every .env value is blank. Fill each in (RESTORE.md, step 3, says where each comes from)."
say "   A line the code doesn't need: delete it (an empty NAME= blocks --start)."
for kf in "$X"/env-keys/*.keys; do
  [ -f "$kf" ] || continue
  say "   $(basename "$kf" .keys)/.env ($(grep -cE '^[A-Za-z_]' "$kf" | tr -d ' ') keys):"
  { grep -E '^[A-Za-z_][A-Za-z0-9_]*$' "$kf" || true; } | tr '\n' ' ' | fold -s -w 92 | sed 's/^/     /'
  echo
done
say "2. Logins and files the Air had (env-keys/LOGINS.txt); recreate each (RESTORE.md, step 4):"
awk -F'\t' '
BEGIN {
  h["claude-da"] = "Claude for the DA and TME: claude setup-token as brandon.b@ (never another account) into CLAUDE_CODE_OAUTH_TOKEN in mio-da-server/.env and sales-advisor/.env; the file login: CLAUDE_CONFIG_DIR=~/.claude-brandonb claude, then /login"
  h["claude-own"] = "your own Claude Code login (claude, then /login), only if you use claude here by hand"
  h["mioda-home"] = "mkdir -m 700 ~/.mioda-home (the keychain-free HOME the DA and TME run claude with)"
  h["loki"] = "mode 600, with LOKI_URL, LOKI_TENANT if used, and LOKI_TOKEN (nova-tools/loki-ro.mjs)"
  h["nova"] = "the Nova session: cd ~/nova-tools && node nova_login.mjs (NOVA_SCRAPER_EMAIL and NOVA_SCRAPER_PASSWORD in its environment; you type the 2FA code)"
  h["certs"] = "the egress proxy CA and leaf certs: regenerate them (RESTORE.md, Egress certs); com.mioda.egress fails without them"
  h["secrets"] = "gtm-sa.json, the Google service-account key src/gtm.js uses: a new key for that service account, saved there, mode 600"
  h["zapier"] = "the Zapier login cookies src/zapBrowser.js reads; no script makes this file, so recreate it when a Zap build needs it"
  h["gemini"] = "GEMINI_API_KEY in mio-da-server/.env (Google AI Studio)"
  h["codex"] = "the Codex sign-in for the DA reviewer (CODEX_REVIEW_BACKEND=cli): CODEX_HOME=~/.mioda-codex-chatgpt codex login --device-auth"
  h["creatorlab"] = "the Creator Lab (member.dev) team key src/creatorlab.js reads: JSON with apiKey, teamId (base optional); dir 700, file 600. Full-owner key Marcus issued; the DA uses it READ-ONLY by design"
  h["claude-other"] = "another Claude login dir (the backup account in CLAUDE_BACKUP_CONFIG_DIR, if it points there): log that account in on a machine with a browser, copy the dir over, then check brandonb still works"
}
$1 == "missing" { miss++; next }
$1 != "present" { next }
{
  p = $2; g = p
  if (p ~ /^Gemini key/) g = "gemini"
  else if (p ~ /\/\.env$/) next
  else if (p ~ /\.claude-brandonb\//) g = "claude-da"
  else if (p ~ /^~\/\.claude-[^\/]+\/$/) g = "claude-other"
  else if (p ~ /mioda-codex-chatgpt/) g = "codex"
  else if (p ~ /mioda-creatorlab/) g = "creatorlab"
  else if (p ~ /^~\/\.claude(\.json$|\/)/) g = "claude-own"
  else if (p ~ /\.mioda-home\//) g = "mioda-home"
  else if (p ~ /loki\.env$/) g = "loki"
  else if (p ~ /\/\.session\/?$/) g = "nova"
  else if (p ~ /egress-proxy\/certs/) g = "certs"
  else if (p ~ /mio-da-server\/secrets/) g = "secrets"
  else if (p ~ /zapier-session/) g = "zapier"
  if (!(g in seen)) { seen[g] = 1; order[++n] = g; paths[g] = p } else paths[g] = paths[g] ", " p
}
END {
  for (i = 1; i <= n; i++) {
    g = order[i]
    printf "   - %s\n       %s\n", (g == "gemini" ? "Gemini key" : paths[g]), ((g in h) ? h[g] : "no recipe here: see RESTORE.md")
  }
  if (miss) printf "   (%d more %s missing on the Air too)\n", miss, (miss == 1 ? "was" : "were")
}' "$X/env-keys/LOGINS.txt"
scrub() { awk -F'\t' -v k="$1" '$1 == k { print $2 }' "$X/SCRUB.txt"; }
say "3. $(scrub distinct_secrets) values in state.db were redacted; if the DA relied on any of them, it needs fresh ones."
say "   (SCRUB.txt: $(scrub rows_changed) row(s); tables: $(scrub tables_changed); rules: $(scrub rules))"
say "4. Logins in the launchd jobs (restore never installs them; --start holds these jobs until you set new ones):"
nl=0
for p in "$X"/files/Library/LaunchAgents/com.mioda.*.plist; do
  [ -f "$p" ] || continue
  k=$(plist_logins "$p" | tr '\n' ' ')
  if [ -n "$k" ]; then say "   $(basename "$p"): $k"; nl=$((nl + 1)); fi
done
[ "$nl" -gt 0 ] || say "   none"
say "5. Then RESTORE.md, step 5 on (deploy keys, the Funnel, the backup's aliases). Start the jobs only"
say "   when the Air is OFF: bash restore.sh '$SRC' --start (try --start --dry-run first)."

if [ "$START" = 0 ]; then
  section "Services NOT started"
  if [ "$TEST" = 1 ]; then say "(a test root never starts anything)"; else say "Run again with --start once the checklist is done and the Air is off."; fi
  exit 0
fi

# 8. --start: check everything first; install and start only if nothing is wrong.
section "--start$([ "$DRY" = 1 ] && echo ' --dry-run')"
LA="$ROOT/Library/LaunchAgents"
under_root() { case "$1" in "$PLIST_HOME"/*) printf '%s/%s' "$ROOT" "${1#"$PLIST_HOME"/}" ;; *) printf '%s' "$1" ;; esac; }
P="$TMP/problems" M="$TMP/missing"
: > "$P"; : > "$M"
if [ "$HOME" != "$PLIST_HOME" ]; then echo "the launchd jobs hardcode $PLIST_HOME but your home is $HOME (RESTORE.md, step 1)" >> "$P"; fi
# Blank: NAME= with nothing, "", '' or only whitespace and/or a # comment after it.
blank_re='^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*=[[:space:]]*(""|'"''"')?[[:space:]]*(#.*)?$'
for kf in "$X"/env-keys/*.keys; do
  [ -f "$kf" ] || continue
  r=$(basename "$kf" .keys)
  if [ ! -f "$ROOT/$r/.env" ]; then echo "$r/.env is missing" >> "$P"; continue; fi
  b=$({ grep -E "$blank_re" "$ROOT/$r/.env" || true; } | sed -E 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=.*/\2/' | tr '\n' ' ')
  if [ -n "$b" ]; then echo "$r/.env has $(echo $b | wc -w | tr -d ' ') empty value(s): $b" >> "$P"; fi
done
RUN="" HOLD="" N=0
for p in "$X"/files/Library/LaunchAgents/com.mioda.*.plist; do
  [ -f "$p" ] || continue
  N=$((N + 1))
  label=$(plutil -extract Label raw -o - "$p" 2>/dev/null) || label=$(basename "$p" .plist)
  # Every absolute path a job runs or works in (the restored tree, ~/.local tools, ...).
  # (plutil and PlistBuddy print their errors on stdout: use their output only on success)
  { if a=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments' "$p" 2>/dev/null); then
      printf '%s\n' "$a" | sed -e '1d' -e '$d' -e 's/^[[:space:]]*//'
    fi
    if a=$(plutil -extract WorkingDirectory raw -o - "$p" 2>/dev/null); then printf '%s\n' "$a"; fi; } |
  while IFS= read -r a; do
    case "$a" in /*) if [ ! -e "$(under_root "$a")" ]; then printf '%s\t%s\n' "$a" "${label#com.mioda.}"; fi ;; esac
  done >> "$M"
  hold=""
  for k in $(plist_logins "$p"); do
    v=$(plutil -extract "EnvironmentVariables.$k" raw -o - "$LA/$(basename "$p")" 2>/dev/null) || v=""
    if [ -z "$v" ]; then hold="$hold $k"; fi
  done
  v=""
  if [ -n "$hold" ]; then HOLD="$HOLD $label (set$hold)"; else RUN="$RUN $label"; fi
done
awk -F'\t' '{ if (!($1 in j)) o[++n] = $1; j[$1] = ($1 in j) ? j[$1] ", " $2 : $2 }
  END { for (i = 1; i <= n; i++) printf "%s is missing (needed by %s)\n", o[i], j[o[i]] }' "$M" >> "$P"
if [ "$TEST" = 1 ]; then say "(test root: $PLIST_HOME/... paths are checked under $ROOT)"; fi
for b in .local/bin/gitleaks .local/node/bin/claude .local/node/bin/gemini; do
  if [ ! -x "$ROOT/$b" ]; then warn "~/$b is missing (RESTORE.md, step 1)"; fi
done
if [ -s "$P" ]; then
  say "REFUSED: --start. Nothing was installed or started. Fix these, then run it again:"
  sed 's/^/  - /' "$P"
  exit 3
fi
if [ "$DRY" = 1 ]; then
  say "--dry-run: the checks pass. --start would copy $N plists into $LA and start:$RUN"
  if [ -n "$HOLD" ]; then say "and hold (installed and disabled, not started):$HOLD"; fi
  exit 0
fi

[ -t 0 ] || die "--start asks you to confirm the Air is off: run it in a terminal"
say "The Air must be OFF: two copies both poll HubSpot and Slack and post everything twice."
printf 'Type "the air is off" to start the jobs: '
read -r ans
[ "$ans" = "the air is off" ] || { say "Not started."; exit 4; }
mkdir -p "$LA" "$HOME/.mioda-ops"
chmod 700 "$HOME/.mioda-ops"
U=$(id -u) STARTED="" HELD="" FAILED=""
for p in "$X"/files/Library/LaunchAgents/com.mioda.*.plist; do
  [ -f "$p" ] || continue
  t="$LA/$(basename "$p")"
  label=$(plutil -extract Label raw -o - "$p")
  logins=$(plist_logins "$p")
  if [ -f "$t" ]; then
    say "$(basename "$p"): already in $LA, kept"
  else
    cp "$p" "$t"
    chmod 644 "$t"
    for k in $logins; do plutil -replace "EnvironmentVariables.$k" -string "" "$t"; done   # never the backup's value
  fi
  for key in StandardOutPath StandardErrorPath; do
    lp=$(plutil -extract "$key" raw -o - "$t" 2>/dev/null) || lp=""
    if [ -n "$lp" ]; then mkdir -p "$(dirname "$lp")"; fi
  done
  hold=""
  for k in $logins; do
    v=$(plutil -extract "EnvironmentVariables.$k" raw -o - "$t" 2>/dev/null) || v=""
    if [ -z "$v" ]; then hold="$hold $k"; fi
  done
  v=""
  if [ -n "$hold" ]; then
    launchctl disable "gui/$U/$label" || true    # so it doesn't load at the next login either
    HELD="$HELD $label"
    say "HELD $label: set$hold in $t (plutil -replace EnvironmentVariables.<NAME> -string '<new value>' $t),"
    say "     then: launchctl enable gui/$U/$label && launchctl bootstrap gui/$U $t"
    continue
  fi
  launchctl enable "gui/$U/$label" 2>/dev/null || true
  if out=$(launchctl bootstrap "gui/$U" "$t" 2>&1); then
    STARTED="$STARTED $label"
  else
    FAILED="$FAILED $label"
    warn "$label didn't start: $(echo "$out" | head -1) (already loaded? launchctl print gui/$U/$label)"
  fi
done
say "Started:${STARTED:- none}"
say "Held:${HELD:- none}"
say "Failed:${FAILED:- none}"
say "Then check #mio-agent-logs: both status messages turn green within a few minutes."
