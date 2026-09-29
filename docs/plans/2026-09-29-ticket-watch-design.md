# Ticket Watch: SLA pings, escalation notes, thank-you auto-close, weekly bug report

Design approved by Brandon, 2026-09-29. Implementation plan: `2026-09-29-ticket-watch.md`.

## Problem

Tickets go stale in three ways, and one weekly request goes unanswered:

1. **Customers say "thanks" and the ticket reopens.** The reply moves the ticket back to "Waiting on us", nobody notices, and it sits open.
2. **SLA pings almost never fire.** `pollSlaOnce` (index.js) has posted 8 alerts all of September, the last on 09-17. A read-only dry run over the 216 open tickets on 2026-09-29 shows why: only 8 were eligible (threaded + stage in our court + owner mapped), and all 8 were within SLA. 177 tickets have an owner with no Slack mapping, 128 have no DA thread (123 of those are older than 90 days and predate the DA), and 189 sit in stages that aren't ours.
3. **Breached tickets get one ping, then silence.** After the breach alert the pass never speaks again, however long the ticket sits.
4. **The weekly Bug Report Request gets no answer.** A workflow bot (`B076J3B6W1L`, "Bug Report Request") posts every Monday 09:15 ET in `#8-mio-engineer-support` (`C069EHJBV8W`) asking for high-priority Jira IDs with related HubSpot tickets. The 2026-09-28 post had no replies.

## Decisions (Brandon, 2026-09-29)

| Question | Decision |
|---|---|
| Whose tickets get pings | The six mapped owners only (`SLACK_USER_MAPPING`: brandon.b, erika, jamal, rashid, remshar, zyra) |
| Tickets owned by anyone else | Skipped entirely: no pings, no auto-close |
| Hours | Posts go out Mon-Fri 08:00-18:00 America/New_York. The SLA clock stays Jamal's Mon-Fri 09:00-17:00 (`sla.js`, unchanged) |
| Thank-you reopens | Auto-close in HubSpot + notify in the thread with a Reopen button |
| Re-pings on a breached ticket | Every 4 business hours while it stays breached, unescalated and untouched |
| Bug report | DA replies in the Bug Report Request thread with every ticket in "Waiting on Development Team Action", days in stage, and a suggested urgency |

## Approach

One **ticket watch pass** replaces `pollSlaOnce`. It runs on the existing 5-minute poll, fetches open tickets once, and walks each ticket through escalation, then ready-to-close, then SLA, so the steps can't contradict each other (for example an SLA ping on a ticket that was just closed). The weekly bug report is a separate small pass on the same poll, because it is triggered by a Slack message rather than by ticket state.

Rejected: three independent passes (3x the HubSpot calls and ordering conflicts), and HubSpot workflows for auto-close (they can't tell "thanks!" from "thanks, but...").

## Components

All new logic lives in new, testable modules. `index.js` holds another session's uncommitted work, so it only gets a small wiring hunk, committed on its own (`git apply --cached` of a patch built against HEAD, as in 3703ec6 / 1219b0a / 9211868).

| Module | Role |
|---|---|
| `src/opsHours.js` | `canPostNow(now)`: Mon-Fri 08:00-18:00 America/New_York. Pure, injectable clock |
| `src/thankYou.js` | `stripReply(text)` (quoted history + signature) and `isThankYouOnly(text)` → `{ match, reason }`. Pure |
| `src/escalation.js` | `findEscalation({ ticket, threadMessages, searchSlack })` → `{ where, link } \| null` from three sources |
| `src/ticketWatch.js` | `decide(ticket, ctx)` (pure decision per ticket) + `runTicketWatch(deps)` (I/O: HubSpot, Slack, store) |
| `src/bugReport.js` | `collectDevTickets(hubspot)`, `urgencyFor(stats)`, `formatReport(rows)`, `pollBugReportOnce(deps)`, CLI `--dry-run` |
| `src/hubspotClient.js` | (other session's WIP file) not modified. New HubSpot calls this needs (stage date, emails with parsed timestamps, stage update) live in `src/hubspotTickets.js` |
| `src/index.js` | Wiring only: call `runTicketWatch` + `pollBugReportOnce` where `pollSlaOnce` runs today; register the Reopen button |

## Ticket watch: per ticket, per poll

Runs only when `canPostNow()` is true. Scope: open tickets whose HubSpot owner email is in `SLACK_USER_MAPPING`. Everything else is skipped.

If a ticket that needs a post has no DA thread (rare for these owners), the DA posts the normal ticket card first (`handleTicketEvent`) and replies under it.

### 1. Escalated?

Sources, checked in order, first hit wins:

1. The ticket's DA thread contains the Escalate button's confirmation (`🚨 Escalated to <#C…>`).
2. The ticket's stage is a "Waiting on Development Team Action" stage.
3. Slack search (`SLACK_USER_TOKEN`, scope `search:read`) for the ticket id or its HubSpot record URL, outside `#mio-digital-assistant`, within the last 30 days.

On the first detection the DA posts once in the thread: "📌 Escalated in #channel (link). SLA pings paused." State `watch:<id>.escalated` stores it. An escalated ticket gets no SLA pings.

### 2. Ready to close? (auto-close)

All must hold:

- Stage is in our court (`sla.stageIsOurCourt`: "New" / "Waiting on us").
- The latest email is inbound (from the customer), and the email before it is outbound (our reply). A thank-you with nothing of ours before it is not a reopen.
- `isThankYouOnly(latest)` matches.

Then:

- **Shadow mode (default, `TICKET_AUTOCLOSE=shadow`):** post "🧪 Would close as resolved" with the quoted message. Nothing changes in HubSpot.
- **Live (`TICKET_AUTOCLOSE=on`):** PATCH the ticket to its pipeline's closed stage (every pipeline has exactly one; looked up from the pipelines API, `metadata.ticketState === "CLOSED"`). Post "✅ Closed as resolved: <customer> replied: > …" with @owner and a **↩️ Reopen** button. The previous stage id is stored in `watch:<id>.closedFrom`, and Reopen PATCHes it back.
- Dedup key: the id of the inbound email acted on, so a new customer message later can be evaluated again.

Closed stage ids (verified 2026-09-29): Mio - Customer Success `61841192`, Mio - Support `61795078`, Mio - Mobile `1415584412`, Mio - Enterprise Support `123276033`, Mio - Affiliates `138593542`, TME - Support `4`, TME - Customer Success `62285349`, Platform - Success - High Ticket `1338977329` (and the rest, read at runtime).

### 3. SLA

Unchanged math (`sla.slaStatusFor`). Posting rules:

- Warning at 75% and breach at 100%, as today.
- New: while breached, not escalated, stage still ours and no new customer message, re-ping every 4 **business** hours (`sla.businessHoursDeadline(lastPingAt, 4)`).
- A customer message resets the cycle (SLA start moves), as today.
- State `watch:<id>`: `{ sla: "warning"|"breached", lastPingAt, escalated, closedEmailId, closedFrom }` (JSON in meta; replaces the `sla:<id>` string key, read as a fallback during rollout).

## Thank-you test (`isThankYouOnly`)

After `stripReply` removes quoted history (`On … wrote:`, `From:`, `-----Original Message`, `Le … a écrit`, `El … escribió`, lines starting `>`) and the signature (after `--`, `Sent from my`, common sign-offs):

- At most ~30 words.
- Contains a thanks or closure phrase: thanks, thank you, ty, cheers, appreciate, all set, all good, all done, that worked, works now, perfect, sorted, resolved, got it.
- Contains none of: `?`, still, not, n't, no longer, issue, problem, error, but, however, also, another, question, please advise, help, how, when, why, can you, could you, urgent.
- No new details: no URLs, no email addresses, no numbers of 3+ digits.

Calibrated on the 27 in-our-court tickets on 2026-09-29:

| Latest customer message | Result |
|---|---|
| "Ok all done Marcus, thanks!" | close |
| "Thank you for checking this! The last digits on the card are: 2769 …" | stays open (new details, number) |
| "I still have not received a response on this. Please advise. Thank you" | stays open (still / please advise) |

Anything borderline stays open and falls under SLA.

## Weekly bug report

- **Trigger:** each poll, read `C069EHJBV8W` history since the last seen ts; a message from bot `B076J3B6W1L` matching `/weekly Bug Report/i` gets one threaded reply (`bugreport:<ts>` dedup). The bot already has `channels:history` and is in the channel. No Slack app change.
- **Tickets:** every open ticket in any "Waiting on Development Team Action" stage (Mio - Support `70927720`, Mio - Mobile `1415584413`, Mio - Enterprise Support `125072811`), any owner. 23 on 2026-09-29.
- **Per ticket:** subject (linked to HubSpot), SRCH id (from the subject, then the DA thread; placeholder `SRCH-1234` ignored), days in stage (`hs_v2_date_entered_current_stage`), customer messages in the last 14 days, days since the customer last wrote, owner name (no @ping).
- **Urgency** (by how often the client asks):
  - 🔴 High: 2+ inbound messages in the last 14 days, or 1+ on a High/Critical priority ticket.
  - 🟠 Medium: 1 inbound message in the last 14 days.
  - ⚪ Low: none in 14+ days. Listed compactly at the end.
  - Why 14 days and not "since escalation": in the 2026-09-29 data, customers almost never write after a ticket moves to the dev stage (0 for all 23); their messages cluster just before it. The 14-day count is what separates them (5 High, 6 Medium, 12 Low).
- **Preview:** `node src/bugReport.js --dry-run` prints the reply without posting.

## Safety

- **Shadow mode first** for auto-close, for a few days of real traffic, then Brandon flips `TICKET_AUTOCLOSE=on`.
- **Before going live, check HubSpot's closed-ticket side effects:** whether closing sends the customer a satisfaction survey or a "ticket closed" email.
- **Kill switches:** `TICKET_WATCH=0` (whole pass), `TICKET_AUTOCLOSE=off|shadow|on`, `TICKET_ESCALATION_SEARCH=0`, `BUG_REPORT=0`. `SLA_ALERTS=0` keeps working.
- **Failures are per ticket:** a HubSpot or Slack error skips that ticket this poll and never leaves it half-done (state is written only after the post succeeds). Network timeouts under the Air's latency issue use the longer connect timeout (`reference_node_autoselect_timeout_high_latency`).
- **No writes outside the six owners' tickets**, and the only HubSpot write is the stage change (close / reopen).

## Testing

- Unit tests with injected clocks and fakes: `opsHours`, `thankYou` (real messages above plus signatures and quoted replies), `escalation`, `ticketWatch.decide` (every branch and the ordering), `bugReport.urgencyFor` / `formatReport`.
- **Replay before enabling:** `node src/ticketWatch.js --dry-run` prints what the pass would post for every open ticket, like the 2026-09-29 dry run. Brandon reviews it before the wiring goes live.
- Full suite stays green (`npm test`, 224 today).

## Known issue found while designing

`hubspotClient.getTicketEmails` sets `ts: Number(p.hs_timestamp) || 0`, but HubSpot returns `hs_timestamp` as an ISO string, so every email's ts is 0 and its "sort by time" is a no-op. Anything relying on that order (for example the draft worker's history) may see emails out of order. The fix is `Date.parse(p.hs_timestamp) || 0`. The file holds another session's uncommitted work, so this design reads emails through its own `hubspotTickets.js` and flags the fix rather than editing the file.

## Non-goals

- Pinging owners outside the six, or backfilling threads for the 123 pre-DA tickets.
- Changing the SLA table or business-hours math.
- Jira API lookups (tokens are dead as of 2026-09-25; SRCH ids come from subjects and threads).
- A Slack command to run the bug report on demand (the `--dry-run` CLI covers previews).

## Status: shipped 2026-09-29

Live on the Air since 16:04 ET, 2026-09-29 (commit 6a23ff7 wires it in). The ticket watch is held until 08:00 ET 2026-09-30 by `TICKET_WATCH_START`; auto-close runs in test mode (`TICKET_AUTOCLOSE=shadow`). Going live with auto-close follows the plan's Task 13 checklist.

Where the build differs from this design:

- **Thank-you detection** cuts quoted replies whose "On … wrote:" line wraps (Gmail puts a line break inside it), so a quoted thread no longer reads as "new details".
- **Escalation**: Slack search counts only the Escalate button's own channels (bot feeds such as #mio-hubspot-assist auto-post every ticket). Only an escalation found in Slack posts a note; the dev stage and the DA's Escalate confirmation pause pings silently.
- **Link previews off** on every watch post and the bug report (Slack showed permalink previews as "Part of this message can't be shown here").
- **SLA wording and warning are business time**: "overdue by 6 business hours", and the 75% warning is 75% of business minutes, so both stay inside Mon-Fri 9-5 ET.
- **Dry run** takes `--at=<ISO>` to simulate a moment.
- **Bug report, rebuilt to Brandon's weekly post** (his KibanaToolUI "Weekly Report" export): every open HubSpot ticket linked to Jira (any stage, not only the dev stage), grouped by owner, one row per Jira key, Jira status To Do / In Progress / In QA / Done. Status and priority come from the Jira integration's fields on the ticket (`si_jira_issue_*`): they matched Jira on all 23 open-ticket keys and go stale only after a ticket closes. Priority goes up one level for a customer with $5k+ lifetime spend (HubSpot) and 2+ years in Chargebee. Rows are a monospace block so the columns line up; the reply pings @supportengineers (`S07D5P7GLTF`, `BUG_REPORT_PING`). The urgency-by-customer-messages draft was dropped.
- **Jira**: the "no Jira" non-goal is moot. The re-issued token is a scoped token (expires 2026-10-23) that works only through `api.atlassian.com/ex/jira/<cloudId>` (`JIRA_CLOUD_ID`, `src/jiraApi.js`, commit c7192cd). The bug report doesn't need it.

Commits: c6f6da8, 1a1cdc2, b5d261d, f74560d, 7fceb61, 40d033e, ca01b1f, 8267520, 14fa34b, 07a1dd0, 4dc5fbf, d616341, 72a79f3, fa4a2f4, f0eb755, bb198ff, ec4eecf, c7192cd, 9873937, 7d91015, 0c5bd86, 6a23ff7.
