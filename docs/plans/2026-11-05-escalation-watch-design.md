# Escalation watch for high-value clients: design

Approved by Brandon, 2026-11-05. When a high-value client has gone back and forth with us without the
problem being solved, the DA tells the owner it should be escalated. If it already was, the DA says
where and reminds them to check that thread or close the ticket. The same watch covers the Enterprise
clients' own Slack channels, which today never reach the DA channel.

Brandon: "If any VIP/High spend users email in, the DA should warn the ticket owner in the mirrored
digital-assistant thread that this should be escalated. The general condition is that if we reply
twice, and the client replies back to us for a third time without approval of resolution then thats
when the escalation suggestion should be raised." Edge cases he named: "some clients may email
multiple messages at once, resume a ticket thread with completely new topics or false triggers."
Then: "I am NOT seeing enterprise level escalations being brought to the digital assistant channel."

## Decisions (Brandon's answers)

- **Who:** the ticket card's "check first" set: Enterprise, VIP, Mastermind and High-Value on the
  canvas; very high or high value by spend; current Mastermind members (TME Mastermind Tracker); and
  their assistants or team members (`clientValue.assess` → `caution` from value or links, not from
  done-for-you alone).
- **Judging:** rules first, then a quick AI read only when a high-value client reaches turn 3.
- **Not needed?** A "Why not needed?" dropdown, not a single button. "Escalated already" searches for
  the escalation and links it.
- **Before warning:** check whether it's already escalated. If it is, remind the owner to check that
  thread for updates or close the ticket, instead of suggesting an escalation.
- **Unassigned tickets:** warn too, with no @-mention ("No ping needed").
- **Enterprise Slack channels:** a card per conversation in the DA channel, plus the same warnings.

## Why Enterprise escalations never showed up (checked 2026-11-05)

- The **Mio - Enterprise Support** pipeline has been dead since 2025-05-19 (349 tickets, none since).
- Enterprise clients rarely email. In 60 days there were 6 tickets from the 35 Enterprise emails on
  the canvas, and all 6 got DA cards.
- Their conversations happen in their Slack Connect channels (#8-mio-cgpro, #8-mio-mantalks, …).
  **Mio Radar** (Jamal's bot) alerts the support group DM on top-level posts only, never on thread
  replies. The DA's ticket watch covers HubSpot only. So follow-ups in threads go unseen (Wayne
  Stiles, September: 13 days).
- The DA **bot is not in** the 11 Enterprise channels (`channel_not_found`), and shouldn't be. **The
  user token (Brandon's) reads all 11.** Messages carry `user_team`: ours is `T0J5WJFQT`, and each
  client has its own (`T02R8087QAZ` CG Pro, `T0985H626JZ` ManTalks, …). Single-channel guests and
  bot or system posts carry none.

## The core: counting turns (shared by both sources)

`src/turns.js`, pure, input `[{ id, ts, side: "client"|"us"|"skip", text }]` oldest first:

1. **Sides.**
   - HubSpot: inbound email = client, outbound = us.
   - Slack: our workspace's non-guest users = us; anyone else, including guests, = client; bots and
     system messages = skip.
   - **Skip:** auto-replies and out-of-office ("automatic reply", "out of office", "undeliverable",
     "auto-response"); our own team on CC (inbound from @membership.io / @searchie.io); our internal
     notes, which aren't emails.
2. **Turns.** Consecutive messages from the same side collapse into one turn. A client sending three
   emails before we answer is one turn, and two back-to-back replies from us are one turn.
3. **Episodes** (where the count starts):
   - the ticket was closed between two turns (`hs_last_closed_date`), or a Slack thread was resolved
     (a ✅ reaction from us);
   - 14+ days of silence before a client turn;
   - the AI read says "new topic" (below);
   - a person picks "New topic" in the dropdown.
   Each of these makes the next client turn turn 1.
4. **Trigger.** The episode's turns go client, us, client, us, **client**: the client's 3rd turn,
   after two of ours. Then:
   - **Thank-you / approval** (`thankYou.isThankYouOnly` on the turn's text) → no.
   - Otherwise the **AI read** (Haiku, Jev's cheap path: thinking off, ~1–2k tokens). It gets the
     last client turn, our last reply and the episode's first message, and answers one of
     `unresolved | resolved | will_try | new_topic | auto_reply`. Only `unresolved` warns.
     `new_topic` restarts the episode from this turn.
   - **Once per episode:** the episode's first message id is recorded as warned.

## A. HubSpot Support tickets (in `ticketWatch`, Mon–Fri 8–6 ET)

- Runs on the passes where the watch already reads a ticket's emails (`replyDue`). It adds a
  `decideEscalation(...)` step after the reply step. State goes in the existing `watch:<id>`
  (`escEpisode`, `escWarnedFor`, `escalation`).
- **Scope:** the six mapped owners' tickets (@-mention), **plus unassigned** open Mio - Support
  tickets (no mention). Unassigned tickets need a small read of open tickets with no owner, using
  the open-ticket search from the after-hours plan.
- **Escalation check before warning** (`escalation.findEscalation`, extended):
  1. the DA's own "🚨 Escalated to" line in the ticket's thread;
  2. the "Waiting on Development Team Action" stage;
  3. Slack search for the ticket id in the escalation channels (`escalate.js` list:
     #8-mio-engineer-support, #8-mio-support-team, #8-mio-expansion, #8-mio-success-questions);
  4. **new:** Slack search for the customer's **email** and **name** in the same channels, newest
     first, within the episode's dates;
  5. **new:** an escalation a person linked with the dropdown (`watch:<id>.escalation`).
- **Message, in the ticket's thread** (the ticket card's thread in the DA channel, C0BER0XHD2S):
  - **Already escalated:** `📌 <@owner>: *Matthias Barker (VIP)* wrote a third time on a ticket
    that's already escalated in #8-mio-engineer-support (<link|view>). Check that thread for updates,
    or close the ticket if it's resolved.`
  - **Not escalated:** `🚨 *Escalation suggested* <@owner>: *Matthias Barker (VIP)*, 🔴 very high
    value. We've replied twice and they've written a third time without saying it's resolved:` plus
    a quote of their latest turn (≤ 400 chars). Then buttons **[🚨 Escalate]** (the existing
    `escalate.js` flow) and the **"Why not needed?"** dropdown.
- **Hours:** the watch's own (Mon–Fri 8–6 ET). A turn 3 that arrives overnight is caught on the
  first pass after 8.

## B. Enterprise Slack channels (new `src/enterpriseWatch.js`, every 5 minutes, all hours)

- **Channels:** the Enterprise rows of the canvas registry. The client list (`clientRegistry`) reads
  each row's Slack channel too, so a new Enterprise client is picked up within 6 hours.
- **Reading:** user token, `conversations.history` (since the last check) and `conversations.replies`
  for threads with new replies. Read-only. **Never posts in a client channel**: no client channel id
  may ever reach a Slack write call (enforced in code and tested).
- **A card per conversation**, in the DA channel, when:
  - a client posts a new top-level message (a new conversation), or
  - a client replies in a thread after one of ours (a follow-up). That's Radar's blind spot.
  The card shows the client (Enterprise) and value line, the channel, who on our side replied last,
  the quote, and a link to the message. It has **Run DA**: the DA reads the whole Slack thread, the
  way a forwarded thread is read today. One card per Slack thread; later turns post in the card's
  thread.
- **Escalation:** the same turn count per Slack thread, with the same AI read, escalation check,
  messages and dropdown, posted in the card's thread. Search (4) uses the client's account emails
  and name from the canvas.
- **No @-mentions**: Enterprise channels have no single owner in the mapping. The card names who
  replied last.
- **Overlap with Radar:** both see new top-level posts (Radar in the group DM, the DA in the DA
  channel). Only the DA sees thread follow-ups and does the count.

## The "Why not needed?" dropdown

A `static_select` on the warning. The choice is recorded (`escalation:feedback` log: ticket or thread,
reason, who, when), and:

| Reason | What the DA does |
|---|---|
| Escalated already | Searches again (1–5). Found: posts "🔗 Linked to the escalation in #… (view)" and saves it, so later turns get the "check for updates" reminder. Not found: opens a small pop-up asking for the link, then saves that. |
| Client satisfied | "Noted." with the ticket link: close it in HubSpot if it's resolved. No new warning this episode. |
| New topic, not a follow-up | Restarts the count from that turn. |
| Auto-reply or not the client | Marks the turn skipped, so the count recomputes without it. |
| Handled another way (call or meeting) | No new warning this episode. |
| Other | Optional note. No new warning this episode. |

The warning message is updated to show the choice and who made it, and the controls are removed.

## Failure handling

- AI read fails or times out → no warning; logged, and retried on the next pass (at most 3 times per
  turn).
- Slack search fails → warn as "Escalation suggested" with "(couldn't check for an existing
  escalation)".
- Value check fails → no warning; the client is unknown, and we never guess high value.
- The user token can't read a channel → one line in the server log a day per channel, and a note in
  the DA channel the first time.

## Testing and rollout

- **Unit tests (`turns.test.js`):**
  - collapsing bursts on both sides; skips (auto-reply, our CC, bots);
  - episode resets (closed, 14 days, new topic);
  - the trigger exactly on the 3rd client turn after two of ours, never on the 2nd or 4th;
  - once per episode;
  - thank-you → no warning.
- **Unit tests (other):**
  - the AI read's answer parsing;
  - the escalation search by email and name;
  - the dropdown handlers;
  - the Enterprise watcher can never write to a client channel id.
- **Replay:** run the turn count over the last 60 days of high-value tickets and Enterprise threads
  in dry mode (`ESCALATION_WATCH=dry`), and list what would have fired. Brandon reviews that list
  (expected false triggers, missed ones) before anything posts.
- Then `ESCALATION_WATCH=on`. Watch a week of dropdown choices. "Auto-reply" or "New topic" picks
  are tuning signals.

## Not in scope

TME pipelines; @-mentions in Enterprise channels; posting anything in client channels; changing Mio
Radar.
