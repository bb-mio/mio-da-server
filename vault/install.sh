#!/bin/bash
# Installs (or updates) the DA's billing key vault. Run as an admin, typing your password:
#     sudo bash ~/mio-da-server/vault/install.sh
# What it does:
#   1. creates the hidden user _miovault (no shell, no home, no password: nobody can log in as it)
#   2. copies vault.js and a node binary into /usr/local/miovault, owned by root (the DA can't change them)
#   3. copies the billing keys from the DA's .env into /usr/local/miovault/keys.env, readable ONLY by _miovault
#      (skipped when they've already moved out of .env: the vault keeps the keys it has)
#   4. installs and starts the LaunchDaemon com.mioda.vault (127.0.0.1:8897), running as _miovault
#   5. checks the vault answers and that the DA's user can't read the keys
# It never prints a key. Removing the keys from the DA's .env is the next step (done afterwards, as the DA user).
set -euo pipefail
[ "$(id -u)" = "0" ] || { echo "Run it with sudo: sudo bash $0"; exit 1; }

SRC="$(cd "$(dirname "$0")" && pwd)"
DA_USER=brandon
DA_ENV="/Users/$DA_USER/mio-da-server/.env"
NODE_SRC="/Users/$DA_USER/.local/node/bin/node"
U=_miovault
DIR=/usr/local/miovault
LOGD=/var/log/miovault
PL=/Library/LaunchDaemons/com.mioda.vault.plist
NAMES='^(CREATOR_LAB_STRIPE_KEY|STRIPE_RK_TME|STRIPE_RK_NORTHRESULTS|CHARGEBEE_API_KEY|CHARGEBEE_SITE)='

# 1. the hidden service user and its group
if ! dscl . -read "/Users/$U" >/dev/null 2>&1; then
  ID=""
  for i in $(seq 450 499); do
    if ! dscl . -list /Users UniqueID | awk '{print $2}' | grep -qx "$i" && ! dscl . -list /Groups PrimaryGroupID | awk '{print $2}' | grep -qx "$i"; then ID=$i; break; fi
  done
  [ -n "$ID" ] || { echo "no free id in 450-499"; exit 1; }
  dscl . -create "/Groups/$U"
  dscl . -create "/Groups/$U" PrimaryGroupID "$ID"
  dscl . -create "/Groups/$U" Password '*'
  dscl . -create "/Users/$U"
  dscl . -create "/Users/$U" UniqueID "$ID"
  dscl . -create "/Users/$U" PrimaryGroupID "$ID"
  dscl . -create "/Users/$U" UserShell /usr/bin/false
  dscl . -create "/Users/$U" NFSHomeDirectory /var/empty
  dscl . -create "/Users/$U" RealName "Mio billing key vault"
  dscl . -create "/Users/$U" Password '*'
  dscl . -create "/Users/$U" IsHidden 1
  echo "1. created hidden user $U (id $ID)"
else
  echo "1. user $U already exists"
fi

# 2. code and node, root-owned
install -d -o root -g wheel -m 755 "$DIR"
cp -L "$NODE_SRC" "$DIR/node.new" && chown root:wheel "$DIR/node.new" && chmod 755 "$DIR/node.new" && mv -f "$DIR/node.new" "$DIR/node"
install -o root -g wheel -m 644 "$SRC/vault.js" "$DIR/vault.js"
echo "2. code and node installed in $DIR (owned by root)"

# 3. the keys. Keys found in the DA's .env are MERGED into the vault (one named in .env replaces the vault's,
#    the others stay: a rotation by relay-stripe-rk.sh), then removed from the DA's .env at once, so no key
#    stays where the DA's user can read it. CHARGEBEE_SITE isn't a secret and stays in .env too.
TMP="$(mktemp)"; chmod 600 "$TMP"
grep -E "$NAMES" "$DA_ENV" > "$TMP" 2>/dev/null || true
SECRETS=$(grep -vE '^CHARGEBEE_SITE=' "$TMP" | cut -d= -f1 | sort -u | paste -sd'|' - || true)
if [ -n "$SECRETS" ]; then
  ALL=$(cut -d= -f1 "$TMP" | sort -u | paste -sd'|' -)
  MERGED="$(mktemp)"; chmod 600 "$MERGED"
  { if [ -f "$DIR/keys.env" ]; then grep -vE "^($ALL)=" "$DIR/keys.env" || true; fi; cat "$TMP"; } > "$MERGED"
  install -o "$U" -g "$U" -m 400 "$MERGED" "$DIR/keys.env"; rm -f "$MERGED"
  STRIPPED="$(mktemp)"
  sed -E "s/^($SECRETS)=.*/# \1 moved to the billing key vault (\/usr\/local\/miovault), $(date +%F)/" "$DA_ENV" > "$STRIPPED"
  cat "$STRIPPED" > "$DA_ENV"; rm -f "$STRIPPED"   # rewrite in place: the DA's file keeps its owner and mode
  echo "3. merged $(echo "$SECRETS" | tr '|' '\n' | wc -l | tr -d ' ') key(s) into $DIR/keys.env (readable only by $U) and removed them from the DA's .env"
elif [ -f "$DIR/keys.env" ]; then
  echo "3. no keys in the DA's .env; the vault keeps the keys it already has"
else
  rm -f "$TMP"; echo "3. no billing keys found in $DA_ENV and none in the vault: nothing to serve"; exit 1
fi
rm -f "$TMP"

# 4. logs + the LaunchDaemon
install -d -o "$U" -g "$U" -m 755 "$LOGD"
cat > "$PL" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>com.mioda.vault</string>
    <key>ProgramArguments</key>
    <array><string>$DIR/node</string><string>$DIR/vault.js</string></array>
    <key>UserName</key><string>$U</string>
    <key>GroupName</key><string>$U</string>
    <key>WorkingDirectory</key><string>$DIR</string>
    <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin</string></dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>$LOGD/vault.log</string>
    <key>StandardErrorPath</key><string>$LOGD/vault.log</string>
</dict>
</plist>
EOF
chown root:wheel "$PL"; chmod 644 "$PL"
launchctl bootout system/com.mioda.vault 2>/dev/null || true
sleep 1
launchctl bootstrap system "$PL"
echo "4. LaunchDaemon com.mioda.vault started as $U"

# 5. checks
OK=""
for i in $(seq 1 20); do if H=$(/usr/bin/curl -s --max-time 2 http://127.0.0.1:8897/health); then OK=1; break; fi; sleep 1; done
[ -n "$OK" ] && echo "5. vault answers: $H" || { echo "5. the vault did not answer; see $LOGD/vault.log"; exit 1; }
if sudo -u "$DA_USER" test -r "$DIR/keys.env"; then echo "   WARNING: $DA_USER can read the keys file"; exit 1; else echo "   OK: $DA_USER cannot read the keys"; fi
if sudo -u "$DA_USER" test -w "$DIR/vault.js" || sudo -u "$DA_USER" test -w "$DIR/node"; then echo "   WARNING: $DA_USER can change the vault's code"; exit 1; else echo "   OK: $DA_USER cannot change the vault's code"; fi
REFUSED=$(/usr/bin/curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:8897/stripe/mio/v1/refunds)
[ "$REFUSED" = "405" ] && echo "   OK: a refund through the vault is refused (405)" || { echo "   WARNING: refund probe returned $REFUSED"; exit 1; }
echo "Done. Next: tell Claude, which switches the DA to the vault and removes the keys from .env and its backups."
