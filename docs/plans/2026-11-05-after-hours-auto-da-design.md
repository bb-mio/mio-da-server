# After-hours auto DA on Support tickets: design

Approved by Brandon, 2026-11-05. The DA runs by itself on Mio - Support tickets while the team is
off shift. When the shift starts, every ticket that came in overnight already has a HubSpot note with
the findings, screenshots and a suggested reply to review.

## Decisions (Brandon's answers)

- **Scope:** new tickets in the **Mio - Support** pipeline (26983269), and **every customer reply**.
- **When:** **off** Mon–Fri 9:00–17:00 America/New_York, **on** at all other times, including all
  of Saturday and Sunday. "Limited weekend support, but the DA should run all day."
- **Output:** the full answer in **both** places, the Slack ticket thread as today and a **HubSpot
  note** on the ticket. Slack stays the place for internal discussion and escalation.
- **Morning summary:** yes, posted at 9:00 on weekdays.

## Numbers this is sized on (14 days to 2026-11-05)

- Mio - Support: 282 tickets, about 20 a day. About 45% arrive outside 9–5 ET and 15% on weekends.
- About 28% of new tickets are flagged as spam.
- Today the DA does about 18 runs a day, unevenly (2–51). A ticket draft run takes 3–10 minutes,
  occasionally 15.
- Expected load: roughly 10–15 runs a night. They don't compete with agents' daytime use of the Claude
  plan, though the weekly limit still counts.

## Schedule

- `autoRun.isOn(now)`: true outside Mon–Fri 09:00–17:00 Eastern, computed in America/New_York so
  daylight-saving changes are handled.
- **Override** in `.env`, `AUTO_DA=schedule|on|off`, default `schedule`. Workers re-read `.env`, so
  holidays need no code change.

## Triggers

1. **New ticket** (the ticket poller). If it's in Mio - Support, not spam, and `isOn`, queue a run.
2. **Customer reply** (the ticket watch, which already posts "Customer replied"). If `isOn`, queue a
   run that reads the whole ticket.
3. **Shift-end sweep** at 17:00 on weekdays (a launchd job, or the poller's first tick after 17:00).
   Queue every open Mio - Support ticket from that day still **waiting on us**: the customer's
   message is the latest, no agent has replied since, and no DA run has covered that message.
4. **Shift start**, 09:00 on weekdays: no new automatic runs start. Runs already going finish. Run DA
   by hand works at all times.

## Skips (checked when queued AND again just before the run starts)

- Flagged as spam; a closed ticket; the latest customer message is a thank-you only (`thankYou.js`).
- An agent replied after the latest customer message (an agent beat the DA).
- Already run for this message. The key is `autorun:<ticketId>:<latest customer email id>` in the
  store, so restarts never double-run.
- Daily cap `AUTO_DA_MAX_PER_DAY`, default 40. A capped ticket's card says "not auto-run (daily
  cap)", and Run DA still works.

## Running

- Same run as the Run DA button (`runMioVaForTicket` → `draft.js`): forwards kept, value and caution
  line, Codex/Grok review for feasibility questions, screenshots.
- Automatic runs queue **behind** manual ones in the 3-slot worker queue, so agents never wait on the
  night's backlog.

## Output

**Slack:** unchanged. The full answer, screenshots and buttons go in the ticket card's thread.

**HubSpot note** (`hubspotClient.createNote`), one per run, linked to the ticket and the contact:
- Heading: `Mio DA · new ticket` or `after the customer's reply on Nov 5, 9:41 PM ET`, then
  `automatic (after hours)` or `run by <name>`.
- First line: the value/caution line (🔴 / 🟠 / ⚠️ / 🟡) from `clientValue.cardLine`, as plain text.
- Body: Summary, Verdict or Root cause; What we found / Why; Technical details with clickable Nova and
  Chargebee links; **Suggested reply (review before sending)**; the Codex/Grok verdict when reviewed;
  a link to the Slack thread.
- Screenshots: uploaded to HubSpot Files as **PRIVATE** files (folder "Mio DA screenshots") and
  attached through `hs_attachment_ids`. Never public URLs: they can show customer data.
- Size: cut to fit HubSpot's note limit, ending "full answer in Slack: <link>".
- Manual Run DA clicks write a note too, marked with who ran it.

**Morning summary** at 09:00 on weekdays, one message in the DA channel: "Overnight: 12 tickets run
(links), 2 ⚠️ caution, 1 failed, 3 skipped (an agent answered)". On Monday it covers the weekend.

## Failure handling

- A timed-out run still writes its partial findings to the note and the thread, marked as timed out
  (existing rule).
- If the note fails to write, the Slack thread says so and gives the reason. The run is not retried.
- A failed screenshot upload still writes the note, saying "screenshots in Slack".
- HubSpot or Slack down: the run is logged as failed and listed in the morning summary.

## Testing and rollout

- Unit tests: `isOn` across weekday, weekend and both DST changes; the skip rules; the dedupe key; the
  note builder (heading, caution first, size cut); private upload parameters.
- Dry run: `AUTO_DA=dry` logs which tickets would run and what the note would hold, and writes nothing.
- One live note on a ticket Brandon picks, then switch on `AUTO_DA=schedule`.

## Not in scope

TME pipelines, the Mobile and Enterprise Support pipelines, holiday calendars (use `AUTO_DA=on`), and
editing earlier notes.
