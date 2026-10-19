# V3 Waitlist Replies Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Post every reply to the "You're in…" waitlist email as a coloured card in one Slack thread, 24/7 until Jan 31 2027.

**Architecture:** One self-contained module (`src/waitlistReplies.js`) called from the existing 5-minute tick (not awaited, own in-flight guard), modelled on `src/bugReport.js`. Reads HubSpot emails, labels each reply with one Haiku call (DA fallback tiers behind it), posts via `@slack/web-api`, keeps state in `store.js` meta/seen namespaced by channel. Design: `2026-10-19-waitlist-replies-design.md`.

**Tech Stack:** Node 20, axios, @slack/web-api, better-sqlite3 (store.js), `claude -p --model haiku`, node:test.

---

### Task 1: Pure helpers (cleanup, labels, card, parent, modal)

**Files:** Create `src/waitlistReplies.js`, `src/waitlistReplies.test.js`

Tests (made-up text): subject filter; `stripQuoted` (wrapped "On … wrote:", Outlook blocks, phone footers); `unwrap`; `isLong` boundary (180 chars / 3 lines); `normalizeLabel` + colour precedence; `parseAi` verbatim checks; short/long/unlabelled cards; parent colour key + tally; modal; auto-reply detection; `tidyName` / `realCompany`; em dash removal.

Run: `node --test src/waitlistReplies.test.js`

### Task 2: Poll + state

Tests with fake `hs` / `web` / `store` / `llm`: parent then oldest-first thread replies, tally `chat.update`, follow-up marker, idempotent second pass, cursor − 48h lookback, grey fallback, retry + one DM after 3 failures, per-channel state, closing note after `WAITLIST_END`, overlapping-tick guard.

### Task 3: Dry run against real data

`node src/waitlistReplies.js --dry-run --limit=6` on the Air. Prints cards, posts and saves nothing.

### Task 4: Wire into index.js

Tick: `wl.pollWaitlistOnce(wl.depsFromEnv({ store, log }))` gated on `WAITLIST_REPLIES !== "0"` and `WAITLIST_CHANNEL`. Bolt: `waitlist_show_more` (modal from meta `waitlist:full:<emailId>`) and `waitlist_open_ticket` (ack only).

Run: `node --check src/index.js && npm test`

### Task 5: DM test

`.env`: `WAITLIST_CHANNEL=<Brandon's user id>`. Restart when idle (`launchctl kickstart -k gui/$(id -u)/com.mioda.server`). Watch `waitlist:` lines in the server log; check parent, colours, Show more, ticket links in the DM.

### Task 6: Go live (after Brandon approves the DM run)

Invite the DA bot to #8-mio-product, set `WAITLIST_CHANNEL=C01KAP77MSN`, restart when idle. State is per channel, so the real channel gets its own full backfill.
