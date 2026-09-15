# Success Bot — Standalone Slack App (@mention surface)

**Date:** 2026-09-15
**Status:** Approved design, pre-implementation
**Repo:** `mio-da-server` (on `ssh mio-air`)
**Predecessor:** [2026-09-02 Generate Response button](./2026-09-02-success-bot-generate-response-design.md)

## Problem

The `/mio-success` pipeline is fully built and deployed (`successRunner.js`, the
`success/` surface with synced skills, `chargebeeClient.js`, `hubspotClient.js`,
`successParse.js`, `successState.js`). But its only front door is a **Generate
Response button** that the DA bot posts in `#mio-success-inquiries`. Three
consequences:

1. **No identity of its own.** It runs under the DA bot's token, so replies
   announce themselves as "🧾 Success Bot is working…" in plain text. The DA app
   deliberately does not override `username`/`icon_emoji` (see the comment at
   `slackClient.js:11`), so plain text is the only branding available.
2. **One trigger, one channel.** The flow can only start from a Zapier-posted
   inquiry that the watcher carded. An inquiry arriving any other way (forwarded,
   pasted, raised in another channel) cannot reach the pipeline.
3. **DA's full blast radius.** `spawnMioVaOnce` passes `{ ...process.env }`
   (`mioVaRunner.js:505`) with `--dangerously-skip-permissions`. The success path
   differs from DA only by `cwd: SUCCESS_DIR`, which swaps the skills and
   `CLAUDE.md`. The credentials are identical, so a run that only needs Chargebee
   read + HubSpot write also carries `MIO_BEARER_TOKEN`, `JIRA_TOKEN`,
   `GITHUB_TOKEN`, `SENTRY_AUTH_TOKEN` and the community tokens. The scoping is
   prompt-level, not credential-level.

## Goals

1. A real Slack app with its own identity that answers `@mentions` in any channel
   it is invited to.
2. The same playbook as today: the `success/` surface and its synced skills
   (customer-compass, sales-outreach, mio-communication-standards, humanizer).
3. Genuinely narrower than DA **at the credential level**, not just the prompt.
4. Zero regression to DA or to the existing button.

## Non-goals

- **No DMs.** `im:history`, `message.im` and the App Home Messages Tab were
  deliberately not requested. DA has them; this app does not need them.
- **No slash command.** `commands` scope not granted.
- **No button migration yet.** The Generate Response button stays on the DA bot.
- **No new ingress.** Socket Mode, same as every other app on this box.

## Slack app (provisioned and verified 2026-09-15)

| | |
|---|---|
| App ID | `A0BUGEHBMGE` |
| Bot user | `mio_success_helper` / `U0C1VG6HPNZ` |
| Workspace | North Results (`T0J5WJFQT`) |
| Bot token | `SLACK_SUCCESS_BOT_TOKEN` in `.env` (600) |
| App-level token | `SLACK_SUCCESS_APP_TOKEN` in `.env` (600) |

**Bot token scopes granted:** `app_mentions:read`, `chat:write`,
`channels:history`, `groups:history`, `channels:read`, `users:read`,
`reactions:write`

**App-level token scope:** `connections:write` (Socket Mode)

**Event subscription:** `app_mention` (the only one)

**Deliberately not granted**, and this is where the app is narrower than DA:

- **No user token (`xoxp`).** DA carries `SLACK_USER_TOKEN` because it must read
  threads in channels it was never invited to (`slackReader.js:4`). A
  mention-driven bot is by definition already in the channel. That user token
  inherits Brandon's entire personal Slack reach, every private channel and DM he
  can read, so omitting it is the single largest reduction available.
- **No `im:history` / `message.im`.** No DM surface.
- **No `chat:write.customize`.** A separate app has a real name and icon, which
  retires the text-prefix workaround.

**Verified end to end on 2026-09-15:** `auth.test` returns the scope list above;
`apps.connections.open` returns a socket URL; a live `app_mention` in
`C0BER0XHD2S` was received in ~5s and answered in-thread.

## Key decisions

| Decision | Choice | Why |
|----------|--------|-----|
| App topology | **Separate Slack app, own bot identity** | Gives a real permission boundary auditable independently of DA, and a proper name/icon instead of text-prefix branding. |
| Process topology | **Second `new App()` in the same process**, env-gated | Exactly how the community app is wired (`index.js:1653`). One process, one launchd service (`com.mioda.server`), shared store/usage infra. A second service would duplicate the bolt boot for no gain. |
| Surface | **`app_mention` only** | Matches how DA is actually used. No slash command, no DM, minimum scope set. |
| Tool scoping | **Env allowlist on the success spawn only** | Opt-in param that only `runSuccess` passes, so the DA path is byte-identical and cannot regress. |
| Existing button | **Leave on the DA bot** | The mention path is purely additive. Moving the button at the same time means two changes landing with no fallback. |

## Architecture

```
@mio_success_helper <inquiry>   (any channel the bot is in)
        │
        ▼
successApp.event("app_mention")           [new, in index.js, env-gated]
        │  resolve inquiry text (3 sources, in order):
        │    1. text after the mention
        │    2. thread parent via conversations.replies   ← channels:history
        │    3. attachments (forwarded message)
        │  idempotency: successState keyed on source ts, shared with the button
        │  post status in-thread AS THE SUCCESS BOT
        ▼
spawn successRunner.js                     [exists, minimal change]
        │  live status heartbeat (~12s), usage row, backup-account failover
        ▼
runSuccess → claude -p on cwd = success/    [exists, env now filtered]
        │  Chargebee verify by DOMAIN (read)
        │  HubSpot Success-pipeline ticket + humanized draft note (write)
        │  final line: TICKET_URL=<url>
        ▼
reply in-thread, @-mentioning the asker:
   "@<asker> your draft's ready 👉 <hubspot ticket link>"
```

## Components

1. **`successApp`** — second `new App({ token: SLACK_SUCCESS_BOT_TOKEN, appToken:
   SLACK_SUCCESS_APP_TOKEN, socketMode: true })` in `index.js`, guarded by
   `if (process.env.SLACK_SUCCESS_BOT_TOKEN && process.env.SLACK_SUCCESS_APP_TOKEN)`.
   Mirrors the community-app block. Logs a clear message when the vars are absent.
2. **`app_mention` handler** — strips the mention, resolves the inquiry text from
   the three sources, guards idempotency, posts the status message, spawns the
   runner with the asker's user id. Ignores bots and message edits (`event.bot_id
   || event.subtype`), matching DA's guard.
3. **`successRunner.js`** — one change: build its Slack client from
   `SLACK_SUCCESS_BOT_TOKEN` so status and replies come from the new identity
   rather than DA. `createSlackClient` already accepts `{ token }`.
4. **Env allowlist** — new optional `envAllow` option on `spawnMioVaOnce`, passed
   only by `runSuccess`. When present, the child env is built from the allowlist
   plus what the Claude CLI itself needs, instead of `{ ...process.env }`.

## Data flow / parsing

- The `/mio-success` skill ingests a pasted Zapier "New DFY Inquiry" block
  natively, so the handler passes text through without pre-parsing fields.
- Verification is by **domain**, not the form email (existing skill rule).
- `extractTicketUrl` already anchors on the final `TICKET_URL=` line.

## Credential scope (the allowlist)

Passed to the success spawn:

| Var | Access |
|---|---|
| `CHARGEBEE_API_KEY`, `CHARGEBEE_SITE` | read, verify live plan by domain |
| `HUBSPOT_TOKEN` | write, ticket + draft note |
| `PATH`, `HOME`, `CLAUDE_CONFIG_DIR`, `MAX_THINKING_TOKENS`, locale/term vars | the CLI itself |

Dropped from the success spawn: `MIO_BEARER_TOKEN`, `MIO_COMMUNITY_TOKEN`,
`MIO_STRIPE_TEST`, `JIRA_TOKEN`, `JIRA_EMAIL`, `GITHUB_TOKEN`,
`SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `PUSHER_*`, `COMMUNITY_*`, `SLACK_USER_TOKEN`,
and the DA bot tokens.

The `da-shims` PATH prefix (which blocks GitHub writes) stays regardless, as
defence in depth.

## Idempotency & concurrency

- `successState` guard keyed on the source message ts, shared with the button
  path, so a mention and a click on the same inquiry cannot both spawn a run.
- A mention that is its own root uses its own ts as the key.

## Error handling

- Runner stall/timeout keeps `askWorker.js` semantics (no progress for
  `MIOVA_STALL_MS` is treated as hung).
- Chargebee/HubSpot failures surface in the status message and the thread. No
  silent success.
- If the ticket cannot be confirmed, the runner posts the draft inline with
  `TICKET_URL=none` (existing behaviour).
- Claude weekly-limit failover reuses the backup-account `CLAUDE_CONFIG_DIR`
  mechanism. The backup can draft but not create the ticket, which is the
  documented `TICKET_URL=none` path.
- If `SLACK_SUCCESS_*` are unset the block is skipped entirely and DA is
  unaffected.

## Testing

- Unit: inquiry-text resolution across the three sources; idempotency guard;
  `envAllow` produces the expected key set and excludes every dropped var.
- Regression: `spawnMioVaOnce` without `envAllow` still yields the full
  `process.env`, proving the DA path is untouched.
- Integration: mention the bot in `#mio-digital-assistaint` with a sample
  inquiry, confirm status transitions, ticket created in the Success pipeline,
  draft note on ticket + contact, asker pinged with the link.
- Regression guard: assert the synced playbook drives pricing (Hub Review = $99),
  so the stale-Zapier pricing bug cannot recur.

## Rollout

1. Build the handler + runner token change + `envAllow` behind the env gate.
2. Restart `com.mioda.server`; confirm both socket connections come up and DA
   still answers.
3. Exercise on a real inquiry in `#mio-digital-assistaint`.
4. Invite the bot to `#mio-success-inquiries` once it proves out.
5. Consider migrating the Generate Response button in a later, separate change.

## Reuse summary

~85% existing: the whole `/mio-success` pipeline, `successRunner.js`, status +
heartbeat pattern, Chargebee/HubSpot clients, ticket parsing, idempotency store,
usage/dashboard, backup-account failover, and the community app's second-`App`
wiring pattern. New: one `app_mention` handler, the inquiry-text resolver, the
`envAllow` option, and two env vars.
