# Success escalation workflow (built from the PRD)

Source: "PRD: Digital Assistant | Success Escalation Workflow" v1.0 (Success Operations, 2026-11-23).
Brandon, 2026-11-23: "Agree with the PRD and fill in the gaps. Do a test escalation in my DMs."

## What was there

The thread 🚨 Escalate button (src/escalate.js) handed a DA thread to a picked channel: a header
(title, email, ticket link) and the DA's analysis as a reply. It had no billing data, no
template, no preview, no decisions, no record, no HubSpot writeback and no duplicate check.

## What's built

| PRD | Where |
|---|---|
| 4.1-2, 6: Escalate on the ticket card | `ticket.js` adds "🚨 Escalate to Success" (`success_escalate`) when `SUCCESS_ESCALATION=on`. The thread Escalate modal, when #8-mio-success-questions is picked, routes here (`interceptOldEscalate`). |
| 4.3, 5.1: HubSpot | `successFacts.gatherFacts`: the ticket, owner and stage, the contact, the last 12 emails (customer vs our team), and the DA's own analysis in the thread (labelled internal). |
| 5.2: Stripe | `clientValue.assess` (TME + North Results): net = succeeded charges minus refunds, USD, duplicate profiles counted. Non-USD charges are listed as not included. TME+ comes from TME Stripe subscriptions (Brandon, 11-12). Possible same-name profiles and shared cards are listed, not counted. |
| 5.3: Chargebee | `chargebeeClient.billingSnapshot` + `chargebeeFacts`: plan, period and status; plan price; coupons with their term (one-time / recurring / limited) and the invoices they hit; invoice, paid and payment dates; lifetime net (paid minus refunded credit notes, per currency); last successful charge; renewal (no amount claimed while a recurring coupon applies); other subscriptions flagged. |
| 5.4: Identity | 2+ Chargebee customers on the email, or a match only via another HubSpot email, sets `needsConfirm`: a required checkbox in the preview. HubSpot TME deals vs Stripe gaps are shown, not resolved. |
| 4.5-6, 6: Preview | A loading modal, then the snapshot, warnings, and editable issue / request / reason / review requested. Post escalation / Cancel. Nothing posts on open. |
| Narrative | Sonnet with no tools writes only those four fields from the correspondence. Every figure comes from code. If the model fails, the fields are left for the agent and flagged. |
| 4.7, 7: Post | One message in the Success template with Approve Refund / Deny Refund / Other. |
| 8: Decisions | Approve: pick the charge, full or partial amount (checked against the charge), scope, note; status "Refund approved, pending processing"; no money moves. Deny: reason required. Other: an optional category and a required response; "Need More Information" puts it in more info, which shows a Re-open review button for the agent. |
| 3, 8: Controls | Approvers = `SUCCESS_APPROVERS` (default Karleigh U044W8RLJ0K), never on their own escalation unless in `SUCCESS_SELF_APPROVE`. Each modal carries the escalation's version, so a stale click is refused. Changing a final decision needs an override reason, which is logged. |
| 4.9, 6, 9: Status | The post (status + decision history), a status line in the source thread, and a status block on the ticket card, all updated on every change. |
| 9: Record | `data/success-escalations.db` (`successStore.js`): escalations, decisions (append-only), notes, drafts. |
| 9: HubSpot | A private note on the ticket for the post and for each decision. One key per note means a retry never duplicates. Retried every 5 min, alert after 10 failures. Slack is never reposted. |
| 6, 10.11: Duplicates | A ticket already escalated opens "Update the existing escalation" or "Create a new one" (reason required; the old thread says it was replaced). A double submit posts once; a failed post leaves no record. |

## Defaults where the PRD left a question open

- Q3: the full financial summary goes in the channel, as the PRD template has it.
- Q4: approvers = Karleigh; no money thresholds or second reviewer yet.
- Q5: the same three buttons for every case (PRD v1).
- Q6: private notes only; the ticket's stage isn't changed.
- Q9: no reminders yet (Phase 2).
- Q10: "Refund approved, pending processing" stays until someone processes it; there's no "processed" button yet.

## Modes

- `SUCCESS_ESCALATION=test` (default): only test cards work. Everything lands in the tester's DM, the tester may decide, and HubSpot notes are shown in the thread instead of written.
- `SUCCESS_ESCALATION=on`: live, with the card button and the thread routing.
- `node src/successEscalation.js test-card <ticketId> [--user <id>]` posts a test card; `test-post` posts a test escalation straight to the DM.
