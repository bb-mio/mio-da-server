# V3 known gaps (open bugs and missing features)

These are things support will run into, with the Jira ticket (MIO- prefix) so a customer reply can say it's known. The status is as of the date shown; check `generated/releases.md` for anything that has shipped since. Last reviewed: 2026-10-23.

| Ticket | What support will see | Status (10-23) | Workaround / what to say |
|---|---|---|---|
| MIO-2865 | A custom domain stays "Not verified" forever when the customer's Cloudflare CNAME is proxied (orange cloud). No error is shown. | Open | Set the CNAME to DNS-only (grey cloud). |
| MIO-4013 | A creator disconnects Stripe, but members on existing subscriptions keep being charged. | Open | Cancel the subscriptions before disconnecting. Disconnecting alone doesn't stop renewals. |
| MIO-5512 | Connecting a Stripe account that another team used before fails with "That Stripe account is already connected to a different team." | Open | Escalate to eng. The old team's link has to be cleared. |
| MIO-5474 | A member who made a one-time purchase finds no receipt or invoice in Plan & Billing. Subscriptions have one. | Open | Stripe's own receipt email, or the creator sends one from Stripe. |
| MIO-5251 | Trial start and end dates don't appear on V3 subscriptions. | Open | Check the trial dates in Stripe. |
| MIO-5964 | A product the creator took off sale can still be bought at checkout. | Fix in QA (High) | Refund and remove access by hand if it happens. |
| MIO-5260 | A buyer with two checkout tabs open can pay for two subscriptions on the same hub. | Fix held for review | Refund the duplicate. |
| MIO-5966 | Zoom auto-import can't be turned off for a connection; every new cloud recording is imported. | Merged 2026-10-26, not yet confirmed in admin | Check the admin for a per-connection off switch; if missing, delete unwanted recordings from the Library. Deleted ones don't come back. |
| MIO-5967 | Zoom recordings land in the Library only, not in a playlist (V2 could feed playlists). | Planned | Add recordings to playlists by hand. |
| MIO-5965 | Imported Zoom recordings and podcast episodes are dated by import time, not the meeting or episode date. | Merged 2026-10-26 | Fix is merged to main, not confirmed live in the admin yet. Check there before telling customers it's resolved. |
| MIO-5257 | Some podcast episodes (mp3 without an ID3 tag) won't play in Safari or on iPhone. | Open | Play in Chrome, or re-upload the file normally. |
| MIO-5186 | After a hub moves its domain from V2 to V3, old V2 links (`/playlist/…`, `/file/…`, `/directory`) go nowhere. | Open question | Share the new links. Bookmarks need updating. |
| MIO-5908 | After a domain move, links in emails or texts open in the browser instead of the white-label app. | Open | None yet. Flag it to the mobile team for app customers. |
| MIO-5634 | (Internal) Registering a domain reserves it before ownership is proven. | Held until after the Alliance go-live | None needed by support. |
| MIO-5595 | A custom domain that Cloudflare dropped isn't re-created automatically. | Open | Remove the domain and register it again through the API. |
| MIO-5018 | Sequence (drip) emails can't be activated, resumed or enrolled in prod. The admin says "Sequence delivery is temporarily unavailable." | On hold on purpose | None. This is a deliberate hold, not a bug. |
| MIO-4940 | The new hub Settings page (Domain, Email/SMTP, Policies, Tracking & footer) isn't in the prod admin, though the docs describe it. | Held off on purpose | Support or eng make these changes through the API. |
| MIO-5805 | Some admin screens (Coupons, Team) are cramped on phones. | Planned | Use a desktop browser. |
