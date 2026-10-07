#!/bin/bash
# Nightly offsite copy of the Air's state to this Mac: the state.db snapshot,
# git bundles of the 4 repos, copies of uncommitted files, mio-da-server/data,
# the unsubscribe queue, the com.mioda.* LaunchAgents and ~/.ssh/config.
# NO SECRETS: no .env files, tokens, credentials, cookies or logins. GitHub holds
# the code; on a new host the tokens are re-added by hand, using the names-only
# checklist in env-keys/ (<repo>.keys = .env variable names, LOGINS.txt = which
# login files exist). Everything is staged, scanned with gitleaks, and the backup
# aborts if anything is flagged.
# Installed as ~/Library/Scripts/air-backup.sh (launchd can't read ~/Documents
# without Full Disk Access) and run by launchd com.brandon.air-backup.
#
# On the Air this only: makes ~/.mioda-ops/backup-tmp, takes an online read-only
# `sqlite3 .backup` of state.db, writes git bundles and copies of uncommitted
# files there (git status without locks, so read-only on the repos), streams one
# tar, removes the temp dir, and writes ~/.mioda-ops/offsite.json.
set -uo pipefail
umask 077
ROOT="$HOME/Backups/mio-air"
DEST="$ROOT/$(date +%F)"
KEEP_DAYS=14
PART=""
CHK=""
SSH=(ssh -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=4)
notify() { /usr/bin/osascript -e "display notification \"$1\" with title \"Air backup\"" >/dev/null 2>&1 || true; }
die() {
  [ -n "$CHK" ] && rm -rf "$CHK"
  [ -n "$PART" ] && rm -f "$PART"
  [ -d "$DEST" ] && rmdir "$DEST" 2>/dev/null   # only if empty
  notify "$1"; echo "$(date) FAILED: $1"; exit 1
}

HOST=""
for h in mio-air mio-air-ts; do "${SSH[@]}" -o ConnectTimeout=10 "$h" true 2>/dev/null && { HOST="$h"; break; }; done
[ -n "$HOST" ] || die "The Air is unreachable; no backup today."
mkdir -p "$DEST" && chmod 700 "$ROOT" "$DEST" || die "cannot create $DEST"

# Stream into a .part file so a failed rerun never clobbers today's good copy.
# The remote script's stdout IS the archive: everything else goes to stderr.
PART="$DEST/air.tgz.part"
"${SSH[@]}" "$HOST" 'bash -s' > "$PART" <<'REMOTE' || die "the copy from the Air failed (see the lines above)"
set -euo pipefail
umask 077
T="$HOME/.mioda-ops/backup-tmp"; S="$T/stage"
trap 'rm -rf "$T"' EXIT
rm -rf "$T"; mkdir -p "$S/files" "$S/bundles" "$S/uncommitted" "$S/env-keys"

# 1. state.db snapshot (refuse a missing/empty DB: sqlite3 would create one).
DB="$HOME/mio-da-server/data/state.db"
[ -s "$DB" ] || { echo "air-backup: $DB is missing or empty" >&2; exit 3; }
/usr/bin/sqlite3 -readonly "$DB" ".backup '$S/state.db'"

# 2. Bundles, plus copies of every modified/untracked file (uncommitted/<repo>/<path>),
#    which exist nowhere else. MANIFEST.txt: repo<TAB>path<TAB>size.
M="$S/uncommitted/MANIFEST.txt"; : > "$M"
MAXF=$((50 * 1024 * 1024))
for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do
  /usr/bin/git -C "$HOME/$r" bundle create -q "$S/bundles/$r.bundle" --all
  /usr/bin/git --no-optional-locks -C "$HOME/$r" status --porcelain -z --untracked-files=all |
  while IFS= read -r -d '' e; do
    xy=${e:0:2}; p=${e:3}
    case "$xy" in R*|C*) IFS= read -r -d '' _from || true ;; esac   # -z: rename source follows
    [ "$xy" = '!!' ] && continue
    src="$HOME/$r/$p"
    if [ ! -f "$src" ]; then printf '%s\t%s\t%s\n' "$r" "$p" "deleted or not a file" >> "$M"; continue; fi
    sz=$(stat -f %z "$src")
    if [ "$sz" -gt "$MAXF" ]; then printf '%s\t%s\t%s\n' "$r" "$p" "$sz (not copied: over 50 MB)" >> "$M"; continue; fi
    mkdir -p "$S/uncommitted/$r/$(dirname "$p")"
    cp -p "$src" "$S/uncommitted/$r/$p"
    printf '%s\t%s\t%s\n' "$r" "$p" "$sz" >> "$M"
  done
done

# 3. Names-only token checklist. Variable NAMES only, never values.
for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do
  [ -f "$HOME/$r/.env" ] || continue
  sed -nE 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=.*/\2/p' "$HOME/$r/.env" > "$S/env-keys/$r.keys"
done
{
  echo "# Logins and tokens NOT in this backup. Re-add them by hand on a new host."
  for p in mio-da-server/.env sales-advisor/.env mio-unsubscribe/.env nova-tools/.env \
           mio-da-server/secrets mio-da-server/egress-proxy/certs nova-tools/.session \
           mio-da-server/data/zapier-session.json \
           .claude-brandonb/.credentials.json .claude-brandonb/.claude.json .claude-brandonb/settings.json \
           .claude.json .claude/.credentials.json .claude/settings.json .config/loki.env \
           .mioda-home/.claude.json .mioda-home/.claude; do
    if [ -d "$HOME/$p" ]; then printf 'present\t~/%s/\t%s\n' "$p" "$(ls -A "$HOME/$p" | tr '\n' ' ')"
    elif [ -e "$HOME/$p" ]; then printf 'present\t~/%s\n' "$p"
    else printf 'missing\t~/%s\n' "$p"; fi
  done
  g=$(grep -i gemini "$S/env-keys/mio-da-server.keys" 2>/dev/null | tr '\n' ' ' || true)
  if [ -n "$g" ]; then printf 'present\tGemini key in ~/mio-da-server/.env: %s\n' "$g"
  else printf 'missing\tGemini key in ~/mio-da-server/.env\n'; fi
} > "$S/env-keys/LOGINS.txt"

# 4. Plain files, no secrets. data/: state.db* is the snapshot above; server.log
#    is a log; srch_repo/ is a 44 MB clone that
#    mio-va/jira-audit/scripts/verify_github.sh re-clones on first use; watch/ is
#    cached customer screencasts; zapier-session.json is a Zapier login.
cd "$HOME"
FILES=()
for f in mio-da-server/data mio-unsubscribe/queue .ssh/config Library/LaunchAgents/com.mioda.*.plist; do
  if [ -e "$f" ]; then FILES+=("$f"); fi
done
/usr/bin/tar -cf - \
  --exclude 'mio-da-server/data/server.log' \
  --exclude 'mio-da-server/data/state.db*' \
  --exclude 'mio-da-server/data/srch_repo' \
  --exclude 'mio-da-server/data/watch' \
  --exclude 'mio-da-server/data/zapier-session.json' \
  "${FILES[@]}" | /usr/bin/tar -xpf - -C "$S/files"

# 5. Scan everything staged; abort on any finding. Print rule/file/line only.
rc=0
"$HOME/.local/bin/gitleaks" dir --no-banner --redact --exit-code 99 --log-level error \
  --report-format json --report-path "$T/gitleaks.json" "$S" >/dev/null || rc=$?
if [ "$rc" -ne 0 ]; then
  echo "air-backup: gitleaks exit $rc, backup aborted. Findings (rule, file, line; no values):" >&2
  if [ -s "$T/gitleaks.json" ]; then
    /usr/bin/jq -r --arg s "$S/" '.[] | "  \(.RuleID)\t\(.File | ltrimstr($s))\t\(.StartLine)"' "$T/gitleaks.json" >&2 || true
  fi
  exit 4
fi

# 6. Ship only the staged, scanned copy.
/usr/bin/tar -czf - -C "$S" files uncommitted env-keys state.db bundles
REMOTE

# Check names and sizes (tar -tv: field 5 = size, field 9 = name).
LIST=$(tar -tvzf "$PART" 2>/dev/null) || die "the archive is unreadable"
NAMES=$(tar -tzf "$PART" 2>/dev/null) || die "the archive is unreadable"
size_of() { awk -v n="$1" 'NF == 9 && $9 == n { print $5; exit }' <<<"$LIST"; }
for need in state.db \
  bundles/mio-da-server.bundle bundles/sales-advisor.bundle bundles/nova-tools.bundle bundles/mio-unsubscribe.bundle \
  env-keys/mio-da-server.keys env-keys/LOGINS.txt; do
  s=$(size_of "$need")
  [ -n "$s" ] && [ "$s" -gt 0 ] || die "backup incomplete: $need is missing or empty"
done
[ -n "$(size_of uncommitted/MANIFEST.txt)" ] || die "backup incomplete: uncommitted/MANIFEST.txt is missing"
DBSIZE=$(size_of state.db)
[ "$DBSIZE" -gt 1048576 ] || die "state.db in the archive is only $DBSIZE bytes"
# No secret paths, whatever the Air sent.
BAD=$(grep -E '(^|/)\.env$|\.credentials\.json|loki\.env|(^|/)secrets(/|$)|egress-proxy/certs|(^|/)\.session(/|$)|(^|/)\.claude\.json$|(^|/)\.claude/|\.claude-brandonb|\.mioda-home|zapier-session\.json' <<<"$NAMES" | head -3 | tr '\n' ' ')
[ -z "$BAD" ] || die "the archive holds secret paths: $BAD"

# Open the state.db snapshot and check it, then delete the extracted copy.
CHK="$DEST/.check"
rm -rf "$CHK"; mkdir "$CHK" || die "cannot make $CHK"
tar -xzf "$PART" -C "$CHK" state.db 2>/dev/null || die "cannot extract state.db"
IC=$(/usr/bin/sqlite3 "$CHK/state.db" 'pragma integrity_check;' 2>/dev/null)
rm -rf "$CHK"; CHK=""
[ "$IC" = ok ] || die "state.db failed its integrity check"
UNCOMMITTED=$(tar -xzOf "$PART" uncommitted/MANIFEST.txt 2>/dev/null | wc -l | tr -d ' ')

mv -f "$PART" "$DEST/air.tgz" || die "cannot move the archive into place"
PART=""
SIZE=$(stat -f %z "$DEST/air.tgz")
printf '{"at":"%s","bytes":%s}\n' "$(date -u +%FT%TZ)" "$SIZE" \
  | "${SSH[@]}" "$HOST" 'mkdir -p ~/.mioda-ops && cat > ~/.mioda-ops/offsite.json.tmp && mv -f ~/.mioda-ops/offsite.json.tmp ~/.mioda-ops/offsite.json' \
  || echo "$(date) warning: could not write offsite.json on the Air"
find "$ROOT" -maxdepth 1 -type d -name '20??-??-??' -mtime +$KEEP_DAYS -exec rm -rf {} +
echo "$(date) ok via $HOST: $SIZE bytes, gitleaks clean, state.db integrity ok, $UNCOMMITTED uncommitted files listed -> $DEST"
