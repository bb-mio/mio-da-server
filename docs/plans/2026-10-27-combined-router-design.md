# Combined support bot: one front door for V2, V3 and parity questions

**Date:** 2026-10-27
**Status:** Approved and built 2026-10-27 (src/router.js; parity map v3desk/parity.md)
**Names (Brandon, 2026-10-27):** Coordinator = *Membership.io Digital Assistant* (this new bot) · V2 specialist = *Mio V2 Digital Assistant* (the DA) · V3 specialist = *member.dev Digital Assistant*
**Names take effect when the V3 beta launches, 2026-11-05 (Brandon).** Until then the bots keep their Slack names (DA "Membership.io Digital Assistaint", V3 "Mio V3 Digital Assistant", Coordinator "Membership io Digital Assistant") and the Coordinator stays in #mio-v3-digital-assistant. The DA's hints keep "@Membership.io Digital Assistant"; the Coordinator says "the V2 assistant" / "the V3 assistant", so it reads right under either name. On Nov 5: rename in Slack, then re-apply the hint strings from commit 43ebc68 (desk/CLAUDE.md, src/askWorker.js, src/escalate.js, src/slackClient.js, mio-va/CLAUDE.md, docs/lessons-loop.md, v3desk/CLAUDE.md title).
**Repo:** `mio-da-server` (on `ssh mio-air`)
**Builds on:** [V3 assistant](./2026-10-23-v3-assistant-design.md), the DA's mention flow

## Problem

Support now has two specialist bots:

- **The DA** (V2 / membership.io): Nova, prod reads, impersonation, screenshots, a review loop.
- **The V3 Digital Assistant:** V3 notes, live Jira, and a read-only V3 account.

As customers move to V3, people won't always know which one to ask. Some questions need both: "they used folder auto-sync in V2, what's the V3 version?" Copying V2 knowledge into the V3 bot, or the reverse, would bring back the V2-habit errors the V3 design was built to avoid.

## Decision (Brandon, 2026-10-27)

- **A new, separate Slack bot is the single front door.**
- **It only routes and compares; it holds no platform knowledge.**
- **The specialists answer in the thread under their own names**, with all their features. For a parity question both answer, then the Coordinator adds a short side-by-side comparison.

## How it works

1. **Mention.** Someone @mentions the Coordinator (*Membership.io Digital Assistant*). It adds 👀 and posts "🧭 Working out V2 or V3…".
2. **Route.** It decides `v2`, `v3` or `both` (see Routing). The status line says why, for example "🧭 V3: the link is hub.member.dev". A follow-up in the same thread keeps the thread's route unless the new message clearly signals otherwise.
3. **Dispatch** (in the same process, so the specialists' own code runs):
   - **v2:** runs the DA's normal mention flow for that thread. The DA reads the thread and linked tickets, answers, posts as the DA, and keeps its buttons, screenshots, review loop and session resume.
   - **v3:** runs the V3 assistant's flow. The V3 bot posts with its notes, live Jira and the live account.
   - **both:** both run in parallel. When both finish, the Coordinator posts "⚖️ V2 vs V3": one line per difference, plus whether the V2 thing exists in V3, where it lives now, and the ticket. That comes from both answers plus `v3desk/parity.md`.
4. **The DA and the V3 bot must be in the channel** to read and post there. The Coordinator says so if one isn't.

## Routing (cheapest signals first)

1. **DA action words → v2:** `draft`, `proceed with the build`, `remember:`, `jira-audit`, `investigate deeper`, `replicate`, `escalate`. These are the DA's own commands. Typed to the Coordinator, they pass straight to the DA's full mention handler so they keep working after the rename.
2. **Explicit words:** "V3", "member.dev", "new platform" → v3. "V2", "legacy", "membership.io" (alone), a SRCH ticket → v2. "both", "compare", "vs", "parity", "equivalent", "used to … in V2" → both.
3. **Links:**
   - `member.dev` / `hub.member.dev` / `app.member.dev` → v3.
   - `app.membership.io` / `*.membership.io` hubs / a HubSpot ticket link → v2, unless the customer is on V3 (next step).
4. **Customer list:** `config/v3-customers.json` holds the domains, emails and hub slugs of customers already moved to V3 (the Alliance / ManTalks today). A match → v3. Eng's cut-over runbook adds rows.
5. **Otherwise:** a fast classifier (claude haiku, no tools, about 1 to 2 s) reads the question and thread and returns `{"route":"v2|v3|both","why":"..."}`.
6. **When unsure: v2.** V2 is still nearly all of support, so a wrong guess may cost a V3 answer, never a V2 one. When the route is v2 by default and the question could be V3, the status line says: "Answered for V2. If this customer is on V3, ask again with V3 in the question."

## Parity map: `v3desk/parity.md` (built first; the compare step needs it)

One row per V2 feature:

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|

The V3 status is one of: same, moved, partial, missing, planned.

**Seeded from:**
- the October gap scan matrix (27 rows)
- Marius's audit of 161 V2 admin features
- `migration.md` and `v3-facts.md`
- feature NAMES and locations only from the DA's V2 notes, not its procedures

**Kept current like the rest of v3desk:**
- The Jira sync cites its tickets.
- The release step (`v3Curate`) can edit it.
- The V3 bot reads it too, for "what's the V3 version of X?".

## Slack app

A new app, created by Brandon, named **Membership.io Digital Assistant**. That is the name support already types, so habits land on the front door.

**Renames:**
- The DA app becomes *Mio V2 Digital Assistant*. Its app name is already changed; its **App Home → Display Name** still reads "Membership.io Digital Assistaint".
- The V3 app becomes *member.dev Digital Assistant*.
- Nothing in code matches bots by name (only by user id), so the renames are safe.
- The DA's own hints ("@… draft", "proceed with the build", jira-audit, remember:, the escalate error) now say *@Mio V2 Digital Assistant*. The V3 bot's CLAUDE.md names itself *member.dev Digital Assistant*.
- **Order:** rename on Nov 5 (see Names above). The DA-hint and V3-title edits from 43ebc68 were rolled back on 10-27 and go back in that day.

- **Bot scopes:** `app_mentions:read`, `chat:write`, `channels:history`, `groups:history`, `reactions:write`, `files:read`.
- **App-level token:** `connections:write` (Socket Mode).
- **Event:** `app_mention` only.
- **Not in v1:** DMs (the DA keeps its DM support) and slash commands.
- **Tokens on the Air:** `SLACK_ROUTER_BOT_TOKEN` / `SLACK_ROUTER_APP_TOKEN`, relayed with the usual silent command.
- **Off switch:** `ROUTER_BOT=0`.

## Components

| Piece | New / changed |
|---|---|
| `src/router.js` | New. Signals, the customer-list match, the haiku classifier, and the compare prompt. Pure functions plus an injected claude runner; unit-tested. |
| `config/v3-customers.json` | New. The customers moved to V3. |
| `src/index.js` | Changed, carefully: the DA's mention core is pulled into a function the router can call (`askDa`), the V3 block exposes `askV3`, and a new router app block calls them. **Only additions plus that extraction; deletions are checked against the diff.** |
| `src/v3Worker.js` | Small change: saves its final answer text (`v3answer:<thread>`) for the compare step. The DA already saves `transcript:<thread>`. |
| `v3desk/parity.md` | New, curated and then auto-updated. `v3Jira` and `v3Curate` add it to their file lists. |

## Error handling

| Failure | What happens |
|---|---|
| Classifier fails or is slow (over 10 s) | Signals only, else v2. |
| One specialist fails in a "both" run | The other's answer stands. The compare step says which side is missing. |
| A specialist isn't in the channel | The Coordinator says "Invite @Mio V2 Digital Assistant (or @member.dev Digital Assistant) here" and stops. |
| Router tokens unset or `ROUTER_BOT=0` | The block doesn't start. The DA and V3 bot are untouched. |

## Testing

- **Unit tests:**
  - routing signals: links, explicit words, the customer list, the default
  - classifier JSON parsing, plus a timeout falls back to v2
  - follow-up route stickiness
  - compare prompt shape
  - a deleted-lines guard on the `index.js` extraction (`git diff --numstat`)
- **Live:**
  - one V2 question, one V3 question, one parity question in a test channel with all three bots
  - check that the DA's own mentions still work unchanged

## Rollout

1. Parity map.
2. `router.js` + the customer list.
3. The `index.js` wiring, behind `ROUTER_BOT`.
4. Brandon creates the Slack app and relays the tokens.
5. Deploy, live test, then invite the bot where support works.
