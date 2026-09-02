# Success Bot — "Generate Response" for DFY Inquiries

**Date:** 2026-09-02
**Status:** Approved design, pre-implementation
**Repo:** `mio-da-server` (on `ssh mio-air`)

## Problem

DFY / professional-services inquiries land in Slack `#mio-success-inquiries`
(`C07KVC68Y6Q`) via a Zapier zap. Today that zap also *drafts* a reply itself:
step 3 ("Run JavaScript") calls the Anthropic API with a **hardcoded system
prompt** containing a static services catalog, and step 4 posts that draft to
Slack.

That inline draft is the weak, drifting version of `/mio-success`:

- Its pricing is already **stale/wrong** — e.g. "Hub Reviews: $50" (real price
  is **$99**) and an invented "VIP Resources: Free with Scale plan."
- It does **not** verify the live Chargebee plan by domain (the #1 rule before
  any credit talk).
- It does **not** create the HubSpot Success-pipeline ticket or stage the draft
  as a note on the ticket + contact.
- It does **not** use the maintained skill examples, memory, or the humanizer.

We want the real `/mio-success` pipeline (Chargebee verify → HubSpot ticket +
humanized draft note) triggered from Slack, on demand, with `/mio-da`-style live
status, and the requester pinged with the ticket link when it's ready.

## Goals

1. In `#mio-success-inquiries`, offer a one-click **Generate Response** on each
   Zapier inquiry.
2. On click, run the authoritative `/mio-success` flow on the mio-air box.
3. Stream `/mio-da`-style status ("Verifying plan in Chargebee…", "Creating
   ticket…", "✅ Done — Ns").
4. Ping the person who clicked with the HubSpot ticket link when the draft +
   ticket are staged.

## Non-goals

- No auto-generation on every inquiry (human-in-the-loop by design; also skips
  no-action Segment-1 inquiries).
- No public webhook / new ingress (the bot is Socket Mode — see Decisions).
- No sending email or pinning/deleting HubSpot notes (unchanged: humans do that).

## Key decisions

| Decision | Choice | Why |
|----------|--------|-----|
| Ingestion transport | **Watch the channel over existing Socket Mode** | Bot is `@slack/bolt` Socket Mode with no public endpoint. Watching `C07KVC68Y6Q` needs zero new infra and zero Zapier change. A webhook would mean standing up + securing public ingress for marginal data gain, since the skill already parses the pasted inquiry text. |
| Trigger | **Button click** (`gen_success_response`) | Human-in-the-loop; the clicker is the person to ping; skips no-action inquiries. Matches the original ask. |
| Where the playbook lives on the box | **New `success/` surface whose `skills/` is rsynced from canonical `~/.claude/skills`** | The Air does **not** have the skill files, and it's a separate machine (`MacBookAir.localdomain`). A hand-copied playbook would re-introduce the exact drift we're removing. Sync keeps a single source of truth on the main machine. |
| Zapier steps 3 & 4 | **Retire** | The inline Anthropic draft is redundant and stale once the box owns drafting. Step 2 (posts the inquiry) stays as the bot's trigger. |

## Architecture

```
Zapier step 2 posts inquiry → #mio-success-inquiries (C07KVC68Y6Q)   [unchanged]
        │
        ▼
Bot (already running, Socket Mode) sees the message  (message.channels event)
        │  matches Zapier sender + "New DFY Inquiry" text
        │  threads a card:  🎯 [ Generate Response ]   (stores source msg ts)
        ▼
Someone clicks  →  boltApp.action("gen_success_response")
        │  idempotency: replace the button so it can't double-fire
        │  spawns successRunner.js  (modeled on askWorker.js)
        │  live status msg, updated ~every 12s:
        │     ⏳ Verifying plan in Chargebee…
        │     🎫 Creating ticket + staging draft…
        │     ✅ Done — 41s
        ▼
claude -p  on the "success" surface (cwd = ~/mio-da-server/success/)
   playbook = synced sales-outreach + customer-compass + mio-communication-standards
   → Chargebee verify by DOMAIN → HubSpot Success-pipeline ticket
   → humanized draft-reply note on ticket + contact
   (reuses chargebeeClient.js / hubspotClient.js / ticket.js)
        ▼
Bot replies in-thread, @-mentioning the clicker:
   "@<clicker> your draft's ready 👉 <hubspot ticket link>"
```

## Components

1. **Channel watcher** — `message` handler (or event sub) scoped to
   `C07KVC68Y6Q`. Matches the Zapier app as sender and/or the "New DFY Inquiry"
   text. Threads the `gen_success_response` button; stores the source message ts
   for idempotency.
2. **Action handler** — `boltApp.action("gen_success_response")`: `ack()`,
   replace the button (prevent double-fire), record usage, spawn the runner,
   capture `body.user.id` as the person to ping.
3. **successRunner.js** — cloned from `askWorker.js`. Spawns headless `claude -p`
   with `cwd = ~/mio-da-server/success/`, feeds the inquiry text, posts + updates
   the live status message, and returns the ticket URL for the completion ping.
4. **success surface + skills sync** — `~/mio-da-server/success/CLAUDE.md` (thin:
   "run the /mio-success flow; authoritative playbook in ./skills/") +
   `sync-skills.sh` that rsyncs the three skill dirs from the main machine's
   `~/.claude/skills/` into `success/skills/`.
5. **Slack config** — subscribe the app to `message.channels`; invite the bot to
   `#mio-success-inquiries`.
6. **Zapier** — remove steps 3 & 4; keep step 2 (the trigger post).

## Data flow / parsing

- The runner does not need to pre-parse fields: the `/mio-success` skill already
  ingests a pasted Zapier "New DFY Inquiry" block natively. The watcher passes
  the full message text through.
- Verification is by **domain**, not just the form email (existing skill rule).

## Idempotency & concurrency

- One button per source message; after a click the button is replaced with a
  "⏳ Generating… / ✅ Done" state so it can't be clicked twice.
- Track processed source-message ts in the existing store/usage DB to survive a
  bot restart.

## Error handling

- Runner stall/timeout reuses `askWorker.js` semantics (no output for N →
  treat as hung, update status to an error state).
- Chargebee/HubSpot failures surface in the status message and the thread; no
  silent success. If no HubSpot access at runtime, fall back to posting the draft
  text in-thread (contact-note staging is the happy path).
- Claude account weekly-limit failover reuses the box's existing backup-account
  `CLAUDE_CONFIG_DIR` mechanism.

## Testing

- Unit: watcher matcher (Zapier sender + "New DFY Inquiry"), idempotency guard,
  ticket-URL extraction from runner output.
- Integration (staging): post a sample inquiry as the Zapier app → button
  appears → click → status transitions → ticket created in Success pipeline →
  draft note on ticket + contact → clicker pinged with link.
- Regression guard: assert the synced playbook drives pricing (Hub Review = $99),
  proving the stale-Zapier pricing bug can't recur.

## Rollout

1. Build watcher + action + runner + success surface behind the existing bot.
2. Enable Slack `message.channels` + invite bot to the channel.
3. Verify end-to-end on a real inquiry with steps 3 & 4 still live (compare).
4. Retire Zapier steps 3 & 4 once the box output is confirmed better.

## Reuse summary

~90% existing: Socket Mode app, button/action infra, `askWorker.js` status
pattern, `chargebeeClient.js`, `hubspotClient.js`, `ticket.js`, usage/dashboard,
backup-account failover. New: `successRunner.js`, the channel watcher + one
action, the `success/` surface + skills sync, one Slack scope, Zapier cleanup.
