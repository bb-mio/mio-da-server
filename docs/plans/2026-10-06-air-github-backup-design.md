# Air on GitHub: backups, deploys and #mio-agent-logs (design)

**Date:** 2026-10-06
**Status:** approved by Brandon, 2026-10-06
**Next:** implementation plan (`2026-10-06-air-github-backup.md`)

## Why

Everything the Air runs exists only on the Air. `~/mio-da-server` has 143 commits
since 2026-08-20 and no remote; the Mac's `mio-surface-go-server` is an older,
unrelated history that stopped on 2026-08-21. `~/nova-tools` and
`~/mio-unsubscribe` are not in git at all. If the Air is lost, damaged or
corrupted, seven weeks of DA work and the unsubscribe endpoint go with it.

Goals:

1. Code lives on GitHub (private repos under **bb-mio**); the Air keeps hosting
   and running it.
2. Non-secret state that must not go to GitHub (the DA database, data,
   uncommitted code) gets its own offsite copy. Tokens and logins are never
   copied anywhere: on a new host they are added by hand (revised 2026-10-07).
3. Code can be pushed and deployed without logging into the Air. Rashid deploys
   the TME Support Assistant without an account on the Air, which replaces the
   pending Tailscale SSH maintainer plan.
4. One Slack channel, `#mio-agent-logs`, shows every agent's status and every
   operational change, with buttons to restart, deploy and stop.

## Decisions

| Topic | Decision |
|---|---|
| Repo layout | Four separate private repos, created in place. One repo was rejected: GitHub permissions are per repo, so Rashid would see everything, and services would need path changes. |
| Rashid's access | Collaborator on `bb-mio/sales-advisor` only. |
| Secrets and DB | The Mac pulls a nightly copy of the DB and other non-secret state over SSH. **Revised 2026-10-07:** tokens and logins are not backed up at all; on a new host they are added by hand from a names-only checklist. Nothing secret goes to GitHub. |
| Tailscale concern | Source was general advice. Drop the Rashid SSH plan and lock SSH down to key-only for Brandon. Leave the unsubscribe Funnel alone (its links are in sent emails). |
| Sync | Automatic push from the Air, manual deploy. |
| Rashid deploys | Yes, through a `live` branch or a Slack button. No login on the Air. |
| Ops channel | `#mio-agent-logs` (Brandon created it). One status message per agent, edited in place; thread replies are the change log. |
| Status messages | Air, Mio DA (includes unsubscribe and nova-tools), Success Assistant, TME Support Assistant. |
| Who posts | A new Slack app, **Mio Agent Ops**, posts and edits all of them and handles the buttons. A tool's own bot can't be relied on to handle a restart when that tool is down. |
| Buttons | Restart, Deploy latest, Stop/Start. "Show logs" was not chosen. |

## 1. Repos

| Repo | Source on the Air | Notes |
|---|---|---|
| `bb-mio/mio-da-server` | `~/mio-da-server` | Existing history. Also holds the Ops bot, the backup and deploy scripts, the restore kit. |
| `bb-mio/sales-advisor` | `~/sales-advisor` | Existing history. Rashid is a collaborator. Can be renamed on GitHub later (e.g. `tme-support-assistant`); folder and launchd label stay. |
| `bb-mio/nova-tools` | `~/nova-tools` | New repo. Ignore `*.log`, `*.bak-*`, `node_modules/`, secret and session files. |
| `bb-mio/mio-unsubscribe` | `~/mio-unsubscribe` | New repo. Same ignores plus `queue/`. |

Each repo carries copies of its own launchd plists in `ops/launchd/`.

**Gate before the first push: secret scan of every repo's full history.** The
2026-10-06 pattern scan found token-shaped strings in:

- DA: `mio-va/CLAUDE.md`, `mio-va/agent.md`, `mio-va/__faq_build.py`,
  `mio-va/build_drip_demo.py`, `mio-va/build_sections.py` (likely the real
  owner/Stripe bearer tokens and JWTs), plus `src/secrets.test.js` and
  `src/codexReviewer.test.js` (likely fake fixtures); 3 commits in history.
- sales-advisor: a plan doc and `tests/advisor-claude-cli.test.js` (likely
  examples); 2 commits.
- nova-tools: `da-shims/curl`, `loki-ro.mjs` (likely the redaction regexes).

Run a real scanner (gitleaks) to classify. Real tokens move to `.env` and are
referenced by name (already a pending item in the security hardening notes),
then get scrubbed from history with `git filter-repo` **before** the first push.
Rewriting is cheap while no remote exists; after the push the only remedy is
rotating every token. Commit hashes quoted in older notes will change.

**Ordering:** the 8 uncommitted DA files from the Success work in progress
(`src/successPreview.js` and related) are committed by that session first. We
never commit another session's work. After the push, the Mac clones all four
from GitHub, and the Mac's sales-advisor checkout swaps its `air` remote for
GitHub. The Mac's `mio-surface-go-server` folder is left as an archive.

## 2. Sync and deploy

**Credentials:** one ed25519 deploy key per repo, write-enabled for that repo
only, mapped by host aliases in the Air's `~/.ssh/config`.

**Backup job (`com.mioda.git-backup`, every 2 minutes):** for each repo, fetch
and classify:

| State | Action |
|---|---|
| Air ahead | gitleaks on the outgoing commits; clean → push (never force); finding → no push, failure reply |
| GitHub ahead | nothing to back up (undeployed work) |
| Diverged | no push, failure reply |
| Uncommitted changes older than a day | one reply per day in that agent's thread |
| `live` moved on an opted-in repo | run the deploy script |

It never commits. It runs in launchd's clean environment; the DA agent's
write-guard shims stay on the agent's PATH, so the agent still cannot `git push`.

**Deploy script (`~/bin/deploy <repo>`, also run by the backup job and the
Deploy button):**

1. Take the shared deploy lock.
2. Refuse if the folder has uncommitted changes.
3. Fetch; fast-forward only. Diverged → stop with "run `git pull --rebase`".
4. `npm ci` if the lockfile changed; `npm test` if the repo has tests. Failure →
   reset to the previous commit; the running service is untouched.
5. Restart only that repo's long-running jobs (DA: server, dashboard; advisor:
   sales-advisor; unsubscribe: receiver, worker; nova-tools: none). If the
   repo's Ops bot code changed, restart `com.mioda.ops` last, after reporting.
6. Report the result in the agent's thread in `#mio-agent-logs`.

**`live` branch:** enabled for sales-advisor only for now (a per-repo switch).
`live` is what should be running. Rashid deploys with
`git push origin main:live`. Rollback is `git revert`, then push to `live`; the
script never force-moves anything.

**Who does what:**

- Brandon or a Claude session working on the Air: commit there; it's on GitHub
  within minutes.
- Brandon on the Mac: push to GitHub, then `ssh mio-air-ts '~/bin/deploy <repo>'`
  or the Deploy button.
- Rashid: push to `bb-mio/sales-advisor`; deploy via `live` or the button.

**Retired:** the `air` remote with `receive.denyCurrentBranch=updateInstead`,
`ops/air-add-maintainer.sh`, and the SETUP.md maintainer run-book.

**Known exposure:** sales-advisor runs as `brandon`, so code Rashid deploys can
read anything `brandon` can, including the DA's `.env`. This was already true of
the service under the old plan. A hard wall means running the advisor as its own
macOS user, which is out of scope.

## 3. #mio-agent-logs and Mio Agent Ops

> **REVISED 2026-10-07 (Brandon). This section's "Mio Agent Ops" app is cancelled.**
>
> **Each app owns its own monitor:** the DA bot posts and edits the DA's status message, with the Air's host lines folded in. The TME Support Assistant posts and edits its own. The Success Assistant joins later.
>
> **How it works:**
> - A token-less engine (`com.mioda.ops`, `src/ops/engine.js`) computes every app's status each minute and writes `~/.mioda-ops/status/<agent>.json`. The file holds the rendered blocks, the allowed user IDs and the watcher.
> - Each app's small publisher posts and edits its own message, posts its own events as thread replies, and handles its own buttons.
> - **Buttons are Restart and Deploy latest only**; Stop/Start is dropped.
> - **The apps watch each other:** when one is down, the other posts the alert in its thread.
> - If the engine stalls, each app's message says so.
> - The DA's publisher is loaded by one line in `src/index.js`, committed on its own while the uncommitted Success work stays as it is.
>
> The original text below is kept for history.

**Mio Agent Ops:** a new Slack app (manifest in the repo, created by Brandon),
Socket Mode, scopes limited to posting and editing messages plus the app-level
connection token. No history scopes, no user token. It runs as its own launchd
job, `com.mioda.ops`, with KeepAlive. Its code lives in `mio-da-server`.
Members of the channel: Brandon, Rashid, the Ops bot. Brandon pins the four
status messages once.

**Status messages (edited on any change and at least every 15 minutes):**

| Message | Shows |
|---|---|
| Air | Machine uptime, free disk, age of the last nightly Mac copy |
| Mio DA | Server and its Slack connection, dashboard, egress guard, Ollama, scheduled jobs (authwatch, deploy-watch, integration-watch, usage report, weekly collect/draft: last run and result), unsubscribe receiver and worker, GitHub state of mio-da-server, nova-tools, mio-unsubscribe |
| Success Assistant | Its Slack connection, last HubSpot poll, last card posted |
| TME Support Assistant | Service state, running commit, last deploy and by whom, GitHub state |

Every message ends with "checked HH:MM". If that stops moving, the monitor is
down. The Ops bot recreates a status message if someone deletes it. State
(channel, message timestamps, last known status) lives in a state file next to
the Ops bot.

**Health signals:**

- launchd state per job (`launchctl print gui/502/<label>`: running, pid, last
  exit code).
- In-process parts (DA Slack connection, Success Slack connection and poller)
  come from a heartbeat file the DA server writes. This is a change to the DA's
  `src/index.js`, scheduled after the Success work is committed.
- The sales advisor writes the same kind of heartbeat.

**Thread replies (the change log):** deploys and results, an agent going down or
coming back (with exit code), a scheduled job failing, divergence, gitleaks
refusals, uncommitted work older than a day, button presses. Routine backup
pushes are not posted. Failures use reply-broadcast and @mention Brandon (and
Rashid on TME).

**Detail level:** the TME thread gets full detail (commit message, log tail,
test output). Other threads get the event and commit message but no log tails,
because DA logs can include ticket content.

**Moving existing noise:** operational posts that land in #mio-da and
#tme-sales-advisor today (startup banners, heartbeats, auth warnings,
write-guard alerts) move into the matching thread. Ticket and customer work
stays where it is. The exact list is inventoried during the build.

**Buttons:**

| Message | Restart | Deploy latest | Stop / Start | Allowed |
|---|---|---|---|---|
| Mio DA | yes | yes, every DA repo with new commits | yes | Brandon |
| Success Assistant | yes; confirm warns it restarts the whole DA | no (deploy from the DA message) | yes; a flag the DA reads at startup turns off only the Success app and poller | Brandon |
| TME Support Assistant | yes | yes; also moves `live` on GitHub | yes | Brandon, Rashid |
| Air | no | no | no | |

- Permissions are checked by Slack user ID; anyone else gets an ephemeral "not
  allowed".
- Disruptive actions open a Slack confirm dialog. Deploy's dialog lists the
  commits that would go live.
- Restart = `launchctl kickstart -k`, then wait up to 60 s for the heartbeat;
  reply "back up in N s" or broadcast a failure.
- Stop = `launchctl disable` + `bootout` (survives reboot); Start = `enable` +
  `bootstrap`. While stopped the message shows who stopped it and when, and no
  down alerts fire.
- Deploy shares the deploy lock with `live` deploys.
- Every press is logged in the thread ("Restarted by Rashid, back up in 4 s").

## 4. Offsite copy and restore

**Mac job (`com.brandon.air-backup`, daily 12:30; launchd catches up on wake):**
over `ssh mio-air`, falling back to `mio-air-ts`, copy into
`~/Backups/mio-air/YYYY-MM-DD/` (mode 700, keep 14 days):

- a `state.db` snapshot made with SQLite `.backup` (consistent under WAL), the
  rest of `data/` except `server.log`, `watch/` (cached customer screencasts),
  `srch_repo/` (a re-cloneable searchie clone) and `zapier-session.json` (a
  login), plus `mio-unsubscribe/queue/`
- a `git bundle --all` of each repo (history independent of GitHub)
- every repo's uncommitted and untracked files (`uncommitted/`, with a manifest)
- the `com.mioda.*` launchd plists and `.ssh/config` (aliases only)
- `env-keys/`: the variable NAMES each `.env` needs (never values), plus the
  list of login files a new host must recreate

**No tokens, credentials or logins** (Brandon, 2026-10-07): no `.env`, egress
certs, Nova cookies, Claude logins or `loki.env`. Everything is staged in a
temp folder on the Air and scanned with gitleaks before it is packed. A
finding aborts the run, and the Mac checks that none of those names appear.
`~/Backups` is excluded from Time Machine.

The Mac has FileVault on (707 GB free on 2026-10-06), so no extra encryption.
On success the job writes a timestamp to the Air for the Air status message. If
the Air is unreachable, a macOS notification. The Air holds no credential for
the backup location, so a compromised Air cannot delete it.

**Restore kit (`RESTORE.md` + `restore.sh` in mio-da-server):** install Node to
`~/.local/node`, clone the four repos, copy the state and uncommitted files from
the newest backup folder, create blank `.env` files from `env-keys/` and print
the checklist of tokens and logins to add by hand, install the launchd jobs,
and start the services only once every `.env` is filled in.

**Restore test:** once, into a scratch folder on the Mac, with every service
**off** (two live copies would double-post). Passes when every repo clones, the
blank `.env` files list every expected key, the DB snapshot opens, and
`npm test` passes.

## 5. Security

- **The DA's `GITHUB_TOKEN` can write to these repos.** It is bb-mio's classic
  token with `repo` scope, readable by the DA agent. Shell pushes are blocked by
  the shims; in-process requests are not. Worst case: a prompt-injected agent
  force-pushes over GitHub's `main`. Protection:
  1. the Air's copy and the Mac's nightly bundles mean no history is lost;
  2. branch protection on `main` and `live` (needs GitHub Pro for private repos
     on a personal account; bb-mio's plan is unconfirmed);
  3. the existing to-do: replace it with a fine-grained read-only token for
     `Searchie-Inc/searchie`.
- **gitleaks before every automatic push** (no human pause exists otherwise).
- **Per-repo deploy keys**; Rashid is a collaborator on sales-advisor only.
- **Ops bot:** Slack user-ID allowlist, minimal scopes.
- **SSH lockdown:** key-only sshd via a drop-in in `/etc/ssh/sshd_config.d/`
  (Brandon runs the one sudo command); a Tailscale rule limiting port 22 on the
  Air to Brandon (needs the membership.io tailnet admin). Never rename the Air's
  Tailscale machine; the Funnel stays as is.

## 6. Testing

- **Offline tests** with throwaway local repos and a local bare repo standing in
  for GitHub: backup classification (ahead, behind, diverged, dirty), gitleaks
  refusal, deploy (fast-forward only, failed tests reset without restart, lock),
  status message rendering from fixture state, button permissions (Rashid on a
  DA button is refused), Stop persisting through restart with alerts suppressed.
- **Ops bot rehearsal** in a scratch channel before `#mio-agent-logs`.
- **Live proofs:**
  - Rashid deploys a README change via `live`, then via the button.
  - `kill -9` the advisor: down reply, then the launchd restart reply.
  - Stop and Start on TME.
  - The restore test on the Mac with services off.

## 7. Build order

1. Secret scan and history scrub
2. Repos, deploy keys, first push
3. Backup job
4. Deploy script and `live` branch
5. Mac nightly copy
6. Ops bot: status messages, then buttons
7. Move existing noise out of the main channels
8. SSH lockdown
9. Restore test
10. Docs and memory notes

## Out of scope

- Running the sales advisor as its own macOS user.
- A "Show logs" button (can be added later; Rashid sees TME log tails on
  deploys).
- Auto-deploy on push to `main`.
- An external dead-man's switch for the whole Air (stale "checked" times and the
  Mac notification cover it for now).
- Removing Tailscale or the Funnel.

## Inventory (2026-10-06)

- Air launchd jobs: `com.mioda.` authwatch, dashboard, deploy-watch, egress,
  integration-watch, ollama, sales-advisor, server, unsub-receiver,
  unsub-worker, usage-report, weekly-collect, weekly-draft.
- Slack: DA bot `membership.io_da` and `tme_support_assistant` both in workspace
  True North Results (`T0J5WJFQT`); Success Assistant = `mio_success_helper`
  (app A0BUGEHBMGE), a second Bolt app inside the DA process.
- `gh` on the Mac is logged in as bb-mio (scopes include `repo`, `workflow`);
  bb-mio had no repos on 2026-10-06. `gh` is not installed on the Air.
- Air SSH aliases: `mio-air` (LAN 192.168.1.77), `mio-air-ts` (100.80.206.78).
