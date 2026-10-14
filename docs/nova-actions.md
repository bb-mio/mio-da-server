# Nova actions and lenses — what each one does (reference, not loaded by the DA)

Inventory of every custom Nova action and lens in `Searchie-Inc/searchie` (`app/Nova/Actions`, `app/Nova/Lenses`), read from the code on 2026-10-14. Descriptions come from each action's `handle()` / lens `query()`.

**Status:** deliberately NOT in the DA's instructions (Brandon, 2026-10-14: "Leave it out for now until needed"). The DA knows two of these: *Stripe Dashboard* and *Reset Audience Onboarding* (desk/CLAUDE.md and mio-va/agent.md). When a ticket needs one of the others, add that one to the DA then.

The DA can never run these: Nova is read-only for it. A person with Nova access runs them. In Nova, open the record, then *Select Action*.

## Video and file processing

| Action | On | What it does |
|---|---|---|
| Transcribe File | File | `FileService::reprocessFile($file, ['transcription'])`: re-runs transcription |
| Transcode File | File | `reprocessFile($file, ['transcode'])`: re-runs transcoding |
| Full Process File | File | `reprocessFile($file)`: full reprocess |
| Reset File Status Transcription | File | sets `status_transcription` to null (clears a stuck transcription status) |
| Reprocess Team Transcriptions | Team | re-runs transcription for the team's files that are uploaded and transcoded, with transcription processed or failed |
| Disable File | File | prefixes `source_id` with `DISABLED-`, then soft-deletes the file |
| Enable File | File | strips the `DISABLED-` prefix and restores the file |

## Member payments and access

| Action | On | What it does |
|---|---|---|
| Sync Audience Stripe Subscription By Hub | Audience (field: Hub ID) | re-syncs the member's Stripe subscriptions into that hub's prices. Relevant to "paid but no access" and the "paid but canceled" race (SRCH-7575) |
| (Legacy) Sync Audience Stripe Prices | Audience | `SyncSubscriptionService::syncStripePrices` across the member's payment gateways |
| (Legacy) Sync Segments By Hub ID | Audience (field: Hub ID) | re-syncs the member's segments in that hub; errors if they aren't in the hub |
| Sync Subscriptions | Payment Gateway | dispatches `SyncSubscriptionsJob` |
| Sync Checkout Sessions | Payment Gateway | dispatches `SyncCheckoutSessionsJob` |
| Sync Payment Gateway Stripe Prices | Payment Gateway | dispatches `SyncPaymentGatewayStripePricesJob` |
| Sync Plans & Products | Payment Gateway | chains `SyncStripeProductsJob` then `SyncStripePricesJob` |
| Remove Excess Audiences ⚠️ destructive | Payment Gateway | deletes the gateway's audiences with no hub, no price and no tag |
| Stripe Dashboard | Gateway / Product / Price | opens the matching Stripe dashboard page (the DA knows this one) |

## Search, analytics and onboarding

| Action | On | What it does |
|---|---|---|
| Audience Sync | records with `audiences()` (Team/Hub) | re-indexes their audiences into search. Relevant to "member missing from Contacts search" |
| Export Hub Content Analytics | Hub (fields: From, To) | queues a CSV export of the hub's content analytics for that range |
| Reset Audience Onboarding | Hub | sets `is_onboard = false` for EVERY member of the hub, so all of them see onboarding again; answers are kept (the DA knows this one) |

## Billing (old Stripe billing)

Extend Trial (Team, field: trial end), Pause Subscription and Unpause Subscription (Team, `pause-1` plan), Cancel Subscription (field: Cancel now) and Resume Subscription. These work on the Stripe/Cashier subscription. Current accounts are billed in Chargebee, so for normal customers billing changes go through Chargebee, not these.

## Rarely needed

Verify Channel / Unverify Channel (sets a YouTube channel's `verified_at`); Approve Proofread Request (sends it to Rev) / Reject Proofread Request; Sync Affiliate Data (User).

## Lenses (read-only views)

| Lens | Shows |
|---|---|
| Receiving files with auto-import off | folders with auto-import off that are still receiving files, with source, last processed and stuck-file count. This is the SRCH-7660 Zoom/remote manual-folder problem in one list |
| Hub Content Leaks Lens | groups a hub's sections by content (`model_id`/`model_type`) and segment, to spot gated content that also appears ungated |
| Top Users By Uploads | users ranked by uploaded file count |

Plus 8 Nova filters that only narrow lists (not inventoried).
