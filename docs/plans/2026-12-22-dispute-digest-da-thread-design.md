# Dispute digest: short DM, plus a full breakdown thread in #mio-digital-assistant (design)

Approved by Brandon on 2026-12-22. It's previewed in his DM before going live.

## Why

Adam asked "why do you think we lost" under the digest in the Support Team group DM. The DA can't read that DM: it isn't a member, and adding it splits the conversation. A webhook post also can't be threaded.

#mio-digital-assistant (`C0BER0XHD2S`) has the same people plus Kat B, and the DA bot is a member there. So the bot can post a parent message, thread the detail under it, and answer @mentions in that thread.

## What gets posted

**1. #mio-digital-assistant, posted by the DA bot first:**
- **The parent** is the full digest (every column, the reasons note), then the line "Details for each dispute are in this thread. Ask follow-ups by mentioning @Membership.io Digital Assistant here." The mention is plain text, so the bot doesn't trigger itself.
- **One plain-text reply per lost dispute,** highest amount first, with:
  - **The header:** amount · plan · reason · verdict; links to Stripe and the HubSpot contact; how the evidence was submitted (by hand, with Stripe Smart Disputes, or none).
  - **A timeline:** charged (marked if it was the first paid charge) · every HubSpot ticket from 60 days before the charge · dispute opened (and when evidence was due) · cancelled in Chargebee · decided.
  - **What we sent:** each evidence field in plain words, and the uploaded file names. Never any text contents.
  - **What may have been missing:** the existing Possible reasons, plus these signals:
    - The customer opened a ticket between the charge and the dispute, and that thread wasn't sent.
    - It was the first paid charge, after N free billing periods.
    - Chargebee shows a cancellation, or a scheduled cancellation, before the charge.
    - The same customer had N disputes decided in the period.
    - It was sent with Smart Disputes even though it isn't a fraud-type claim.
    - The product description sent was Chargebee's "ChargeBee customer: …" label.
- **One reply, "What worked in the wins":** per win, how it was submitted, whether it qualified for Visa CE 3.0, the earlier payments, and the evidence sent.

**2. The Support Team DM, through the webhook:**
- The header, Currently Opened/Pending, and the Win and Loss lines.
- Slim tables: Customer (HubSpot-linked) · Amount · Plan · Reason · Verdict.
- `*View more →*` linking to the thread, followed by "Full breakdown and follow-up questions in #mio-digital-assistant".
- It's a plain link rather than a button, because a button's click would go to the live DA server.

## Sending and state

1. **The DA thread posts once per month.** The parent goes first: tables, then plain lines if Slack refuses them. Replies follow at least 1.1 seconds apart. The permalink comes from `chat.getPermalink`, falling back to `https://northresults.slack.com/archives/<channel>/p<ts>`.
2. **It's saved** as `state.daPosts[ym] = { channel, ts, permalink, at }`.
3. **Then the short DM** goes out through the webhook, with the link. `state.posted[ym]` is set only on `ok`.
   - **If the DM fails,** the next run reuses the saved thread and its link, and sends only the DM.
   - **If the DA parent fails,** the DM goes out without the link, and Brandon gets one DM about it (`state.daAlerted[ym]`).
   - **A failed reply** is counted and logged, not retried, because the parent is already up.
4. **Test modes:**
   - `--dm` posts the parent and thread to Brandon's DM (the bot's IM channel), then the short version with a link to that thread. Nothing is saved.
   - `--dry` prints `{ dm, da: { parent, replies } }` and sends nothing.
5. **Old state files** (from before this change) load with an empty `daPosts` and `daAlerted`.

## Data (read-only, best effort)

- **Each decided dispute is read once** (`disputes/{id}`), for the evidence, the timeline and the CE 3.0 status.
- **Uploaded file names** come from `files/{id}`. A file that can't be read is still listed, without its name.
- **Chargebee history**, for Chargebee-billed charges, comes from three reads: `transactions` → `invoices/{id}` → `invoices?subscription_id[is]=` (up to 100) and `subscriptions/{id}`.
- **HubSpot:** `hubspotFor` now also returns `all` nearby tickets, oldest first, for the timeline.
- **Every failure** falls back to a note or no signal, and is logged to stderr with status only.

## The DA's follow-ups

These need no change to the running DA server. Its mention handler reads the whole thread, including the bot's own posts, about 6,000 characters of it, and it has its own Stripe, Chargebee and HubSpot reads. Brandon tries one real question during the preview.

## Code

- **New:** `src/weekly/disputeDetail.js`, which holds the labels, `evidenceSent`, `chargebeeInvoice`, `chargebeeHistory`, `signals`, `lossReply` and `winsReply`, with its own test file.
- **`disputeDigest.js`:**
  - `compactMessage` and `compactTable` added, and `message({ invite })` gains the invite line.
  - `readDispute` and `reasonsOf` replace `reasonsFor`.
  - `chargebeePlan` now reuses `chargebeeInvoice`.
  - `historyFor`, `threadFor` and `postThread` added.
  - `run()` gains `sendDa`, `permalink` and `pause`; `main()` wires the bot.
