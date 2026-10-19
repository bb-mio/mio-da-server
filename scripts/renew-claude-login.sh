#!/bin/bash
# Install a new `claude setup-token` for the DA and the Sales Advisor.
#
# The token arrives on stdin, never as an argument, so it stays out of ps and shell
# history. It must pass one real claude turn (authenticated like a DA spawn) before
# anything is written. Mint it on the Mac, where the browser and the clipboard are,
# then from the Mac:
#   printf "Paste token: "; read -rs T; echo; printf '%s\n' "$T" | ssh mio-air-ts '~/mio-da-server/scripts/renew-claude-login.sh'; unset T
#
# Writes CLAUDE_CODE_OAUTH_TOKEN to both .env files (backups *.bak-cctoken-<stamp>),
# records CLAUDE_CODE_OAUTH_TOKEN_MINTED for src/authWatch.js's countdown, then
# restarts both services once no claude job is mid-run (.env is only read at start).
set -u
export PATH="$HOME/.local/node/bin:$PATH"

IFS= read -r T || true
T="${T//[[:space:]]/}"
case "$T" in
  sk-ant-oat*) ;;
  *) echo "That doesn't look like a setup-token (it should start sk-ant-oat). Nothing changed."; exit 1 ;;
esac

H="$HOME"
R=$(CLAUDE_CODE_OAUTH_TOKEN="$T" CLAUDE_CONFIG_DIR="$H/.claude-brandonb" HOME="$H/.mioda-home" \
  claude -p "Reply with just OK" --model haiku </dev/null 2>&1)
case "$R" in
  *OK*) ;;
  *) echo "The token didn't work, nothing changed: $R"; exit 1 ;;
esac

S=$(date +%Y%m%dT%H%M%S)
DA_ENV="$H/mio-da-server/.env"
for f in "$DA_ENV" "$H/sales-advisor/.env"; do
  if [ ! -f "$f" ]; then echo "Skipped (missing): $f"; continue; fi
  cp -p "$f" "$f.bak-cctoken-$S"
  sed -i '' -E '/^CLAUDE_CODE_OAUTH_TOKEN(_MINTED)?=/d' "$f"
  printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$T" >> "$f"
done
printf 'CLAUDE_CODE_OAUTH_TOKEN_MINTED=%s\n' "$(date +%Y-%m-%d)" >> "$DA_ENV"
unset T

# Don't cut off a DA build mid-run: wait up to 10 minutes for running claude jobs.
for i in $(seq 1 60); do
  pgrep -f "claude -p" >/dev/null || break
  [ "$i" = 1 ] && echo "Token saved. Waiting for running DA jobs to finish before restarting (up to 10 min)..."
  sleep 10
done

U=$(id -u)
launchctl kickstart -k "gui/$U/com.mioda.server"
launchctl kickstart -k "gui/$U/com.mioda.sales-advisor"
sleep 3
for s in com.mioda.server com.mioda.sales-advisor; do
  printf '%s: %s\n' "$s" "$(launchctl print "gui/$U/$s" 2>/dev/null | awk '/^\tstate =/{print $3; exit}')"
done
echo "Done. Token verified and installed (backups .bak-cctoken-$S). DA and Sales Advisor restarted."
