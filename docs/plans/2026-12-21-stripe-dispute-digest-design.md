# Monthly Stripe dispute digest: design

Approved by Brandon 2026-12-21 (brainstorm + a month-to-date preview sent to his DM, Slack ts 1797872175.987049).

## Goal

Once a month, show the support team how disputes went: how many the bank decided, how many we won and lost, and the money recovered or refunded. Post it in the Support Team group DM (`C09PUA2AK6G`: Rashid, Zyra, Erika, Remshar, Adam, Jamal, Brandon).

## Scope

- **Stripe account:** membership.io only (`acct_1F7REYBNy8nQkqEa`, vault account `mio`). It holds the plans Chargebee bills plus Creator Lab. TME and North Results are out of scope.
- **Reads only.** Everything goes through the billing vault (`BILLING_VAULT_URL`, GET only).

## The message

One message: a header, then two text lines, each followed by its table.

```
Stripe Disputes - November 1, 2026 to December 1, 2026
Currently Opened/Pending: 6

Win: 3 of 5 (60%) - $409.00 recovered
[table]
Loss: 2 of 5 (40%) - $1,234.00 refunded
[table]
```

- **Tables** are Block Kit `table` blocks with these columns: Customer · Amount · Reason · Verdict · Link. Each table is sorted by amount, highest first.
  - Customer = the email on the Stripe charge (`billing_details.email`, then `customer.email`, then `receipt_email`).
  - Reason = Stripe's reason in plain words.
  - Verdict = `Won`, `Lost, evidence sent` or `Lost, no response` (from `evidence_details.submission_count`).
  - Link = a "View in Stripe" link to `https://dashboard.stripe.com/disputes/{du_id}`.
- **An empty side** gets an italic context line (`No disputes won in this period.`) instead of a table.
- **Header range:** the first of the month to the first of the next month, in Brandon's wording. The window closes at midnight Eastern at the start of the 1st.
- **The fallback `text`** (shown in notifications) is a one-line summary.

## Counting rules

- **Decided in the month:** a dispute is counted when it reaches `won` or `lost` within the month (Eastern time), whenever it was opened. Only decided disputes count toward the win and loss percentages: won ÷ (won + lost).
- **Currently Opened/Pending:** a count of disputes in `needs_response`, `under_review`, `warning_needs_response` or `warning_under_review` at the moment the digest posts. It's a reference number only: no amount, and it stays out of the percentages.
- **Left out entirely:** `warning_closed` (an inquiry that closed with no chargeback and no money taken) and `prevented`.

## When a dispute was decided

Stripe keeps no "closed on" date on a dispute, and its event log lasts only 30 days. So the job keeps its own record.

- **Daily capture:** the job reads `charge.dispute.closed` events (and the disputes list) and records each newly decided dispute in `data/dispute-digest-state.json`. Each entry holds the dispute id, status, amount, reason, submission count, the charge id and `decidedAt`.
  - `decidedAt` is the event's `created` time.
  - For a win with no event in range, the fallback is the `dispute_reversal` balance transaction date.
  - Otherwise it's the first capture run that saw the dispute closed.
- **No customer emails are stored.** They're fetched only when the digest is built.
- **Seeding:** the first run backfills from the 30-day event log, so December 2026 is complete. Earlier months can't be rebuilt, because the loss dates are gone. The first scheduled digest is 2027-01-01, covering December.

## Runtime

- **Code:** `src/weekly/disputeDigest.js` plus `disputeDigest.test.js`, loading `../env` like the other weekly jobs.
- **Schedule:** launchd `com.mioda.dispute-digest`, daily at 08:00 ET.
  1. Run the capture.
  2. If last month isn't marked posted in the state file and it's on or after the 1st, build last month's digest and POST it to `DISPUTE_DIGEST_WEBHOOK_URL` (in `.env`, never committed).
  3. Mark the month posted only after Slack answers `ok`.

  If the Air is off on the 1st, the next morning's run posts instead. A month is never posted twice.
- **Flags:**
  - `--dry` prints the payload and sends nothing.
  - `--dm` posts to Brandon's DM (`U07EHN238HZ`) with the bot token. It's for tests only and never marks a month posted.
  - `--month YYYY-MM` renders a given month.
  - `--to-date` covers the current month up to now, as the preview did.
- **Failure:** a vault, Stripe or webhook failure posts nothing and logs the error; the next daily run retries. If last month's digest is still unposted on the 4th, it DMs Brandon once.

## Delivery constraints (learned 2026-12-21)

- The DA bot can't join the Support Team group DM. Adding any member makes Slack start a new group DM and move messages into it; this happened once and split the team's conversation (memory `reference_slack_bot_group_dm_split`). Delivery is therefore an **incoming webhook**, the same route Jamal's Mio Radar uses.
- A webhook returns only `ok` and no message `ts`, so the digest can't thread. That's why it's one message with the tables inline.
- Table blocks render through `chat.postMessage` (preview confirmed). Two tables in one message, and table blocks through the webhook, are both **unverified**. The first `--dry` → webhook check covers them. If either fails, the fallback is one line per dispute with a clickable "View in Stripe" link.

## Tests

- Unit tests for:
  - Eastern month boundaries, including a dispute decided at 23:30 ET on the last day and one at 00:10 ET on the 1st.
  - Win/loss math and division by zero.
  - Sorting.
  - The verdict labels.
  - An empty month.
  - The `warning_closed` exclusion.
  - Idempotent posting (a second run in the same month doesn't post).
  - Not marking the month posted when Slack fails.
- A `--dry` run on live December data.
- A `--dm` render check.
- One live webhook post, only when Brandon says so.
