# Restoring the Air's agents on another Mac

Everything the Air runs is in four private GitHub repos (`bb-mio/mio-da-server`,
`sales-advisor`, `nova-tools`, `mio-unsubscribe`). The rest is in the nightly backup
on Brandon's Mac, `~/Backups/mio-air/YYYY-MM-DD/air.tgz` (made by
`scripts/air-backup.sh`): a scrubbed `state.db`, `data/`, the unsubscribe queue, git
bundles, the Air's uncommitted files, the `com.mioda.*` launchd jobs and
`~/.ssh/config`.

**Tokens and logins are never restored from a backup.** The backup has none, only
their names. You add every one by hand on the new Mac (steps 3 and 4).

**Never run a restored copy while the Air still runs.** Both would poll HubSpot and
Slack and post everything twice. If the Air still boots, stop its jobs first and keep
them from coming back at login.

**Run this on the OLD Air, and only when you're retiring it** (it stops every
`com.mioda.*` job there and parks their plists in `~/LaunchAgents.off`):

    ssh mio-air-ts 'for p in ~/Library/LaunchAgents/com.mioda.*.plist; do launchctl bootout gui/$(id -u) "$p"; done; mkdir -p ~/LaunchAgents.off && mv ~/Library/LaunchAgents/com.mioda.*.plist ~/LaunchAgents.off/'

To undo it (the Air takes over again; stop the new Mac's jobs first):

    ssh mio-air-ts 'mv ~/LaunchAgents.off/com.mioda.*.plist ~/Library/LaunchAgents/ && for p in ~/Library/LaunchAgents/com.mioda.*.plist; do launchctl bootstrap gui/$(id -u) "$p"; done'

The backup holds customer data (ticket text in `state.db`, emails in the unsubscribe
queue). Copy it to the new Mac (AirDrop or `scp`), keep it mode 600, and delete the
copy when you're done.

## 1. Prerequisites on the new Mac

- **A user named `brandon`.** The launchd jobs hardcode `/Users/brandon/...`.
- **Xcode Command Line Tools:** `xcode-select --install` (git, python3).
- **Node 20 in `~/.local/node`.** Download `node-v20.*-darwin-arm64.tar.gz` (or
  `-x64` on Intel) from https://nodejs.org/dist/latest-v20.x/, then
  `mkdir -p ~/.local/node && tar -xzf node-v20.*-darwin-*.tar.gz --strip-components 1 -C ~/.local/node`.
  Put `export PATH="$HOME/.local/node/bin:$HOME/.local/bin:$PATH"` in `~/.zshrc`.
  Use Node 20: it's what the Air runs, so every deploy's `npm test` and the native
  modules (`better-sqlite3`) have only been checked on it.
  The dashboard job runs `/usr/local/bin/node`:
  `sudo mkdir -p /usr/local/bin && sudo ln -sf ~/.local/node/bin/node /usr/local/bin/node`.
- **gh:** install it (https://cli.github.com), `gh auth login` as bb-mio, then
  `gh auth setup-git` so `git clone https://github.com/bb-mio/...` works.
- **Tailscale,** logged in to the membership.io tailnet.
- **gitleaks in `~/.local/bin`** (8.19 or later; the backup and the GitHub push job
  both use it). Get the darwin build for this Mac's chip from
  https://github.com/gitleaks/gitleaks/releases, check it against the release's
  `checksums.txt`, and untar `gitleaks` into `~/.local/bin`.
- **The claude and gemini CLIs** in `~/.local/node`:
  `npm i -g @anthropic-ai/claude-code @google/gemini-cli` (with `~/.local/node/bin`
  first on PATH).
- **Ollama in `~/.local/ollama`** (the `com.mioda.ollama` job runs
  `~/.local/ollama/ollama serve` on 127.0.0.1:11434). Put the macOS `ollama` binary
  from https://github.com/ollama/ollama/releases there, then:
  `~/.local/ollama/ollama serve & sleep 3; ~/.local/ollama/ollama pull qwen2.5:3b; kill %1`.
- **Google Chrome** in `/Applications` (`nova_login.mjs` drives it).
- **Remote Login on** (System Settings, General, Sharing) with Brandon's Mac key in
  `~/.ssh/authorized_keys`, so the nightly backup can reach it (step 7).

## 2. Run the restore

Get the script without cloning mio-da-server first (the restore skips a repo that's
already cloned, and then doesn't put its uncommitted files back):

    gh api repos/bb-mio/mio-da-server/contents/scripts/restore.sh -H 'Accept: application/vnd.github.raw' > ~/restore.sh
    bash ~/restore.sh ~/air-backup        # a folder of YYYY-MM-DD/ backups, or the air.tgz itself

It:

1. clones the four repos from GitHub (from the backup's bundles if GitHub fails, and
   says so). Each `main` is put where the Air ran: sales-advisor's at `live`, the
   commit in service; the others at the commit the Air had checked out, when GitHub's
   `main` contains it (`git pull` catches up later). The Air's own branches stay in
   each clone as `air-backup/*`;
2. puts back `mio-da-server/data`, the scrubbed `state.db` and `mio-unsubscribe/queue`;
3. puts the Air's uncommitted files over the fresh clones and lists each one;
4. creates a blank `.env` (mode 600, one `NAME=` line per key) in each repo that had
   one. It never overwrites an existing `.env`;
5. runs `npm ci` where there's a `package-lock.json`;
6. prints the checklist: every key name, the logins the Air had, what the state.db
   scrub removed, and logins inside launchd jobs.

It doesn't start anything. Running it again is safe: anything already there is left
as is.

## 3. Fill in every token by hand

Fill every value in the three `.env` files. A line the code doesn't need: delete it
(an empty `NAME=` blocks `--start`). Where each comes from:

| Keys | Where |
|---|---|
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` (DA and TME) | https://api.slack.com/apps, the Mio DA app (DA) or the TME Support Assistant app (sales-advisor): OAuth & Permissions, Bot User OAuth Token (`xoxb-`); Basic Information, App-Level Tokens (`xapp-`, `connections:write`) |
| `SLACK_COMMUNITY_BOT_TOKEN`, `SLACK_COMMUNITY_APP_TOKEN` | the same pages of the community alerts app |
| `SLACK_SUCCESS_BOT_TOKEN`, `SLACK_SUCCESS_APP_TOKEN` | the same pages of the Success Bot app |
| `SLACK_USER_TOKEN` | OAuth & Permissions, User OAuth Token (`xoxp-`) of the app that holds the user scopes |
| `HUBSPOT_TOKEN` (DA), `HUBSPOT_API_KEY` (TME) | HubSpot, Settings, Integrations, Private Apps: each app's access token |
| `JIRA_EMAIL`, `JIRA_TOKEN`, `JIRA_CLOUD_ID` | https://id.atlassian.com/manage-profile/security/api-tokens (a scoped token) |
| `SENTRY_AUTH_TOKEN`, `SENTRY_ORG` | Sentry, Settings, Auth Tokens |
| `ZAPIER_MCP_URL` | https://mcp.zapier.com: the MCP server's URL (the URL is the secret) |
| `GITHUB_TOKEN` | https://github.com/settings/tokens as bb-mio (a fine-grained read-only token for `Searchie-Inc/searchie` is the open to-do) |
| `CLAUDE_CODE_OAUTH_TOKEN` (DA and TME) | `claude setup-token`, approved as brandon.b@ only. The same token goes in both `.env` files. Never log another account in on the same client: that once revoked brandonb's login |
| `GEMINI_API_KEY` | https://aistudio.google.com, API keys |
| `CODEX_OPENAI_API_KEY` | https://platform.openai.com, API keys |
| `JEV_API_KEY` | the jevtypesafeai.com account |
| `CHARGEBEE_API_KEY`, `CHARGEBEE_SITE` | Chargebee, Settings, Configure Chargebee, API Keys |
| `MIO_TOKEN`, `MIO_BEARER_TOKEN`, `MIO_BEARER_TOKEN_FKW`, `MIO_COMMUNITY_TOKEN`, `SEC_TOKEN`, mio-unsubscribe's `MIO_TOKEN` | new membership.io API tokens for the same service accounts (prod, the fkw dev site, the Membership.io team for the community token) |
| `COMMUNITY_EMAIL`/`_PASSWORD`, `NOVA_EMAIL`/`NOVA_PASS`/`NOVA_TOTP_SECRET`, `FKW_EMAIL`/`FKW_PASSWORD` | the service accounts' logins (`NOVA_TOTP_SECRET` is the Nova account's 2FA seed: re-enroll 2FA if it's lost) |
| everything else (channel IDs, models, thresholds, flags, `PORT`) | settings, not secrets. Set each one, or delete the line to get the code's default (`grep -rn NAME src`). sales-advisor's `.env.example` documents its keys. mio-unsubscribe's `PORT` is 8787 (the Funnel points there) |

**The dashboard's password** (`DASH_PASS`) lives in its launchd plist, not a `.env`.
`--start` installs that job with it blank and holds the job until you set a new one
(it prints the two commands).

## 4. Recreate the logins

The checklist lists what the Air had (`env-keys/LOGINS.txt` in the backup).

- **Claude.** The setup-token from step 3, plus the file login that `authWatch` and
  the re-auth button use: `CLAUDE_CONFIG_DIR=~/.claude-brandonb claude`, then `/login`
  as brandon.b@. A backup Claude account (`CLAUDE_BACKUP_CONFIG_DIR`) gets logged in
  on a machine with a browser and its config dir copied over; check brandonb still
  works afterwards.
- **`~/.mioda-home`:** `mkdir -m 700 ~/.mioda-home`. The DA and TME run claude with
  this HOME so it skips the login keychain; claude writes its own files there.
  Then link the tool folders into it, or every `~/nova-tools/...` and `~/mio-da-server/...` in
  the DA's instructions points nowhere under that HOME (2026-10-19):
  `ln -s ~/nova-tools ~/.mioda-home/nova-tools && ln -s ~/mio-da-server ~/.mioda-home/mio-da-server`
- **Codex** (only with `CODEX_REVIEW_BACKEND=cli`): install the codex CLI, then
  `CODEX_HOME=~/.mioda-codex-chatgpt codex login --device-auth` (`src/codexReviewer.js`
  needs its `auth.json`).
- **Creator Lab key:** `~/.mioda-creatorlab/credentials.json` (dir 700, file 600),
  JSON with `apiKey` and `teamId` (`base` defaults to `https://api.member.dev/api/v1`),
  read by `src/creatorlab.js`. It's a full-owner member.dev team key that Marcus issued;
  the DA only ever uses it READ-ONLY (a read allowlist in `creatorlab.js`, plus the
  egress guard blocking writes to api.member.dev). Put the same key back by hand.
- **Loki:** `~/.config/loki.env`, mode 600, with `LOKI_URL`, `LOKI_TENANT` (if used)
  and `LOKI_TOKEN`.
- **Nova session:** with `NOVA_SCRAPER_EMAIL` and `NOVA_SCRAPER_PASSWORD` in the
  environment, `cd ~/nova-tools && node nova_login.mjs`. It opens Chrome; type the
  2FA code. Run it at the Mac, not over SSH.
- **`mio-da-server/secrets/gtm-sa.json`:** a new key for the Google service account
  `src/gtm.js` uses, saved there, mode 600.
- **`mio-da-server/data/zapier-session.json`:** the Zapier login cookies
  `src/zapBrowser.js` reads. No script makes it: recreate it when a Zap build needs it.
- **Egress certs** (`mio-da-server/egress-proxy/certs/`, machine-specific, never
  backed up). `com.mioda.egress` doesn't start without them:

      cd ~/mio-da-server/egress-proxy && mkdir -m 700 certs && cd certs && umask 077
      openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 3650 \
        -subj "/CN=Mio DA egress guard CA" \
        -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
      for pair in leaf:app.membership.io memberdev:api.member.dev; do
        n=${pair%%:*}; host=${pair#*:}
        printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:%s\n' "$host" > "$n.cnf"
        openssl req -newkey rsa:2048 -nodes -keyout "$n.key" -out "$n.csr" -subj "/CN=$host"
        openssl x509 -req -in "$n.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -out "$n.crt" -days 825 -extfile "$n.cnf"
      done
      cat /etc/ssl/cert.pem ca.crt > ca-bundle-combined.crt
      openssl verify -CAfile ca.crt leaf.crt memberdev.crt     # both: OK

- **`~/.ssh/config`:** the restore doesn't touch yours. It prints how to read the
  Air's copy; take what you need. The `gh-<repo>` aliases come in step 5.

## 5. Deploy keys

The Air's keys aren't in the backup. Make one per repo on the new Mac (the plan's
Task 7, steps 2-4, run locally):

    for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do
      test -f ~/.ssh/gh_$r || ssh-keygen -q -t ed25519 -N '' -C "$(scutil --get LocalHostName) deploy $r" -f ~/.ssh/gh_$r
      gh repo deploy-key add ~/.ssh/gh_$r.pub --repo bb-mio/$r --allow-write --title "$(scutil --get LocalHostName)"
      grep -q "^Host gh-$r\$" ~/.ssh/config 2>/dev/null || printf '\nHost gh-%s\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/gh_%s\n  IdentitiesOnly yes\n' "$r" "$r" >> ~/.ssh/config
    done
    chmod 600 ~/.ssh/config
    ssh-keyscan -t ed25519 github.com 2>/dev/null > /tmp/gh.key; ssh-keygen -lf /tmp/gh.key
    # must print SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU (ED25519); stop if not
    grep -q "^github.com " ~/.ssh/known_hosts 2>/dev/null || cat /tmp/gh.key >> ~/.ssh/known_hosts; rm /tmp/gh.key
    for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do
      ssh -T git@gh-$r 2>&1 | head -1          # Hi bb-mio/<repo>! ...
      git -C ~/$r remote set-url origin git@gh-$r:bb-mio/$r.git
    done

Then delete the old Air's deploy key from each repo:
`gh repo deploy-key list --repo bb-mio/<repo>`, then
`gh repo deploy-key delete <id> --repo bb-mio/<repo>` for the one titled `mio-air`.

## 6. The unsubscribe Funnel

Unsubscribe links in emails already sent point at
`membershipio-community-unsubscribe.tail37d687.ts.net`. In the Tailscale admin console,
remove the old Air, rename the new machine to exactly
`membershipio-community-unsubscribe`, then on the new Mac:
`tailscale funnel --bg 8787`. Check with `tailscale funnel status`.

## 7. Point the nightly backup at the new Mac

On Brandon's Mac, edit the `mio-air` (LAN) and `mio-air-ts` (Tailscale) entries in
`~/.ssh/config` so their `HostName` is the new machine. The backup job
(`com.brandon.air-backup`, running `~/Library/Scripts/air-backup.sh`) connects to
those two names. Check: `ssh -o BatchMode=yes mio-air true && ssh -o BatchMode=yes mio-air-ts true`.

## 8. Start the jobs (the Air must be off)

    bash ~/restore.sh ~/air-backup --start --dry-run     # checks only
    bash ~/restore.sh ~/air-backup --start

`--start` refuses (and installs nothing) while a `.env` has an empty value, while a
path a job runs is missing (Node, Ollama, the repos), or when the home isn't
`/Users/brandon`. Otherwise it asks you to type `the air is off`, copies the backup's
`com.mioda.*` plists into `~/Library/LaunchAgents` (keeping any already there),
starts each with `launchctl bootstrap`, and prints what started. A job with a login in
its plist (the dashboard's `DASH_PASS`) is installed blank, disabled and held, with
the commands to finish it.

It installs the jobs the backup carries. Compare with the `launchd/` folders in
mio-da-server, sales-advisor and mio-unsubscribe, and install any job the backup
predates the same way (copy to `~/Library/LaunchAgents`, then
`launchctl bootstrap gui/$(id -u) <plist>`).

## 9. After the start

- Check `#mio-agent-logs`: both status messages (Mio DA, TME Support Assistant) turn
  green within a few minutes.
- `data/srch_repo` re-clones itself on first use
  (`mio-va/jira-audit/scripts/verify_github.sh`). `data/watch` (cached screencasts) and
  `server.log` start empty.
- Delete the backup copy from the new Mac and `~/restore.sh`.
