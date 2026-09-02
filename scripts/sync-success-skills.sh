#!/usr/bin/env bash
# sync-success-skills.sh — run on the machine that HAS ~/.claude/skills.
# Mirrors the canonical skills to the Air's success surface (deploy location).
# Single source of truth stays in ~/.claude/skills; the Air just mirrors it.
set -euo pipefail
SRC="$HOME/.claude/skills"
DEST_HOST="mio-air"
DEST="mio-da-server/success/skills"   # relative to the Air's home dir
ssh "$DEST_HOST" "mkdir -p ~/$DEST"
for skill in sales-outreach customer-compass mio-communication-standards humanizer; do
  if [ -d "$SRC/$skill" ]; then
    rsync -az --delete "$SRC/$skill/" "$DEST_HOST:$DEST/$skill/"
    echo "synced $skill"
  else
    echo "skip (missing locally): $skill"
  fi
done
echo "done"
