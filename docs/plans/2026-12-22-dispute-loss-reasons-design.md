# Dispute digest: possible loss reasons (design)

Approved by Brandon on 2026-12-22. It extends `2026-12-21-stripe-dispute-digest-design.md`. He'll see a DM preview before it goes live.

## Goal

Each lost dispute in the monthly digest gets a short "Possible reasons" note, so the team can see what to do differently next time.

## What Stripe does and doesn't give us

- **The bank's reasoning for its ruling isn't in Stripe's API.** Every reason we show is inferred and labelled as such.
- **What we can see** is which evidence fields were filled. We read field **names only**, never their contents. We can also see the card brand and Visa Compelling Evidence 3.0 eligibility (`evidence_details.enhanced_eligibility.visa_compelling_evidence_3.status`).
- **2026 data, 49 decided disputes:**
  - Evidence was sent on 48 of them.
  - Many losses had only the auto-filled fields: email, name, IP, product description and billing address.
  - Every Visa fraud win that had CE 3.0 data was `qualified` (8 of 12 wins). None of the 7 Visa fraud losses was.
  - Subscription-canceled losses usually included a cancellation disclosure and rebuttal.

## Rules (`lossReasons(dispute)`, up to 3 phrases)

1. **`submission_count` is 0** → "No evidence was sent before the deadline." Stop here.
2. **A Visa `fraudulent` or `unrecognized` dispute whose CE 3.0 status isn't `qualified`** → "Didn't qualify for Visa Compelling Evidence 3.0."
3. **Every filled field is auto-filled** (customer_email_address, customer_name, customer_purchase_ip, product_description, billing_address, shipping_address) → "Only the auto-filled details were sent."
4. **Recommended evidence that's missing for the dispute type** → "Not sent: a, b, c." An item counts as sent if any of its fields is filled.

   | Dispute type | Items, in plain words (fields) |
   |---|---|
   | fraudulent, unrecognized | usage history (access_activity_log) · customer emails (customer_communication) · receipt (receipt) |
   | subscription_canceled | cancellation policy (cancellation_policy) · cancellation rebuttal (cancellation_rebuttal) · usage history |
   | product_unacceptable | why no refund was given (refund_refusal_explanation) · customer emails · usage history |
   | credit_not_processed | why no refund was given · refund policy (refund_policy) · customer emails |
   | duplicate | why it isn't a duplicate (duplicate_charge_explanation) · the other charge (duplicate_charge_documentation or duplicate_charge_id) |
   | product_not_received | usage history · proof of delivery (service_documentation) |
   | anything else | customer emails · receipt |
5. **Nothing above applies** → "Full evidence sent; the bank still sided with the customer."

## Display

- **The Loss table** gets a "Possible reasons" column, wrapped, between Verdict and Link. The Win table is unchanged.
- **Under the Loss table,** when there are any losses, a context line reads: _Possible reasons come from the evidence we sent; Stripe doesn't share the bank's reasoning._
- **The line-by-line fallback** adds the reasons to each lost row.

## Data flow

When the message is built, each lost dispute is read once with `GET disputes/{id}` through the vault (about 3 to 8 a month). The state file and the daily capture don't change, and nothing new is stored.

## Rollout

- The work is done in a git worktree on its own branch, because the live 08:00 job runs from the main working tree.
- A `--dm --to-date` preview runs from the worktree and goes to Brandon.
- Only after his OK are the two files copied into the main tree and committed by path. The worktree is then removed.

## Tests

- `lossReasons`, for each rule and dispute type, using real-shaped disputes.
- The six-column Loss table next to the five-column Win table, the note line, and the fallback lines.
- `run()` fetches `disputes/{id}` for lost disputes only.

## Unchanged

- Threading. It stays a single webhook message unless the Support Team DM becomes a private channel.

## Changes after review (shipped in 5e83ea9, 2026-12-22)

- **Rule 3 needs at least one filled field.** A dispute with no fields filled no longer reads as "Only the auto-filled details were sent."
- **A dispute that can't be read** (a failed GET, or a response without `evidence_details`) shows "Couldn't read the evidence from Stripe." in its cell, and the digest still posts.
- **The line-by-line fallback** is split into sections of at most 2,900 characters, under Slack's 3,000 limit.
- **An empty reasons cell** shows "-".
- **Read failures are logged to stderr** (status only, never an email).
