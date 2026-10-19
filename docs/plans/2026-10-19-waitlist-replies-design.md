# V3 Waitlist replies → Slack thread (design)

Approved by Brandon 2026-10-19. Runs on the Air inside the DA server until the end of Jan 31 2027 (ET).

## What it does

The "You're in…" waitlist email (from team@, reply-to help@) asks "what's one task you wish you
never had to do again in your business?". Every reply lands in HubSpot as a ticket in **Mio - Support**
with subject `Re: You’re in…`. Andrew has been summarising them by hand in #8-mio-product.

The DA posts **one parent message** in #8-mio-product (C01KAP77MSN) and adds **every customer reply**
under it as a thread reply. It runs alongside Andrew's manual posts and never checks against them.

## Source

One HubSpot search per poll: `POST /crm/v3/objects/emails/search`, `query "You’re in"`,
`hs_email_direction = INCOMING_EMAIL`, `hs_timestamp >= cursor - 48h` (late-indexing safety), then a
client-side subject regex (`Re:/RE:/AW:… You're in`). Searching emails instead of tickets picks up
follow-ups for free: a second email on the same ticket is just another match. Proven 2026-10-19:
47 matching emails since Oct 14 (45 first replies + 2 follow-ups), each associated to its ticket.

Per email: ticket id + contact (firstname, lastname, company) via the email's associations.

## Card (Option A, "coloured card")

Attachment with a coloured bar, one section, a context line, and Show more when long:

- `*Name* (Company) — _label_` (+ ` · _follow-up_` at the end for a sender's 2nd+ email)
- summary line, **only when the reply is long**
- `"quote"`: the whole reply when short; a verbatim ≤2-line excerpt when long
- `Ticket #id` link to HubSpot · the customer's real reply time (ET)
- **Show more** button (long replies only) → modal with the full cleaned reply + "Open ticket in HubSpot"

Labels: feedback 🟦, interested 🟩, feature request 🟨, or a pair ("interested / feature request").
A pair takes the colour of the more specific label (feature request > interested > feedback).
Thank-you-only replies are **posted** with label feedback (Brandon's call). Grey bar, no label, no
summary = the model was unavailable.

Long = more than 180 characters or more than two lines, measured after cleanup. All-caps names are
tidied ("MERCEDES" → "Mercedes"); a contact company with no letters (e.g. "1389") is ignored.

## Parent message

Title with the question, one line explaining the thread, the colour key
(`🟦 feedback  🟩 interested  🟨 feature request`), and a tally line updated in place after each reply.

## Cleanup + labelling

1. Deterministic: cut at the quoted original (`On … wrote:`, `-----Original Message-----`,
   Outlook `From:` blocks, `>` lines), drop "Sent from my iPhone / Outlook" lines.
2. One Haiku call (lessons.js spawn pattern) returns JSON `{label, company, summary, quote, reply}`.
   `reply` = the message with signature/sign-off removed, copied verbatim. `quote` and `reply` are
   accepted only if they appear in the cleaned text (whitespace-normalised); otherwise the
   deterministic text is used. Company: contact field first, else the signature, else omitted.
3. Model chain: Haiku → the DA's fallback tiers (Gemini/Ollama) → grey unlabelled card.

Out-of-office / auto-replies are skipped.

## State (store.js, namespaced by channel)

- seen kind `waitlist:<channel>` per email id (marked only after Slack confirms the post)
- meta `waitlist:<channel>:parent` `{channel, ts}`, `:counts`, `:cursor`, `:closed`
- meta `waitlist:full:<emailId>` (modal content), `waitlist:fail:<emailId>` (failure count)
- seen kind `waitlist_sender:<channel>` per sender email (follow-up marker)

Namespacing by channel means the DM test run and the real channel each get their own full backfill.

## Running it

- Called from the 5-minute tick, not awaited, behind an in-flight guard (backfill must not block
  ticket/community polls, and overlapping ticks must not double-post).
- 24/7, no business-hours gate. Backfill posts oldest first, ~3 s apart.
- `WAITLIST_REPLIES=0` disables. `WAITLIST_CHANNEL` (DM for testing, then C01KAP77MSN).
  `WAITLIST_START` (backfill floor, default 2026-10-13). `WAITLIST_END` (default
  2027-02-01T00:00:00-05:00): on reaching it, one closing note in the thread, then idle.
- 3 consecutive failures on the same email → one DM to `USAGE_REPORT_DM`.
- Read-only on HubSpot. Posts only to the configured channel. Never contacts a customer.

## Testing

`node --test src/waitlistReplies.test.js` (made-up text, no customer replies), a `--dry-run` CLI
that prints every backfill card without posting, then a live run into Brandon's DM before switching
`WAITLIST_CHANNEL` to #8-mio-product.
