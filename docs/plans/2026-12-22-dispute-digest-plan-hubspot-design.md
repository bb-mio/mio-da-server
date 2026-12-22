# Dispute digest: plan and HubSpot context (design)

Approved by Brandon on 2026-12-22. It goes out together with the loss reasons (`2026-12-22-dispute-loss-reasons-design.md`) in one DM preview, before anything goes live.

## Goal

Every row, won or lost, shows three things: who the customer is in HubSpot, what plan the disputed charge was for, and any support tickets from around that time.

## Display

- **Customer:** the email, linked to the HubSpot contact (`https://app.hubspot.com/contacts/23365482/record/0-1/{id}`). If there's no contact, it's plain text.
- **Plan:** what the disputed charge was for.
- **Tickets:** up to 2 HubSpot tickets created from 60 days before the charge onwards, newest first. Each one reads `Nov 8, 2026: <subject>`, with the subject cut to 40 characters and linked to `…/record/0-5/{ticketId}`. More than 2 adds `+N more`. Otherwise it says `None near the charge` or `No HubSpot contact`.
- **Columns:**
  - Win: Customer · Amount · Plan · Reason · Verdict · Tickets · Link
  - Loss: Customer · Amount · Plan · Reason · Verdict · Possible reasons · Tickets · Link
- **The line-by-line fallback** carries the same details. Subjects, emails and plan names are escaped for Slack mrkdwn (`& < >`), and `|` is removed from link labels.

## Where the data comes from (read-only, when the message is built)

- **The charge** (Stripe, through the vault): one read gives the email, the creation time, and whether Chargebee billed it (`mioStripe.isChargebee`).
  - On this account's API version (`2025-09-30.clover`), a charge has **no `invoice` field**, so it can't be used.
- **The plan:**
  - **Billed by Chargebee:** Chargebee `transactions?id_at_gateway[is]=<ch_…>`, then the first linked invoice, then the line whose `entity_type` contains `plan` (otherwise the first line), and its `description`. That reads like "Grow Offer Plan". The calls go through the vault's read-only `/chargebee/api/v2/...`.
    - **Never** use a Chargebee charge's Stripe description. It reads "ChargeBee customer: … (email)".
  - **A direct Stripe sale:** the charge `description`, then `mioStripe.metaName(metadata)`, then the Checkout Session line item (`checkout/sessions?payment_intent=…&expand[]=data.line_items`).
- **HubSpot** (the DA's `HUBSPOT_TOKEN`, reads only):
  - the contact search by email;
  - the tickets associated with the contact (v4 associations);
  - a batch read of their `subject` and `createdate`.
- **Probe, 2026-12-22:** all four December losses resolved.

  | Loss | Plan | HubSpot |
  |---|---|---|
  | $8 | Creator | contact, ticket Nov 8 |
  | $49 | Start Offer Plan | contact, ticket Nov 20 |
  | $47 | Lead Magnet Lab II (direct) | contact, ticket Oct 29 |
  | $119 | Grow Offer Plan | contact, newest ticket from 2025 |

## Failures

Everything here is best effort, like the loss reasons. A failed Chargebee or HubSpot read shows `Couldn't read the plan` or `Couldn't read HubSpot` in that cell, and the digest still posts. Only the charge read stays required, as it was before, because without it there's no email.

## Volume

That's about 6 reads per decided dispute, so a typical month of 3 to 10 rows takes well under a minute. The table cells stay far under Slack's 10,000-character cap at that volume, and the split fallback covers anything larger.

## Changes after review (shipped in 5e83ea9, 2026-12-22)

- **Ticket associations are paged,** up to 1,000 ids per contact, and batch-read 100 at a time.
- **Subjects have their whitespace collapsed** before clipping.
- **The contact search uses the lowercase email.**
- **Generic Stripe descriptions are skipped** ("Subscription creation", "Subscription update", "Subscription cycle"), so the Plan falls through to the metadata name or the Checkout line item.
- **For Chargebee,** an exact `plan` / `plan_item_price` line is picked before any other "plan" line, so a `plan_setup` fee can't show as the plan.
- **Best-effort read failures are logged to stderr** (status only, never an email).
- **Checked on 2026-12-22:** every 2026 direct-sale dispute charge has a real product name as its description.
