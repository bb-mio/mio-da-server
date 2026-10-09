# Air on GitHub (backups, deploys, #mio-agent-logs) Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Put the Air's four code folders on private bb-mio GitHub repos with automatic push, deploy them by command, `live` branch or Slack button, copy secrets and state to the Mac nightly, and show every agent's status in `#mio-agent-logs` with Restart, Deploy latest and Stop/Start buttons.

**Architecture:** Each Air folder becomes a repo in place (nothing moves). A launchd job (`com.mioda.git-backup`, every 2 min) pushes new commits after a gitleaks scan and triggers `live`-branch deploys. A deploy script fast-forwards, tests, rolls back on failure and restarts only that repo's jobs. A new Slack app, Mio Agent Ops (`com.mioda.ops`), owns one edited status message per agent, posts an event spool as thread replies, and handles the buttons. The Mac pulls an encrypted-at-rest copy of secrets, `state.db` and git bundles every day.

**Tech Stack:** Node 20 on the Air (`~/.local/node/bin`), CommonJS, `node:test` (DA) and plain `assert` scripts (sales-advisor), `@slack/bolt` 4.7 (already a DA dependency), `/usr/bin/git` 2.39, gitleaks, git-filter-repo, launchd, bash, `gh` on the Mac (logged in as bb-mio).

**Design:** `docs/plans/2026-10-06-air-github-backup-design.md` (commit 7127c40). Read it first.

---

## Scope for the 2026-10-06 run (Brandon's call: Success Assistant and Rashid come later)

- **Success Assistant: out.** Skip Task 21 entirely (it edits `src/index.js`, which holds uncommitted live code, see below). The code below already reflects this: `ORDER` has no `success`, the DA agent has no heartbeat yet, and deploy doesn't post to a Success thread. Skip Task 28 step 3 item 3.
- **Rashid: out.** Skip Task 8 step 5 (collaborator invite), Task 28 step 3 item 4, Task 33 steps 2 and 4. `OPS_TME_IDS` defaults to empty, so TME buttons and failure pings are Brandon-only (set `OPS_TME_IDS=U252RG108` in the DA `.env` later). In Task 33, only replace the `git push air main` / rsync deploy notes; leave the maintainer section and `ops/air-add-maintainer.sh` alone. Task 34 proofs 1-2 are done by Brandon.
- **Uncommitted live code in `~/mio-da-server`:** 8 files (`src/successPreview*.js`, `src/index.js`, `src/hubspotClient*.js`, `src/successRunner.js`, `success/CLAUDE.md`, `mio-va/membership-io-hub-editor-api.md`) last changed Sep 16 and Oct 5. The DA process started after them, so they are already running in production and a DA restart is safe. **Never commit, stash or edit them.** Consequences:
  - Task 0 step 1: don't wait for them.
  - Task 8 step 2 keeps them through the history swap (code below checks nothing is *staged* instead of requiring a clean tree).
  - `~/bin/deploy mio-da-server` refuses while they exist. Wherever the plan says `~/bin/deploy mio-da-server`, instead run `ssh mio-air 'git -C ~/mio-da-server pull -q --ff-only'` and restart only what changed: `launchctl kickstart -k gui/502/com.mioda.ops` for `src/ops/` changes, `com.mioda.server` only for server code. Pulls work because this plan's changes never touch those 8 files.
  - The backup job will post a daily "uncommitted files" notice in the Mio DA thread. That's correct, leave it.

---

## Conventions for whoever executes this

- **Where things run.** "Air" means `ssh mio-air` (LAN) or `ssh mio-air-ts` (Tailscale). "Mac" means Brandon's laptop. Air shell is zsh: quote globs.
- **Node on the Air:** prefix commands with `export PATH=$HOME/.local/node/bin:$HOME/.local/bin:$PATH;`.
- **Phases 1-2 edit the Air directly** (there is no GitHub yet). **From Task 9 on, write code in the Mac clones** (`~/Documents/Projects/air/mio-da-server`, `~/Documents/Projects/sales-advisor`), run the new unit tests on the Mac (`node --test src/ops/*.test.js`), push to GitHub, then bring the Air up to date: `ssh mio-air 'git -C ~/mio-da-server pull --ff-only'` until Task 17 installs `~/bin/deploy`, then `ssh mio-air '~/bin/deploy mio-da-server'`. Always `git pull` on the Mac before starting a task: other sessions keep committing on the Air and the backup job pushes their work.
- **Never commit another session's files.** If `git status` on the Air shows files you didn't touch, commit only your paths (`git commit -- <paths>`).
- **Every commit message ends with** a blank line and `Co-Authored-By: claude-flow <ruv@ruv.net>`. Shown once here; add it to every commit below.
- **Never print a secret.** Commands below compare or extract token values without echoing them. Keep it that way.
- **IDs:** Brandon `U07EHN238HZ`, Rashid `U252RG108`, `#mio-agent-logs` `C0C71HWMYP7`, workspace True North Results `T0J5WJFQT`, Air uid 502.

---

## Phase 0: Preconditions

### Task 0: Baseline and freeze check

**Step 1: Note the uncommitted files (don't touch them)**

Run: `ssh mio-air 'cd ~/mio-da-server && git status --short && git diff --cached --quiet && echo "nothing staged"'`
Expected (2026-10-06): exactly the 8 files listed in "Scope for the 2026-10-06 run", and `nothing staged`. If the list differs or something is staged, STOP and ask Brandon: someone is working in that folder right now.

**Step 2: Record baseline test results**

Run:
```bash
ssh mio-air 'export PATH=$HOME/.local/node/bin:$PATH; cd ~/mio-da-server && npm test 2>&1 | tail -8; cd ~/sales-advisor && npm test 2>&1 | tail -3'
```
Expected: both green. The deploy script refuses to deploy when tests fail, so a red baseline blocks every deploy. If the DA suite is red, list the failing tests and ask Brandon whether to fix them first or set `test: null` for `mio-da-server` in `src/ops/repos.js` (Task 23) until they're fixed.

**Step 3: Create the runtime folders on the Air**

Run: `ssh mio-air 'mkdir -p ~/.mioda-ops/events ~/bin ~/.local/bin && chmod 700 ~/.mioda-ops && ls -ld ~/.mioda-ops'`
Expected: `drwx------ ... /Users/brandon/.mioda-ops`

**Step 4: Tell Brandon the freeze window**

Post nothing to Slack. Tell Brandon in the session: "From now until Task 8 is done, nobody commits on the Air in `~/mio-da-server`." Phase 1 takes about 30 minutes.

---

## Phase 1: Secrets out of git

### Task 1: Install gitleaks and git-filter-repo on the Air

**Step 1: gitleaks (Intel binary, checksum-verified, no admin)**

Run:
```bash
ssh mio-air 'set -e; cd /tmp
V=$(curl -fsSL https://api.github.com/repos/gitleaks/gitleaks/releases/latest | /usr/bin/python3 -c "import sys,json;print(json.load(sys.stdin)[\"tag_name\"].lstrip(\"v\"))")
curl -fsSLO "https://github.com/gitleaks/gitleaks/releases/download/v${V}/gitleaks_${V}_darwin_x64.tar.gz"
curl -fsSLO "https://github.com/gitleaks/gitleaks/releases/download/v${V}/gitleaks_${V}_checksums.txt"
grep "gitleaks_${V}_darwin_x64.tar.gz" "gitleaks_${V}_checksums.txt" | shasum -a 256 -c -
tar -xzf "gitleaks_${V}_darwin_x64.tar.gz" -C ~/.local/bin gitleaks
rm -f gitleaks_${V}_*; ~/.local/bin/gitleaks version'
```
Expected: `gitleaks_X_darwin_x64.tar.gz: OK` then a version **8.19.0 or later** (`gitleaks git` / `gitleaks dir` subcommands). If older, stop: the code below uses `gitleaks git`.

**Step 2: git-filter-repo (single Python script, pinned tag)**

Run:
```bash
ssh mio-air 'curl -fsSL -o ~/.local/bin/git-filter-repo https://raw.githubusercontent.com/newren/git-filter-repo/v2.45.0/git-filter-repo && chmod +x ~/.local/bin/git-filter-repo && PATH=$HOME/.local/bin:$PATH git filter-repo --version'
```
Expected: a version hash, no error. (Needs git 2.36+; the Air has 2.39.5 and Python 3.9.6.)

No commit (tools only).

### Task 2: Scan every folder's full history

**Step 1: Scan, redacted, all four**

Run:
```bash
ssh mio-air 'export PATH=$HOME/.local/bin:$PATH
for r in mio-da-server sales-advisor; do echo "== $r"; (cd ~/$r && gitleaks git --redact --no-banner -v . 2>&1 | grep -E "^(Finding|Secret|RuleID|File|Line|Commit|Fingerprint):" ); done
for r in nova-tools mio-unsubscribe; do echo "== $r"; (cd ~/$r && gitleaks dir --redact --no-banner -v . 2>&1 | grep -E "^(Finding|RuleID|File|Line|Fingerprint):" | grep -v node_modules); done'
```

**Step 2: Classify each finding**

Write the classification into the session (not a file):

| Expected finding | Class | Action |
|---|---|---|
| `mio-va/CLAUDE.md`, `mio-va/agent.md` (`MIO_TOKEN`/`SEC_TOKEN` defaults), `mio-va/__faq_build.py`, `mio-va/build_drip_demo.py`, `mio-va/build_sections.py` | real | Task 3 + Task 5 |
| `src/secrets.test.js`, `src/codexReviewer.test.js` | fake fixture | Task 4 allowlist |
| sales-advisor `tests/advisor-claude-cli.test.js`, `docs/plans/2026-09-25-sales-advisor-air-hosting.md` (both 18-char `xoxb-…`, not equal to any live token, checked 2026-10-06) | fake fixture | Task 4 allowlist |
| nova-tools `.env*`, `.session/`, `*.log` | ignored by Task 6's `.gitignore` | none |
| anything else | decide | Real → treat like the mio-va tokens. Fake → allowlist by path. If unsure, ask Brandon. |

To tell real from fake without printing, compare against live values. (Pattern used for every Python snippet in this plan: the quoted heredoc is read on the Mac and piped to `python3 -` on the Air, so no shell on either side rewrites it.)
```bash
ssh mio-air /usr/bin/python3 - <<'PY'
import base64, datetime, json, os, re
home = os.path.expanduser("~/mio-da-server")
env = {}
for line in open(os.path.join(home, ".env")).read().splitlines():
    if "=" in line and not line.startswith("#"):
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip("\"'")
txt = open(os.path.join(home, "mio-va/CLAUDE.md")).read()
for name in ("MIO_TOKEN", "SEC_TOKEN"):
    m = re.search(name + r'="\$\{' + name + r':-([^}]+)\}"', txt)
    if not m:
        print(name, "default not found"); continue
    v = m.group(1)
    same = [k for k, x in env.items() if x == v]
    try:
        payload = json.loads(base64.urlsafe_b64decode(v.split(".")[1] + "=="))
        exp = datetime.datetime.utcfromtimestamp(payload["exp"]).date() if payload.get("exp") else "none"
    except Exception:
        exp = "not a JWT"
    print(name, "len", len(v), "same value as .env:", same or "none", "expires:", exp)
PY
```
Expected: one line per token with its length, whether an existing `.env` variable holds the same value (e.g. `MIO_BEARER_TOKEN`), and its expiry date. Note the result; Task 3 uses it.

No commit.

### Task 3: Move the DA prompt tokens into `.env`

**Files (Air, `~/mio-da-server`):**
- Modify: `mio-va/CLAUDE.md:112`, `mio-va/CLAUDE.md:209`, `mio-va/agent.md:101`, `mio-va/agent.md:137`
- Modify: `mio-va/__faq_build.py:17`, `mio-va/build_drip_demo.py:18`, `mio-va/build_sections.py:6`
- Modify: `.env` (not tracked)

The agent's bash gets the DA's whole environment (`src/mioVaRunner.js:521` spawns claude with `{ ...process.env }`, and `src/env.js` loads `.env` into it), so a variable in `.env` reaches `${MIO_TOKEN}` in the prompt.

**Step 1: Back up `.env` and append the two values (extracted, never printed)**

Run:
```bash
ssh mio-air 'cd ~/mio-da-server && cp .env .env.bak-prompttok-$(date +%Y%m%dT%H%M%S)'
ssh mio-air /usr/bin/python3 - <<'PY'
import os, re
os.chdir(os.path.expanduser("~/mio-da-server"))
txt = open("mio-va/CLAUDE.md").read()
env = open(".env").read()
add = []
for name in ("MIO_TOKEN", "SEC_TOKEN"):
    if re.search(r"^" + name + "=", env, re.M):
        print(name, "already in .env, left alone"); continue
    m = re.search(name + r'="\$\{' + name + r':-([^}]+)\}"', txt)
    if m:
        add.append(name + "=" + m.group(1)); print(name, "added")
with open(".env", "a") as f:
    if add and env and not env.endswith("\n"):
        f.write("\n")
    f.write("".join(l + "\n" for l in add))
os.chmod(".env", 0o600)
PY
ssh mio-air 'grep -c -E "^(MIO_TOKEN|SEC_TOKEN)=" ~/mio-da-server/.env'
```
Expected: `MIO_TOKEN added`, `SEC_TOKEN added`, then `2`.

**Step 2: Replace the defaults in the prompt files with a hard requirement**

Run:
```bash
ssh mio-air /usr/bin/python3 - <<'PY'
import os, re
os.chdir(os.path.expanduser("~/mio-da-server"))
for f in ("mio-va/CLAUDE.md", "mio-va/agent.md"):
    s = open(f).read()
    for name in ("MIO_TOKEN", "SEC_TOKEN"):
        s = re.sub(name + r'="\$\{' + name + r':-[^}]+\}"',
                   name + '="${' + name + ':?' + name + ' is not set; it lives in ~/mio-da-server/.env}"', s)
    open(f, "w").write(s)
PY
ssh mio-air 'cd ~/mio-da-server && grep -n -E "(MIO|SEC)_TOKEN=\"" mio-va/CLAUDE.md mio-va/agent.md'
```
Expected: four lines, each `…="${MIO_TOKEN:?MIO_TOKEN is not set; it lives in ~/mio-da-server/.env}"` (or SEC_TOKEN). No token text.

**Step 3: Make the three Python scripts read the environment**

Each literal becomes `os.environ['MIO_TOKEN']` or `os.environ['SEC_TOKEN']`, matching the value. A file whose edit doesn't compile is restored and flagged:
```bash
ssh mio-air /usr/bin/python3 - <<'PY'
import os, py_compile, re
os.chdir(os.path.expanduser("~/mio-da-server"))
env = {}
for line in open(".env").read().splitlines():
    if line.startswith(("MIO_TOKEN=", "SEC_TOKEN=")):
        k, v = line.split("=", 1); env[k] = v
JWT = r"eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9._-]*"
var = lambda tok: next((k for k, v in env.items() if v == tok), "MIO_TOKEN")
for f in ("mio-va/__faq_build.py", "mio-va/build_drip_demo.py", "mio-va/build_sections.py"):
    orig = open(f).read()
    # os.environ.get('MIO_TOKEN', '<jwt>')  ->  os.environ['MIO_TOKEN']
    s = re.sub(r"os\.environ\.get\(\s*(['\"])(\w+)\1\s*,\s*(['\"])" + JWT + r"\3\s*\)", lambda m: "os.environ['" + m.group(2) + "']", orig)
    # '<jwt>' or "<jwt>"  ->  os.environ['MIO_TOKEN' | 'SEC_TOKEN']
    s = re.sub(r"(['\"])(" + JWT + r")\1", lambda m: "os.environ['" + var(m.group(2)) + "']", s)
    if re.search(JWT, s):
        print(f, "NEEDS HAND EDIT (token inside a longer string)"); continue
    if not re.search(r"^import os\b|^import .*\bos\b", s, re.M):
        s = "import os\n" + s
    open(f, "w").write(s)
    try:
        py_compile.compile(f, doraise=True); print(f, "done")
    except py_compile.PyCompileError:
        open(f, "w").write(orig); print(f, "NEEDS HAND EDIT (edit didn't compile, restored)")
PY
ssh mio-air 'cd ~/mio-da-server && git diff --stat'
```
Expected: each file `done`, and `git diff --stat` shows the 5 mio-va files. For a `NEEDS HAND EDIT` file (e.g. `"Bearer " "eyJ…"` split across lines), edit it so the header reads `"Bearer " + os.environ["MIO_TOKEN"]`, then `python3 -m py_compile` it.

**Step 4: Verify nothing token-shaped is left in the tree**

Run: `ssh mio-air 'cd ~/mio-da-server && ~/.local/bin/gitleaks dir --redact --no-banner mio-va; echo exit=$?'`
Expected: `exit=0`.

**Step 5: Restart the DA so the new variables load, and prove the agent sees them**

Run:
```bash
ssh mio-air 'launchctl kickstart -k gui/502/com.mioda.server; sleep 15; cd ~/mio-da-server && ~/.local/node/bin/node -e "require(\"./src/env\"); console.log(\"MIO_TOKEN set:\", !!process.env.MIO_TOKEN, \"SEC_TOKEN set:\", !!process.env.SEC_TOKEN)"; tail -3 data/server.log'
```
Expected: `MIO_TOKEN set: true SEC_TOKEN set: true`, and the log shows the listeners starting.

Then ask Brandon to run one real DA request in Slack that uses the internal API (e.g. "@DA list the hubs on team 86888"). Expected: the answer has data, not "MIO_TOKEN is not set".

**Step 6: Commit (only these paths)**

```bash
ssh mio-air 'cd ~/mio-da-server && git add mio-va/CLAUDE.md mio-va/agent.md mio-va/__faq_build.py mio-va/build_drip_demo.py mio-va/build_sections.py && git commit -q -m "Prompt tokens come from .env, not defaults baked into mio-va

Co-Authored-By: claude-flow <ruv@ruv.net>" -- mio-va/CLAUDE.md mio-va/agent.md mio-va/__faq_build.py mio-va/build_drip_demo.py mio-va/build_sections.py && git log --oneline -1'
```

Follow-up (not in this plan): a dev-only run (`devOnly` in `mioVaRunner.js`) still receives `MIO_TOKEN`, exactly as it received the old default. Note it in the design's follow-ups if Brandon wants it stripped.

### Task 4: Pre-push housekeeping commits on the Air

**Files:**
- Create: `~/mio-da-server/.gitleaks.toml`
- Create: `~/sales-advisor/.gitleaks.toml`
- Create: `~/mio-da-server/launchd/com.mioda.{server,egress,ollama,authwatch,usage-report,weekly-collect}.plist` (copies)

Path allowlists survive the history rewrite in Task 5; fingerprint files would not (they embed commit hashes).

**Step 1: DA allowlist**

```bash
ssh mio-air 'cat > ~/mio-da-server/.gitleaks.toml' <<'EOF'
# gitleaks: default rules plus the test fixtures that hold FAKE tokens on purpose
# (they test redaction and the canary). Used by src/ops/gitSync.js before every push.
[extend]
useDefault = true

[allowlist]
description = "fake tokens in tests"
paths = [
  '''src/secrets\.test\.js''',
  '''src/codexReviewer\.test\.js''',
]
EOF
```
Add any other fixture paths Task 2 classified as fake.

**Step 2: sales-advisor allowlist**

```bash
ssh mio-air 'cat > ~/sales-advisor/.gitleaks.toml' <<'EOF'
# gitleaks: default rules plus files that hold FAKE tokens on purpose.
[extend]
useDefault = true

[allowlist]
description = "fake tokens in tests and the plan that quotes them"
paths = [
  '''tests/advisor-claude-cli\.test\.js''',
  '''docs/plans/2026-09-25-sales-advisor-air-hosting\.md''',
]
EOF
```

**Step 3: Verify the allowlists**

Run: `ssh mio-air 'cd ~/sales-advisor && ~/.local/bin/gitleaks git --redact --no-banner .; echo exit=$?'`
Expected: `exit=0`. (The DA still fails until Task 5 scrubs its history; that's expected.)
If gitleaks prints a deprecation warning about `[allowlist]`, rename the table to `[[allowlists]]` in both files and rerun.

**Step 4: Copy the DA's live launchd jobs into the repo**

Run:
```bash
ssh mio-air 'cd ~/mio-da-server && for j in server egress ollama authwatch usage-report weekly-collect; do cp ~/Library/LaunchAgents/com.mioda.$j.plist launchd/; done; ls launchd'
```
Expected: the 6 new plists next to the existing deploy-watch, integration-watch and weekly-draft. (The dashboard plist already lives in `dashboard/`.)

**Step 5: Commit both repos**

```bash
ssh mio-air 'cd ~/mio-da-server && git add .gitleaks.toml launchd && git commit -q -m "gitleaks allowlist for test fixtures; launchd copies of the live jobs

Co-Authored-By: claude-flow <ruv@ruv.net>" -- .gitleaks.toml launchd && cd ~/sales-advisor && git add .gitleaks.toml && git commit -q -m "gitleaks allowlist for test fixtures

Co-Authored-By: claude-flow <ruv@ruv.net>" && git log --oneline -1'
```

### Task 5: Scrub the DA's history in a fresh clone

The real tokens sit in every commit since the root commit `66927ca` (2026-08-20). Rewrite a clone, verify, and push that clone in Task 8.

**Step 1: Build the replacement list from an unredacted gitleaks report (owner-only, deleted after)**

```bash
ssh mio-air 'umask 077; cd ~/mio-da-server && ~/.local/bin/gitleaks git --no-banner --report-format json --report-path ~/.mioda-ops/gl-da.json . >/dev/null 2>&1; echo scanned'
ssh mio-air /usr/bin/python3 - <<'PY'
import json, os
p = os.path.expanduser("~/.mioda-ops/gl-da.json")
r = json.load(open(p))
secrets = sorted({f["Secret"] for f in r if f.get("Secret")}, key=len, reverse=True)
fd = os.open(os.path.expanduser("~/.mioda-ops/scrub-da.txt"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, "".join(s + "==>REMOVED-SECRET\n" for s in secrets).encode())
os.close(fd)
os.remove(p)
print("findings", len(r), "distinct secrets", len(secrets))
for f in r:
    print(" ", f["File"], f["RuleID"], f["Commit"][:7])
PY
```
Expected: the mio-va files only (fixtures are allowlisted), e.g. `findings 9 distinct secrets 3`. If anything else appears, stop and classify it (Task 2 table).

**Step 2: Rewrite a fresh clone**

```bash
ssh mio-air 'export PATH=$HOME/.local/bin:$PATH; rm -rf /tmp/scrub-da
git clone -q --no-local ~/mio-da-server /tmp/scrub-da || exit 1
cd /tmp/scrub-da && git filter-repo --replace-text ~/.mioda-ops/scrub-da.txt --force 2>&1 | tail -2
gitleaks git --redact --no-banner .; echo "gitleaks_exit=$?"
echo "commits: $(git log --oneline | wc -l) vs $(git -C ~/mio-da-server log --oneline | wc -l)"
[ "$(git rev-parse "HEAD^{tree}")" = "$(git -C ~/mio-da-server rev-parse "HEAD^{tree}")" ] && echo "same tree" || echo "TREES DIFFER: stop"'
```
Expected: `gitleaks_exit=0`, equal commit counts, and `same tree` (the current files have no tokens since Task 3, so only history changed).

**Step 3: Delete the replacement list**

Run: `ssh mio-air 'rm -f ~/.mioda-ops/scrub-da.txt'`

No commit (the rewritten clone is pushed in Task 8).

---

## Phase 2: Repos, deploy keys, first push

### Task 6: Put nova-tools and mio-unsubscribe under git

**Files:**
- Create: `~/nova-tools/.gitignore`, `~/nova-tools/.gitleaks.toml` (if Task 2 found regex false positives)
- Create: `~/mio-unsubscribe/.gitignore`, `~/mio-unsubscribe/launchd/com.mioda.unsub-{receiver,worker}.plist`

**Step 1: nova-tools ignore rules**

```bash
ssh mio-air 'cat > ~/nova-tools/.gitignore' <<'EOF'
# Runtime state, sessions, logs and scratch: never in git.
node_modules/
.session/
.*-rate.json
*.log
*.bak*
.env
.env.*
ship-safe-report.html
DISPOSABLE-*
EOF
```

**Step 2: If Task 2 flagged `da-shims/curl` or `loki-ro.mjs` (redaction regexes), allowlist them**

```bash
ssh mio-air 'cat > ~/nova-tools/.gitleaks.toml' <<'EOF'
# gitleaks: default rules; these files contain token REGEXES (redaction), not tokens.
[extend]
useDefault = true

[allowlist]
description = "redaction patterns"
paths = ['''da-shims/curl''', '''loki-ro\.mjs''']
EOF
```
Skip this step if gitleaks didn't flag them.

**Step 3: mio-unsubscribe ignore rules and launchd copies**

```bash
ssh mio-air 'cat > ~/mio-unsubscribe/.gitignore <<EOF
# Secrets, the pending-unsubscribe queue and logs: never in git.
.env
.env.*
queue/
*.log
*.bak*
node_modules/
EOF
mkdir -p ~/mio-unsubscribe/launchd && cp ~/Library/LaunchAgents/com.mioda.unsub-receiver.plist ~/Library/LaunchAgents/com.mioda.unsub-worker.plist ~/mio-unsubscribe/launchd/'
```

**Step 4: Init, review what would be committed, scan, commit**

```bash
ssh mio-air 'export PATH=$HOME/.local/bin:$PATH; for r in nova-tools mio-unsubscribe; do echo "== $r"; cd ~/$r && git init -q -b main && git add -A && git status --short | head -60; gitleaks git --pre-commit --staged --redact --no-banner .; echo "scan_exit=$?"; done'
```
Expected: the file lists contain code, docs and `package*.json`, and **no** `.session/`, `.env`, `*.log`, `*.bak*`, `queue/`. `scan_exit=0` for both. If a listed file should not be public to anyone with repo access, add it to `.gitignore`, `git rm --cached` it, and rerun.

Then:
```bash
ssh mio-air 'cd ~/nova-tools && git commit -q -m "nova-tools as deployed on the Air, 2026-10-06

Co-Authored-By: claude-flow <ruv@ruv.net>" && cd ~/mio-unsubscribe && git commit -q -m "mio-unsubscribe as deployed on the Air, 2026-10-06

Co-Authored-By: claude-flow <ruv@ruv.net>" && git -C ~/nova-tools log --oneline && git -C ~/mio-unsubscribe log --oneline'
```

### Task 7: Create the GitHub repos, deploy keys and Air SSH config

**Step 1: Create four private repos (Mac)**

```bash
gh repo create bb-mio/mio-da-server  --private --description "Mio DA: membership.io Digital Assistant server, hosted on the Air"
gh repo create bb-mio/sales-advisor  --private --description "TME Support Assistant: ticket triage and reply drafts for #tme-sales-advisor"
gh repo create bb-mio/nova-tools     --private --description "Guarded read-only Nova/Loki/GitHub wrappers and the DA's write-guard shims"
gh repo create bb-mio/mio-unsubscribe --private --description "Community unsubscribe receiver and worker behind the Tailscale Funnel"
gh repo list bb-mio
```
Expected: four rows, all `private`.

**Step 2: One deploy key per repo, generated on the Air, registered from the Mac**

```bash
for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do
  ssh mio-air "test -f ~/.ssh/gh_$r || ssh-keygen -q -t ed25519 -N '' -C 'mio-air deploy $r' -f ~/.ssh/gh_$r"
  ssh mio-air "cat ~/.ssh/gh_$r.pub" > /tmp/gh_$r.pub
  gh repo deploy-key add /tmp/gh_$r.pub --repo bb-mio/$r --allow-write --title "mio-air"
  rm -f /tmp/gh_$r.pub
done
```
Expected: four `✓ Deploy key added`.

**Step 3: Host aliases on the Air**

```bash
ssh mio-air 'cp ~/.ssh/config ~/.ssh/config.bak-gh-$(date +%Y%m%d) 2>/dev/null; for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do grep -q "^Host gh-$r\$" ~/.ssh/config 2>/dev/null || printf "\nHost gh-%s\n  HostName github.com\n  User git\n  IdentityFile ~/.ssh/gh_%s\n  IdentitiesOnly yes\n" "$r" "$r" >> ~/.ssh/config; done; chmod 600 ~/.ssh/config'
```

**Step 4: Pin GitHub's host key and test each key**

```bash
ssh mio-air 'ssh-keyscan -t ed25519 github.com 2>/dev/null > /tmp/gh.key; ssh-keygen -lf /tmp/gh.key; grep -q "^github.com " ~/.ssh/known_hosts 2>/dev/null || cat /tmp/gh.key >> ~/.ssh/known_hosts; rm /tmp/gh.key; for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do ssh -T git@gh-$r 2>&1 | head -1; done'
```
Expected: the fingerprint `SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU (ED25519)` (check it against https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints; stop if it differs), then four lines `Hi bb-mio/<repo>! You've successfully authenticated…`.

No commit.

### Task 8: First push, adopt the rewritten DA history, Mac clones, Rashid

**Step 1: Push the scrubbed DA clone**

```bash
ssh mio-air 'cd /tmp/scrub-da && git remote add origin git@gh-mio-da-server:bb-mio/mio-da-server.git && git push -q -u origin main && git log --oneline -1'
```

**Step 2: Point the live DA folder at the rewritten history**

```bash
ssh mio-air 'cd ~/mio-da-server
git diff --cached --quiet || { echo "STAGED CHANGES: stop and ask"; exit 1; }
git status --short > /tmp/da-wip-before.txt
git remote add origin git@gh-mio-da-server:bb-mio/mio-da-server.git && git fetch -q origin || exit 1
[ "$(git rev-parse "HEAD^{tree}")" = "$(git rev-parse "origin/main^{tree}")" ] || { echo "TREES DIFFER: stop"; exit 1; }
echo "same tree"
git reset -q --keep origin/main && git branch -q --set-upstream-to=origin/main main || exit 1
git reflog expire --expire=now --all && git gc -q --prune=now
~/.local/bin/gitleaks git --redact --no-banner .; echo "gitleaks_exit=$?"
git log --oneline | wc -l
git status --short | diff -q - /tmp/da-wip-before.txt >/dev/null && echo "uncommitted files kept" || echo "UNCOMMITTED FILES CHANGED: stop"
rm -rf /tmp/scrub-da /tmp/da-wip-before.txt'
```
Expected: `same tree`, `gitleaks_exit=0`, the same commit count as before, `uncommitted files kept` (`reset --keep` leaves working-tree changes alone because the two trees are identical). The running DA is unaffected (same files on disk). The old token-bearing objects are gone from the Air's `.git`, so the nightly git bundle won't carry them either.

**Step 3: Push the other three from the Air**

```bash
ssh mio-air 'set -e; cd ~/sales-advisor && git config --unset receive.denyCurrentBranch || true
git remote add origin git@gh-sales-advisor:bb-mio/sales-advisor.git && git push -q -u origin main
for r in nova-tools mio-unsubscribe; do cd ~/$r && git remote add origin git@gh-$r:bb-mio/$r.git && git push -q -u origin main; done
for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do printf "%s " $r; git -C ~/$r rev-parse --short origin/main; done'
```
Expected: four short SHAs.

**Step 4: Mac clones (new folder, nothing existing is touched)**

The Mac already has unrelated `nova-tools` and `mio-unsubscribe` folders in `~/Documents/Projects` (not git; `nova-tools` is in daily use). Leave them alone.
```bash
mkdir -p ~/Documents/Projects/air && cd ~/Documents/Projects/air
for r in mio-da-server nova-tools mio-unsubscribe; do gh repo clone bb-mio/$r; done
cd ~/Documents/Projects/sales-advisor && git remote remove air && git remote add origin https://github.com/bb-mio/sales-advisor.git && git fetch -q origin && git checkout -q main && git merge -q --ff-only origin/main && git branch -q -u origin/main main && git log --oneline -1
gh auth setup-git
```
Expected: three clones; sales-advisor on `main` tracking `origin/main`. If the merge isn't a fast-forward, stop and ask (the Mac has commits the Air doesn't).

**Step 5: Rashid as collaborator on sales-advisor only (DEFERRED: Rashid joins later)**

Ask Brandon for Rashid's GitHub username, then:
```bash
gh api -X PUT repos/bb-mio/sales-advisor/collaborators/<rashid-github-username> -f permission=push
```
Expected: JSON for an invitation. Rashid accepts it from his email or github.com/notifications.

**Step 6: Branch protection, if bb-mio has GitHub Pro**

```bash
gh api repos/bb-mio/sales-advisor/branches/main/protection 2>&1 | head -2
```
If the reply says to upgrade (`Upgrade to GitHub Pro…`), skip and record "no branch protection (free plan)" in the design's follow-ups. Otherwise, for every repo's `main` (and `live` on sales-advisor after Task 17):
```bash
for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do
  printf '%s' '{"required_status_checks":null,"enforce_admins":false,"required_pull_request_reviews":null,"restrictions":null,"allow_force_pushes":false,"allow_deletions":false}' \
  | gh api -X PUT repos/bb-mio/$r/branches/main/protection --input - >/dev/null && echo "$r protected"
done
```

**Step 7: Lift the freeze**

Tell Brandon: commits on the Air are fine again.

---

## Phase 3: Backup job

All code from here lives in `~/Documents/Projects/air/mio-da-server/src/ops/` on the Mac. Run tests with `node --test src/ops/*.test.js` from the repo root.

### Task 9: Path and process helpers

**Files:**
- Create: `src/ops/paths.js`, `src/ops/sh.js`, `src/ops/git.js`
- Test: `src/ops/paths.test.js`, `src/ops/sh.test.js`

**Step 1: Write the failing tests**

`src/ops/paths.test.js`:
```js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { paths, readJson, writeJson } = require("./paths");

test("paths: OPS_HOME is read on every call", () => {
  const prev = process.env.OPS_HOME;
  process.env.OPS_HOME = "/tmp/ops-a";
  assert.equal(paths().EVENTS_DIR, "/tmp/ops-a/events");
  process.env.OPS_HOME = "/tmp/ops-b";
  assert.equal(paths().REPOS_STATE, "/tmp/ops-b/repos-state.json");
  if (prev === undefined) delete process.env.OPS_HOME; else process.env.OPS_HOME = prev;
});

test("paths: writeJson is atomic and owner-only; readJson falls back", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-p-"));
  const f = path.join(dir, "sub", "x.json");
  assert.deepEqual(readJson(f, { none: true }), { none: true });
  writeJson(f, { a: 1 });
  assert.deepEqual(readJson(f), { a: 1 });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(f)), ["x.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});
```

`src/ops/sh.test.js`:
```js
const test = require("node:test");
const assert = require("node:assert");
const { run, cleanEnv } = require("./sh");

test("sh: run returns code and trimmed output, never throws", () => {
  assert.deepEqual(run("/bin/echo", ["hi"]), { code: 0, out: "hi", err: "" });
  const missing = run("/no/such/binary", []);
  assert.equal(missing.code, -1);
  assert.match(missing.err, /ENOENT/);
});

test("sh: cleanEnv keeps HOME/PATH and drops tokens", () => {
  process.env.FAKE_SECRET_FOR_TEST = "x";
  const env = cleanEnv({ EXTRA: "1" });
  assert.equal(env.HOME, process.env.HOME);
  assert.match(env.PATH, /\.local\/node\/bin/);
  assert.equal(env.EXTRA, "1");
  assert.equal(env.FAKE_SECRET_FOR_TEST, undefined);
  delete process.env.FAKE_SECRET_FOR_TEST;
});
```

**Step 2: Run them to see them fail**

Run: `node --test src/ops/*.test.js`
Expected: FAIL, `Cannot find module './paths'`.

**Step 3: Implement**

`src/ops/paths.js`:
```js
"use strict";
// Runtime files for the ops tooling (backup job, deploy script, Ops bot).
// OPS_HOME is read on every call so tests can point it at a temp dir.
const fs = require("fs");
const os = require("os");
const path = require("path");

function paths() {
  const home = process.env.OPS_HOME || path.join(process.env.HOME || os.homedir(), ".mioda-ops");
  return {
    OPS_HOME: home,
    EVENTS_DIR: path.join(home, "events"),
    REPOS_STATE: path.join(home, "repos-state.json"),
    OPS_STATE: path.join(home, "ops-state.json"),
    DEPLOYS: path.join(home, "deploys.json"),
    OFFSITE: path.join(home, "offsite.json"),
    DEPLOY_LOCK: path.join(home, "deploy.lock"),
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

// Atomic (temp file + rename) and owner-only.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

module.exports = { paths, readJson, writeJson };
```

`src/ops/sh.js`:
```js
"use strict";
const { spawnSync } = require("child_process");

// Run a command without a shell. Never throws: returns { code, out, err }.
function run(cmd, args, { cwd, timeoutMs = 120000, env } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: env || process.env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return {
    code: r.status === null ? -1 : r.status,
    out: (r.stdout || "").trim(),
    err: (r.stderr || (r.error ? String(r.error.message) : "")).trim(),
  };
}

// Minimal environment for child processes that run repo code (npm, tests), so
// tokens loaded into this process never reach another repo's test run.
function cleanEnv(extra = {}) {
  const env = {};
  for (const k of ["HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL"]) if (process.env[k]) env[k] = process.env[k];
  env.PATH = `${process.env.HOME}/.local/node/bin:${process.env.HOME}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  return { ...env, ...extra };
}

module.exports = { run, cleanEnv };
```

`src/ops/git.js` (exercised by the fixture tests in Task 12):
```js
"use strict";
const { run } = require("./sh");

const GIT = process.env.OPS_GIT || "/usr/bin/git";
const git = (repo, args, opts = {}) => run(GIT, ["-C", repo, ...args], opts);

function rev(repo, ref) {
  const r = git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return r.code === 0 && r.out ? r.out : null;
}
function count(repo, range) {
  const r = git(repo, ["rev-list", "--count", range]);
  return r.code === 0 ? Number(r.out) : null;
}
const isAncestor = (repo, a, b) => git(repo, ["merge-base", "--is-ancestor", a, b]).code === 0;
function dirtyFiles(repo) {
  const r = git(repo, ["status", "--porcelain"]);
  return r.code === 0 && r.out ? r.out.split("\n") : [];
}
function branch(repo) {
  const r = git(repo, ["symbolic-ref", "--short", "-q", "HEAD"]);
  return r.code === 0 ? r.out : null;
}
// Newest first: [{ sha, author, subject }].
function commits(repo, range, max = 10) {
  const r = git(repo, ["log", "--format=%h%x09%an%x09%s", `-n${max}`, range]);
  if (r.code !== 0 || !r.out) return [];
  return r.out.split("\n").map((l) => {
    const [sha, author, ...s] = l.split("\t");
    return { sha, author, subject: s.join("\t") };
  });
}
function changedFiles(repo, from, to) {
  const r = git(repo, ["diff", "--name-only", from, to]);
  return r.code === 0 && r.out ? r.out.split("\n") : [];
}

module.exports = { GIT, git, rev, count, isAncestor, dirtyFiles, branch, commits, changedFiles };
```

**Step 4: Run the tests**

Run: `node --test src/ops/*.test.js`
Expected: PASS (4 tests).

**Step 5: Check the repo's `npm test` picks up `src/ops/` on the Air (Node 20)**

Node 24 on the Mac won't take a folder for `node --test` (hence the file globs above), but the DA's `npm test` is `node --test src/` and runs on the Air's Node 20. After the push in Step 6:
`ssh mio-air 'export PATH=$HOME/.local/node/bin:$PATH; cd ~/mio-da-server && git pull -q --ff-only && node --test src/ 2>&1 | grep -c "paths:"'`
Expected: `2` or more. If `0`, change `package.json` → `"test": "node --test src/ src/ops/"`, commit and push that too.

**Step 6: Commit**

```bash
git add src/ops/paths.js src/ops/paths.test.js src/ops/sh.js src/ops/sh.test.js src/ops/git.js
git commit -m "ops: path, process and git helpers for the backup and deploy tooling"
git push
```

### Task 10: Event spool

**Files:**
- Create: `src/ops/events.js`
- Test: `src/ops/events.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { run } = require("./sh");
const { emit, pending, done } = require("./events");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ops-ev-"));

test("events: emit writes one file each; pending is oldest first; done removes", () => {
  const dir = tmp();
  emit({ agent: "tme", text: "one" }, { dir, now: () => 1000 });
  emit({ agent: "da", level: "fail", text: "two" }, { dir, now: () => 2000 });
  const p = pending({ dir });
  assert.deepEqual(p.map((x) => x.event.text), ["one", "two"]);
  assert.equal(p[0].event.level, "info");
  assert.equal(p[1].event.level, "fail");
  assert.equal(fs.statSync(p[0].file).mode & 0o777, 0o600);
  done(p[0].file);
  assert.equal(pending({ dir }).length, 1);
});

test("events: refuses an event without agent or text", () => {
  assert.throws(() => emit({ agent: "da" }, { dir: tmp() }), /agent and text/);
});

test("events: a corrupt file is set aside, not retried", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "1-x.json"), "{nope");
  assert.equal(pending({ dir }).length, 0);
  assert.ok(fs.existsSync(path.join(dir, "1-x.json.bad")));
});

test("events: CLI emit, for bash callers", () => {
  const home = tmp();
  const r = run(process.execPath, [path.join(__dirname, "events.js"), "emit", "da", "fail", "hello", "world"], { env: { ...process.env, OPS_HOME: home } });
  assert.equal(r.code, 0, r.err);
  const p = pending({ dir: path.join(home, "events") });
  assert.equal(p[0].event.text, "hello world");
  assert.equal(p[0].event.level, "fail");
});
```

**Step 2: Run it**

Run: `node --test src/ops/events.test.js`
Expected: FAIL, `Cannot find module './events'`.

**Step 3: Implement `src/ops/events.js`**

```js
"use strict";
// Ops events: one JSON file per event in ~/.mioda-ops/events. Anything on the
// Air (backup job, deploy script, advisor alerts, write-guard shims) writes
// here; the Mio Agent Ops bot is the only reader and posts each event as a
// reply in that agent's thread in #mio-agent-logs, then deletes the file.
const fs = require("fs");
const path = require("path");
const { paths } = require("./paths");

function emit(event, { dir = paths().EVENTS_DIR, now = Date.now } = {}) {
  const e = { at: new Date(now()).toISOString(), level: "info", ...event };
  if (!e.agent || !e.text) throw new Error("event needs agent and text");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `${now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
  const tmp = path.join(dir, `.${name}`);
  fs.writeFileSync(tmp, JSON.stringify(e), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, name));
  return name;
}

// Oldest first. A file that won't parse is renamed *.bad so it isn't retried forever.
function pending({ dir = paths().EVENTS_DIR } = {}) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort(); }
  catch { return []; }
  const out = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try { out.push({ file, event: JSON.parse(fs.readFileSync(file, "utf8")) }); }
    catch { try { fs.renameSync(file, `${file}.bad`); } catch {} }
  }
  return out;
}

function done(file) { try { fs.unlinkSync(file); } catch {} }

module.exports = { emit, pending, done };

// node src/ops/events.js emit <agent> <info|fail> <text...>
if (require.main === module) {
  const [cmd, agent, level, ...words] = process.argv.slice(2);
  if (cmd !== "emit" || !agent || !level || !words.length) {
    console.error("usage: node src/ops/events.js emit <agent> <info|fail> <text...>");
    process.exit(2);
  }
  emit({ agent, level, text: words.join(" ") });
}
```

**Step 4: Run it**

Run: `node --test src/ops/events.test.js`
Expected: PASS (4 tests).

**Step 5: Commit**

```bash
git add src/ops/events.js src/ops/events.test.js
git commit -m "ops: event spool that the Ops bot posts into #mio-agent-logs threads"
git push
```

### Task 11: Backup decisions (pure functions)

**Files:**
- Create: `src/ops/gitSync.js` (pure part)
- Test: `src/ops/gitSync.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { classify, liveAction, dirtyNotice } = require("./gitSync");

test("classify: first push, ahead, behind, diverged, in sync", () => {
  assert.equal(classify({ ahead: 3, behind: 0, remoteMissing: true }), "push");
  assert.equal(classify({ ahead: 2, behind: 0 }), "push");
  assert.equal(classify({ ahead: 0, behind: 4 }), "behind");
  assert.equal(classify({ ahead: 1, behind: 1 }), "diverged");
  assert.equal(classify({ ahead: 0, behind: 0 }), "in-sync");
});

test("liveAction: deploy only when live is strictly ahead of the Air", () => {
  assert.equal(liveAction({ head: "a", live: null }), "none");
  assert.equal(liveAction({ head: "a", live: "a" }), "none");
  assert.equal(liveAction({ head: "a", live: "b", headIsAncestorOfLive: true }), "deploy");
  assert.equal(liveAction({ head: "a", live: "b", liveIsAncestorOfHead: true }), "none");
  assert.equal(liveAction({ head: "a", live: "b" }), "diverged");
});

test("dirtyNotice: once a day, and only after a full day of uncommitted work", () => {
  const H = 3600e3;
  let s = dirtyNotice({ dirty: true, dirtySince: null, lastNoticeAt: null, now: 1 * H });
  assert.deepEqual(s, { dirtySince: 1 * H, lastNoticeAt: null, notify: false });
  s = dirtyNotice({ dirty: true, dirtySince: 1 * H, lastNoticeAt: null, now: 24 * H });
  assert.equal(s.notify, false);
  s = dirtyNotice({ dirty: true, dirtySince: 1 * H, lastNoticeAt: null, now: 26 * H });
  assert.equal(s.notify, true);
  assert.equal(s.lastNoticeAt, 26 * H);
  s = dirtyNotice({ dirty: true, dirtySince: 1 * H, lastNoticeAt: 26 * H, now: 30 * H });
  assert.equal(s.notify, false);
  s = dirtyNotice({ dirty: true, dirtySince: 1 * H, lastNoticeAt: 26 * H, now: 50 * H });
  assert.equal(s.notify, true);
  s = dirtyNotice({ dirty: false, dirtySince: 1 * H, lastNoticeAt: 50 * H, now: 51 * H });
  assert.deepEqual(s, { dirtySince: null, lastNoticeAt: null, notify: false });
});
```

**Step 2: Run it**

Run: `node --test src/ops/gitSync.test.js`
Expected: FAIL, `Cannot find module './gitSync'`.

**Step 3: Implement the pure part of `src/ops/gitSync.js`**

```js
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
```

**Step 4: Run it**

Run: `node --test src/ops/gitSync.test.js`
Expected: PASS (3 tests).

**Step 5: Commit**

```bash
git add src/ops/gitSync.js src/ops/gitSync.test.js
git commit -m "ops: backup job decisions (push, behind, diverged, live, uncommitted notice)"
git push
```

### Task 12: `syncRepo` against real throwaway repos

**Files:**
- Create: `src/ops/gitFixture.js` (test helper; the name doesn't match node's test patterns, so it isn't run as a test)
- Modify: `src/ops/gitSync.js` (add `gitleaksScan`, `syncRepo`)
- Test: `src/ops/gitSync.sync.test.js`

**Step 1: The fixture**

`src/ops/gitFixture.js`:
```js
"use strict";
// Throwaway git setup for ops tests: a bare "github" repo, an "air" clone and,
// on demand, an "other" clone standing in for the Mac or Rashid. No network.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { run } = require("./sh");

Object.assign(process.env, {
  GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com",
});

function sh(cwd, ...args) {
  const r = run("/usr/bin/git", args, { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
}

function commit(dir, file, content, msg) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
  sh(dir, "add", file);
  sh(dir, "commit", "-q", "-m", msg);
  return sh(dir, "rev-parse", "HEAD");
}

function makeFixture({ pushed = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-git-"));
  const github = path.join(root, "github.git");
  const air = path.join(root, "air");
  const other = path.join(root, "other");
  sh(root, "init", "-q", "--bare", "-b", "main", github);
  fs.mkdirSync(air);
  sh(air, "init", "-q", "-b", "main");
  sh(air, "remote", "add", "origin", github);
  commit(air, "README.md", "hello\n", "first");
  if (pushed) sh(air, "push", "-q", "-u", "origin", "main");
  const cloneOther = () => {
    if (fs.existsSync(other)) sh(other, "pull", "-q", "origin", "main");
    else sh(root, "clone", "-q", github, other);
    return other;
  };
  return { root, github, air, cloneOther, commit, sh, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

module.exports = { makeFixture, commit, sh };
```

**Step 2: Write the failing test**

`src/ops/gitSync.sync.test.js`:
```js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { makeFixture } = require("./gitFixture");
const { syncRepo } = require("./gitSync");

function setup(t, opts) {
  const fx = makeFixture(opts);
  t.after(fx.cleanup);
  const emitted = [];
  const scans = [];
  const deps = { emit: (e) => emitted.push(e), scan: (p, range) => { scans.push(range); return { ok: true }; }, now: () => Date.now() };
  return { fx, emitted, scans, deps, repo: { path: fx.air, agent: "da", live: false } };
}

test("syncRepo: in sync does nothing", (t) => {
  const { deps, repo, scans } = setup(t);
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.action, "in-sync");
  assert.equal(s.ahead, 0);
  assert.equal(s.problem, null);
  assert.equal(scans.length, 0);
});

test("syncRepo: Air ahead is scanned, then pushed", (t) => {
  const { fx, deps, repo, scans } = setup(t);
  const sha = fx.commit(fx.air, "a.txt", "1", "air work");
  const s = syncRepo("r", repo, {}, deps);
  assert.deepEqual(scans, ["origin/main..main"]);
  assert.equal(s.action, "in-sync");
  assert.ok(s.lastPushAt);
  assert.equal(fx.sh(fx.github, "rev-parse", "main"), sha);
});

test("syncRepo: a secret blocks the push and alerts on the second run, once", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  deps.scan = () => ({ ok: false, summary: "gitleaks found a possible secret, so nothing was pushed" });
  fx.commit(fx.air, "a.txt", "1", "oops");
  const s1 = syncRepo("r", repo, {}, deps);
  assert.match(s1.problem, /gitleaks/);
  assert.equal(emitted.length, 0, "a one-off blip doesn't page");
  const s2 = syncRepo("r", repo, s1, deps);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].level, "fail");
  syncRepo("r", repo, s2, deps);
  assert.equal(emitted.length, 1, "no repeat while the problem stays the same");
  assert.notEqual(fx.sh(fx.github, "rev-parse", "main"), fx.sh(fx.air, "rev-parse", "main"));
});

test("syncRepo: GitHub ahead lists the pending commits and pushes nothing", (t) => {
  const { fx, deps, repo } = setup(t);
  const other = fx.cloneOther();
  fx.commit(other, "b.txt", "2", "rashid fix");
  fx.sh(other, "push", "-q", "origin", "main");
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.action, "behind");
  assert.equal(s.behind, 1);
  assert.equal(s.pending[0].subject, "rashid fix");
  assert.equal(s.problem, null);
});

test("syncRepo: diverged is a problem, reported after two runs", (t) => {
  const { fx, deps, repo, emitted } = setup(t);
  const other = fx.cloneOther();
  fx.commit(other, "b.txt", "2", "from the mac");
  fx.sh(other, "push", "-q", "origin", "main");
  fx.commit(fx.air, "c.txt", "3", "on the air");
  const s1 = syncRepo("r", repo, {}, deps);
  assert.equal(s1.action, "diverged");
  assert.match(s1.problem, /pull --rebase/);
  syncRepo("r", repo, s1, deps);
  assert.equal(emitted.filter((e) => e.level === "fail").length, 1);
});

test("syncRepo: recovery after a reported problem says so", (t) => {
  const { deps, repo, emitted } = setup(t);
  syncRepo("r", repo, { problem: "push to GitHub failed: x", problemRuns: 2 }, deps);
  assert.equal(emitted.length, 1);
  assert.match(emitted[0].text, /back in sync/);
});

test("syncRepo: first push of a new repo scans the whole history", (t) => {
  const { fx, deps, repo, scans } = setup(t, { pushed: false });
  const s = syncRepo("r", repo, {}, deps);
  assert.deepEqual(scans, [null]);
  assert.equal(s.action, "in-sync");
  assert.equal(fx.sh(fx.github, "rev-parse", "main"), fx.sh(fx.air, "rev-parse", "main"));
});

test("syncRepo: live ahead requests a deploy, but not twice for the same commit", (t) => {
  const { fx, deps, repo } = setup(t);
  repo.live = true;
  const other = fx.cloneOther();
  const sha = fx.commit(other, "c.txt", "3", "go live");
  fx.sh(other, "push", "-q", "origin", "main");
  fx.sh(other, "push", "-q", "origin", "main:live");
  const s = syncRepo("r", repo, {}, deps);
  assert.equal(s.deployRequested, sha);
  const s2 = syncRepo("r", repo, { ...s, lastLiveAttempt: sha }, deps);
  assert.equal(s2.deployRequested, undefined);
});

test("syncRepo: uncommitted files are counted", (t) => {
  const { fx, deps, repo } = setup(t);
  fs.writeFileSync(path.join(fx.air, "wip.txt"), "x");
  assert.equal(syncRepo("r", repo, {}, deps).dirty, 1);
});
```

**Step 3: Run it**

Run: `node --test src/ops/gitSync.sync.test.js`
Expected: FAIL, `syncRepo is not a function`.

**Step 4: Implement (append to `src/ops/gitSync.js`, above `module.exports`)**

```js
const path = require("path");
const g = require("./git");
const events = require("./events");
const { run } = require("./sh");

const firstLine = (s) => String(s || "").trim().split("\n")[0].slice(0, 200);

// Fail closed: if gitleaks can't run, nothing is pushed.
function gitleaksScan(repoPath, range) {
  const bin = process.env.GITLEAKS || path.join(process.env.HOME, ".local", "bin", "gitleaks");
  const args = ["git", "--no-banner", "--redact", "--exit-code", "1", "--log-level", "error"];
  if (range) args.push("--log-opts", range);
  args.push(".");
  const r = run(bin, args, { cwd: repoPath, timeoutMs: 180000 });
  if (r.code === 0) return { ok: true };
  if (r.code === 1) {
    return { ok: false, summary: `gitleaks found a possible secret, so nothing was pushed. On the Air: \`cd ~/${path.basename(repoPath)} && gitleaks git --redact -v${range ? ` --log-opts=${range}` : ""} .\`` };
  }
  return { ok: false, summary: `gitleaks couldn't run (${firstLine(r.err || r.out) || `exit ${r.code}`}), so nothing was pushed` };
}

function syncRepo(name, repo, prev = {}, deps = {}) {
  const { now = Date.now, emit = events.emit, scan = gitleaksScan } = deps;
  const p = repo.path;
  const t = now();
  const s = { checkedAt: t, problem: null, lastPushAt: prev.lastPushAt ?? null, lastLiveAttempt: prev.lastLiveAttempt ?? null };

  const f = g.git(p, ["fetch", "--quiet", "origin"], { timeoutMs: 60000 });
  if (f.code !== 0) {
    s.problem = `fetch from GitHub failed: ${firstLine(f.err)}`;
  } else {
    s.branch = g.branch(p);
    s.head = g.rev(p, "main");
    s.headSubject = (g.commits(p, "main", 1)[0] || {}).subject || null;
    s.originMain = g.rev(p, "origin/main");
    const remoteMissing = !s.originMain;
    s.ahead = remoteMissing ? g.count(p, "main") : g.count(p, "origin/main..main");
    s.behind = remoteMissing ? 0 : g.count(p, "main..origin/main");
    s.pending = remoteMissing ? [] : g.commits(p, "main..origin/main", 10);
    s.action = classify({ ahead: s.ahead, behind: s.behind, remoteMissing });

    if (s.action === "push") {
      const scanned = scan(p, remoteMissing ? null : "origin/main..main");
      if (!scanned.ok) s.problem = scanned.summary;
      else {
        const r = g.git(p, ["push", "--quiet", "origin", "main"], { timeoutMs: 120000 });
        if (r.code === 0) Object.assign(s, { lastPushAt: t, originMain: s.head, ahead: 0, action: "in-sync" });
        else s.problem = `push to GitHub failed: ${firstLine(r.err)}`;
      }
    } else if (s.action === "diverged") {
      s.problem = "the Air and GitHub both have new commits on main; on the Air run `git pull --rebase`";
    }

    if (repo.live && !remoteMissing) {
      s.live = g.rev(p, "origin/live");
      const la = s.live
        ? liveAction({ head: s.head, live: s.live, headIsAncestorOfLive: g.isAncestor(p, s.head, s.live), liveIsAncestorOfHead: g.isAncestor(p, s.live, s.head) })
        : "none";
      if (la === "deploy" && s.lastLiveAttempt !== s.live) s.deployRequested = s.live;
      if (la === "diverged" && !s.problem) s.problem = "`live` on GitHub and the Air have both moved; rebase on the Air, then push to live again";
    }
  }

  s.dirty = g.dirtyFiles(p).length;
  const dn = dirtyNotice({ dirty: s.dirty > 0, dirtySince: prev.dirtySince ?? null, lastNoticeAt: prev.lastDirtyNoticeAt ?? null, now: t });
  s.dirtySince = dn.dirtySince;
  s.lastDirtyNoticeAt = dn.lastNoticeAt;
  if (dn.notify) emit({ agent: repo.agent, level: "info", text: `✏️ ${name} has had ${s.dirty} uncommitted file(s) for over a day. GitHub doesn't have that work until it's committed.` });

  // Report a problem only once it has lasted two runs (a lock or network blip clears itself).
  s.problemRuns = s.problem ? (s.problem === prev.problem ? (prev.problemRuns || 1) + 1 : 1) : 0;
  if (s.problemRuns === 2) emit({ agent: repo.agent, level: "fail", text: `⚠️ ${name}: ${s.problem}` });
  if (!s.problem && (prev.problemRuns || 0) >= 2) emit({ agent: repo.agent, level: "info", text: `✅ ${name}: back in sync with GitHub` });
  return s;
}
```
And change the export line to:
```js
module.exports = { classify, liveAction, dirtyNotice, gitleaksScan, syncRepo };
```

**Step 5: Run all ops tests**

Run: `node --test src/ops/*.test.js`
Expected: PASS.

**Step 6: Commit**

```bash
git add src/ops/gitFixture.js src/ops/gitSync.js src/ops/gitSync.sync.test.js
git commit -m "ops: syncRepo pushes scanned commits, reports problems after two runs, requests live deploys"
git push
```

### Task 13: Repo config, `runOnce`, and the launchd job

**Files:**
- Create: `src/ops/repos.js` (REPOS only for now; AGENTS come in Task 23)
- Modify: `src/ops/gitSync.js` (add `runOnce` + CLI)
- Test: `src/ops/gitSync.run.test.js`
- Create: `launchd/com.mioda.git-backup.plist`

**Step 1: `src/ops/repos.js`**

```js
"use strict";
// The four Air repos and how each deploys. Paths are the Air's layout.
const path = require("path");
const HOME = process.env.HOME;

// restart: launchd jobs to restart after a deploy. `when` limits a job to deploys
// that touched matching paths; `last` restarts after the result is reported
// (the Ops bot restarting itself).
const REPOS = {
  "mio-da-server": {
    path: path.join(HOME, "mio-da-server"), agent: "da", live: false,
    test: { cmd: "npm", args: ["test"] },
    restart: [
      { label: "com.mioda.server" },
      { label: "com.mioda.dashboard", when: /^dashboard\// },
      { label: "com.mioda.egress", when: /^egress-proxy\// },
      { label: "com.mioda.ops", when: /^src\/ops\//, last: true },
    ],
  },
  "sales-advisor": {
    path: path.join(HOME, "sales-advisor"), agent: "tme", live: true,
    test: { cmd: "npm", args: ["test"] },
    restart: [{ label: "com.mioda.sales-advisor" }],
  },
  "nova-tools": { path: path.join(HOME, "nova-tools"), agent: "da", live: false, test: null, restart: [] },
  "mio-unsubscribe": {
    path: path.join(HOME, "mio-unsubscribe"), agent: "da", live: false, test: null,
    restart: [{ label: "com.mioda.unsub-receiver" }, { label: "com.mioda.unsub-worker" }],
  },
};

module.exports = { REPOS };
```

**Step 2: Write the failing test**

`src/ops/gitSync.run.test.js`:
```js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.OPS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ops-run-"));
const { makeFixture } = require("./gitFixture");
const { runOnce } = require("./gitSync");
const { paths, readJson } = require("./paths");

test("runOnce: writes state and runs a live deploy once, even if it fails", async (t) => {
  const fx = makeFixture();
  t.after(fx.cleanup);
  const other = fx.cloneOther();
  fx.commit(other, "x.txt", "1", "go live");
  fx.sh(other, "push", "-q", "origin", "main");
  fx.sh(other, "push", "-q", "origin", "main:live");
  const calls = [];
  const opts = {
    repos: { r: { path: fx.air, agent: "tme", live: true } },
    deploy: async (name, o) => { calls.push([name, o.targetSha, o.via, o.by]); return { ok: false }; },
    emit: () => {},
    scan: () => ({ ok: true }),
  };
  await runOnce(opts);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], "live branch");
  assert.equal(calls[0][3], "Fixture");
  await runOnce(opts);
  assert.equal(calls.length, 1, "a failed live deploy isn't retried until live moves again");
  assert.equal(readJson(paths().REPOS_STATE).r.lastLiveAttempt, calls[0][1]);
});
```

**Step 3: Run it**

Run: `node --test src/ops/gitSync.run.test.js`
Expected: FAIL, `runOnce is not a function`.

**Step 4: Implement (append to `src/ops/gitSync.js`)**

```js
const { paths, readJson, writeJson } = require("./paths");

async function runOnce({ repos = require("./repos").REPOS, deploy, ...deps } = {}) {
  const deployFn = deploy || require("./deploy").deploy;
  const file = paths().REPOS_STATE;
  const prev = readJson(file, {});
  const next = {};
  for (const [name, repo] of Object.entries(repos)) {
    try { next[name] = syncRepo(name, repo, prev[name] || {}, deps); }
    catch (e) { next[name] = { ...(prev[name] || {}), problem: `sync crashed: ${e.message}`, checkedAt: Date.now() }; }
    const s = next[name];
    if (s.lastPushAt && s.lastPushAt !== (prev[name] || {}).lastPushAt) console.log(new Date().toISOString(), name, "pushed", String(s.head).slice(0, 7));
    if (s.problem && s.problemRuns === 1) console.log(new Date().toISOString(), name, "problem:", s.problem);
  }
  writeJson(file, next);
  for (const [name, s] of Object.entries(next)) {
    if (!s.deployRequested) continue;
    const by = g.git(repos[name].path, ["log", "-1", "--format=%an", s.deployRequested]).out || "unknown";
    s.lastLiveAttempt = s.deployRequested;
    writeJson(file, next); // record the attempt first: a crash mid-deploy must not retry forever
    console.log(new Date().toISOString(), name, "live deploy", s.deployRequested.slice(0, 7));
    await deployFn(name, { targetSha: s.deployRequested, via: "live branch", by });
  }
  return next;
}

if (require.main === module) {
  runOnce().catch((e) => { console.error(new Date().toISOString(), "git-backup crashed:", e.stack || e.message); process.exit(1); });
}
```
Export it: `module.exports = { classify, liveAction, dirtyNotice, gitleaksScan, syncRepo, runOnce };`

**Step 5: Run all ops tests**

Run: `node --test src/ops/*.test.js`
Expected: PASS.

**Step 6: The launchd job**

`launchd/com.mioda.git-backup.plist`:
```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<!-- Backup job: push the Air's repos to GitHub every 2 minutes (src/ops/gitSync.js).
     PATH deliberately has NO da-shims: this is brandon's git, not the agent's. -->
<dict>
    <key>Label</key>
    <string>com.mioda.git-backup</string>
    <key>ProgramArguments</key>
    <array>
        <string>/Users/brandon/.local/node/bin/node</string>
        <string>/Users/brandon/mio-da-server/src/ops/gitSync.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/Users/brandon/mio-da-server</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/Users/brandon/.local/node/bin:/Users/brandon/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>StartInterval</key>
    <integer>120</integer>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/Users/brandon/.mioda-ops/git-backup.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/brandon/.mioda-ops/git-backup.log</string>
</dict>
</plist>
```

**Step 7: Commit, push, bring the Air up to date, install the job**

```bash
git add src/ops/repos.js src/ops/gitSync.js src/ops/gitSync.run.test.js launchd/com.mioda.git-backup.plist
git commit -m "ops: backup job runOnce + launchd com.mioda.git-backup (every 2 min)"
git push
ssh mio-air 'git -C ~/mio-da-server pull -q --ff-only && cp ~/mio-da-server/launchd/com.mioda.git-backup.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/502 ~/Library/LaunchAgents/com.mioda.git-backup.plist; sleep 20; launchctl print gui/502/com.mioda.git-backup | grep -E "state|last exit"; cat ~/.mioda-ops/git-backup.log; /usr/bin/python3 -m json.tool ~/.mioda-ops/repos-state.json | grep -E "\"(action|problem|ahead|behind)\""'
```
Expected: `last exit code = 0`, no problems, every repo `"action": "in-sync"`. The events folder may hold events (nothing posts them yet); that's fine.

**Step 8: Prove it backs up a commit made on the Air**

```bash
ssh mio-air 'cd ~/nova-tools && echo "Backed up to bb-mio/nova-tools by com.mioda.git-backup." > BACKUP.md && git add BACKUP.md && git commit -q -m "Note where this repo is backed up

Co-Authored-By: claude-flow <ruv@ruv.net>" && sleep 130 && git rev-parse --short HEAD origin/main && tail -2 ~/.mioda-ops/git-backup.log'
```
Expected: both SHAs equal and the log shows `nova-tools pushed <sha>`.

---

## Phase 4: Deploy

### Task 14: Deploy lock

**Files:**
- Create: `src/ops/lock.js`
- Test: `src/ops/lock.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { acquire } = require("./lock");

const tmpLock = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-lock-")), "deploy.lock");

test("lock: second acquire fails while the first holder is alive", () => {
  const file = tmpLock();
  const a = acquire("deploy x", { file });
  assert.equal(a.ok, true);
  const b = acquire("deploy y", { file });
  assert.equal(b.ok, false);
  assert.equal(b.heldBy.what, "deploy x");
  a.release();
  assert.equal(acquire("deploy z", { file }).ok, true);
});

test("lock: a lock left by a dead process is taken over", () => {
  const file = tmpLock();
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, what: "crashed deploy" }));
  assert.equal(acquire("deploy x", { file }).ok, true);
});
```

**Step 2: Run it**

Run: `node --test src/ops/lock.test.js`
Expected: FAIL, `Cannot find module './lock'`.

**Step 3: Implement `src/ops/lock.js`**

```js
"use strict";
// One deploy at a time on the Air (backup job, ~/bin/deploy and the Deploy
// button all take this lock). A lock whose pid is gone is stale and is taken over.
const fs = require("fs");
const path = require("path");
const { paths } = require("./paths");

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

function acquire(what, { file = paths().DEPLOY_LOCK } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, what, at: new Date().toISOString() }));
      fs.closeSync(fd);
      return { ok: true, release: () => { try { fs.unlinkSync(file); } catch {} } };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let held = null;
      try { held = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      if (held && alive(held.pid)) return { ok: false, heldBy: held };
      try { fs.unlinkSync(file); } catch {}
    }
  }
  return { ok: false, heldBy: null };
}

module.exports = { acquire };
```

**Step 4: Run it**

Run: `node --test src/ops/lock.test.js`
Expected: PASS (2 tests).

**Step 5: Commit**

```bash
git add src/ops/lock.js src/ops/lock.test.js
git commit -m "ops: deploy lock with stale-pid takeover"
git push
```

### Task 15: launchctl wrapper and restart-and-wait

**Files:**
- Create: `src/ops/launchctl.js`, `src/ops/restart.js`, `src/ops/fakeLc.js` (test helper)
- Test: `src/ops/launchctl.test.js`, `src/ops/restart.test.js`

**Step 1: Write the failing tests**

`src/ops/fakeLc.js`:
```js
"use strict";
// Stand-in for src/ops/launchctl.js in tests. Every kickstart starts a new pid.
function fakeLc({ up = true, disabled = [], seq = null } = {}) {
  let pid = 100;
  const calls = [];
  return {
    calls,
    isDisabled: (l) => disabled.includes(l),
    disabledSet: () => new Set(disabled),
    print: () => (up ? { loaded: true, state: "running", pid, lastExit: "0" } : { loaded: true, state: "not", pid: null }),
    kickstart: (l) => { calls.push(["kickstart", l]); if (seq) seq.push(l); pid += 1; return true; },
    stop: (l) => { calls.push(["stop", l]); return true; },
    start: (l) => { calls.push(["start", l]); return true; },
  };
}
module.exports = { fakeLc };
```

`src/ops/launchctl.test.js`:
```js
const test = require("node:test");
const assert = require("node:assert");
const { parsePrint, parseDisabled } = require("./launchctl");

const PRINT = `gui/502/com.mioda.server = {
	active count = 1
	path = /Users/brandon/Library/LaunchAgents/com.mioda.server.plist
	type = LaunchAgent
	state = running

	program = /usr/bin/caffeinate
	stdout path = /Users/brandon/mio-da-server/data/server.log
	stderr path = /Users/brandon/mio-da-server/data/server.log
	runs = 3
	pid = 4242
	last exit code = 0
}`;

test("launchctl: parsePrint reads state, pid, last exit and stdout path", () => {
  assert.deepEqual(parsePrint(PRINT), { loaded: true, state: "running", pid: 4242, lastExit: "0", stdoutPath: "/Users/brandon/mio-da-server/data/server.log" });
});

test("launchctl: parsePrint for a scheduled job that's waiting and never exited", () => {
  const p = parsePrint("x = {\n\tstate = not running\n\tlast exit code = (never exited)\n}");
  assert.equal(p.state, "not");
  assert.equal(p.pid, null);
  assert.equal(p.lastExit, "(never exited)");
});

test("launchctl: parseDisabled understands both 'disabled' and old 'true'", () => {
  const set = parseDisabled(`disabled services = {\n\t"com.apple.x" => enabled\n\t"com.mioda.sales-advisor" => disabled\n\t"com.old" => true\n}`);
  assert.deepEqual([...set].sort(), ["com.mioda.sales-advisor", "com.old"]);
});
```

`src/ops/restart.test.js`:
```js
const test = require("node:test");
const assert = require("node:assert");
const { restartAndWait } = require("./restart");
const { fakeLc } = require("./fakeLc");
const noSleep = async () => {};

test("restartAndWait: waits for a new pid that stays up", async () => {
  const lc = fakeLc();
  const r = await restartAndWait("svc", { lc, sleep: noSleep, waitMs: 1000 });
  assert.equal(r.ok, true);
  assert.deepEqual(lc.calls, [["kickstart", "svc"]]);
});

test("restartAndWait: a stopped job is left alone", async () => {
  const lc = fakeLc({ disabled: ["svc"] });
  const r = await restartAndWait("svc", { lc, sleep: noSleep });
  assert.equal(r.skipped, "stopped");
  assert.equal(lc.calls.length, 0);
});

test("restartAndWait: reports failure when the job never comes back", async () => {
  const lc = fakeLc({ up: false });
  const r = await restartAndWait("svc", { lc, sleep: noSleep, waitMs: 20 });
  assert.equal(r.ok, false);
});
```

**Step 2: Run them**

Run: `node --test src/ops/launchctl.test.js src/ops/restart.test.js`
Expected: FAIL, modules not found.

**Step 3: Implement**

`src/ops/launchctl.js`:
```js
"use strict";
// launchd jobs in brandon's GUI domain (gui/502). No sudo needed for any of these.
const path = require("path");
const { run } = require("./sh");

const LC = "/bin/launchctl";
const domain = () => `gui/${process.getuid()}`;
const plistPath = (label) => path.join(process.env.HOME, "Library", "LaunchAgents", `${label}.plist`);

function parsePrint(text) {
  const get = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
  return {
    loaded: true,
    state: get(/^\s*state = (\S+)/m),
    pid: Number(get(/^\s*pid = (\d+)/m)) || null,
    lastExit: get(/^\s*last exit code = (.+)$/m),
    stdoutPath: get(/^\s*stdout path = (.+)$/m),
  };
}

function parseDisabled(text) {
  const set = new Set();
  for (const m of String(text).matchAll(/"([^"]+)" => (disabled|true)\b/g)) set.add(m[1]);
  return set;
}

function print(label) {
  const r = run(LC, ["print", `${domain()}/${label}`]);
  return r.code === 0 ? parsePrint(r.out) : { loaded: false };
}
const disabledSet = () => parseDisabled(run(LC, ["print-disabled", domain()]).out);
const isDisabled = (label) => disabledSet().has(label);
const kickstart = (label) => run(LC, ["kickstart", "-k", `${domain()}/${label}`]).code === 0;

// Stop and stay stopped across reboots: disable, then unload.
function stop(label) {
  run(LC, ["disable", `${domain()}/${label}`]);
  run(LC, ["bootout", `${domain()}/${label}`]);
  return !print(label).loaded;
}
function start(label) {
  run(LC, ["enable", `${domain()}/${label}`]);
  run(LC, ["bootstrap", domain(), plistPath(label)]);
  return print(label).loaded;
}

module.exports = { parsePrint, parseDisabled, print, disabledSet, isDisabled, kickstart, stop, start };
```

`src/ops/restart.js`:
```js
"use strict";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Restart one launchd job and wait until a NEW pid has stayed up for stableMs.
// A stopped (disabled) job is left alone.
async function restartAndWait(label, { lc, waitMs = 60000, sleep = delay, stableMs = 5000 } = {}) {
  if (lc.isDisabled(label)) return { label, ok: true, skipped: "stopped" };
  const before = lc.print(label).pid || null;
  const t0 = Date.now();
  lc.kickstart(label);
  while (Date.now() - t0 < waitMs) {
    await sleep(1000);
    const a = lc.print(label);
    if (a.state === "running" && a.pid && a.pid !== before) {
      await sleep(stableMs);
      const b = lc.print(label);
      if (b.state === "running" && b.pid === a.pid) return { label, ok: true, secs: Math.max(1, Math.round((Date.now() - t0) / 1000)) };
    }
  }
  return { label, ok: false };
}

module.exports = { restartAndWait, delay };
```

**Step 4: Run them**

Run: `node --test src/ops/*.test.js`
Expected: PASS.

**Step 5: Check the parser against the real Air output**

Run: `ssh mio-air 'launchctl print gui/502/com.mioda.server | grep -E "^\s*(state|pid|last exit code|stdout path) ="; launchctl print-disabled gui/502 | head -5'`
Expected: lines in the same shape as the test fixture. If not, fix the regexes and the fixture together.

**Step 6: Commit**

```bash
git add src/ops/launchctl.js src/ops/restart.js src/ops/fakeLc.js src/ops/launchctl.test.js src/ops/restart.test.js
git commit -m "ops: launchctl wrapper and restart-and-wait"
git push
```

### Task 16: The deploy script

**Files:**
- Create: `src/ops/deploy.js`
- Test: `src/ops/deploy.test.js`

Reads `AGENTS` (detail level, log path) from `repos.js`, which only gets them in Task 23. Until then the default is `{}` (minimal detail); the test injects `agents` so it doesn't depend on task order.

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.OPS_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ops-dep-"));
const { makeFixture } = require("./gitFixture");
const { fakeLc } = require("./fakeLc");
const { deploy } = require("./deploy");
const { paths, readJson } = require("./paths");

function setup(t, { live = false, testsPass = true } = {}) {
  const fx = makeFixture();
  t.after(fx.cleanup);
  const seq = [];
  const emitted = [];
  const lc = fakeLc({ seq });
  const repos = { r: { path: fx.air, agent: "tme", live, test: { cmd: "true", args: [] }, restart: [
    { label: "svc.main" },
    { label: "svc.dash", when: /^dashboard\// },
    { label: "svc.ops", when: /^src\/ops\//, last: true },
  ] } };
  const opts = { repos, agents: { tme: { detail: "full" } }, lc, emit: (e) => { emitted.push(e); seq.push("emit"); }, runTests: () => ({ ok: testsPass, out: testsPass ? "ok" : "1 failing" }), sleep: async () => {}, waitMs: 1000, by: "tester" };
  const pushFromOther = (file, msg) => { const o = fx.cloneOther(); const sha = fx.commit(o, file, String(Math.random()), msg); fx.sh(o, "push", "-q", "origin", "main"); return sha; };
  return { fx, seq, emitted, lc, opts, pushFromOther };
}

test("deploy: fast-forwards to GitHub main, restarts, reports the commits", async (t) => {
  const { fx, emitted, lc, opts, pushFromOther } = setup(t);
  const sha = pushFromOther("README.md", "fix pitch wording");
  const r = await deploy("r", opts);
  assert.equal(r.ok, true, r.text);
  assert.equal(fx.sh(fx.air, "rev-parse", "HEAD"), sha);
  assert.deepEqual(lc.calls, [["kickstart", "svc.main"]], "only jobs whose paths changed");
  assert.match(emitted[0].text, /fix pitch wording/);
  assert.match(emitted[0].text, /svc\.main back up/);
  assert.equal(readJson(paths().DEPLOYS).tme.sha, sha);
});

test("deploy: refuses uncommitted changes", async (t) => {
  const { fx, opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "x");
  const before = fx.sh(fx.air, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(fx.air, "wip.txt"), "x");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /uncommitted/);
  assert.equal(fx.sh(fx.air, "rev-parse", "HEAD"), before);
});

test("deploy: failing tests roll back and nothing restarts", async (t) => {
  const { fx, lc, emitted, opts, pushFromOther } = setup(t, { testsPass: false });
  const before = fx.sh(fx.air, "rev-parse", "HEAD");
  pushFromOther("a.txt", "breaks things");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /tests failed/);
  assert.match(emitted[0].text, /1 failing/, "TME is full detail: test output included");
  assert.equal(fx.sh(fx.air, "rev-parse", "HEAD"), before);
  assert.equal(lc.calls.length, 0);
});

test("deploy: the Air having its own commits stops the deploy with a rebase hint", async (t) => {
  const { fx, opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "from github");
  fx.commit(fx.air, "b.txt", "x", "on the air");
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /git pull --rebase/);
});

test("deploy: already running is not an error", async (t) => {
  const { opts } = setup(t);
  const r = await deploy("r", opts);
  assert.equal(r.ok, true);
  assert.match(r.text, /already running/);
});

test("deploy: an ops change restarts the Ops bot last, after reporting", async (t) => {
  const { seq, opts, pushFromOther } = setup(t);
  pushFromOther("src/ops/x.js", "ops tweak");
  await deploy("r", opts);
  assert.deepEqual(seq, ["svc.main", "emit", "svc.ops"]);
});

test("deploy: on a live repo, live follows the deployed commit", async (t) => {
  const { fx, opts, pushFromOther } = setup(t, { live: true });
  opts.repos.r.live = true;
  const sha = pushFromOther("a.txt", "x");
  await deploy("r", opts);
  assert.equal(fx.sh(fx.github, "rev-parse", "live"), sha);
});

test("deploy: a held lock stops a second deploy", async (t) => {
  const { opts, pushFromOther } = setup(t);
  pushFromOther("a.txt", "x");
  fs.writeFileSync(paths().DEPLOY_LOCK, JSON.stringify({ pid: process.pid, what: "deploy other" }));
  t.after(() => fs.rmSync(paths().DEPLOY_LOCK, { force: true }));
  const r = await deploy("r", opts);
  assert.equal(r.ok, false);
  assert.match(r.text, /another deploy/);
});

test("deploy: an unknown repo throws", async () => {
  await assert.rejects(() => deploy("nope", {}), /unknown repo/);
});
```

**Step 2: Run it**

Run: `node --test src/ops/deploy.test.js`
Expected: FAIL, `Cannot find module './deploy'`.

**Step 3: Implement `src/ops/deploy.js`**

```js
"use strict";
// Deploy one Air repo: fast-forward to a commit that is on GitHub, npm install
// if the lockfile changed, run the tests, roll back if anything fails, then
// restart only that repo's launchd jobs and report to #mio-agent-logs.
// Used by ~/bin/deploy, the backup job (live branch) and the Deploy button.
const fs = require("fs");
const g = require("./git");
const events = require("./events");
const lcReal = require("./launchctl");
const { run, cleanEnv } = require("./sh");
const { acquire } = require("./lock");
const { restartAndWait, delay } = require("./restart");
const { paths, readJson, writeJson } = require("./paths");
const { redactSecrets } = require("../secrets");

const short = (s) => String(s || "").slice(0, 7);
const tail = (s, n) => String(s || "").trim().split("\n").slice(-n).join("\n");

function readTail(file, bytes = 64 * 1024) {
  try {
    const fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(bytes, size));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch { return ""; }
}

function defaultTests(repo) {
  const r = run(repo.test.cmd, repo.test.args, { cwd: repo.path, env: cleanEnv(), timeoutMs: 15 * 60 * 1000 });
  return { ok: r.code === 0, out: `${r.out}\n${r.err}` };
}

const npmInstall = (dir) => run("npm", ["install", "--no-audit", "--no-fund"], { cwd: dir, env: cleanEnv(), timeoutMs: 10 * 60 * 1000 });

function recordDeploy(agent, entry) {
  const all = readJson(paths().DEPLOYS, {});
  all[agent] = entry;
  writeJson(paths().DEPLOYS, all);
}

async function deploy(name, opts = {}) {
  const {
    targetSha = null, via = "manual", by = process.env.USER || "brandon",
    repos = require("./repos").REPOS, agents = require("./repos").AGENTS || {},
    emit = events.emit, lc = lcReal, runTests = defaultTests, waitMs = 60000, sleep = delay,
  } = opts;
  const repo = repos[name];
  if (!repo) throw new Error(`unknown repo: ${name}`);
  const agent = agents[repo.agent] || {};
  const full = agent.detail === "full";
  const code = (s) => (full && String(s).trim() ? "\n```" + redactSecrets(s) + "```" : "");
  const say = (level, text) => { emit({ agent: repo.agent, level, text }); return { ok: level !== "fail", text }; };

  const lock = acquire(`deploy ${name}`);
  if (!lock.ok) return say("fail", `${name}: not deployed, another deploy is running${lock.heldBy ? ` (${lock.heldBy.what})` : ""}`);
  try {
    const p = repo.path;
    if (g.branch(p) !== "main") return say("fail", `${name}: not deployed, the Air isn't on main`);
    if (g.dirtyFiles(p).length) return say("fail", `${name}: not deployed, the Air has uncommitted changes in ${name}`);
    const f = g.git(p, ["fetch", "--quiet", "origin"], { timeoutMs: 60000 });
    if (f.code !== 0) return say("fail", `${name}: not deployed, fetch from GitHub failed: ${tail(f.err, 1)}`);

    const target = g.rev(p, targetSha || "origin/main");
    if (!target) return say("fail", `${name}: not deployed, unknown commit ${targetSha}`);
    const liveTip = repo.live ? g.rev(p, "origin/live") : null;
    if (!g.isAncestor(p, target, "origin/main") && !(liveTip && g.isAncestor(p, target, liveTip))) {
      return say("fail", `${name}: not deployed, \`${short(target)}\` isn't on GitHub`);
    }
    const prev = g.rev(p, "HEAD");
    if (target === prev) return say("info", `${name}: already running \`${short(prev)}\`, nothing to deploy`);
    if (!g.isAncestor(p, prev, target)) {
      return say("fail", `${name}: not deployed, the Air has commits GitHub doesn't. On the Air: \`cd ~/${name} && git pull --rebase\`, then deploy again`);
    }

    const changed = g.changedFiles(p, prev, target);
    const list = g.commits(p, `${prev}..${target}`, 10);
    const lockChanged = changed.includes("package-lock.json");
    const rollback = () => { g.git(p, ["reset", "--keep", prev]); if (lockChanged) npmInstall(p); };

    const m = g.git(p, ["merge", "--ff-only", "--quiet", target]);
    if (m.code !== 0) return say("fail", `${name}: not deployed, fast-forward failed: ${tail(m.err, 1)}`);
    if (lockChanged) {
      const i = npmInstall(p);
      if (i.code !== 0) { rollback(); return say("fail", `${name}: not deployed, npm install failed. Still running \`${short(prev)}\`.` + code(tail(i.err || i.out, 20))); }
    }
    if (repo.test) {
      const t = runTests(repo);
      if (!t.ok) { rollback(); return say("fail", `${name}: not deployed, tests failed. Still running \`${short(prev)}\`.` + code(tail(t.out, 25))); }
    }

    let liveNote = "";
    if (repo.live && liveTip !== target) {
      const r = g.git(p, ["push", "--quiet", "origin", `${target}:refs/heads/live`], { timeoutMs: 60000 });
      if (r.code !== 0) liveNote = `\n⚠️ couldn't move \`live\` on GitHub to match: ${tail(r.err, 1)}`;
    }

    const restarts = repo.restart.filter((s) => !s.when || changed.some((file) => s.when.test(file)));
    const results = [];
    for (const s of restarts.filter((x) => !x.last)) results.push(await restartAndWait(s.label, { lc, waitMs, sleep }));
    const bad = results.filter((r) => !r.ok);
    const lines = [
      `${bad.length ? "⚠️" : "✅"} Deployed \`${short(target)}\` to ${name} (${via}, by ${by})`,
      ...list.map((c) => `• \`${c.sha}\` ${c.subject} (${c.author})`),
      ...results.map((r) => (r.skipped ? `• ${r.label} not restarted: it's stopped` : r.ok ? `• ${r.label} back up in ${r.secs} s` : `• ${r.label} did NOT come back up`)),
    ];
    const out = say(bad.length ? "fail" : "info", lines.join("\n") + liveNote + (agent.log ? code(tail(readTail(agent.log), 15)) : ""));
    // Later, with the Success Assistant: also tell its thread when a DA deploy restarted com.mioda.server.
    recordDeploy(repo.agent, { sha: target, by, via, at: new Date().toISOString() });
    for (const s of restarts.filter((x) => x.last)) lc.kickstart(s.label);
    return { ...out, ok: !bad.length, target };
  } finally {
    lock.release();
  }
}

module.exports = { deploy };

// node src/ops/deploy.js <repo>[@sha] ... [--by name] [--via how]
if (require.main === module) {
  const args = process.argv.slice(2);
  const flag = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : null; };
  const by = flag("--by") || undefined;
  const via = flag("--via") || "manual";
  if (!args.length) {
    console.error(`usage: deploy <repo>[@sha] ... [--by name] [--via how]\nrepos: ${Object.keys(require("./repos").REPOS).join(", ")}`);
    process.exit(2);
  }
  (async () => {
    let failed = 0;
    for (const a of args) {
      const [name, sha] = a.split("@");
      const r = await deploy(name, { targetSha: sha || null, by, via });
      console.log(r.text);
      if (!r.ok) failed++;
    }
    process.exit(failed ? 1 : 0);
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
```

**Step 4: Run all ops tests**

Run: `node --test src/ops/*.test.js`
Expected: PASS.

**Step 5: Commit**

```bash
git add src/ops/deploy.js src/ops/deploy.test.js
git commit -m "ops: deploy script (fast-forward, tests, rollback, targeted restarts, report)"
git push
```

### Task 17: `~/bin/deploy` and the `live` branch

**Files:**
- Create: `scripts/deploy`

**Step 1: The wrapper**

`scripts/deploy`:
```bash
#!/bin/bash
# Deploy an Air repo: ~/bin/deploy <repo>[@sha] ...   (src/ops/deploy.js)
# From anywhere: ssh mio-air-ts '~/bin/deploy sales-advisor'
export PATH="$HOME/.local/node/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
exec node "$HOME/mio-da-server/src/ops/deploy.js" "$@"
```

**Step 2: Commit, push, install on the Air**

```bash
chmod +x scripts/deploy
git add scripts/deploy && git commit -m "ops: ~/bin/deploy wrapper" && git push
ssh mio-air 'git -C ~/mio-da-server pull -q --ff-only && ln -sf ~/mio-da-server/scripts/deploy ~/bin/deploy && ~/bin/deploy nova-tools'
```
Expected: `nova-tools: already running <sha>, nothing to deploy`.

**Step 3: Create `live` on sales-advisor, pointing at what's running**

```bash
ssh mio-air 'cd ~/sales-advisor && git push -q origin main:live && git rev-parse --short HEAD origin/live'
```
Expected: both SHAs equal. If bb-mio has Pro, protect `live` the same way as `main` (Task 8 step 6).

**Step 4: Dry check of the live path (no restart yet)**

Run: `ssh mio-air 'sleep 125; /usr/bin/python3 -c "import json;s=json.load(open(\"/Users/brandon/.mioda-ops/repos-state.json\"))[\"sales-advisor\"];print(s.get(\"live\")[:7], s.get(\"head\")[:7], s.get(\"deployRequested\"))"'`
Expected: live and head equal, `deployRequested` is `None`.

The real live deploy proof happens in Task 22, with a real change.

---

## Phase 5: Mac nightly copy

### Task 18: Inventory what the copy must contain

**Step 1: Big folders in `.mioda-home` (1.2 GB on 2026-10-06)**

Run: `ssh mio-air 'cd ~/.mioda-home && du -sh .[!.]* * 2>/dev/null | sort -h | tail -15'`
Decide: keep credentials and config (`.claude/.credentials.json`, `.claude.json`, settings), exclude caches, transcripts and downloads (anything > 50 MB that is a cache, `projects/` transcripts, `statsig/`, `shell-snapshots/`). Write the excludes down for Step 1 of Task 19.

**Step 2: Git-ignored files each repo needs to run**

Run:
```bash
ssh mio-air 'for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do echo "== $r"; git -C ~/$r status --ignored --short | grep "^!!" | grep -v -E "node_modules|\.log$|\.bak|data/server\.log" | head -30; done'
```
Expected (2026-10-06): DA `.env`, `secrets/`, `data/`, `egress-proxy/certs/`, `success/skills/` (regenerable via `scripts/sync-success-skills.sh`); advisor `.env`, `logs/`; nova-tools `.session/`, rate files; unsubscribe `.env`, `queue/`. Anything else that isn't regenerable goes into the backup list in Task 19.

No commit.

### Task 19: The Mac backup job

**Files:**
- Create: `scripts/air-backup.sh`
- Create: `launchd/mac/com.brandon.air-backup.plist`

**Step 1: `scripts/air-backup.sh`**

Fill `HOME_EXCLUDES` from Task 18 step 1.
```bash
#!/bin/bash
# Nightly offsite copy of the Air's secrets and state to this Mac.
# Installed as ~/Library/Scripts/air-backup.sh (launchd can't read ~/Documents
# without Full Disk Access) and run by launchd com.brandon.air-backup.
# Nothing here goes to GitHub. Restore: scripts/restore.sh.
set -uo pipefail
umask 077
ROOT="$HOME/Backups/mio-air"
DEST="$ROOT/$(date +%F)"
KEEP_DAYS=14
notify() { /usr/bin/osascript -e "display notification \"$1\" with title \"Air backup\"" >/dev/null 2>&1 || true; }
die() { notify "$1"; echo "$(date) FAILED: $1"; exit 1; }

HOST=""
for h in mio-air mio-air-ts; do ssh -o ConnectTimeout=10 -o BatchMode=yes "$h" true 2>/dev/null && { HOST="$h"; break; }; done
[ -n "$HOST" ] || die "The Air is unreachable; no backup today."
mkdir -p "$DEST" && chmod 700 "$ROOT" "$DEST"

ssh -o BatchMode=yes "$HOST" 'bash -s' > "$DEST/air.tgz" <<'REMOTE' || die "the copy from the Air failed"
set -euo pipefail
umask 077
T="$HOME/.mioda-ops/backup-tmp"; rm -rf "$T"; mkdir -p "$T/bundles"
/usr/bin/sqlite3 "$HOME/mio-da-server/data/state.db" ".backup '$T/state.db'"
for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do /usr/bin/git -C "$HOME/$r" bundle create "$T/bundles/$r.bundle" --all 2>/dev/null; done
cd "$HOME"
FILES=()
for f in mio-da-server/.env sales-advisor/.env mio-unsubscribe/.env mio-da-server/secrets mio-da-server/egress-proxy/certs nova-tools/.session mio-unsubscribe/queue .mioda-home .ssh/config; do [ -e "$f" ] && FILES+=("$f"); done
HOME_EXCLUDES=(--exclude '.mioda-home/.claude/projects' --exclude '.mioda-home/.cache')   # from Task 18
tar -czf - "${HOME_EXCLUDES[@]}" --exclude 'mio-da-server/data/server.log' --exclude 'mio-da-server/data/state.db*' \
  "${FILES[@]}" mio-da-server/data Library/LaunchAgents/com.mioda.*.plist -C "$T" state.db bundles
rm -rf "$T"
REMOTE

LIST=$(tar -tzf "$DEST/air.tgz" 2>/dev/null) || die "the archive is unreadable"
for need in state.db bundles/mio-da-server.bundle bundles/sales-advisor.bundle bundles/nova-tools.bundle bundles/mio-unsubscribe.bundle mio-da-server/.env sales-advisor/.env; do
  grep -qx "$need" <<<"$LIST" || die "backup incomplete: $need is missing"
done
SIZE=$(stat -f %z "$DEST/air.tgz")
printf '{"at":"%s","bytes":%s}\n' "$(date -u +%FT%TZ)" "$SIZE" | ssh -o BatchMode=yes "$HOST" 'mkdir -p ~/.mioda-ops && cat > ~/.mioda-ops/offsite.json'
find "$ROOT" -maxdepth 1 -type d -name '20??-??-??' -mtime +$KEEP_DAYS -exec rm -rf {} +
echo "$(date) ok via $HOST: $SIZE bytes -> $DEST"
```

**Step 2: `launchd/mac/com.brandon.air-backup.plist`**

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<!-- MAC, not the Air: daily 12:30 copy of the Air's secrets + state (scripts/air-backup.sh).
     A missed run (Mac asleep) runs on wake. Install: cp to ~/Library/LaunchAgents/. -->
<dict>
    <key>Label</key>
    <string>com.brandon.air-backup</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>/Users/brandon/Library/Scripts/air-backup.sh</string>
    </array>
    <key>StartCalendarInterval</key>
    <dict>
        <key>Hour</key>
        <integer>12</integer>
        <key>Minute</key>
        <integer>30</integer>
    </dict>
    <key>RunAtLoad</key>
    <false/>
    <key>StandardOutPath</key>
    <string>/Users/brandon/Library/Logs/air-backup.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/brandon/Library/Logs/air-backup.log</string>
</dict>
</plist>
```

**Step 3: Install on the Mac and run once**

```bash
cd ~/Documents/Projects/air/mio-da-server
mkdir -p ~/Library/Scripts && cp scripts/air-backup.sh ~/Library/Scripts/air-backup.sh && chmod 700 ~/Library/Scripts/air-backup.sh
cp launchd/mac/com.brandon.air-backup.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.brandon.air-backup.plist
launchctl kickstart gui/$(id -u)/com.brandon.air-backup
# wait until the log shows "ok" or "FAILED" (1-5 minutes, depending on what Task 18 excluded)
tail -3 ~/Library/Logs/air-backup.log
ls -l ~/Backups/mio-air/*/air.tgz
```
Expected: `ok via mio-air: <bytes>`, one `air.tgz`, folders mode `drwx------`. Check the size is sane (tens of MB, not GB); if it's huge, revisit the `.mioda-home` excludes. If the log shows `Operation not permitted`, the script path is under a protected folder: confirm the plist points at `~/Library/Scripts`.

**Step 4: Check the snapshot opens**

```bash
D=$(mktemp -d); tar -xzf "$(ls -d ~/Backups/mio-air/20* | tail -1)/air.tgz" -C "$D" state.db && sqlite3 "$D/state.db" "pragma integrity_check;"; rm -rf "$D"
```
Expected: `ok`.

**Step 5: Commit**

```bash
git add scripts/air-backup.sh launchd/mac/com.brandon.air-backup.plist
git commit -m "ops: nightly Mac copy of the Air's secrets, state.db and git bundles"
git push
```

---

## Phase 6: Mio Agent Ops

### Task 20: Heartbeat and flag modules

**Files:**
- Create: `src/ops/heartbeat.js`, `src/ops/flags.js`
- Test: `src/ops/heartbeat.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { createHeartbeat, readHeartbeat, ageMs } = require("./heartbeat");
const flags = require("./flags");

const tmpFile = (n) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-hb-")), n);

test("heartbeat: start writes pid and ts; set adds a timestamped part", () => {
  const f = tmpFile("heartbeat.json");
  const hb = createHeartbeat(f, { intervalMs: 3600e3 });
  hb.start();
  let d = readHeartbeat(f);
  assert.equal(d.pid, process.pid);
  assert.ok(Date.parse(d.ts));
  hb.set("successPoll", { ok: true });
  d = readHeartbeat(f);
  assert.equal(d.parts.successPoll.ok, true);
  assert.ok(d.parts.successPoll.at);
  hb.stop();
});

test("heartbeat: watchBolt follows the Socket Mode client's events", () => {
  const f = tmpFile("heartbeat.json");
  const client = new EventEmitter();
  const hb = createHeartbeat(f);
  hb.watchBolt("da", { receiver: { client } });
  assert.equal(readHeartbeat(f).parts.da.connected, false);
  client.emit("connected");
  assert.equal(readHeartbeat(f).parts.da.connected, true);
  client.emit("reconnecting");
  assert.equal(readHeartbeat(f).parts.da.connected, false);
});

test("heartbeat: watchBolt without a socket client records null, doesn't throw", () => {
  const f = tmpFile("heartbeat.json");
  createHeartbeat(f).watchBolt("x", {});
  assert.equal(readHeartbeat(f).parts.x.connected, null);
});

test("heartbeat: ageMs", () => {
  assert.equal(ageMs(new Date(1000).toISOString(), 4000), 3000);
  assert.equal(ageMs(undefined), Infinity);
});

test("flags: set, isSet, clear", () => {
  const f = tmpFile("success.disabled");
  assert.equal(flags.isSet(f), false);
  flags.set(f, { by: "brandon" });
  assert.equal(flags.isSet(f), true);
  flags.clear(f);
  assert.equal(flags.isSet(f), false);
});
```

**Step 2: Run it**

Run: `node --test src/ops/heartbeat.test.js`
Expected: FAIL, modules not found.

**Step 3: Implement**

`src/ops/heartbeat.js`:
```js
"use strict";
// Liveness file read by the Mio Agent Ops monitor (#mio-agent-logs):
// { pid, startedAt, ts, parts: { <name>: { ...fields, at } } }.
// ts is rewritten every 30 s, so a stale ts means a hung process. Parts are
// named pieces of one process, e.g. "da", "success", "successPoll".
const fs = require("fs");
const path = require("path");

function createHeartbeat(file, { intervalMs = 30000, now = Date.now } = {}) {
  const doc = { pid: process.pid, startedAt: new Date(now()).toISOString(), ts: null, parts: {} };
  let timer = null;
  const write = () => {
    doc.ts = new Date(now()).toISOString();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc));
      fs.renameSync(tmp, file);
    } catch {}
  };
  return {
    doc,
    set(part, fields) {
      doc.parts[part] = { ...(doc.parts[part] || {}), ...fields, at: new Date(now()).toISOString() };
      write();
    },
    start() {
      write();
      if (!timer) { timer = setInterval(write, intervalMs); if (timer.unref) timer.unref(); }
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    // Track a Bolt app's Socket Mode connection under `part`.
    watchBolt(part, app) {
      const client = app && app.receiver && app.receiver.client;
      if (!client || typeof client.on !== "function") { this.set(part, { connected: null }); return; }
      this.set(part, { connected: false });
      for (const ev of ["connected", "authenticated"]) client.on(ev, () => this.set(part, { connected: true }));
      for (const ev of ["disconnecting", "disconnected", "reconnecting"]) client.on(ev, () => this.set(part, { connected: false }));
    },
  };
}

function readHeartbeat(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function ageMs(iso, now = Date.now()) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? now - t : Infinity;
}

module.exports = { createHeartbeat, readHeartbeat, ageMs };
```

`src/ops/flags.js`:
```js
"use strict";
// On/off flags the Ops bot sets and agents read at startup.
// success.disabled: the DA skips the Success Assistant app and poller.
const fs = require("fs");
const path = require("path");

const SUCCESS_DISABLED = path.join(__dirname, "..", "..", "data", "success.disabled");
const isSet = (file = SUCCESS_DISABLED) => fs.existsSync(file);
const set = (file, info = {}) => fs.writeFileSync(file, JSON.stringify(info));
const clear = (file) => { try { fs.unlinkSync(file); } catch {} };

module.exports = { SUCCESS_DISABLED, isSet, set, clear };
```

**Step 4: Run it**

Run: `node --test src/ops/*.test.js`
Expected: PASS.

**Step 5: Commit**

```bash
git add src/ops/heartbeat.js src/ops/flags.js src/ops/heartbeat.test.js
git commit -m "ops: heartbeat writer/reader and the success.disabled flag"
git push
```

### Task 21: DA heartbeat and Success flag in `src/index.js` (DEFERRED: later, with the Success Assistant)

**Files:**
- Modify: `src/index.js` (anchors below; line numbers are from 2026-10-06 and will have drifted, so match on text)

**Step 1: Create the heartbeat right after the `.env` load**

Find: `require("./env"); // load .env into process.env` (line 14)
Insert after it:
```js
// Liveness file for the Mio Agent Ops monitor (#mio-agent-logs). See src/ops/heartbeat.js.
const opsHeartbeat = require("./ops/heartbeat").createHeartbeat(require("path").join(__dirname, "..", "data", "heartbeat.json"));
opsHeartbeat.start();
const opsFlags = require("./ops/flags");
```

**Step 2: Watch the DA's socket**

Find: `await boltApp.start();`
Insert on the line before it:
```js
      opsHeartbeat.watchBolt("da", boltApp);
```

**Step 3: Success flag + socket + poll**

Find: `if (process.env.SLACK_SUCCESS_BOT_TOKEN && process.env.SLACK_SUCCESS_APP_TOKEN) {`
Insert before it:
```js
  if (opsFlags.isSet()) {
    log("Success Assistant is OFF (data/success.disabled, set from #mio-agent-logs)");
    opsHeartbeat.set("success", { connected: false, disabled: true });
  }
```
Change the condition to:
```js
  if (process.env.SLACK_SUCCESS_BOT_TOKEN && process.env.SLACK_SUCCESS_APP_TOKEN && !opsFlags.isSet()) {
```
Find: `await successApp.start();` and insert on the line before it:
```js
      opsHeartbeat.watchBolt("success", successApp);
```
Find: `setInterval(successTick, SUCCESS_POLL_MS);` and replace with:
```js
      // Record each HubSpot poll for the Ops monitor.
      const successTickHb = async () => {
        try { await successTick(); opsHeartbeat.set("successPoll", { ok: true }); }
        catch (e) { opsHeartbeat.set("successPoll", { ok: false, error: String((e && e.message) || e).slice(0, 120) }); }
      };
      setInterval(successTickHb, SUCCESS_POLL_MS);
```

**Step 4: Syntax check**

Run: `node --check src/index.js`
Expected: no output.

**Step 5: Commit, push, update the Air, restart, verify**

```bash
git add src/index.js && git commit -m "DA writes data/heartbeat.json (Slack sockets, Success poll); success.disabled turns the Success app off" && git push
ssh mio-air 'git -C ~/mio-da-server pull -q --ff-only && launchctl kickstart -k gui/502/com.mioda.server; sleep 30; /usr/bin/python3 -m json.tool ~/mio-da-server/data/heartbeat.json'
```
Expected: `parts.da.connected: true`, `parts.success.connected: true`. After 2-3 minutes, `parts.successPoll.ok: true`.

If `connected` stays `false` while the bots answer in Slack, the socket-mode event names differ. Find the real ones:
`ssh mio-air "grep -o \"emit('[a-z_]*'\" ~/mio-da-server/node_modules/@slack/socket-mode/dist/src/SocketModeClient.js | sort -u"` and update the two lists in `watchBolt` (and the test).

(From Task 17 on you can use `~/bin/deploy mio-da-server` instead of pull + kickstart; it also runs the tests.)

### Task 22: TME Support Assistant heartbeat (first real deploy through `live`)

Work in `~/Documents/Projects/sales-advisor` on the Mac.

**Files:**
- Create: `lib/ops-heartbeat.js`
- Modify: `bot.js` (top requires; `ws.on('open')`, `ws.on('close')`, `ws.on('error')`; first line of `async function start()`)
- Test: `tests/advisor-ops-heartbeat.test.js`
- Modify: `package.json` (test chain)

**Step 1: Write the failing test**

`tests/advisor-ops-heartbeat.test.js`:
```js
/**
 * The liveness file the Mio Agent Ops monitor reads (#mio-agent-logs). A stale
 * ts means a hung process; parts.slack.connected is the socket.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'adv-hb-')), 'heartbeat.json');
process.env.ADVISOR_OPS_HEARTBEAT = file;
const hb = require('../lib/ops-heartbeat');

hb.write();
let doc = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.strictEqual(doc.pid, process.pid);
assert.ok(Date.parse(doc.ts) > Date.now() - 5000, 'ts is fresh');
assert.deepStrictEqual(doc.parts, {});

hb.setPart('slack', { connected: true });
doc = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.strictEqual(doc.parts.slack.connected, true);
assert.ok(doc.parts.slack.at);

hb.setPart('slack', { connected: false });
doc = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.strictEqual(doc.parts.slack.connected, false);
assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['heartbeat.json'], 'no temp files left behind');

console.log('advisor-ops-heartbeat: ok');
```

**Step 2: Run it**

Run: `node tests/advisor-ops-heartbeat.test.js`
Expected: FAIL, `Cannot find module '../lib/ops-heartbeat'`.

**Step 3: Implement `lib/ops-heartbeat.js`**

```js
/**
 * Liveness file read by the Mio Agent Ops monitor on the Air (#mio-agent-logs),
 * same format as mio-da-server/src/ops/heartbeat.js:
 *   { pid, startedAt, ts, parts: { slack: { connected, at } } }
 * bot.js rewrites ts every 30 s whether or not Slack is connected, so a stale
 * ts means a hung process and parts.slack.connected means the socket.
 */
const fs = require('fs');
const path = require('path');

const FILE = process.env.ADVISOR_OPS_HEARTBEAT || path.join(__dirname, '..', 'logs', 'heartbeat.json');
const doc = { pid: process.pid, startedAt: new Date().toISOString(), ts: null, parts: {} };

function write(file = FILE) {
  doc.ts = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc));
    fs.renameSync(tmp, file);
  } catch (_) {}
}

function setPart(part, fields, file = FILE) {
  doc.parts[part] = { ...(doc.parts[part] || {}), ...fields, at: new Date().toISOString() };
  write(file);
}

module.exports = { write, setPart, doc, FILE };
```

**Step 4: Wire it into `bot.js`**

After `const { requestJson } = require('./lib/http');` add:
```js
const opsHeartbeat = require('./lib/ops-heartbeat');
```
Next to `let healthHandle = null;` add:
```js
let opsBeatHandle = null;
```
As the first lines inside `async function start() {` add:
```js
  // Liveness for the Mio Agent Ops monitor; runs even while dormant or disconnected.
  if (!opsBeatHandle) {
    opsHeartbeat.write();
    opsBeatHandle = setInterval(() => opsHeartbeat.write(), 30_000);
    opsBeatHandle.unref();
  }
```
In `ws.on('open', () => {`, after the two `console.log` lines, add:
```js
    opsHeartbeat.setPart('slack', { connected: true });
```
Replace `ws.on('close', () => scheduleReconnect('socket closed'));` with:
```js
  ws.on('close', () => { opsHeartbeat.setPart('slack', { connected: false }); scheduleReconnect('socket closed'); });
```
In `ws.on('error', (err) => {`, add as its first line:
```js
    opsHeartbeat.setPart('slack', { connected: false });
```

**Step 5: Add the test to `package.json`**

In the `test` script, insert `node tests/advisor-ops-heartbeat.test.js && ` right after `node tests/advisor-notices.test.js && `.

**Step 6: Run the whole suite**

Run: `npm test 2>&1 | tail -3`
Expected: green, including `advisor-ops-heartbeat: ok`.

**Step 7: Commit and push to `main`**

```bash
git add lib/ops-heartbeat.js bot.js tests/advisor-ops-heartbeat.test.js package.json
git commit -m "Write logs/heartbeat.json for the Mio Agent Ops monitor"
git push origin main
```

**Step 8: Deploy it the way Rashid will: push to `live`**

```bash
git push origin main:live
ssh mio-air 'sleep 150; tail -5 ~/.mioda-ops/git-backup.log; cat ~/.mioda-ops/deploys.json; ls ~/.mioda-ops/events | tail -3; /usr/bin/python3 -m json.tool ~/sales-advisor/logs/heartbeat.json'
```
Expected: the log shows `sales-advisor live deploy <sha>`, `deploys.json` has `tme` with `via: "live branch"`, an event file exists (posted later by the Ops bot), and the heartbeat shows `parts.slack.connected: true` with a fresh `ts`. Check `tail -5 ~/sales-advisor/logs/server.log` shows `Connected to Slack`.

### Task 23: Agents config and permissions

**Files:**
- Modify: `src/ops/repos.js` (add AGENTS, ORDER, canPress, mentionsFor)
- Test: `src/ops/repos.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
delete process.env.OPS_ADMIN_IDS;
delete process.env.OPS_TME_IDS;
const { REPOS, AGENTS, ORDER, canPress, mentionsFor } = require("./repos");

test("repos: until OPS_TME_IDS is set, only Brandon can press anything", () => {
  assert.equal(canPress("U07EHN238HZ", "da"), true);
  assert.equal(canPress("U07EHN238HZ", "tme"), true);
  assert.equal(canPress("U252RG108", "tme"), false);
  assert.equal(canPress("U252RG108", "da"), false);
  assert.equal(canPress("UNOBODY", "tme"), false);
  assert.equal(canPress("U07EHN238HZ", "nope"), false);
});

test("repos: OPS_TME_IDS adds TME-only users (Rashid, later)", () => {
  const { run } = require("./sh");
  const r = run(process.execPath, ["-e", 'const r=require("./src/ops/repos");console.log(JSON.stringify([r.canPress("U252RG108","tme"),r.canPress("U252RG108","da"),r.mentionsFor("tme")]))'],
    { cwd: require("path").join(__dirname, "..", ".."), env: { ...process.env, OPS_TME_IDS: "U252RG108" } });
  assert.deepEqual(JSON.parse(r.out), [true, false, ["U07EHN238HZ", "U252RG108"]]);
});

test("repos: failures ping Brandon", () => {
  assert.deepEqual(mentionsFor("tme"), ["U07EHN238HZ"]);
  assert.deepEqual(mentionsFor("da"), ["U07EHN238HZ"]);
});

test("repos: config hangs together", () => {
  assert.deepEqual(ORDER, ["air", "da", "tme"]);
  for (const key of ORDER) {
    const a = AGENTS[key];
    for (const r of a.repos || []) assert.ok(REPOS[r], `${key} lists unknown repo ${r}`);
    for (const l of [...((a.control && a.control.restart) || []), ...((a.control && a.control.stop) || [])]) assert.match(l, /^com\.mioda\./);
  }
  assert.equal(AGENTS.tme.detail, "full");
  assert.equal(AGENTS.da.detail, "minimal");
});
```

**Step 2: Run it**

Run: `node --test src/ops/repos.test.js`
Expected: FAIL, `canPress is not a function`.

**Step 3: Add to `src/ops/repos.js`**

```js
const ids = (v, d) => String(v || d).split(",").map((s) => s.trim()).filter(Boolean);
const ADMINS = ids(process.env.OPS_ADMIN_IDS, "U07EHN238HZ"); // Brandon
// Rashid (U252RG108) joins later: set OPS_TME_IDS=U252RG108 in the DA .env.
const TME_USERS = ids(process.env.OPS_TME_IDS, "");
const DA_HB = path.join(HOME, "mio-da-server", "data", "heartbeat.json");

// One status message per agent in #mio-agent-logs, in this order.
// detail "full" = log tails and test output in thread replies (TME only: Rashid
// is in the channel and DA logs can include ticket content).
const AGENTS = {
  air: { title: "Air", buttons: [], allowed: ADMINS, detail: "minimal" },
  da: {
    title: "Mio DA",
    repos: ["mio-da-server", "nova-tools", "mio-unsubscribe"],
    services: ["com.mioda.server", "com.mioda.dashboard", "com.mioda.egress", "com.mioda.ollama", "com.mioda.unsub-receiver", "com.mioda.unsub-worker"],
    scheduled: ["com.mioda.authwatch", "com.mioda.deploy-watch", "com.mioda.integration-watch", "com.mioda.usage-report", "com.mioda.weekly-collect", "com.mioda.weekly-draft"],
    // heartbeat: { file: DA_HB, part: "da" },  <- add back with Task 21 (later, with the Success Assistant)
    control: { restart: ["com.mioda.server"], stop: ["com.mioda.server"] },
    buttons: ["restart", "deploy", "stop"], allowed: ADMINS, detail: "minimal",
  },
  success: {
    title: "Success Assistant",
    heartbeat: { file: DA_HB, part: "success" },
    control: { restart: ["com.mioda.server"], flag: path.join(HOME, "mio-da-server", "data", "success.disabled") },
    buttons: ["restart", "stop"], allowed: ADMINS, detail: "minimal",
  },
  tme: {
    title: "TME Support Assistant",
    repos: ["sales-advisor"],
    services: ["com.mioda.sales-advisor"],
    heartbeat: { file: path.join(HOME, "sales-advisor", "logs", "heartbeat.json"), part: "slack" },
    control: { restart: ["com.mioda.sales-advisor"], stop: ["com.mioda.sales-advisor"] },
    buttons: ["restart", "deploy", "stop"], allowed: [...ADMINS, ...TME_USERS], detail: "full",
    log: path.join(HOME, "sales-advisor", "logs", "server.log"),
  },
};
const ORDER = ["air", "da", "tme"]; // "success" goes between da and tme later
const canPress = (userId, key) => !!AGENTS[key] && AGENTS[key].allowed.includes(userId);
const mentionsFor = (key) => (key === "tme" ? [...ADMINS, ...TME_USERS] : ADMINS);
```
Change the export to `module.exports = { REPOS, AGENTS, ORDER, canPress, mentionsFor };`

**Step 4: Run all ops tests**

Run: `node --test src/ops/*.test.js`
Expected: PASS (deploy tests now pick up TME's full detail from AGENTS).

**Step 5: Commit**

```bash
git add src/ops/repos.js src/ops/repos.test.js
git commit -m "ops: agents for #mio-agent-logs, who can press what, who gets pinged"
git push
```

### Task 24: Status lines, snapshots and rendering (pure)

**Files:**
- Create: `src/ops/status.js`
- Test: `src/ops/status.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { serviceLine, scheduledLine, repoLine, snapshotAgent, renderAgent, renderHash } = require("./status");

const NOW = Date.parse("2026-10-07T15:00:00Z");
const running = (pid = 10) => ({ loaded: true, state: "running", pid, lastExit: "0" });
const fresh = (parts) => ({ pid: 1, ts: new Date(NOW - 10e3).toISOString(), parts });
const base = { services: {}, scheduled: {}, hb: null, repos: {}, flagSet: false, stopped: undefined, toolUptime: {}, host: null, offsite: null, deploy: null };
const tmeRepo = (extra = {}) => ({ head: "aaaaaaa1", headSubject: "old", originMain: "aaaaaaa1", ahead: 0, behind: 0, dirty: 0, problem: null, pending: [], ...extra });
const tmeInput = (extra = {}) => ({
  ...base,
  services: { "com.mioda.sales-advisor": { info: running(), disabled: false, startedAt: NOW - 3600e3 } },
  hb: fresh({ slack: { connected: true } }),
  repos: { "sales-advisor": tmeRepo() },
  ...extra,
});
const actionIds = (r) => (r.blocks.find((b) => b.type === "actions") || { elements: [] }).elements.map((a) => a.action_id);

test("status: serviceLine", () => {
  assert.equal(serviceLine("x", running(), { disabled: true, now: NOW }).level, "stopped");
  assert.equal(serviceLine("x", { loaded: false }, { now: NOW }).level, "down");
  assert.equal(serviceLine("x", { loaded: true, state: "not", lastExit: "1" }, { now: NOW }).level, "down");
  const up = serviceLine("x", running(), { now: NOW, startedAt: NOW - 90 * 60e3 });
  assert.equal(up.level, "up");
  assert.match(up.line, /up 1h 30m/);
});

test("status: scheduledLine flags a failed last run, accepts never-exited", () => {
  assert.equal(scheduledLine("j", { loaded: true, lastExit: "78: EX_CONFIG" }, { lastRunAt: NOW - 60e3, now: NOW }).level, "degraded");
  assert.equal(scheduledLine("j", { loaded: true, lastExit: "(never exited)" }, { lastRunAt: null, now: NOW }).level, "up");
  assert.equal(scheduledLine("j", { loaded: true, lastExit: "0" }, { lastRunAt: NOW - 60e3, now: NOW }).level, "up");
});

test("status: repoLine", () => {
  assert.match(repoLine("r", tmeRepo()).line, /backed up/);
  assert.match(repoLine("r", tmeRepo({ behind: 2 })).line, /2 commit\(s\) on GitHub not deployed/);
  assert.equal(repoLine("r", tmeRepo({ problem: "push to GitHub failed: x" })).level, "degraded");
  assert.equal(repoLine("r", undefined).level, "degraded");
});

test("status: TME up, Deploy button only when GitHub is ahead", () => {
  const idle = renderAgent(snapshotAgent("tme", tmeInput(), NOW));
  assert.deepEqual(actionIds(idle), ["ops_restart", "ops_stop"]);
  const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ behind: 1, originMain: "bbbbbbb2", pending: [{ sha: "bbbbbbb", subject: "fix pitch", author: "Rashid" }] }) } }), NOW);
  assert.equal(s.level, "up");
  const r = renderAgent(s);
  assert.deepEqual(actionIds(r), ["ops_restart", "ops_deploy", "ops_stop"]);
  const dep = r.blocks.find((b) => b.type === "actions").elements[1];
  assert.deepEqual(JSON.parse(dep.value), { agent: "tme", targets: { "sales-advisor": "bbbbbbb2" } });
  assert.match(dep.confirm.text.text, /fix pitch/);
});

test("status: a stale heartbeat is down, with a reason", () => {
  const s = snapshotAgent("tme", tmeInput({ hb: { pid: 1, ts: new Date(NOW - 10 * 60e3).toISOString(), parts: {} } }), NOW);
  assert.equal(s.level, "down");
  assert.match(s.reason, /heartbeat/);
});

test("status: a stopped TME shows Start, not Stop, and isn't down", () => {
  const s = snapshotAgent("tme", tmeInput({ services: { "com.mioda.sales-advisor": { info: { loaded: false }, disabled: true } }, stopped: { by: "rashid", at: NOW - 60e3 } }), NOW);
  assert.equal(s.level, "stopped");
  const r = renderAgent(s);
  assert.deepEqual(actionIds(r), ["ops_restart", "ops_start"]);
  assert.match(r.blocks[0].text.text, /stopped by rashid/);
});

test("status: Success is stopped by its flag, down when the DA server isn't running", () => {
  const server = (info, disabled = false) => ({ "com.mioda.server": { info, disabled } });
  assert.equal(snapshotAgent("success", { ...base, flagSet: true, services: server(running()) }, NOW).level, "stopped");
  assert.equal(snapshotAgent("success", { ...base, services: server({ loaded: false }) }, NOW).level, "down");
  const ok = snapshotAgent("success", { ...base, services: server(running()), hb: fresh({ success: { connected: true }, successPoll: { ok: true, at: new Date(NOW - 60e3).toISOString() } }) }, NOW);
  assert.equal(ok.level, "up");
});

test("status: the Deploy confirm text stays inside Slack's 300 characters", () => {
  const pending = Array.from({ length: 8 }, (_, i) => ({ sha: `abc000${i}`, subject: "a long commit subject that goes on and on ".repeat(2), author: "x" }));
  const s = snapshotAgent("tme", tmeInput({ repos: { "sales-advisor": tmeRepo({ behind: 8, originMain: "c".repeat(40), pending }) } }), NOW);
  const dep = renderAgent(s).blocks.find((b) => b.type === "actions").elements.find((e) => e.action_id === "ops_deploy");
  assert.ok(dep.confirm.text.text.length <= 300);
});

test("status: Air degrades on low disk and an old Mac copy", () => {
  const s = snapshotAgent("air", { ...base, host: { bootAt: NOW - 86400e3, freeBytes: 5e9 }, offsite: { at: new Date(NOW - 72 * 3600e3).toISOString() } }, NOW);
  assert.equal(s.level, "degraded");
  assert.equal(s.lines.length, 3);
});

test("status: the DA isn't marked down for a heartbeat it doesn't write yet", () => {
  const { AGENTS } = require("./repos");
  const services = {};
  for (const l of AGENTS.da.services) services[l] = { info: running(), disabled: false, startedAt: NOW - 3600e3 };
  const scheduled = {};
  for (const l of AGENTS.da.scheduled) scheduled[l] = { info: { loaded: true, lastExit: "0" }, lastRunAt: NOW - 3600e3 };
  const repos = {};
  for (const r of AGENTS.da.repos) repos[r] = tmeRepo();
  const s = snapshotAgent("da", { ...base, services, scheduled, repos }, NOW);
  assert.equal(s.level, "up", s.lines.join("\n"));
});

test("status: renderHash ignores the checked line", () => {
  const s = snapshotAgent("tme", tmeInput(), NOW);
  assert.equal(renderHash(renderAgent({ ...s, checkedAt: NOW })), renderHash(renderAgent({ ...s, checkedAt: NOW + 60e3 })));
});
```

**Step 2: Run it**

Run: `node --test src/ops/status.test.js`
Expected: FAIL, `Cannot find module './status'`.

**Step 3: Implement the pure part of `src/ops/status.js`**

```js
"use strict";
// Status messages for #mio-agent-logs: snapshot each agent from launchd,
// heartbeats and the backup job's repo state, then render Block Kit.
const crypto = require("crypto");
const { ageMs } = require("./heartbeat");
const { AGENTS } = require("./repos");

const HB_STALE_MS = 2 * 60 * 1000;
const SUCCESS_POLL_STALE_MS = 3 * Number(process.env.SUCCESS_POLL_INTERVAL_MS || 120000);
const RANK = { up: 0, degraded: 1, down: 2 };
const worst = (a, b) => (RANK[b] > RANK[a] ? b : a);
const short = (s) => String(s || "").slice(0, 7);
const nameOf = (label) => label.replace(/^com\.mioda\./, "");

function dur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const hhmm = (t) => new Date(t).toLocaleTimeString("en-US", { timeZone: "America/Toronto", hour: "numeric", minute: "2-digit" });

function serviceLine(name, info, { disabled, now, startedAt } = {}) {
  if (disabled) return { level: "stopped", line: `⏸️ ${name} stopped` };
  if (!info || !info.loaded) return { level: "down", line: `🔴 ${name} not loaded` };
  if (info.state !== "running") return { level: "down", line: `🔴 ${name} not running (last exit ${info.lastExit || "?"})` };
  return { level: "up", line: `🟢 ${name} up${startedAt ? ` ${dur(now - startedAt)}` : ""}` };
}

function scheduledLine(name, info, { lastRunAt, now }) {
  const when = lastRunAt ? `${hhmm(lastRunAt)}${now - lastRunAt > 864e5 ? ` (${dur(now - lastRunAt)} ago)` : ""}` : "never";
  if (!info || !info.loaded) return { level: "degraded", line: `🟡 ${name} not loaded` };
  const code = String(info.lastExit || "").trim();
  if (code && !/^0\b/.test(code) && !/never/.test(code)) return { level: "degraded", line: `🟡 ${name} last run failed (exit ${code}) ${when}` };
  return { level: "up", line: `▫️ ${name} last ran ${when}` };
}

function repoLine(name, r) {
  if (!r) return { level: "degraded", line: `🟡 ${name}: not checked yet` };
  if (r.problem) return { level: "degraded", line: `⚠️ ${name}: ${r.problem}` };
  const bits = [];
  if (r.ahead) bits.push(`${r.ahead} commit(s) waiting to push`);
  if (r.behind) bits.push(`${r.behind} commit(s) on GitHub not deployed`);
  if (r.dirty) bits.push(`${r.dirty} uncommitted file(s)`);
  if (r.branch && r.branch !== "main") bits.push(`on branch ${r.branch}`);
  return { level: "up", line: `${bits.length ? "📦" : "✅"} ${name} \`${short(r.head)}\` ${bits.length ? bits.join(", ") : "backed up"}` };
}

// Socket + freshness check for one heartbeat part.
function heartbeatLine(hb, part, label, now) {
  if (!hb || ageMs(hb.ts, now) > HB_STALE_MS) return { level: "down", line: `🔴 ${label} heartbeat stale (hung?)` };
  const p = hb.parts && hb.parts[part];
  if (!p || p.connected === false) return { level: "down", line: `🔴 ${label} Slack connection down` };
  return { level: "up", line: `🟢 ${label} Slack connected` };
}

function snapshotAgent(key, input, now = Date.now()) {
  const a = AGENTS[key];
  const lines = [];
  let level = "up";
  let reason = null;
  const add = (l) => {
    lines.push(l.line);
    if (l.level === "down" && !reason) reason = l.line.replace(/^\S+\s/, "");
    if (l.level !== "stopped") level = worst(level, l.level);
  };
  const svc = (label) => input.services[label] || { info: { loaded: false } };
  const isRunning = (label) => !svc(label).disabled && svc(label).info && svc(label).info.state === "running";
  let stopped = false;

  if (key === "air") {
    const h = input.host || {};
    add({ level: "up", line: `🖥️ up ${h.bootAt ? dur(now - h.bootAt) : "?"}` });
    const gb = (h.freeBytes || 0) / 1e9;
    add({ level: gb < 10 ? "degraded" : "up", line: `${gb < 10 ? "🟡" : "💾"} ${gb.toFixed(0)} GB free` });
    const off = input.offsite && Date.parse(input.offsite.at);
    if (!off) add({ level: "degraded", line: "🟡 no copy to the Mac yet" });
    else {
      const old = now - off > 48 * 3600e3;
      add({ level: old ? "degraded" : "up", line: `${old ? "🟡" : "🗄️"} last copy to the Mac ${hhmm(off)} (${dur(now - off)} ago)` });
    }
  } else if (key === "da") {
    for (const label of a.services) add(serviceLine(nameOf(label), svc(label).info, { disabled: svc(label).disabled, now, startedAt: svc(label).startedAt }));
    if (a.heartbeat && isRunning("com.mioda.server")) add(heartbeatLine(input.hb, "da", "DA", now));
    const tu = input.toolUptime || {};
    if (tu.claude_oauth && tu.claude_oauth.status === "down") add({ level: "degraded", line: "🟡 Claude auth failing (DA is on the backup)" });
    if (tu.nova && tu.nova.status === "down") add({ level: "degraded", line: "🟡 Nova session logged out" });
    for (const label of a.scheduled) {
      const s = input.scheduled[label] || { info: { loaded: false } };
      add(scheduledLine(nameOf(label), s.info, { lastRunAt: s.lastRunAt, now }));
    }
    for (const name of a.repos) add(repoLine(name, input.repos[name]));
    stopped = !!svc("com.mioda.server").disabled;
  } else if (key === "success") {
    if (input.flagSet) { stopped = true; lines.push("⏸️ Success app and poller are off (the DA keeps running)"); }
    else if (!isRunning("com.mioda.server")) add({ level: "down", line: "🔴 the DA server isn't running" });
    else {
      const hbl = heartbeatLine(input.hb, "success", "Success", now);
      add(hbl);
      if (hbl.level === "up" || /connection/.test(hbl.line)) {
        const poll = input.hb.parts && input.hb.parts.successPoll;
        const age = poll ? ageMs(poll.at, now) : Infinity;
        if (age > SUCCESS_POLL_STALE_MS) add({ level: "degraded", line: `🟡 last HubSpot poll ${Number.isFinite(age) ? `${dur(age)} ago` : "never"}` });
        else add({ level: "up", line: `🟢 last HubSpot poll ${hhmm(Date.parse(poll.at))}` });
        if (poll && poll.ok === false) add({ level: "degraded", line: `🟡 last poll failed: ${poll.error}` });
      }
    }
  } else if (key === "tme") {
    const label = "com.mioda.sales-advisor";
    add(serviceLine("sales-advisor", svc(label).info, { disabled: svc(label).disabled, now, startedAt: svc(label).startedAt }));
    if (isRunning(label)) add(heartbeatLine(input.hb, "slack", "TME", now));
    const r = input.repos["sales-advisor"];
    if (r && r.head) lines.push(`📌 running \`${short(r.head)}\`${r.headSubject ? ` ${r.headSubject}` : ""}`);
    if (input.deploy) lines.push(`🚀 last deploy \`${short(input.deploy.sha)}\` by ${input.deploy.by} (${input.deploy.via}) ${hhmm(Date.parse(input.deploy.at))}`);
    add(repoLine("sales-advisor", r));
    stopped = !!svc(label).disabled;
  }

  const targets = {};
  const pending = [];
  for (const name of a.repos || []) {
    const r = input.repos[name];
    if (r && r.behind > 0 && r.originMain && !r.problem) {
      targets[name] = r.originMain;
      for (const c of r.pending || []) pending.push({ repo: name, ...c });
    }
  }
  return {
    key, title: a.title, level: stopped ? "stopped" : level, reason, lines, targets, pending,
    stoppedBy: input.stopped || null, buttons: a.buttons, checkedAt: now,
  };
}

const DOT = { up: "🟢", degraded: "🟡", down: "🔴", stopped: "⏸️" };
const confirm = (title, text, ok) => ({
  title: { type: "plain_text", text: title.slice(0, 100) },
  text: { type: "mrkdwn", text: text.slice(0, 300) },
  confirm: { type: "plain_text", text: ok.slice(0, 30) },
  deny: { type: "plain_text", text: "Cancel" },
});

function buttonsFor(s) {
  const out = [];
  const value = (extra = {}) => JSON.stringify({ agent: s.key, ...extra });
  if (s.buttons.includes("restart")) {
    out.push({
      type: "button", action_id: "ops_restart", text: { type: "plain_text", text: "Restart" }, value: value(),
      confirm: confirm(`Restart ${s.title}?`, s.key === "success"
        ? "This restarts the whole Mio DA server (the Success Assistant runs inside it). Anything the DA is doing right now is cut off."
        : `${s.title} goes offline for a few seconds.`, "Restart"),
    });
  }
  if (s.buttons.includes("deploy") && Object.keys(s.targets).length) {
    const list = s.pending.slice(0, 5).map((c) => `• ${s.key === "da" ? `${c.repo} ` : ""}\`${c.sha}\` ${c.subject}`).join("\n");
    const more = s.pending.length > 5 ? `\n…and ${s.pending.length - 5} more` : "";
    out.push({
      type: "button", action_id: "ops_deploy", style: "primary", text: { type: "plain_text", text: `Deploy latest (${s.pending.length})` },
      value: value({ targets: s.targets }),
      confirm: confirm(`Deploy to ${s.title}?`, `${list}${more}`, "Deploy"),
    });
  }
  if (s.buttons.includes("stop")) {
    out.push(s.level === "stopped"
      ? { type: "button", action_id: "ops_start", style: "primary", text: { type: "plain_text", text: "Start" }, value: value() }
      : { type: "button", action_id: "ops_stop", style: "danger", text: { type: "plain_text", text: "Stop" }, value: value(),
          confirm: confirm(`Stop ${s.title}?`, "It stays off, even after a reboot, until someone presses Start.", "Stop") });
  }
  return out;
}

function renderAgent(s) {
  const head = `${DOT[s.level]} *${s.title}*${s.level === "stopped" && s.stoppedBy ? ` · stopped by ${s.stoppedBy.by} ${hhmm(s.stoppedBy.at)}` : ""}`;
  const blocks = [{ type: "section", text: { type: "mrkdwn", text: [head, ...s.lines].join("\n").slice(0, 3000) } }];
  const actions = buttonsFor(s);
  if (actions.length) blocks.push({ type: "actions", block_id: `ops_${s.key}`, elements: actions });
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `checked ${hhmm(s.checkedAt)}` }] });
  return { text: `${DOT[s.level]} ${s.title}`, blocks };
}

// Hash without the "checked" line, so a clock tick alone doesn't force an edit.
const renderHash = (r) => crypto.createHash("sha1").update(JSON.stringify(r.blocks.slice(0, -1))).digest("hex");

module.exports = { dur, hhmm, serviceLine, scheduledLine, repoLine, snapshotAgent, renderAgent, renderHash };
```

**Step 4: Run it**

Run: `node --test src/ops/status.test.js`
Expected: PASS (10 tests). If the "stopped TME" test fails on `ops_restart` being present: that's intended (Restart is offered while stopped and `restartAndWait` skips a stopped job); adjust nothing.

**Step 5: Commit**

```bash
git add src/ops/status.js src/ops/status.test.js
git commit -m "ops: status snapshots and Block Kit rendering for #mio-agent-logs"
git push
```

### Task 25: Real collectors and a print command

**Files:**
- Modify: `src/ops/status.js` (add `gather` + CLI)

**Step 1: Add `gather` (append above `module.exports`)**

```js
const fs = require("fs");
const path = require("path");
const { run } = require("./sh");
const lcReal = require("./launchctl");
const { readHeartbeat } = require("./heartbeat");
const { paths, readJson } = require("./paths");

function procStart(pid) {
  const t = Date.parse(run("/bin/ps", ["-o", "lstart=", "-p", String(pid)]).out);
  return Number.isFinite(t) ? t : null;
}
function mtime(p) { try { return p ? fs.statSync(p).mtimeMs : null; } catch { return null; } }
function hostInfo() {
  const boot = run("/usr/sbin/sysctl", ["-n", "kern.boottime"]).out.match(/sec = (\d+)/);
  const row = (run("/bin/df", ["-k", "/System/Volumes/Data"]).out.split("\n")[1] || "").trim().split(/\s+/);
  return { bootAt: boot ? Number(boot[1]) * 1000 : null, freeBytes: Number(row[3] || 0) * 1024 };
}

// Everything snapshotAgent needs for one agent, read from the live Air.
function gather(key, { stopped, lc = lcReal } = {}) {
  const a = AGENTS[key];
  const disabled = lc.disabledSet();
  const labels = new Set([...(a.services || []), ...((a.control && a.control.restart) || []), ...((a.control && a.control.stop) || [])]);
  const services = {};
  for (const l of labels) {
    const info = lc.print(l);
    services[l] = { info, disabled: disabled.has(l), startedAt: info.pid ? procStart(info.pid) : null };
  }
  const scheduled = {};
  for (const l of a.scheduled || []) {
    const info = lc.print(l);
    scheduled[l] = { info, lastRunAt: mtime(info.stdoutPath) };
  }
  return {
    services, scheduled,
    hb: a.heartbeat ? readHeartbeat(a.heartbeat.file) : null,
    repos: readJson(paths().REPOS_STATE, {}),
    flagSet: !!(a.control && a.control.flag && fs.existsSync(a.control.flag)),
    stopped,
    toolUptime: key === "da" ? readJson(path.join(process.env.HOME, "mio-da-server", "data", "tool-uptime-state.json"), {}) : {},
    host: key === "air" ? hostInfo() : null,
    offsite: key === "air" ? readJson(paths().OFFSITE, null) : null,
    deploy: readJson(paths().DEPLOYS, {})[key] || null,
  };
}

// node src/ops/status.js   -> prints every status message as text (no Slack)
if (require.main === module) {
  for (const key of require("./repos").ORDER) {
    const s = snapshotAgent(key, gather(key));
    console.log(`\n${renderAgent(s).blocks[0].text.text}\n  buttons: ${buttonsFor(s).map((b) => b.action_id).join(", ") || "none"}`);
  }
}
```
Export `gather` and `buttonsFor` too:
`module.exports = { dur, hhmm, serviceLine, scheduledLine, repoLine, snapshotAgent, renderAgent, renderHash, buttonsFor, gather };`

**Step 2: Run the unit tests (nothing should break)**

Run: `node --test src/ops/*.test.js`
Expected: PASS.

**Step 3: Commit, push, deploy, print the live status on the Air**

```bash
git add src/ops/status.js && git commit -m "ops: live collectors and a text preview of the status messages" && git push
ssh mio-air '~/bin/deploy mio-da-server && ~/.local/node/bin/node ~/mio-da-server/src/ops/status.js'
```
Expected: four blocks of text matching reality: Air uptime and disk; every DA job up; Success connected with a recent poll; TME up and connected. Investigate anything red before going on (it's either a real problem or a collector bug).

### Task 26: Create the Mio Agent Ops Slack app (Brandon)

**Files:**
- Create: `src/ops/agent-ops-manifest.yaml`

**Step 1: The manifest**

```yaml
# Slack app for the #mio-agent-logs status messages and buttons (src/ops/agentOps.js).
# Create at https://api.slack.com/apps -> Create New App -> From a manifest -> True North Results.
display_information:
  name: Mio Agent Ops
  description: Uptime monitor and Restart/Deploy/Stop buttons for the agents on the Air.
  background_color: "#2c3e50"
features:
  bot_user:
    display_name: Mio Agent Ops
    always_online: false
oauth_config:
  scopes:
    bot:
      - chat:write
settings:
  interactivity:
    is_enabled: true
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
```

Commit and push it:
```bash
git add src/ops/agent-ops-manifest.yaml && git commit -m "ops: Slack manifest for Mio Agent Ops" && git push
```

**Step 2: Brandon creates the app** (hand him these steps)

1. https://api.slack.com/apps → **Create New App** → **From a manifest** → workspace **True North Results** → paste the YAML → **Create**.
2. **Install to Workspace** → **Allow**. Copy the **Bot User OAuth Token** (`xoxb-…`).
3. **Basic Information** → **App-Level Tokens** → **Generate Token and Scopes** → name `socket`, scope `connections:write` → copy the `xapp-…` token.
4. In `#mio-agent-logs`: `/invite @Mio Agent Ops`.
5. Decide on the channel: it is **public** today (C0C71HWMYP7). The design assumed private, since DA commit messages and deploy results post there. Recommend: channel settings → **Change to a private channel**, then make sure Brandon and the bot are members (Rashid joins later).

**Step 3: Brandon puts the tokens on the Air** (copy-paste one-liner, hidden input)

```bash
printf "bot token (xoxb): "; read -rs B; echo; printf "app token (xapp): "; read -rs A; echo; printf 'OPS_SLACK_BOT_TOKEN=%s\nOPS_SLACK_APP_TOKEN=%s\nOPS_CHANNEL=C0C71HWMYP7\n' "$B" "$A" | ssh mio-air 'cd ~/mio-da-server && cp .env .env.bak-ops-$(date +%Y%m%dT%H%M%S) && sed -i "" -E "/^OPS_(SLACK_BOT_TOKEN|SLACK_APP_TOKEN|CHANNEL)=/d" .env && cat >> .env && chmod 600 .env && echo saved'; unset A B
```
Expected: `saved`.

**Step 4: Verify the token**

```bash
ssh mio-air 'cd ~/mio-da-server && ~/.local/node/bin/node -e "require(\"./src/env\"); fetch(\"https://slack.com/api/auth.test\",{method:\"POST\",headers:{Authorization:\"Bearer \"+process.env.OPS_SLACK_BOT_TOKEN}}).then(r=>r.json()).then(d=>console.log(d.ok,d.team,d.user))"'
```
Expected: `true True North Results mio_agent_ops` (the user name may differ slightly).

### Task 27: The Ops bot (status messages, event replies, down/up notices)

**Files:**
- Create: `src/ops/agentOps.js`
- Create: `launchd/com.mioda.ops.plist`

**Step 1: `src/ops/agentOps.js` (buttons arrive in Task 28; this file is complete for messages)**

```js
"use strict";
// Mio Agent Ops: the status messages in #mio-agent-logs and their buttons.
// Runs as launchd com.mioda.ops, separate from every agent it watches, so a
// hung agent can still be restarted from Slack. Posts the event spool
// (src/ops/events.js) as thread replies. Design: docs/plans/2026-10-06-air-github-backup-design.md
require("../env");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { App } = require("@slack/bolt");
const events = require("./events");
const lc = require("./launchctl");
const flags = require("./flags");
const { restartAndWait } = require("./restart");
const { AGENTS, ORDER, canPress, mentionsFor } = require("./repos");
const { gather, snapshotAgent, renderAgent, renderHash, dur } = require("./status");
const { paths, readJson, writeJson } = require("./paths");

const CHANNEL = process.env.OPS_CHANNEL;
const DEPLOY_JS = path.join(__dirname, "deploy.js");
const EDIT_EVERY_MS = 15 * 60 * 1000;
const log = (m) => console.log(new Date().toISOString(), "[ops]", m);

if (!process.env.OPS_SLACK_BOT_TOKEN || !process.env.OPS_SLACK_APP_TOKEN || !CHANNEL) {
  log("OPS_SLACK_BOT_TOKEN, OPS_SLACK_APP_TOKEN and OPS_CHANNEL must be set in .env");
  process.exit(78);
}

const app = new App({ token: process.env.OPS_SLACK_BOT_TOKEN, appToken: process.env.OPS_SLACK_APP_TOKEN, socketMode: true, logLevel: "error" });
const web = app.client;

let state = { messages: {}, render: {}, levels: {}, downRuns: {}, downSince: {}, stopped: {}, ...readJson(paths().OPS_STATE, {}) };
if (state.channel && state.channel !== CHANNEL) state = { ...state, messages: {}, render: {} }; // new channel: post fresh messages
state.channel = CHANNEL;
const save = () => writeJson(paths().OPS_STATE, state);
const deployRunning = () => fs.existsSync(paths().DEPLOY_LOCK);
const titleOf = (key) => AGENTS[key].title;

async function post(key, r) {
  const res = await web.chat.postMessage({ channel: CHANNEL, text: r.text, blocks: r.blocks });
  state.messages[key] = res.ts;
  save();
}

// Down must be seen on two checks in a row (a deploy restart is a few seconds),
// and is never announced while a deploy holds the lock.
function noteTransition(key, snap) {
  if (snap.level === "down") {
    state.downRuns[key] = (state.downRuns[key] || 0) + 1;
    if (state.downRuns[key] >= 2 && state.levels[key] !== "down" && !deployRunning()) {
      state.levels[key] = "down";
      state.downSince[key] = Date.now();
      events.emit({ agent: key, level: "fail", text: `🔴 ${titleOf(key)} is down: ${snap.reason || "see the status message"}` });
    }
    return;
  }
  state.downRuns[key] = 0;
  if (state.levels[key] === "down" && snap.level !== "stopped") {
    const was = state.downSince[key];
    events.emit({ agent: key, level: "info", text: `🟢 ${titleOf(key)} is back up${was ? ` (down for ${dur(Date.now() - was)})` : ""}` });
  }
  state.levels[key] = snap.level;
}

let refreshing = false;
async function refresh({ force = false } = {}) {
  if (refreshing) return;
  refreshing = true;
  try {
    for (const key of ORDER) {
      try {
        const snap = snapshotAgent(key, gather(key, { stopped: state.stopped[key] }));
        noteTransition(key, snap);
        const r = renderAgent(snap);
        const hash = renderHash(r);
        const last = state.render[key] || {};
        if (!state.messages[key]) await post(key, r);
        else if (force || last.hash !== hash || Date.now() - (last.at || 0) >= EDIT_EVERY_MS) {
          try { await web.chat.update({ channel: CHANNEL, ts: state.messages[key], text: r.text, blocks: r.blocks }); }
          catch (e) {
            const code = (e.data && e.data.error) || e.message;
            if (/message_not_found|cant_update_message/.test(code)) await post(key, r); // someone deleted it
            else throw e;
          }
        } else continue;
        state.render[key] = { hash, at: Date.now() };
      } catch (e) { log(`refresh ${key}: ${e.message}`); }
    }
    save();
  } finally { refreshing = false; }
}

let draining = false;
async function drain() {
  if (draining) return;
  draining = true;
  try {
    for (const { file, event } of events.pending()) {
      const parent = state.messages[event.agent] || state.messages.da;
      if (!parent) return; // status messages not posted yet
      const fail = event.level === "fail";
      const ping = fail ? `${mentionsFor(event.agent).map((u) => `<@${u}>`).join(" ")} ` : "";
      try {
        await web.chat.postMessage({
          channel: CHANNEL, thread_ts: parent, reply_broadcast: fail, text: ping + event.text,
          ...(event.blocks ? { blocks: event.blocks } : {}),
          ...(event.attachments ? { attachments: event.attachments } : {}),
        });
        events.done(file);
      } catch (e) { log(`drain: ${e.message}`); return; }
    }
  } finally { draining = false; }
}

// --- buttons (Task 28) ---

(async () => {
  await app.start();
  log(`connected; status messages in ${CHANNEL}`);
  await refresh({ force: true });
  await drain();
  setInterval(() => refresh().catch((e) => log(`refresh: ${e.message}`)), 60 * 1000);
  setInterval(() => drain().catch((e) => log(`drain: ${e.message}`)), 10 * 1000);
})().catch((e) => { log(`startup failed: ${e.message}`); process.exit(1); });
```

**Step 2: `launchd/com.mioda.ops.plist`**

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<!-- Mio Agent Ops: #mio-agent-logs status messages + buttons (src/ops/agentOps.js). -->
<dict>
    <key>Label</key>
    <string>com.mioda.ops</string>
    <key>ProgramArguments</key>
    <array>
        <string>/Users/brandon/.local/node/bin/node</string>
        <string>src/ops/agentOps.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/Users/brandon/mio-da-server</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/Users/brandon/.local/node/bin:/Users/brandon/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>30</integer>
    <key>StandardOutPath</key>
    <string>/Users/brandon/.mioda-ops/ops.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/brandon/.mioda-ops/ops.log</string>
</dict>
</plist>
```

**Step 3: Syntax check, commit, deploy**

```bash
node --check src/ops/agentOps.js
git add src/ops/agentOps.js launchd/com.mioda.ops.plist && git commit -m "ops: Mio Agent Ops bot (status messages, thread replies, down/up notices)" && git push
ssh mio-air '~/bin/deploy mio-da-server'
```

**Step 4: Rehearse in a scratch channel first**

Brandon creates a private scratch channel (e.g. `#mio-ops-test`), invites the bot and gives you its ID. Then:
```bash
ssh mio-air 'cd ~/mio-da-server && sed -i "" -E "s/^OPS_CHANNEL=.*/OPS_CHANNEL=<scratch-id>/" .env && cp launchd/com.mioda.ops.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/502 ~/Library/LaunchAgents/com.mioda.ops.plist; sleep 20; tail -5 ~/.mioda-ops/ops.log'
```
Expected: `connected; status messages in <scratch-id>`. In Slack: four messages (Air, Mio DA, Success Assistant, TME Support Assistant) with the right dots; the queued events (TME deploy from Task 22, nova-tools notes) appear as thread replies. Check the TME deploy reply has the commit list and a log tail, and that a DA reply has no log tail.

**Step 5: Prove down/up notices**

```bash
ssh mio-air 'launchctl kill SIGKILL gui/502/com.mioda.sales-advisor'
```
Expected: launchd restarts it within ~30 s (ThrottleInterval). Usually no "down" notice (it must be seen down on two checks a minute apart). To see the notice path, stop it for 3 minutes: `ssh mio-air 'launchctl bootout gui/502/com.mioda.sales-advisor; sleep 150; launchctl bootstrap gui/502 ~/Library/LaunchAgents/com.mioda.sales-advisor.plist'`. Expected: a broadcast `🔴 TME Support Assistant is down: sales-advisor not loaded` pinging Brandon and Rashid (in the scratch channel Rashid isn't there; that's fine), then `🟢 … is back up (down for 2m)`.

**Step 6: Move to `#mio-agent-logs`**

```bash
ssh mio-air 'cd ~/mio-da-server && sed -i "" -E "s/^OPS_CHANNEL=.*/OPS_CHANNEL=C0C71HWMYP7/" .env && launchctl kickstart -k gui/502/com.mioda.ops; sleep 20; tail -3 ~/.mioda-ops/ops.log'
```
Expected: four fresh status messages in `#mio-agent-logs`. Brandon pins them (message ⋯ → Pin to channel) in order: Air, Mio DA, Success Assistant, TME Support Assistant. Brandon can archive the scratch channel.

### Task 28: Buttons

**Files:**
- Modify: `src/ops/agentOps.js` (replace the `// --- buttons (Task 28) ---` line)

**Step 1: Add the handlers**

Replace `// --- buttons (Task 28) ---` with:
```js
// Deploys run in their own process group so a deploy that restarts com.mioda.ops survives it.
function spawnDeploy(args, who) {
  const out = fs.openSync(path.join(paths().OPS_HOME, "deploy.log"), "a");
  const child = spawn(process.execPath, [DEPLOY_JS, ...args, "--by", who, "--via", "button"], {
    cwd: path.join(__dirname, "..", ".."), detached: true, stdio: ["ignore", out, out],
    env: { HOME: process.env.HOME, USER: process.env.USER, PATH: `${path.dirname(process.execPath)}:${process.env.HOME}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin` },
  });
  child.unref();
}

async function restartAgent(key) {
  const results = [];
  for (const label of AGENTS[key].control.restart) results.push(await restartAndWait(label, { lc }));
  return results;
}

function stopAgent(key, who) {
  const c = AGENTS[key].control;
  if (c.flag) { flags.set(c.flag, { by: who, at: new Date().toISOString() }); lc.kickstart(c.restart[0]); }
  else for (const l of c.stop) lc.stop(l);
}

function startAgent(key) {
  const c = AGENTS[key].control;
  if (c.flag) { flags.clear(c.flag); lc.kickstart(c.restart[0]); }
  else for (const l of c.stop) lc.start(l);
}

app.action(/^ops_(restart|deploy|stop|start)$/, async ({ ack, body, action, respond }) => {
  await ack();
  const kind = action.action_id.slice("ops_".length);
  let v = {};
  try { v = JSON.parse(action.value || "{}"); } catch {}
  const key = v.agent;
  const user = body.user && body.user.id;
  const who = (body.user && (body.user.name || body.user.username)) || user;
  if (!AGENTS[key] || !canPress(user, key)) {
    await respond({ response_type: "ephemeral", replace_original: false, text: "Not allowed. These buttons only work for the people who look after this agent." });
    return;
  }
  const say = (text, level = "info") => events.emit({ agent: key, level, text });
  log(`button ${kind} ${key} by ${who}`);
  try {
    if (kind === "restart") {
      say(`🔄 Restart requested by ${who}`);
      await drain();
      const res = await restartAgent(key);
      const bad = res.filter((r) => !r.ok);
      say(bad.length
        ? `🔴 ${titleOf(key)} did not come back after a restart by ${who}`
        : `🟢 ${titleOf(key)} back up in ${Math.max(...res.map((r) => r.secs || 0))} s (restarted by ${who})`, bad.length ? "fail" : "info");
    } else if (kind === "deploy") {
      const args = Object.entries(v.targets || {}).map(([repo, sha]) => `${repo}@${sha}`);
      if (!args.length) say(`Nothing to deploy (pressed by ${who})`);
      else { say(`🚀 Deploy requested by ${who}`); spawnDeploy(args, who); }
    } else if (kind === "stop") {
      stopAgent(key, who);
      state.stopped[key] = { by: who, at: Date.now() };
      save();
      say(`⏸️ ${titleOf(key)} stopped by ${who}. It stays off, even after a reboot, until someone presses Start.`);
    } else if (kind === "start") {
      startAgent(key);
      delete state.stopped[key];
      save();
      say(`▶️ ${titleOf(key)} started by ${who}`);
    }
  } catch (e) { say(`⚠️ ${kind} failed: ${e.message}`, "fail"); }
  await drain();
  await refresh({ force: true });
});
```

**Step 2: Syntax check, unit tests, commit, deploy**

```bash
node --check src/ops/agentOps.js && node --test src/ops/*.test.js
git add src/ops/agentOps.js && git commit -m "ops: Restart, Deploy latest and Stop/Start buttons" && git push
ssh mio-air '~/bin/deploy mio-da-server'
```
Expected: the deploy reply in the Mio DA thread lists `com.mioda.server back up…`, and the Ops bot restarts itself last (status messages refresh within a minute).

**Step 3: Live button checks (Brandon presses, you watch `~/.mioda-ops/ops.log`)**

1. TME **Restart** → confirm → thread: `🔄 Restart requested by brandon`, then `🟢 TME Support Assistant back up in N s`.
2. TME **Stop** → confirm → message shows `⏸️ … stopped by brandon`, **Start** replaces Stop. `ssh mio-air 'launchctl print-disabled gui/502 | grep sales-advisor'` → `disabled`. **Start** → back to 🟢.
3. (DEFERRED with the Success Assistant) Success **Stop** → `data/success.disabled` exists, DA restarted, Success shows stopped, Mio DA still 🟢. **Start** → flag gone, Success 🟢 after the DA restart.
4. (DEFERRED: Rashid) Ask Rashid to press a **Mio DA** button → he sees the ephemeral "Not allowed". A TME button works for him.
5. Deploy button: covered in Task 34.

---

## Phase 7: Move the noise

### Task 29: TME alerts, heartbeat and back-online notices go to its thread

Work in `~/Documents/Projects/sales-advisor` on the Mac.

**Files:**
- Create: `lib/ops-event.js`
- Modify: `sales-advisor/health.js` (three `slack.postMessage(config.alertChannel, …)` calls, around lines 49, 132, 257)
- Test: `tests/advisor-ops-event.test.js`
- Modify: `package.json` (test chain + `export OPS_SPOOL_DIR=`)

**Step 1: Write the failing test**

`tests/advisor-ops-event.test.js`:
```js
/**
 * Ops messages (alerts, the daily heartbeat, back-online) go to the TME thread
 * in #mio-agent-logs through the Mio Agent Ops spool when OPS_SPOOL_DIR is set,
 * and to the alert channel as before when it isn't.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { emitOpsEvent } = require('../lib/ops-event');

// No spool: the caller must fall back to Slack.
assert.strictEqual(emitOpsEvent({ agent: 'tme', text: 'x' }, { dir: '' }), false);

// A spool: one owner-only JSON file, no temp file left.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adv-ev-'));
assert.strictEqual(emitOpsEvent({ agent: 'tme', level: 'fail', text: 'stale poll', attachments: [{ color: '#d64545' }] }, { dir }), true);
const files = fs.readdirSync(dir);
assert.strictEqual(files.length, 1);
assert.ok(!files[0].startsWith('.'));
const ev = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
assert.strictEqual(ev.agent, 'tme');
assert.strictEqual(ev.level, 'fail');
assert.strictEqual(ev.text, 'stale poll');
assert.strictEqual(ev.attachments[0].color, '#d64545');
assert.ok(ev.at);
assert.strictEqual(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);

// health.js routes through it: with a spool set, nothing is posted to Slack.
(async () => {
  const spool = fs.mkdtempSync(path.join(os.tmpdir(), 'adv-spool-'));
  process.env.OPS_SPOOL_DIR = spool;
  process.env.ADVISOR_HEARTBEAT_HOUR = '25';
  const beat = path.join(spool, '..', `beat-${process.pid}`);
  process.env.ADVISOR_BEAT_PATH = beat;
  fs.writeFileSync(beat, String(Date.now() - 2 * 3600e3)); // "down for 2 hours"
  const config = require('../sales-advisor/config');
  config.channel = 'C_TEST_CARDS';
  config.alertChannel = 'C_TEST_ALERTS';
  const slack = require('../sales-advisor/slack');
  const posted = [];
  slack.postMessage = async (ch, msg) => { posted.push(ch); return { ok: true }; };
  const health = require('../sales-advisor/health');
  await health.reportDowntimeOnStart({ log: () => {} });
  assert.deepStrictEqual(posted, [], 'nothing went to the alert channel');
  const evs = fs.readdirSync(spool).map((f) => JSON.parse(fs.readFileSync(path.join(spool, f), 'utf8')));
  assert.strictEqual(evs.length, 1);
  assert.match(evs[0].text, /is back/);
  console.log('advisor-ops-event: ok');
})().catch((e) => { console.error(e); process.exit(1); });
```
Checked 2026-10-06: `reportDowntimeOnStart({ log })` (health.js:71) posts the back-online notice when the beat is older than `OFFLINE_AFTER_MS` (max of 3 polls and 10 minutes) and makes no network calls of its own, so a 2-hour-old beat triggers exactly one `postBackOnline`.

**Step 2: Run it**

Run: `node tests/advisor-ops-event.test.js`
Expected: FAIL, `Cannot find module '../lib/ops-event'`.

**Step 3: Implement `lib/ops-event.js`**

```js
/**
 * Hands an operational message (alert, daily heartbeat, back-online) to the
 * Mio Agent Ops bot on the Air, which posts it in the TME thread in
 * #mio-agent-logs. Same format as mio-da-server/src/ops/events.js: one JSON
 * file per event in OPS_SPOOL_DIR, deleted once posted. Returns false when no
 * spool is configured (or it can't be written), so callers fall back to Slack.
 */
const fs = require('fs');
const path = require('path');

function emitOpsEvent(event, { dir = process.env.OPS_SPOOL_DIR } = {}) {
  if (!dir) return false;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
    const tmp = path.join(dir, `.${name}`);
    fs.writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), level: 'info', ...event }), { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, name));
    return true;
  } catch (e) {
    console.error('[advisor] ops event not written, falling back to Slack:', e.message);
    return false;
  }
}

module.exports = { emitOpsEvent };
```

**Step 4: Route `health.js` through it**

Near the other requires at the top of `sales-advisor/health.js`, add:
```js
const { emitOpsEvent } = require('../lib/ops-event');

// On the Air, ops messages go to the TME thread in #mio-agent-logs
// (OPS_SPOOL_DIR); anywhere else, to the alert channel as before.
async function postAlert(message, level) {
  if (emitOpsEvent({ agent: 'tme', level, ...message })) return;
  await slack.postMessage(config.alertChannel, message);
}
```
Then change the three calls:
- In `postBackOnline`: `await slack.postMessage(config.alertChannel, {` → `await postAlert({`, and close it with `}, 'info');` instead of `});`.
- In the alert sender (inside `try {`): `await slack.postMessage(config.alertChannel, {` → `await postAlert({`, closing `}, 'fail');`.
- In the daily heartbeat: `await slack.postMessage(config.alertChannel, {` → `await postAlert({`, closing `}, 'info');`.

Run: `grep -n "config.alertChannel" sales-advisor/health.js`
Expected: one line only, inside `postAlert`.

**Step 5: Test chain**

In `package.json`'s `test` script: add `export OPS_SPOOL_DIR= && ` right after `export ADVISOR_SUPPRESS_PAID_FOR_SUMMIT= && ` (so a host `.env` can't send test alerts to the real spool), and add `node tests/advisor-ops-event.test.js && ` right after `node tests/advisor-notices.test.js && `. Add `OPS_SPOOL_DIR` to the `//test-flags` comment's list.

**Step 6: Run the suite**

Run: `npm test 2>&1 | tail -3`
Expected: green, including `advisor-ops-event: ok`. `advisor-health.test.js` must still pass (it doesn't set `OPS_SPOOL_DIR`, so it still sees `slack.postMessage` calls).

**Step 7: Commit, push, set the spool on the Air, deploy via `live`**

```bash
git add lib/ops-event.js sales-advisor/health.js tests/advisor-ops-event.test.js package.json
git commit -m "Alerts, the daily heartbeat and back-online notices go to #mio-agent-logs on the Air"
git push origin main
ssh mio-air 'cd ~/sales-advisor && cp .env .env.bak-spool-$(date +%Y%m%dT%H%M%S) && sed -i "" -E "/^OPS_SPOOL_DIR=/d" .env && echo "OPS_SPOOL_DIR=/Users/brandon/.mioda-ops/events" >> .env && chmod 600 .env'
git push origin main:live
```
Expected: within ~2 minutes the TME thread shows the deploy reply. The next daily heartbeat (after `ADVISOR_HEARTBEAT_HOUR` ET) lands in the TME thread, not in `#tme-sales-advisor`.

### Task 30: Write-guard and egress alerts go to the DA thread

Work in `~/Documents/Projects/air/nova-tools` on the Mac.

**Files:**
- Modify: `da-shims/_alert.sh` (the block from `TOK=$(grep` to the `curl … &` line)

**Step 1: Replace the Slack post with an event, keeping the old post as fallback**

Insert just before `TOK=$(grep -E '^SLACK_BOT_TOKEN=' …`:
```bash
# Since 2026-10-06 these go to the Mio DA thread in #mio-agent-logs (Mio Agent
# Ops event spool). The direct channel post below is the fallback.
NODE="$HOME/.local/node/bin/node"; EV="$HOME/mio-da-server/src/ops/events.js"
if [ -x "$NODE" ] && [ -f "$EV" ] && "$NODE" "$EV" emit da fail "🛑 DA GitHub WRITE blocked + logged (read-only policy): $*" >/dev/null 2>&1; then exit 0; fi
```

**Step 2: Test without paging anyone**

```bash
git add da-shims/_alert.sh && git commit -m "Write-guard alerts go to the Mio DA thread in #mio-agent-logs" && git push
ssh mio-air '~/bin/deploy nova-tools && OPS_HOME=/tmp/ops-alert-test ~/nova-tools/da-shims/_alert.sh write "git push (test)"; cat /tmp/ops-alert-test/events/*.json; rm -rf /tmp/ops-alert-test'
```
Expected: one event JSON with `"agent":"da","level":"fail"` and the test text, and nothing posted to Slack (the test used a scratch `OPS_HOME`).

---

## Phase 8: SSH lockdown

### Task 31: Key-only SSH on the Air (Brandon runs the sudo part)

**Step 1: Confirm the include line exists**

Run: `ssh mio-air 'grep -n "^Include" /etc/ssh/sshd_config; ls /etc/ssh/sshd_config.d/'`
Expected: `Include /etc/ssh/sshd_config.d/*` and `100-macos.conf`. A lower number is read first and wins, hence `010-`.

**Step 2: Brandon, in a terminal that stays open the whole time:**

```bash
ssh mio-air-ts
sudo tee /etc/ssh/sshd_config.d/010-mioda.conf >/dev/null <<'EOF'
# Key-only SSH for the Air (docs/plans/2026-10-06-air-github-backup-design.md).
# Read before 100-macos.conf, so these win.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers brandon
EOF
sudo sshd -t && sudo sshd -T | grep -E '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin|allowusers) '
```
Expected: `passwordauthentication no`, `kbdinteractiveauthentication no`, `permitrootlogin no`, `allowusers brandon`. If Jamal also needs SSH, use `AllowUsers brandon jamal`.

macOS starts sshd per connection, so new connections use the new config; no restart.

**Step 3: From a second Mac terminal (keep the first open)**

```bash
ssh -o PreferredAuthentications=password,keyboard-interactive -o PubkeyAuthentication=no mio-air-ts true; echo "exit=$?"
ssh mio-air true && echo "key login OK"
```
Expected: `Permission denied (publickey).`, `exit=255`, then `key login OK`. If the key login fails, fix it from the still-open first session (`sudo rm /etc/ssh/sshd_config.d/010-mioda.conf`).

**Step 4: Tailscale rule (handoff to the membership.io tailnet admin)**

Send Brandon this text to forward:
> Please limit SSH (port 22) on the machine `membershipio-community-unsubscribe` (100.80.206.78) to brandon.b@membership.io. If the policy still has the default allow-all rule, that rule also lets everyone reach it, so it needs a narrower rule set. Please don't rename that machine or change its Funnel: the community unsubscribe links in sent emails depend on the hostname.

No commit.

---

## Phase 9: Restore

### Task 32: Restore kit and the restore test

**Files:**
- Create: `scripts/restore.sh`
- Create: `RESTORE.md`

**Step 1: `scripts/restore.sh`**

```bash
#!/bin/bash
# Rebuild the Air's agents on a new Mac from GitHub plus a nightly backup.
#   restore.sh <path/to/air.tgz> [--root DIR] [--start]
#   --root DIR  restore under DIR instead of $HOME (the restore test uses this)
#   --start     install the launchd jobs and start them (only on the real machine)
# See RESTORE.md for the prerequisites and the steps after this script.
set -euo pipefail
ARCHIVE="${1:?usage: restore.sh <air.tgz> [--root DIR] [--start]}"; shift
ROOT="$HOME"; START=0
while [ $# -gt 0 ]; do
  case "$1" in --root) ROOT="$2"; shift 2;; --start) START=1; shift;; *) echo "unknown arg: $1"; exit 2;; esac
done
REPOS="mio-da-server sales-advisor nova-tools mio-unsubscribe"
command -v node >/dev/null || { echo "Install Node 20 first (RESTORE.md, step 1)"; exit 1; }
umask 077
mkdir -p "$ROOT"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
tar -xzf "$ARCHIVE" -C "$TMP"

for r in $REPOS; do
  if [ -d "$ROOT/$r/.git" ]; then echo "$r already there, not cloning"; continue; fi
  # GitHub first; the bundle in the backup if GitHub is unavailable.
  git clone -q "https://github.com/bb-mio/$r.git" "$ROOT/$r" 2>/dev/null \
    || { echo "$r: GitHub clone failed, using the bundle"; git clone -q "$TMP/bundles/$r.bundle" "$ROOT/$r"; }
done

# Secrets and state back into place.
for p in mio-da-server/.env sales-advisor/.env mio-unsubscribe/.env mio-da-server/secrets mio-da-server/egress-proxy/certs nova-tools/.session mio-unsubscribe/queue .mioda-home mio-da-server/data; do
  [ -e "$TMP/$p" ] || continue
  mkdir -p "$ROOT/$(dirname "$p")"
  cp -Rp "$TMP/$p" "$ROOT/$(dirname "$p")/"
done
mkdir -p "$ROOT/mio-da-server/data"
cp -p "$TMP/state.db" "$ROOT/mio-da-server/data/state.db"

for r in $REPOS; do
  [ -f "$ROOT/$r/package-lock.json" ] || continue
  (cd "$ROOT/$r" && npm ci --no-audit --no-fund --silent) || echo "WARNING: npm ci failed in $r; fix it before starting services"
done
echo "Restored under $ROOT."

if [ "$START" = 1 ]; then
  mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.mioda-ops/events" && chmod 700 "$HOME/.mioda-ops"
  cp "$TMP"/Library/LaunchAgents/com.mioda.*.plist "$HOME/Library/LaunchAgents/"
  for p in "$HOME"/Library/LaunchAgents/com.mioda.*.plist; do launchctl bootstrap "gui/$(id -u)" "$p" 2>/dev/null || true; done
  echo "launchd jobs installed and started."
else
  echo "Services NOT started (pass --start on the real machine)."
fi
```

**Step 2: `RESTORE.md`**

```markdown
# Restoring the Air's agents on another Mac

Everything the Air runs is in four private repos under bb-mio, plus a nightly
backup on Brandon's Mac in `~/Backups/mio-air/YYYY-MM-DD/air.tgz` (secrets,
`state.db`, git bundles, launchd jobs). Design:
`docs/plans/2026-10-06-air-github-backup-design.md`.

**Never run a restored copy while the Air is still running.** Both would poll
HubSpot and Slack and post everything twice. Shut the Air's jobs down first, or
make sure it's really dead.

## 1. Prerequisites on the new Mac
- A user named `brandon` (the launchd jobs use `/Users/brandon/...` paths; with
  another name, edit every `com.mioda.*.plist` before step 3).
- Node 20 in `~/.local/node` (download the macOS tarball from nodejs.org and
  extract it there). Check: `~/.local/node/bin/node -v`.
- `gh auth login` as bb-mio, then `gh auth setup-git` (private repos).
- The CLIs the DA uses: `npm i -g @anthropic-ai/claude-code @google/gemini-cli`
  into `~/.local/node`; Ollama in `~/.local/ollama` with `qwen2.5:3b`;
  gitleaks in `~/.local/bin` (see the plan's Task 1).
- Tailscale, logged in to the membership.io tailnet.

## 2. Restore
    bash restore.sh ~/Backups/mio-air/<latest>/air.tgz --start
(Copy the archive to the new Mac first. Run `restore.sh` from a clone of
mio-da-server or straight from GitHub.)

## 3. After the script
1. Deploy keys: the Air's keys aren't in the backup. Regenerate and register
   them (plan Task 7, steps 2-4), then `git remote set-url origin
   git@gh-<repo>:bb-mio/<repo>.git` in each repo.
2. Unsubscribe Funnel: links in sent emails point at
   `membershipio-community-unsubscribe.tail37d687.ts.net`. In the Tailscale
   admin console, remove the old Air, rename the new machine to exactly
   `membershipio-community-unsubscribe`, then `tailscale funnel --bg 8787`.
3. Copy `scripts/air-backup.sh` to the backup Mac again if the host changed
   (it connects to `mio-air` / `mio-air-ts`; update `~/.ssh/config` there).
4. Check `#mio-agent-logs`: all four status messages green within a few minutes.
```

**Step 3: Commit**

```bash
chmod +x scripts/restore.sh
git add scripts/restore.sh RESTORE.md && git commit -m "Restore kit: rebuild the Air's agents from GitHub + the nightly backup" && git push
```

**Step 4: Restore test on the Mac (services off)**

```bash
LATEST=$(ls -d ~/Backups/mio-air/20* | tail -1)
bash ~/Documents/Projects/air/mio-da-server/scripts/restore.sh "$LATEST/air.tgz" --root /tmp/air-restore-test
T=/tmp/air-restore-test
for r in mio-da-server sales-advisor nova-tools mio-unsubscribe; do printf "%s " $r; git -C $T/$r log --oneline -1; done
ls -l $T/mio-da-server/.env $T/sales-advisor/.env $T/mio-unsubscribe/.env
sqlite3 $T/mio-da-server/data/state.db "pragma integrity_check;"
(cd $T/sales-advisor && npm test 2>&1 | tail -2)
(cd $T/mio-da-server && node --test src/ops/*.test.js 2>&1 | tail -3)
rm -rf /tmp/air-restore-test
```
Expected: four repos with commits, three `.env` files, `ok` from SQLite, sales-advisor green, ops tests green. Running the full DA suite on the Mac may fail for environment reasons (Node version, native modules); record that rather than chasing it. **The `rm -rf` matters: that folder holds live secrets.**

---

## Phase 10: Docs, proofs, memory

### Task 33: sales-advisor docs for the new flow

Work in `~/Documents/Projects/sales-advisor`.

**Files:**
- Modify: `SETUP.md` (replace `## Working on the Air as a second maintainer (2026-10-06)` and the deploy notes in `## Hosted on the MacBook Air (2026-09-25)`)
- Delete: `ops/air-add-maintainer.sh`

**Step 1: Replace the maintainer section with this**

```markdown
## Deploying (2026-10-06)

The code lives in `bb-mio/sales-advisor` on GitHub. The Air runs it from
`~/sales-advisor` and backs up any commit made there within minutes.

- **Work:** clone `bb-mio/sales-advisor`, commit, `git push origin main`.
  Nothing goes live yet.
- **Go live:** `git push origin main:live`. Within about two minutes the Air
  fast-forwards to it, runs `npm test`, and restarts the bot. If the tests fail
  it stays on the previous version. Either way the result is posted in the
  TME Support Assistant thread in `#mio-agent-logs`.
- **Or press Deploy latest** on the TME Support Assistant message in
  `#mio-agent-logs` (Restart and Stop/Start are there too).
- **Roll back:** `git revert <bad commit>`, push to `main`, push to `live`.
  Never force-push `live`.
- **Logs:** each deploy reply includes the last lines of the bot's log.

The bot's `.env` stays on the Air only and is never in git.
```
In the "Hosted on the MacBook Air" section, replace the `git push air main` / rsync instructions with a pointer to "Deploying" above.

**Step 2: Remove the maintainer script (DEFERRED: Rashid joins later)**

```bash
git rm -q ops/air-add-maintainer.sh
grep -rn "air-add-maintainer\|git push air" --include=*.md . | grep -v node_modules
```
Expected: no output (fix any remaining references).

**Step 3: Commit and push (docs only, no deploy needed)**

```bash
git add SETUP.md && git commit -m "SETUP: deploy through GitHub and #mio-agent-logs; retire the Air maintainer account plan" && git push origin main
```

**Step 4: Draft Rashid's heads-up for Brandon to send (DEFERRED: Rashid joins later)** (written for Rashid; Brandon sends it)

> Hi Rashid, the TME Support Assistant now lives at github.com/bb-mio/sales-advisor (accept the invite in your email). Push to main whenever; to go live, run `git push origin main:live` or press Deploy latest on its message in #mio-agent-logs. Results, restarts and alerts show up in that thread. You won't need an account on the Air.

### Task 34: Live proofs

Each must pass. Record results in the design doc's status line when done.

1. **Rashid deploys through `live`:** he pushes a README change to `main`, then `main:live`. Expected: the TME thread shows `✅ Deployed … (live branch, by Rashid …)` with a log tail.
2. **Rashid deploys with the button:** he pushes another README change to `main`; the TME message shows `Deploy latest (1)`; he presses it and confirms. Expected: `🚀 Deploy requested by rashid`, then the deploy reply, and `live` on GitHub matches.
3. **Kill test:** `ssh mio-air 'launchctl bootout gui/502/com.mioda.sales-advisor'`, wait 3 minutes. Expected: broadcast `🔴 TME Support Assistant is down…` pinging Brandon and Rashid. Then press **Start**. Expected: `▶️ … started`, then `🟢 … is back up`.
4. **Stop/Start** on TME and Success (Task 28 step 3), done in the real channel.
5. **Backup of an Air commit** (Task 13 step 8), done.
6. **Nightly copy:** the next day, the Air status message shows `last copy to the Mac` from that day.
7. **Restore test** (Task 32 step 4), done.
8. **Secret gate:** on the Air, commit a fake GitHub token: `cd ~/nova-tools && printf 'token = "ghp_%s"\n' "$(LC_ALL=C tr -dc A-Za-z0-9 </dev/urandom | head -c 36)" > leak-test.txt && git add leak-test.txt && git commit -qm "leak test"`. Expected: within ~4 minutes the Mio DA thread shows `⚠️ nova-tools: gitleaks found a possible secret, so nothing was pushed`, and `git rev-parse origin/main` hasn't moved. Clean up right away: `git reset -q --hard HEAD~1` (the commit was never pushed), then wait for `✅ nova-tools: back in sync with GitHub`.

### Task 35: Memory notes

**Files (Mac):** `/Users/brandon/.claude/projects/-Users-brandon-Documents-Projects/memory/`

1. Update `project_air_github_backup.md`: status built (date), the four repo URLs, where everything runs (`com.mioda.git-backup`, `com.mioda.ops`, `~/bin/deploy`, `com.brandon.air-backup` on the Mac), the `#mio-agent-logs` channel and pinned messages, the Mio Agent Ops app ID, and anything that surprised you during the build.
2. Update `project_sales_advisor_air_hosting.md`: replace the "Deploy flow changed" paragraph with the GitHub + `live` flow; mark the maintainer account plan as retired.
3. Update `reference_da_security_hardening.md`: gitleaks gate on every push; per-repo deploy keys; the prompt tokens moved to `.env` (closes the "raw JWTs in the prompt" item); the DA's `GITHUB_TOKEN` can still write bb-mio repos.
4. Update `project_mio_surface_go_server.md`: the DA's code is in `bb-mio/mio-da-server`; the Mac's `mio-surface-go-server` folder is an archive.
5. Update the `MEMORY.md` index lines for those files.


---

## Progress log (paused 2026-10-06, about 16:30 ET; resume here)

**State at pause:** the Mac clone, GitHub and the Air are all at `45602ed` in mio-da-server. The Air's 8 uncommitted live files are untouched. The backup job is NOT installed yet. Nothing on the Air runs `src/ops/` code.

### Done
- **Task 0:** baseline green (DA 396/396, sales-advisor all pass).
- **Task 1:** gitleaks 8.30.1 (checksum OK) and git-filter-repo v2.45.0 are in `~/.local/bin` on the Air.
- **Task 2:** gitleaks found more than the regex scan, and it MISSED the `MIO_TOKEN`/`SEC_TOKEN` prompt defaults and the split JWT in `__faq_build.py`. Treated as fake fixtures (allowlisted): `src/{secrets,codexReviewer,evidence,endpointOf}.test.js`. Not secrets (line allowlist): Claude Code's public OAuth client ID in `src/reauth.js`, and `curl -u "$VAR:"` in agent.md. Real: the prompt defaults (`MIO_TOKEN` expired 2026-09-26; `SEC_TOKEN` live until 2027-06-15), JWTs in the three demo build scripts, and an affiliate token quoted in `mio-va/membership-io-internal-api.md`. sales-advisor: no findings.
- **Task 3 (`c83d963`):** tokens moved to the DA `.env`. The prompts prefer the env (they used to overwrite it with a Mac-only KibanaToolUI path) and fail loudly if it's missing. The API doc was redacted with CRLF kept. The DA was restarted 15:21, and the agent shell gets both tokens (verified by length only). Incident: part of the expired `MIO_TOKEN` JWT was printed into the session transcript while viewing `__faq_build.py` (it expired 09-26, so it's useless).
- **Task 4 (`d1dc8b9` → rewritten `d522fdf`):** `.gitleaks.toml` (`[[allowlists]]`), plus launchd copies in `launchd/`.
- **Task 5:** the scrub list was gitleaks findings plus a sweep of every commit (18 strings, including the 14 pieces of the split JWT). Rewrite verified: 148 commits each side, identical tree, gitleaks clean, 0 strings left in any revision.
- **Task 6:** nova-tools `4acf7dd` (`.captures/`, `.claude-flow/` and `.ship-safe/` ignored; `loki-ro.mjs` allowlisted) and mio-unsubscribe `0dfd766`.
- **Task 7:** four private repos on bb-mio, a read-write deploy key per repo, Air aliases `gh-<repo>`, GitHub host key pinned.
- **Task 8:** pushed. The live DA folder adopted the rewritten history with `reset --keep` (uncommitted files kept), and the old objects were pruned (`66927ca` is gone). Mac clones are in `~/Documents/Projects/air/`. The Mac's sales-advisor `origin` is now GitHub. Branch protection: NOT available (bb-mio is on the free plan), so the Mac's nightly git bundles are the fallback. Rashid's invite is deferred.
- **Batch A (Tasks 9-12):** `90ddd32`..`70fc75c`, then review fixes `c0d68d0` and `45602ed`. 42 tests (Mac 41 + 1 skipped without GITLEAKS; Air 42/42). The code-quality review found two critical bypasses of the secret gate in the plan's own code (a commit made during the scan was pushed unscanned; gitleaks exits 0 when its git log fails) and several important issues, all fixed. gitleaks now gets GitHub's reviewed `.gitleaks.toml` via `--config`, scans the git dir (8.30.1 reads `<source>/.gitleaksignore` regardless of flags), and runs with `--ignore-gitleaks-allow`. Alerts are per problem kind, and `status` runs with `--no-optional-locks`. The reviewer APPROVED it.

### Next, in order
1. **Batch A, last small fix round** (not started; the stopped agent left no changes). Then a quick re-review:
   1. An allowlist-change hold must scan first with GitHub's rules. A leak or scan error is reported as such; only a clean scan is held as allowlist-change ("scan with GitHub's rules is clean, push by hand after reviewing the allowlist change"). Update the test at `gitSync.sync.test.js` ~85 and add a "held push also contains a token" test.
   2. Separate kinds: `leak` (exit 99) and `scan-error`.
   3. If `git diff`/`ls-tree` fails during the allowlist check: fail closed with kind `git` and an honest message.
   4. If `<gitDir>/.gitleaksignore` exists, report a scan-error asking to remove it.
   5. The "possible secret" message's manual command should use GitHub's rules: `git show origin/main:.gitleaks.toml > $TMPDIR/gl.toml; gitleaks git -c $TMPDIR/gl.toml --ignore-gitleaks-allow --redact -v --log-opts=<range> .`
   6. Test: a first push whose head contains `.gitleaks.toml` is held (after a clean scan).
2. **Batch B (Task 13)** with the amendments below, then install `com.mioda.git-backup`.
3. **Batch C (Tasks 14-17)** with the amendments below. Then D (18-19), E (20, 22), F (23-25), Task 26 (Brandon: Slack app), G (27-28), H (29-30), Task 31 (Brandon: sudo), I (32), Tasks 33-35.

Execution method: one fresh implementer subagent per batch, then a spec review, then a code-quality review. Give each subagent only its tasks plus the Scope and Conventions sections and these amendments.

### Amendments for Batch B (Task 13); they override Task 13's code where they differ
(these OVERRIDE the Task 13 code above where they differ)

Batch A's `syncRepo` changed after review. Read the current `src/ops/gitSync.js` before writing `runOnce`. Notably:
- It now keeps `problemKind` (fetch, scan, leak, scan-error, push, diverged, live-diverged, allowlist-change, no-main, git), `problemRuns` (consecutive runs of the same kind), and a sticky `alerted` flag. It emits the fail alert on run 2 of a kind and "back in sync" when a problem clears after an alert.
- It scans and pushes exact SHAs, and calls `scan(p, range, originMain)`.

Required changes to `runOnce`:
1. **Crash path:** don't hand-build `{ ...prev, problem: "sync crashed: ..." }`. Factor the alert logic in `syncRepo` into an exported helper (for example `applyProblem(name, repo, prev, s, emit)`) that both `syncRepo` and the crash path use, with kind `"crash"`. A repo that crashes every run must alert on run 2 and recover like any other problem. Carry over the non-problem fields from prev (`lastPushAt`, `lastLiveAttempt`, `dirtySince`, `lastDirtyNoticeAt`).
2. **lastLiveAttempt:** still write it to state before calling deploy (crash safety). But if deploy throws, or returns `{ busy: true }` (the deploy lock was held; Batch C's deploy will return this), put it back to its previous value and write the state again, so the live commit is retried on the next run. `deploy.js` doesn't exist until Batch C: a failed `require("./deploy")` must count as "didn't run" (log it) and must never crash the backup run.
3. **Tests:**
   - A busy deploy is retried on the next run.
   - A thrown deploy is retried.
   - A crashing repo (make `syncRepo` throw with a repo path that doesn't exist, or inject it) alerts on run 2 and recovers when it stops crashing.
   - The other repos are still synced when one crashes.
4. Everything else in Task 13 stands: the plist, the install, and the BACKUP.md proof in nova-tools. One change to the proof: nova-tools is the only repo where the Air commits directly in this task. Afterwards, also `git pull` the Mac clone `~/Documents/Projects/air/nova-tools` so it isn't left behind.

### Amendments for Batch C (Tasks 14-17); they override the code where they differ
(these OVERRIDE the code above where they differ)

Read the current `src/ops/git.js`, `src/ops/sh.js` and `src/ops/gitSync.js` first. They changed after review.

1. **Busy lock:** when the deploy lock is held, `deploy()` must return `{ ok: false, busy: true, text }`, still emitting the "another deploy is running" event. The backup job's `runOnce` relies on `busy` to retry a live deploy later. Add a test.
2. **Fetch:** use the same fetch flags as `syncRepo` (`--quiet --prune --no-auto-maintenance origin`). Report git failures with the same "first meaningful stderr line" logic Batch A added (reuse it; export it if needed, don't copy it).
3. **Exact SHAs (same lesson as C1 in Batch A):** resolve the target SHA once, then use that SHA for everything (the ancestry checks, `merge --ff-only <sha>`, `push origin <sha>:refs/heads/live`). Never re-read a branch name later in the run.
4. **Dirty check:** `dirtyFiles` now uses `--no-optional-locks`. Keep using it.
5. **Waits:** `restartAndWait` is async with injectable sleep. Nothing here may block the Ops bot's event loop. The Ops bot (later) runs deploys as a detached process, so blocking calls inside deploy.js are fine.

### Progress, 2026-10-07
- **Batch A** final round `114b4e2`: allowlist holds scan first; separate `leak`/`scan-error` kinds; `.git/.gitleaksignore` guard. Approved.
- **Batch B** `1ac7a34`: `runOnce`, crash kind, live-deploy retry rules. `com.mioda.git-backup` is INSTALLED on the Air (every 120 s) and auto-pushed nova-tools `14141b2` as proof. Git identity set locally in the three new repos on the Air.
- **Batch C** `33405f2`..`e437b0a`:
  - lock (stale-pid and pre-boot takeover), launchctl, restart-and-wait, `deploy.js`, and `~/bin/deploy` on the Air
  - `live` on sales-advisor = d13731b
  - after review: a failed restart rolls back; deploy moves forward only; refusals before the merge are retried (`liveRefused`); `liveNotRun` alerts once
  - No real deploy has run yet.
- **Batch D** `28ae9fa`..`e0e51d2`: the nightly Mac copy `com.brandon.air-backup` is INSTALLED on the Mac (12:30 daily).
  - **Brandon's rule (2026-10-07): no tokens or logins in any backup.** Tokens are added by hand on a new host from `env-keys/`.
  - The archive is staged and gitleaks-scanned on the Air. It holds `state.db`, `data` (minus `watch`, `srch_repo` and `zapier-session.json`), the queue, bundles, `uncommitted/` (today the DA's 8 live Success files), plists and `.ssh/config`.
  - `~/Backups` is excluded from Time Machine. The token-bearing archive from the morning of 2026-10-07 was replaced.
- **Permissions:** Brandon switched to manual mode after auto mode blocked a subagent's Air pull. Air pulls are fine when he approves them.
- **Security follow-up:** `data/srch_repo/.git/config` on the Air embeds `GITHUB_TOKEN` in its remote URL (same as the DA `.env`). Clean it up when that token is rotated.
- **Next:** Batch E (heartbeats plus the first real deploy, of sales-advisor via `live`), then F, Task 26 (Brandon), G, H, Task 31 (Brandon), I (restore without tokens: blank `.env` files plus a checklist), 33-35.
- **Batch E** `950e3be`, `6fb0b5b`, plus sales-advisor `e4e1329`, `6cc8b42`: heartbeat files. These were the first two real deploys via `live`, each back up in 6 s.
- **Batch F** `cd69ee3`..`a42f0c9`, plus sales-advisor `0f220b2` (the third live deploy): status snapshots, rendering and collectors, with the reconnect grace based on `since`, `critical` DA services, and hourly rounding.
- **MONITOR REDESIGN (Brandon, 2026-10-07):** no separate Slack app. Each app posts its own status, the apps watch each other, and Stop/Start is dropped. The DA gets a surgical `index.js` loader line. This replaces Tasks 26-28; see the design doc's Part 3 revision. Brandon invites `@membership.io_da` and `@TME Support Assistant` to `#mio-agent-logs`.

### Progress, 2026-10-08 (Brandon remote from the Air: safe work only)
- **Batch G (revised: per-app monitors)** `cc3d688`, `69d1067`, `c49d212` (the surgical `index.js` loader line, committed on the Air), fixes `bb06588`. Also sales-advisor `0c9de5c` (deployed) and `f9c3a06` (on main, NOT deployed: Brandon deploys later via `live` or the Deploy latest button).
  - The engine `com.mioda.ops` writes `~/.mioda-ops/status/{da,tme}.json`. Both bots post and edit their own message in `#mio-agent-logs`.
  - The peer down/up alert was proven (TME booted out for 3 min).
  - Buttons: Restart and Deploy latest. Neither has been pressed live yet.
- **Batch H-lite** `c586b67`, `8894e15`, plus nova-tools `ec2a285` and `b5d3df8`:
  - write-guard alerts go to the DA thread
  - gitSync and events-CLI texts are escaped
  - **an older bug was fixed:** `_alert.sh` ran under the DA agent's `HOME=~/.mioda-home` and silently dropped every blocked-write alert, probably since mid-September. It now works and redacts credentials.
  - Task 29 (TME alerts to the spool) is DEFERRED: it needs a deploy.
- **Batch I (restore, no tokens)** `554ffde`, `3936e8c`, `0aac5e7`, `531603a`, `da3d015`: `scripts/restore.sh` and `RESTORE.md`.
  - Restore builds blank `.env` files plus a checklist, and refuses `--start` while any value is blank.
  - Repos are restored at the Air's running commit, falling back to the bundles when GitHub is down.
  - The restore test passed and was cleaned up.
  - The `npm test` script lists test files explicitly, so it never runs `src/index.js`.
- **Accepted exception:** `DASH_PASS` in `dashboard/com.mioda.dashboard.plist` (on GitHub and in the archives).
- **Remaining** (when Brandon is near the Air):
  1. deploy sales-advisor `f9c3a06`
  2. Task 29 (TME alerts to the spool, plus a deploy)
  3. Task 31 SSH lockdown (Brandon's sudo) and the Tailscale handoff note
  4. Task 33 docs (SETUP.md deploy section; the Rashid parts stay deferred)
  5. Task 34 live proofs (a button press, the secret-gate test)
  6. Task 35 memory
- **Deferred:** the Success Assistant (Task 21 plus its publisher; add "success" to `known` in BOTH publisher copies) and Rashid (collaborator invite; `OPS_TME_IDS` in `com.mioda.ops.plist`, then bootout and bootstrap).
- **Check tomorrow:** the 12:30 Mac backup exits 0, and its LOGINS.txt lists Codex, Creator Lab and any other `~/.claude-*` folders.

### Progress, 2026-10-09
- **First live button press:** Brandon pressed Deploy latest on the TME message. sales-advisor `f9c3a06` deployed (via button, by brandon.b, 13:35:58Z).
- **Task 31 done:** `/etc/ssh/sshd_config.d/010-mioda.conf` (PasswordAuthentication no, KbdInteractiveAuthentication no, PermitRootLogin no, AllowUsers brandon). Verified: a password-only login is refused with "Permission denied (publickey)", and key logins work over both `mio-air` and `mio-air-ts`. The Tailscale port-22 rule is still a handoff to the tailnet admin (Task 31 step 4), and optional.
- **Remaining:** Task 29 (TME alerts to the spool, plus a deploy), Task 33 docs, Task 34 live proofs (the secret-gate test; the restart button), Task 35 memory.
- **Task 29 done** (sales-advisor `af80184`): TME health alerts, the daily heartbeat and back-online notices go to the event spool, and so into TME's thread in `#mio-agent-logs`, the hub for all Air agents. No `.env` change: the spool defaults to `~/.mioda-ops/events` when that folder exists. Proven with a test event. The bot is still dormant (`ADVISOR_CHANNEL` blank), so health checks only run after the cutover.
- **Rule (Brandon):** every update stays inside its monitor thread; no `reply_broadcast`. Fixed in both publishers (mio-da-server `9352070`, sales-advisor `c386d48`), both live. A test enforces it.
- **Small follow-ups:**
  - A peer alert posted under a deleted status message should be set aside instead of stalling `drain()`.
  - Guard the health tests with `OPS_SPOOL_DIR ??= ''` for manual runs on the Air.
  - The leaked broadcast from 2026-10-07 is still in the channel (Brandon decides whether to delete it).
- **Rashid:** GitHub collaborator first (Brandon believed it needs Pro; GitHub's docs show no such limit). Fallback: a write deploy key on `bb-mio/sales-advisor` from a fresh keypair of Rashid's, plus `OPS_TME_IDS` in `com.mioda.ops.plist` (bootout, then bootstrap).
- **Wrap-up 2026-10-09:**
  - **Restart buttons:** pressed live on both messages; back up in 1-2 s, with replies in their threads.
  - **Final publisher fixes** (mio-da-server `34133c3`, sales-advisor `3eb61dc`): a reply whose parent is gone is set aside instead of blocking the rest; the health tests can never spool.
  - **Secret-gate test passed:** a fake `ghp_` token committed in nova-tools on the Air was flagged on run 1 and alerted on run 2 (inside the DA thread, mention, no broadcast); GitHub never received it. The commit was removed and pruned, then "back in sync" posted.
  - **Task 33:** sales-advisor SETUP.md (`06e8026`, deployed via `live`) documents the deploy flow and marks the maintainer-account plan RETIRED.
  - **Task 35:** memory notes updated.
  - **Leaked broadcast deleted:** the 2026-10-07 down alert was removed (Brandon asked); the channel's top level now holds only the two status messages.
  - **All plan tasks for this run are done.** Deferred: the Success Assistant and Rashid's GitHub access (Brandon is holding off).
