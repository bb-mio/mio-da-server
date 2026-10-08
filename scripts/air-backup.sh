#!/bin/bash
# Nightly offsite copy of the Air's state to this Mac: a scrubbed state.db
# snapshot, git bundles of the 4 repos, copies of uncommitted files,
# mio-da-server/data, the unsubscribe queue, the com.mioda.* LaunchAgents and
# ~/.ssh/config.
# NO SECRETS: no .env files, tokens, credentials, cookies or logins. GitHub holds
# the code; on a new host the tokens are re-added by hand, using the names-only
# checklist in env-keys/ (<repo>.keys = .env variable names, LOGINS.txt = which
# login files exist). gitleaks scans each repo's full history before bundling,
# a text dump of the state.db copy (anything found is replaced with REDACTED in
# the copy, then it must rescan clean), and the staged files. Any finding left
# aborts the backup. SCRUB.txt in the archive has the counts (no values).
# Installed as ~/Library/Scripts/air-backup.sh (launchd can't read ~/Documents
# without Full Disk Access) and run by launchd com.brandon.air-backup.
#
# On the Air this only: makes ~/.mioda-ops/backup-tmp, takes an online read-only
# `sqlite3 .backup` of state.db (all scrubbing happens on that copy), writes git
# bundles and copies of uncommitted files there (git status without locks, so
# read-only on the repos), streams one tar, removes the temp dir, and writes
# ~/.mioda-ops/offsite.json.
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
# The Air runs /bin/bash 3.2: empty arrays need the ${a[@]+"${a[@]}"} form.
PART="$DEST/air.tgz.part"
"${SSH[@]}" "$HOST" 'bash -s' > "$PART" <<'REMOTE' || die "the copy from the Air failed (see the lines above)"
set -euo pipefail
umask 077
unset GITLEAKS_CONFIG GITLEAKS_CONFIG_TOML
T="$HOME/.mioda-ops/backup-tmp"; S="$T/stage"; EMPTY="$T/empty"; DUMPD="$T/dump"
trap 'rm -rf "$T"' EXIT
rm -rf "$T"; mkdir -p "$S/files" "$S/bundles" "$S/uncommitted" "$S/env-keys" "$EMPTY" "$DUMPD"
cd "$T"
GL="$HOME/.local/bin/gitleaks"
REPOS="mio-da-server sales-advisor nova-tools mio-unsubscribe"
say() { echo "air-backup: $*" >&2; }

# leaks <subcommand> <args...>: gitleaks with the common flags (no .gitleaksignore,
# no gitleaks:allow, cwd = temp dir). Returns 0 (clean) or 99 (findings); any other
# exit code or any stderr aborts the run.
leaks() {
  local sub=$1 rc=0; shift
  "$GL" "$sub" --no-banner --log-level error --exit-code 99 --ignore-gitleaks-allow \
    --gitleaks-ignore-path "$EMPTY" --report-format json "$@" >/dev/null 2>"$T/gl.err" || rc=$?
  if [ -s "$T/gl.err" ] || { [ "$rc" -ne 0 ] && [ "$rc" -ne 99 ]; }; then
    say "gitleaks $sub failed (exit $rc), backup aborted. First stderr line:"
    head -1 "$T/gl.err" | cut -c1-160 >&2; exit 5
  fi
  return "$rc"
}

# Helper: scrub (replace secrets found in the dump, counts only), where (rule +
# table for leftover findings), envkeys (.env variable names, never values).
cat > "$T/helper.py" <<'PY'
import json, re, sqlite3, sys

def findings(path):
    try:
        with open(path) as f:
            return json.load(f) or []
    except FileNotFoundError:
        return []

def q(name):
    return '"' + name.replace('"', '""') + '"'

mode = sys.argv[1]
if mode == "scrub":                       # scrub <db> <unredacted report>
    fs = findings(sys.argv[3])
    secrets = sorted({f.get("Secret") or "" for f in fs} - {""}, key=len, reverse=True)
    con = sqlite3.connect(sys.argv[2])
    tables = [r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'")]
    rows, extra, changed = set(), 0, set()
    for t in tables:
        for col in [r[1] for r in con.execute("PRAGMA table_info(%s)" % q(t))]:
            where = "typeof(%s)='text' AND instr(%s, ?) > 0" % (q(col), q(col))
            for s in secrets:
                try:
                    ids = [r[0] for r in con.execute("SELECT rowid FROM %s WHERE %s" % (q(t), where), (s,))]
                except sqlite3.OperationalError:          # WITHOUT ROWID table
                    ids = None
                cur = con.execute("UPDATE %s SET %s = replace(%s, ?, 'REDACTED') WHERE %s"
                                  % (q(t), q(col), q(col), where), (s, s))
                if cur.rowcount > 0:
                    changed.add(t)
                    if ids is None:
                        extra += cur.rowcount
                    else:
                        rows.update((t, i) for i in ids)
    con.commit()
    con.isolation_level = None
    con.execute("VACUUM")
    con.close()
    print("rules\t%s" % " ".join(sorted({f.get("RuleID", "?") for f in fs})))
    print("distinct_secrets\t%d" % len(secrets))
    print("rows_changed\t%d" % (len(rows) + extra))
    print("tables_changed\t%s" % " ".join(sorted(changed)))
elif mode == "where":                     # where <dump> <redacted report>
    with open(sys.argv[2], encoding="utf-8", errors="replace") as f:
        lines = f.read().split("\n")
    pat = re.compile(r'INSERT INTO ("(?:[^"]|"")+"|[^\s(]+)')
    for f in findings(sys.argv[3]):
        n, table = f.get("StartLine", 0), None
        for i in (n - 1, n):
            m = pat.match(lines[i]) if 0 <= i < len(lines) else None
            if m:
                table = m.group(1); break
        print("  %s\t%s" % (f.get("RuleID", "?"), table or "dump line %d" % n))
elif mode == "envkeys":                   # envkeys <.env>: names only
    name_re = re.compile(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$')
    def closes(s, qc):
        i = 0
        while i < len(s):
            if qc == '"' and s[i] == "\\":
                i += 2; continue
            if s[i] == qc:
                return True
            i += 1
        return False
    seen, open_q = set(), None
    with open(sys.argv[2], encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.rstrip("\r\n")
            if open_q:                    # inside a multi-line quoted value
                if closes(line, open_q):
                    open_q = None
                continue
            m = name_re.match(line)
            if not m:
                continue
            name, val = m.group(1), m.group(2).lstrip()
            if val[:1] in ("'", '"') and not closes(val[1:], val[0]):
                open_q = val[0]
            if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) and name not in seen:
                seen.add(name)
                print(name)
PY

# 1. state.db: snapshot (refuse a missing/empty DB: sqlite3 would create one),
#    then on the COPY only: dump, scan, replace findings, VACUUM, rescan clean.
DB="$HOME/mio-da-server/data/state.db"
[ -s "$DB" ] || { say "$DB is missing or empty"; exit 3; }
/usr/bin/sqlite3 -readonly "$DB" ".backup '$S/state.db'"
/usr/bin/sqlite3 "$S/state.db" 'PRAGMA journal_mode=DELETE;' >/dev/null
/usr/bin/sqlite3 "$S/state.db" .dump > "$DUMPD/state.dump.sql"
rc=0; leaks dir --report-path "$T/dump1.json" "$DUMPD" || rc=$?
/usr/bin/python3 "$T/helper.py" scrub "$S/state.db" "$T/dump1.json" > "$S/SCRUB.txt"
rm -f "$T/dump1.json" "$DUMPD/state.dump.sql"
/usr/bin/sqlite3 "$S/state.db" .dump > "$DUMPD/state.dump.sql"
rc=0; leaks dir --redact --report-path "$T/dump2.json" "$DUMPD" || rc=$?
if [ "$rc" -ne 0 ]; then
  say "state.db still has secrets after the scrub, backup aborted (rule, table):"
  /usr/bin/python3 "$T/helper.py" where "$DUMPD/state.dump.sql" "$T/dump2.json" >&2 || true
  exit 4
fi
rm -f "$DUMPD/state.dump.sql" "$T/dump2.json"
printf 'rescan_findings\t0\n' >> "$S/SCRUB.txt"

# 2. Per repo: scan the full history (all refs) with the repo's reviewed config,
#    bundle it, and copy every modified/untracked file (uncommitted/<repo>/<path>),
#    which exist nowhere else. MANIFEST.txt: repo<TAB>path<TAB>size.
M="$S/uncommitted/MANIFEST.txt"; : > "$M"
MAXF=$((50 * 1024 * 1024))
for r in $REPOS; do
  GD=$(/usr/bin/git -C "$HOME/$r" rev-parse --absolute-git-dir)
  CFG=()
  if /usr/bin/git -C "$HOME/$r" show origin/main:.gitleaks.toml > "$T/$r.gitleaks.toml" 2>/dev/null; then
    CFG=(--config "$T/$r.gitleaks.toml")
  else
    rm -f "$T/$r.gitleaks.toml"
  fi
  rc=0; leaks git --redact --log-opts=--all ${CFG[@]+"${CFG[@]}"} --report-path "$T/$r.git.json" "$GD" || rc=$?
  if [ "$rc" -ne 0 ]; then
    say "gitleaks found secrets in the $r history, backup aborted (count, repo, rule):"
    /usr/bin/jq -r --arg r "$r" '.[] | "\($r)\t\(.RuleID)"' "$T/$r.git.json" | sort | uniq -c >&2 || true
    exit 4
  fi
  /usr/bin/git -C "$HOME/$r" bundle create -q "$S/bundles/$r.bundle" --all
  /usr/bin/git --no-optional-locks -C "$HOME/$r" status --porcelain -z --untracked-files=all |
  while IFS= read -r -d '' e; do
    xy=${e:0:2}; p=${e:3}
    case "$xy" in R*|C*) IFS= read -r -d '' _from || true ;; esac   # -z: rename source follows
    [ "$xy" = '!!' ] && continue
    src="$HOME/$r/$p"
    if [ -L "$src" ]; then printf '%s\t%s\t%s\n' "$r" "$p" "symlink (not copied)" >> "$M"; continue; fi
    if [ ! -f "$src" ]; then printf '%s\t%s\t%s\n' "$r" "$p" "deleted or not a file" >> "$M"; continue; fi
    sz=$(stat -f %z "$src")
    if [ "$sz" -gt "$MAXF" ]; then printf '%s\t%s\t%s\n' "$r" "$p" "$sz (not copied: over 50 MB)" >> "$M"; continue; fi
    mkdir -p "$S/uncommitted/$r/$(dirname "$p")"
    cp -p "$src" "$S/uncommitted/$r/$p"
    printf '%s\t%s\t%s\n' "$r" "$p" "$sz" >> "$M"
  done
done

# 3. Names-only token checklist. Variable NAMES only, never values.
for r in $REPOS; do
  [ -f "$HOME/$r/.env" ] || continue
  /usr/bin/python3 "$T/helper.py" envkeys "$HOME/$r/.env" > "$S/env-keys/$r.keys"
done
{
  echo "# Logins and tokens NOT in this backup. Re-add them by hand on a new host."
  for p in mio-da-server/.env sales-advisor/.env mio-unsubscribe/.env nova-tools/.env \
           mio-da-server/secrets mio-da-server/egress-proxy/certs nova-tools/.session \
           mio-da-server/data/zapier-session.json \
           .claude-brandonb/.credentials.json .claude-brandonb/.claude.json .claude-brandonb/settings.json \
           .claude.json .claude/.credentials.json .claude/settings.json .config/loki.env \
           .mioda-home/.claude.json .mioda-home/.claude .mioda-codex-chatgpt/auth.json \
           .mioda-creatorlab/credentials.json; do
    if [ -d "$HOME/$p" ]; then printf 'present\t~/%s/\t%s\n' "$p" "$(ls -A "$HOME/$p" | tr '\n' ' ')"
    elif [ -e "$HOME/$p" ]; then printf 'present\t~/%s\n' "$p"
    else printf 'missing\t~/%s\n' "$p"; fi
  done
  # Other Claude config dirs with a login (the backup account's CLAUDE_BACKUP_CONFIG_DIR
  # has no default in the code; its path is only in .env, which is never read here).
  for d in "$HOME"/.claude-*; do
    n=${d##*/}
    if [ "$n" = .claude-brandonb ] || [ ! -d "$d" ]; then continue; fi
    f=""
    for x in .credentials.json .claude.json settings.json; do
      if [ -e "$d/$x" ]; then f="$f$x "; fi
    done
    if [ -n "$f" ]; then printf 'present\t~/%s/\t%s\n' "$n" "$f"; fi
  done
  g=$(grep -i gemini "$S/env-keys/mio-da-server.keys" 2>/dev/null | tr '\n' ' ' || true)
  if [ -n "$g" ]; then printf 'present\tGemini key in ~/mio-da-server/.env: %s\n' "$g"
  else printf 'missing\tGemini key in ~/mio-da-server/.env\n'; fi
} > "$S/env-keys/LOGINS.txt"

# 4. Plain files, no secrets. data/: state.db* is the snapshot above; server.log
#    is a log; srch_repo/ is a 44 MB clone that
#    mio-va/jira-audit/scripts/verify_github.sh re-clones on first use; watch/ is
#    cached customer screencasts; zapier-session.json is a Zapier login.
(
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
    "${FILES[@]}"
) | /usr/bin/tar -xpf - -C "$S/files"

# 5. Scan everything staged (text files; state.db and bundles were scanned above).
rc=0; leaks dir --redact --report-path "$T/stage.json" "$S" || rc=$?
if [ "$rc" -ne 0 ]; then
  say "gitleaks flagged staged files, backup aborted (rule, file, line; no values):"
  /usr/bin/jq -r --arg s "$S/" '.[] | "  \(.RuleID)\t\(.File | ltrimstr($s))\t\(.StartLine)"' "$T/stage.json" >&2 || true
  exit 4
fi

# 6. Ship only the staged, scanned copy.
/usr/bin/tar -czf - -C "$S" files uncommitted env-keys state.db bundles SCRUB.txt
REMOTE

# Check names and sizes (tar -tv: field 5 = size, field 9 = name).
LIST=$(tar -tvzf "$PART" 2>/dev/null) || die "the archive is unreadable"
NAMES=$(tar -tzf "$PART" 2>/dev/null) || die "the archive is unreadable"
size_of() { awk -v n="$1" 'NF == 9 && $9 == n { print $5; exit }' <<<"$LIST"; }
for need in state.db SCRUB.txt \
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
SCRUB=$(tar -xzOf "$PART" SCRUB.txt 2>/dev/null)
grep -qx $'rescan_findings\t0' <<<"$SCRUB" || die "SCRUB.txt does not show a clean state.db rescan"
ROWS=$(awk -F'\t' '$1 == "rows_changed" { print $2 }' <<<"$SCRUB")
[ -n "$ROWS" ] || die "SCRUB.txt has no row count"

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
echo "$(date) ok via $HOST: $SIZE bytes, state.db scrubbed: $ROWS rows, gitleaks clean (files, dump, bundles), state.db integrity ok, $UNCOMMITTED uncommitted files listed -> $DEST"
