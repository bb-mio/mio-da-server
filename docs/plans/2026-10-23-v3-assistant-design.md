# V3 Digital Assistant: a Slack assistant for Mio V3 (member.dev)

**Date:** 2026-10-23
**Status:** Approved direction (approach A), pre-implementation
**Repo:** `mio-da-server` (on `ssh mio-air`)
**Pattern it copies:** [2026-09-15 Success Bot Slack app](./2026-09-15-success-bot-slack-app-design.md)
**Deadline:** phase 1 answering in Slack by **Tue 27 Oct**, the day the Alliance (ManTalks) moves to V3

## Problem

V3 launches with its first customer on 27 Oct. Support will get V3 questions straight away:

- how to do things
- where things are in the new admin
- whether V3 can do something
- how to connect Zoom, Stripe, a podcast or a custom domain

Today's DA can't answer these well:

1. **Its V3 knowledge is thin.** It's one section near the end of a 1,494-line, V2-heavy `mio-va/agent.md`, plus `v3feature.js`, which only answers "does this endpoint exist?" Nothing describes the new admin's screens, menus or labels.
2. **V2 habits give wrong V3 answers.** Example: a V2 custom domain needs an orange-cloud (proxied) CNAME, but on V3 a proxied CNAME never verifies. One bot that mixes both knowledge sets will blend them.
3. **The docs describe screens that are switched off in prod.** The hub Settings page (Domain, Email, Policies…) is fully documented at docs.member.dev, but it sits behind the `settingsV2` flag, which prod holds OFF (MIO-4940). An assistant that trusts the docs alone sends people to menus they can't see.
4. **V3 changes daily.** Between 10-16 and 10-23 the API grew from 485 to 513 paths, and Zoom, the Stripe API version and custom domains all changed. A one-time knowledge load goes stale within days.

## Goals

- A separate Slack identity, **V3 Digital Assistant**, that answers V3 questions in a thread when @mentioned.
- Answers grounded in V3's own sources, never in V2 behaviour, with a clear status on every feature:
  - **Live in prod**
  - **Dev only**
  - **Not in V3 yet**
  - **Planned (MIO-####)**
- Navigation answers that match what the **prod** admin actually shows, with exact click paths.
- Knowledge that refreshes itself nightly.
- No effect on the V2 DA's speed or behaviour.

## Non-goals (and why)

| Not doing | Why |
|---|---|
| Looking up real customers' V3 data | **Unavailable for now** (Brandon, 2026-10-23). V3 has no support or staff read path: `platform_admin` only bypasses role management and platform alerts, and team API keys or the MCP login see only their own teams. The design leaves a slot for this lane (phase 3). |
| Drafting replies on HubSpot tickets | Phase 3. It needs a list of which customers are on V3. On 27 Oct that's only the Alliance, handled directly. |
| Writing anything on V3 in phase 1 | Test builds come in phase 2, on a dedicated test team only. |
| DMs, slash commands, a user token | Mention-only, the same as the Success Bot. Smallest scope set. |
| A standalone service | It would rebuild the queue, progress updates, fallbacks and ops plumbing, which takes most of a week. It can be split out later if it outgrows the DA (approach B). |

## Key decisions

| Decision | Choice | Why |
|---|---|---|
| App topology | **Separate Slack app, own bot identity** | Its own name, icon and permissions, so a V3 answer is never mistaken for a V2 one. |
| Process topology | **A fourth `new App()` in `src/index.js`, env-gated** | Exactly how the community and Success apps are wired. It reuses the worker pool, usage table, progress messages, model runner, lessons and screenshot tooling. |
| Knowledge | **Its own folder, `v3desk/`, as the claude `cwd`** | Exactly how `success/` works. The V2 `desk/` and `mio-va/agent.md` never load for it. |
| Concurrency | **Its own pool, `V3_CONCURRENCY` (default 1)** | The DA's pool of 3 is untouched, so a burst of V3 questions can't stall V2 tickets. Raise it after launch week if the queue line shows waits. |
| Fallback models | **Backup Claude account only. No Gemini, no ollama** (`llmFallback: false`) | Gemini runs with `cwd = mio-va/` and reads V2's `agent.md`, and a 3B local model has no knowledge at all. Either one would answer V3 questions from V2 knowledge, or invent the answer. If both Claude accounts fail, it says "I can't answer right now, try again shortly." |
| Tools and credentials | **`--tools Read,Grep,Glob`, plus an env allowlist (`envAllow`)** | It only needs to read its own folder, so there's no Bash, Write or web access. The spawn gets only the CLI's own variables, and every V2 secret is dropped: `MIO_BEARER_TOKEN`, HubSpot, Chargebee, Nova, Jira, GitHub, Slack. This builds the `envAllow` the Success Bot design described but never implemented. |
| Navigation truth | **A generated prod admin map, not just the docs** | It's built from the admin source at the **Production** deployment's commit and checked against the live prod bundle, then joined to the docs' wording. |

## Slack app

Created by Brandon from the manifest below (api.slack.com → Create app → From manifest).

**Bot token scopes** (each one maps to a call the code makes):

| Scope | Used for | Phase |
|---|---|---|
| `app_mentions:read` | Receive the `app_mention` event | 1 |
| `chat:write` | Post the answer, and edit its own progress/queue message (`chat.update`) | 1 |
| `channels:history` | Read the thread a mention sits in (`conversations.replies`), public channels | 1 |
| `groups:history` | The same in private channels it's invited to (for example a private QA channel) | 1 |
| `reactions:write` | 👀 on the mention as an instant "got it" | 1 |
| `files:read` | Read screenshots someone attaches to the question ("where is this button?") | 1 |
| `files:write` | Upload annotated admin screenshots into the thread (`files.uploadV2`) | 2, but grant now so the app isn't reinstalled next week |

**App-level token:** `connections:write` (Socket Mode).
**Event subscription:** `app_mention` only. **Interactivity:** on, for the feedback buttons.

**Deliberately not granted:**

- No user token (`xoxp`).
- No `chat:write.public`. It only posts where it's invited.
- No `chat:write.customize`. It has a real name and icon.
- No `im:*`. No DM surface.
- No `commands`.
- No `users:read` or `channels:read`. Nothing calls `users.info` or `conversations.info`.

```yaml
display_information:
  name: V3 Digital Assistant
  description: Answers Mio V3 (member.dev) questions for the support team: how-to, navigation, feasibility and connecting apps.
features:
  bot_user:
    display_name: V3 Digital Assistant
    always_online: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - channels:history
      - groups:history
      - reactions:write
      - files:read
      - files:write
settings:
  event_subscriptions:
    bot_events:
      - app_mention
  interactivity:
    is_enabled: true
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
```

**Tokens on the Air:**

- `SLACK_V3_BOT_TOKEN` (xoxb) and `SLACK_V3_APP_TOKEN` (xapp) go in `~/mio-da-server/.env` (600), piped in silently, never echoed.
- The `.env` loader doesn't override a variable that's already set, so this needs a clean `launchctl kickstart -k`.
- **Home channel:** a new public channel, `#mio-v3-assistant` (name to confirm). Invite the bot there, and to any other channel where people should be able to ask it.

## Architecture

```
Slack @V3 Digital Assistant (Socket Mode)
  └─ v3App.event("app_mention")                         src/index.js (env-gated block)
       ├─ 👀 reaction + "⏳ Checking V3…" status message
       ├─ usage.record({ source: "v3", ... })
       └─ v3Pool.schedule(...)                          own pool, max V3_CONCURRENCY
            └─ spawn src/v3Worker.js (own node process)
                 └─ runMioVaRaw(prompt, { cwd: v3desk/, extraArgs: --tools Read,Grep,Glob,
                                          envAllow, llmFallback: false })
                      claude -p reads v3desk/CLAUDE.md automatically
                      curated files: v3desk/*.md (committed)
                      generated files: v3desk/generated/ (gitignored, nightly)
                 └─ posts the answer as the V3 bot (SLACK_V3_BOT_TOKEN), edits the status line

Nightly (launchd com.mioda.v3-knowledge, 03:30 ET)
  └─ scripts/v3-knowledge-refresh.sh
       ├─ docs mirror        → v3desk/generated/docs/ (recursive /_llms/ crawl)
       ├─ prod admin map     → v3desk/generated/admin-map.md
       ├─ release notes      → v3desk/generated/releases.md (last 30 days)
       └─ on failure only    → the DA's thread in #mio-agent-logs ("[V3] knowledge refresh failed …")
```

## Components

| Piece | New / reused | Notes |
|---|---|---|
| `src/index.js` V3 block | New, about 60 lines | Copies the Success app block: `new App({ token: SLACK_V3_BOT_TOKEN, appToken: SLACK_V3_APP_TOKEN, socketMode: true })` and a no-op unless both tokens are set. Handles `app_mention`, feedback buttons, and a thread follow-up that resumes the claude session. |
| `src/v3Worker.js` | New, modelled on `successRunner.js` | Runs the answer, posts as the V3 bot and closes the usage row. Reuses `runMioVaRaw` and `slackifyLinks`. Its session key is `v3session:<thread>`, separate from the DA's `chatsession:`. |
| `src/slackImages.js` | New | Downloads images attached to the mention or its thread, so claude can Read them. The DA has no such reader for mentions; `files.js` handles files the DA *makes*. |
| `src/workerPool.js` | Reused | A second `createPool({ max: V3_CONCURRENCY })` instance. The queue line reads "⏳ Checking V3… (Queue: 1/1, currently 2nd)". |
| `v3desk/CLAUDE.md` | New | The persona, answer rules (below), safety rules and an index of the knowledge files. |
| `v3desk/generated/docs/` | Generated nightly | The docs.member.dev mirror: 744 pages + `mio-openapi.json` (513 paths on 10-23). |
| `v3desk/generated/admin-map.md` | Generated nightly | One row per admin page: area, sidebar label, route, **live in prod? (yes / flagged off / held)**, matching docs page. |
| `v3desk/v3-facts.md` | Curated, reviewed by Brandon | The hard-won facts and gotchas, most of them not in the docs. Seeded from the `/mio-v3` notes (sections 8b to 8d): connecting Zoom, Stripe, podcast and Drive; custom domains (TXT first, then a grey-cloud CNAME); the V2-to-V3 domain move; Stripe gaps; Zoom auto-import behaviour. |
| `v3desk/known-gaps.md` | Curated | The open MIO- tickets support should mention. Examples: MIO-4013 disconnecting Stripe doesn't stop renewals; MIO-5474 no receipt for one-time purchases; MIO-5966 no per-connection Zoom auto-import switch; MIO-2865 a proxied CNAME never verifies; MIO-5186 old V2 links aren't redirected. |
| `v3desk/migration.md` | Copied | `MioV3/V2-TO-V3-MIGRATION-REFERENCE.md` + `CORRECTIONS.md`, for "will X carry over?" questions. Fix the stale tracking line first: the docs say a hub stores a GTM container ID. |
| `v3desk/generated/releases.md` | Generated nightly | Admin `CHANGELOG.md` at the prod commit, mio-hub release notes, and the docs' breaking-changes page, last 30 days. |
| `scripts/v3-admin-map.js` | New | Reads `Searchie-Inc/mio-platform` at the Production deployment's commit through `gh api` (the DA's `GITHUB_TOKEN`, bb-mio has read): `src/app/areas.ts` (areas + flags), `src/features/hubs/hub-nav-config.ts` and the `src/routes/_app/**` file routes. It then checks each flag against the live `app.member.dev` bundle. A flag it can't confirm is written as "unverified in prod". |
| `scripts/v3-knowledge-refresh.sh` | New | Runs the four steps above into a temp folder and swaps it in only when every step succeeded. Otherwise it keeps yesterday's pack and alerts. |
| `src/v3feature.js` | Not used by the V3 bot | The spec is in the local mirror (`generated/docs/mio-openapi.json`), so the bot has no Bash or web access. The DA keeps using it. |
| Feedback buttons | New (phase 1) | 👍 Helpful / 👎 Wrong under every answer. 👎 opens a box for the right answer; it's saved to `data/v3-corrections.jsonl` and posted in the DA's thread in `#mio-agent-logs`, so Brandon can fold it into `v3-facts.md`. **Phase 2:** wire it into `lessons.js` with a new `v3` scope (today it only accepts `desk`, `engineer` and `both`), so V3 and V2 lessons never mix. |

## Answer rules (in `v3desk/CLAUDE.md`)

1. **V3 sources only.** Never answer from V2 behaviour. If someone asks "does it work like V2?", compare the two explicitly.
2. **Every feature gets a status:** Live in prod / Dev only / Not in V3 yet / Planned (MIO-####).
3. **Navigation** gives the exact click path using the admin map's labels, for example **Account → Integrations → Connect Zoom**.
   - If the docs describe a screen the map marks as flagged off, say so. Give the working route instead: "Not in the admin yet. Eng or support can set it up through the API."
4. **Customer accounts:** "I can't see customer accounts on V3 yet." Then say what to ask the customer for: the hub URL, a screenshot, the exact error.
5. **Unknown means unknown.** If the knowledge doesn't cover it, say so and name who would know (the #8-mio-development channel). Don't guess.
6. **Cite** the docs page or MIO ticket behind each claim, so support can check it.
7. **Customer-ready text**, when asked for, follows Brandon's style: short, warm, no recap, no em dashes, signed "Brandon". Reuses `humanizeReply`.
8. **Read-only.** Phase 1 never writes to V3 and never contacts a customer.

## Data flow

1. Mention → 👀 + status message → usage row → V3 pool. If the pool is full, the status message shows the queue position.
2. The worker builds the prompt from three things:
   - the mention text
   - the thread so far (`conversations.replies`)
   - any attached screenshots (`files:read`)
3. Claude runs with `cwd = v3desk/`, reads `CLAUDE.md`, and greps the knowledge files it needs.
4. The answer posts in the thread as the V3 bot, and the status line becomes "✅ Answered in Ns". Feedback buttons sit under the answer.
5. A follow-up mention in the same thread resumes the same claude session, so it remembers the conversation.

## Concurrency and limits

- **V3 pool:** default 1, separate from the DA's 3. It shares the team@membership.io Claude subscription, so a very busy launch week could hit the subscription's rate limits for both bots. Watch the usage table.
- The knowledge refresh runs at 03:30 ET, outside support hours, and never while a V3 worker is running.

## Error handling

| Failure | What happens |
|---|---|
| Claude fails or times out | Backup Claude account (same folder, same rules). If that fails too: "I can't answer right now, try again in a few minutes." The usage row is marked as an error. |
| Knowledge older than 48 h | The answer gets a first line: "My V3 notes are N days old; recent changes may be missing." The refresh failure is already alerted. |
| Refresh step fails | Yesterday's pack stays. One `[V3]` alert in the DA's thread in `#mio-agent-logs` (Air rule: everything inside the app's thread, no broadcasts). |
| Admin map can't confirm a flag | The row says "unverified in prod", and the answer says so. |
| Claude login expired | The existing `authWatch.js` covers both bots (same token). |
| Bot tokens missing | The V3 block doesn't start. The V2 DA is unaffected. |

## Testing

- **Unit tests** (offline, `npm test` on the Air):
  - the env gate (no tokens → no app)
  - the V3 mention routes to `v3Worker` with `cwd = v3desk/`
  - the V3 pool cap doesn't touch the DA pool
  - the admin-map generator against a fixture copy of `areas.ts` and `hub-nav-config.ts`: `settingsV2: false` → the Domain page is marked flagged off
  - the refresh script's keep-yesterday-on-failure behaviour
- **Answer test set** (before Tuesday): about 25 real V3 questions from this week's Slack threads, each with the expected answer. Examples:
  - moving a V2 custom domain
  - "where do I connect Zoom?"
  - "does Zoom auto-import into a playlist?"
  - "why can't I find Domain settings?"
  - Stripe disconnect behaviour
  - "can members get a receipt for a one-time purchase?"
  - "will my analytics move over?"
  - Run through the worker and checked by Brandon. **Ask before an automated judge run** (it uses the paid Jev judge).
- **Live smoke test:** one mention in `#mio-v3-assistant` after deploy, plus a check that a V2 DA mention still answers normally.

## Rollout

| When | Step | Who |
|---|---|---|
| Fri 23 Oct | Create the Slack app from the manifest, create the app-level token, create `#mio-v3-assistant`, invite the bot | Brandon |
| Fri 23 → Mon 26 | Build phase 1: V3 block, worker, `v3desk/`, curated facts and gaps, admin map, refresh job, tests | Claude, reviewed per task |
| Mon 26 | Tokens into the Air `.env`. Deploy with `~/bin/deploy mio-da-server` (tests, gated restart when no `claude -p` is running, automatic rollback). Run the answer test set | Brandon + Claude |
| Tue 27 | Open the channel to the support team | Brandon |
| Week of 2 Nov | **Phase 2:** annotated admin screenshots and feasibility test builds (see below) | |
| Blocked | **Phase 3:** customer lookups and V3 ticket drafts | Needs eng access + a V3 customer list |

### Phase 2 prerequisites

- **A V3 service account** (its own email, password sign-in) for Playwright screenshots of the prod admin, following the DA's screenshot standard: ONE numbered message.
- **A dedicated V3 test team** and API key for feasibility builds. It's not Ontario HXC, Brandon's Team or nc-concerthall.
- **An egress-guard exception** that allows `api.member.dev` writes only when that test team's id is in the path. Today all `api.member.dev` writes are blocked (Creator Lab hardening).

## Open questions

- **Channel name and visibility:** `#mio-v3-assistant` (public) unless Brandon prefers otherwise.
- **Who reviews `v3-facts.md`** before Tuesday: Brandon alone, or also someone from eng (Jarius/Mihai)?
- **Should the V2 DA point people to it?** For example, the DA adds one line when a question is clearly about V3: "For V3, ask @V3 Digital Assistant." It's small and optional for phase 1.

## Reuse summary

The new pieces are:

- one `index.js` block
- `v3Worker.js` and `slackImages.js`
- the `v3desk/` folder
- two scripts and one launchd job

Everything else comes from the DA: the worker pool, usage tracking, the claude runner and its backup account, the auth watch and the deploy flow. Later, the lessons loop and the screenshot standard.
