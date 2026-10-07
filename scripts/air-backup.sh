#!/bin/bash
# Nightly offsite copy of the Air's secrets, logins and state to this Mac.
# Installed as ~/Library/Scripts/air-backup.sh (launchd can't read ~/Documents
# without Full Disk Access) and run by launchd com.brandon.air-backup.
# Nothing here goes to GitHub. Restore: scripts/restore.sh, which must put back
# every path in FILES below.
#
# On the Air this only: makes ~/.mioda-ops/backup-tmp, takes an online
# `sqlite3 .backup` of state.db, writes git bundles there, streams one tar,
# removes the temp dir, and writes ~/.mioda-ops/offsite.json.
set -uo pipefail
umask 077
ROOT="$HOME/Backups/mio-air"
DEST="$ROOT/$(date +%F)"
KEEP_DAYS=14
PART=""
notify() { /usr/bin/osascript -e "display notification \"$1\" with title \"Air backup\"" >/dev/null 2>&1 || true; }
die() { [ -n "$PART" ] && rm -f "$PART"; notify "$1"; echo "$(date) FAILED: $1"; exit 1; }

HOST=""
for h in mio-air mio-air-ts; do ssh -o ConnectTimeout=10 -o BatchMode=yes "$h" true 2>/dev/null && { HOST="$h"; break; }; done
[ -n "$HOST" ] || die "The Air is unreachable; no backup today."
mkdir -p "$DEST" && chmod 700 "$ROOT" "$DEST" || die "cannot create $DEST"

# Stream into a .part file so a failed rerun never clobbers today's good copy.
PART="$DEST/air.tgz.part"
ssh -o BatchMode=yes "$HOST" 'bash -s' > "$PART" <<'REMOTE' || die "the copy from the Air failed"
set -euo pipefail
umask 077
T="$HOME/.mioda-ops/backup-tmp"
trap 'rm -rf "$T"' EXIT
rm -rf "$T"; mkdir -p "$T/bundles"
/usr/bin/sqlite3 "$HOME/mio-da-server/data/state.db" ".backup '$T/state.db'"
for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do
  /usr/bin/git -C "$HOME/$r" bundle create "$T/bundles/$r.bundle" --all 2>/dev/null
done
cd "$HOME"
# Exact paths only (Task 18 inventory, 2026-10-07). Missing ones are skipped.
FILES=()
for f in \
  mio-da-server/.env mio-da-server/secrets mio-da-server/egress-proxy/certs mio-da-server/data \
  sales-advisor/.env \
  mio-unsubscribe/.env mio-unsubscribe/queue \
  nova-tools/.session \
  .claude-brandonb/.credentials.json .claude-brandonb/.claude.json .claude-brandonb/settings.json \
  .claude.json .claude/.credentials.json .claude/settings.json \
  .config/loki.env \
  .mioda-home/.claude.json .mioda-home/.claude \
  .ssh/config
do
  if [ -e "$f" ]; then FILES+=("$f"); fi
done
# data/: state.db* goes in as the .backup snapshot above; server.log is a log;
# srch_repo/ is a 44 MB clone of searchie-inc/searchie that
# mio-va/jira-audit/scripts/verify_github.sh re-clones on first use (its token is
# GITHUB_TOKEN in the DA .env); watch/ is cached customer screencasts (regenerable).
/usr/bin/tar -czf - \
  --exclude 'mio-da-server/data/server.log' \
  --exclude 'mio-da-server/data/state.db*' \
  --exclude 'mio-da-server/data/srch_repo' \
  --exclude 'mio-da-server/data/watch' \
  "${FILES[@]}" Library/LaunchAgents/com.mioda.*.plist -C "$T" state.db bundles
REMOTE

LIST=$(tar -tzf "$PART" 2>/dev/null) || die "the archive is unreadable"
for need in state.db \
  bundles/mio-da-server.bundle bundles/sales-advisor.bundle bundles/nova-tools.bundle bundles/mio-unsubscribe.bundle \
  mio-da-server/.env sales-advisor/.env .claude-brandonb/.credentials.json; do
  grep -qx "$need" <<<"$LIST" || die "backup incomplete: $need is missing"
done
mv -f "$PART" "$DEST/air.tgz" || die "cannot move the archive into place"
PART=""
SIZE=$(stat -f %z "$DEST/air.tgz")
printf '{"at":"%s","bytes":%s}\n' "$(date -u +%FT%TZ)" "$SIZE" \
  | ssh -o BatchMode=yes "$HOST" 'mkdir -p ~/.mioda-ops && cat > ~/.mioda-ops/offsite.json' \
  || echo "$(date) warning: could not write offsite.json on the Air"
find "$ROOT" -maxdepth 1 -type d -name '20??-??-??' -mtime +$KEEP_DAYS -exec rm -rf {} +
echo "$(date) ok via $HOST: $SIZE bytes -> $DEST"
