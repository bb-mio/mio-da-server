# V3 facts and gotchas (curated)

Verified facts the docs don't say, or say differently. Each item names its date and source. **Where this file and the docs disagree, this file wins.** Brandon keeps it current. Corrections come in through the 👎 button.

Sources are written in brackets:

- **[S <date> #channel ts]** a Slack message
- **[MIO-####]** a Jira ticket
- **[PL x.y]** an admin release (app.member.dev)
- **[HUB vX]** a portal release
- **[live <date>]** checked live
- **[code <date>]** read in source at the production commit

---

## 1. Where things are (and aren't) in the prod admin

- **Milan's admin redesign shipped (MIO-5252, Live 2026-11-30).** It's meant to give every main screen a new look: dashboard, Apps, Pages, Content, Library, Automations, Contacts, Members, with a Cards/List switch and most edits opening in a side sheet. Check admin-map to confirm what's live before telling a customer [PL 1.33.0].
- **Left rail:** Home, Search, Library, Contacts, **Apps**, Notifications, Account. The rail's top item was renamed from Dashboard to **Home** [admin-map 12-18]; it's a different screen from a hub's own Home page. **Search** is meant to open a Spotlight search panel, with the same panel opening anywhere with **⌘K**. MIO-6799 shipped (Done, 2026-11-08); check admin-map to confirm it's live. **API keys is not in the rail:** it's Account → **Developer tools** (/api-keys redirects there). There is no "All hubs" page; **Home** is the landing page, and you open a hub from it [MIO-5459, PL 68cc8162f]
- **Inside a hub:**
  - Hub group: Preview, Home, Content, Pages, Members, Community, Events
  - Business group: Email, Automations, Payments, Analytics (reordered 10-27)
  - Setup group: Settings
  - [code 10-27]
- **Account sections:**
  - Team
  - Profile & security
  - Payment accounts: the Stripe account every hub pays into
  - Developer tools: API keys, webhook endpoints, external login, verified domains, OAuth clients
  - Billing: a real Billing page now exists, with a checkout card, not just the old placeholder; what plan, seat and invoice detail it shows isn't confirmed yet [PL 1.67.0, #1269]
  - Referrals: invite creators to open their own Membership.io account [admin-map 12-15]
  - Text the agent: chat with the agent by text message from your phone, shown only when the deployment sets `VITE_TEXT_AGENT_URL` (not verified for any prod team) [admin-map 11-11]
  - [code 10-27]
- **Hub Settings is now one page** (`/hubs/{hubId}/settings`), not separate sub-pages: since MIO-6952, Basics, Sign-up, Domain, Email, Policies, Tracking & footer and Delete hub all sit as sections on that one page instead of their own `settings/…` routes [MIO-6952]. `docs/guides/admin-hub-settings.md` still describes these as separate screens, so it no longer matches prod.
- **No admin screen exists (API only, done by support or eng) for:** import from Stripe, picking webhook events and sending test webhooks, and disconnecting Stripe. Warning and banning members happen in the hub, not the admin. Contact CSV import now has a screen (Contacts → **Import**) [PL 787a3cba4].
- **Behind switches that are OFF in prod (don't promise them):** Email → Broadcasts (`emailBroadcasts`), the Payments → Checkouts tab (hidden; no backend yet), Notifications → Preferences (hidden) and a new **Ask** rail item with no page yet [PL 1.29.0 to 1.32.0; code 10-27; admin-map 11-14]. The admin Forms tab, drill-in, contact provenance and notify step shipped (MIO-5737, Live 2026-11-25); check admin-map or the admin for current `emailForms`/`contactFormRecord` status.
- **Admin sign-up:** public sign-up is closed unless switched on (`VITE_SIGNUP_ENABLED`, MIO-5684, PL 1.25.1). Creators get accounts from us; check https://app.member.dev/register before saying otherwise. Google sign-in is hidden on the admin login page [PL 1.26.0].
- **Admin status:** an "alpha preview". Know these limits [S 10-22 scrum].
- **Session expiry keeps your work:** if an admin session expires mid-edit, the page and unsaved work stay in place instead of being lost, and a write that lands right as the session expires is held and replayed once the same person signs back in [MIO-5807, PL 1.41.0].
- **Inline editor:** an owner or hub admin opens a hub page and adds `?edit=1` to the URL [HUB v0.131.0, v0.132.0, MIO-3863, MIO-4925].
- **Admin → hub:** **Open hub**, **Open in Preview** and **Open as members see it** sign the creator into their hub as themselves [MIO-4344, PL 68cc8162f]
- **Hub → Admin:** the hub header's **Manage** button signs an owner or admin back into Admin, now that the admin-side handoff pages are live [PL 1.39.0, MIO-6370].
- **Handoff edge cases fixed:** the Hub → Admin handoff now refuses a live account that has no access to the hub's team, ignores a second **Sign out** click, and wraps a long email instead of overflowing [PL 1.40.0].
- **Manage works without an Admin cookie, and on phones:** opening Manage signs the hub owner straight into Admin even with no existing Admin session cookie; the desktop account dropdown shows Manage down to 660px wide, and phone account sheets now get their own Manage row for owners and admins [HUB v0.151.0, MIO-6371].
- **Content pieces (admin v1.37.0):** piece listing, editing and featured files on the Content tab. A per-hub backend setting (`content_pieces_enabled`) turns it on, not an admin flag, and no prod hub is verified with it on; don't promise it yet [PL 1.37.0, MIO-5956].

## 2. Connecting apps

**Where:** the **Apps** page in the left rail lists Zoom, Podcast and, when it's offered, Google Drive. Each app opens a sheet to connect, manage and **Import**. The redesign of this page (MIO-5252, Live 2026-11-30) has shipped; check admin-map to confirm what it looks like before describing it. Account → Integrations was removed as a duplicate page; Zoom and podcast controls now live only on Apps [MIO-6677, PL 1.42.1].

### Zoom ✅ live in prod

- **Where:** Apps → Zoom → Connect.
  - Owner only. The team needs at least one hub.
  - More than one Zoom account can be connected, and each one has Reconnect.
  - [PL 1.19.0, MIO-5337; S 10-16 Claudiu: connect, browse, import, search, auto-import and disconnect all passed on prod]
- **App:** V3 uses the same Zoom app as V2 ("Membership.io"). Scopes are `recording:read:admin user:read:admin`. That app is blocked in the EU [S 10-19 Claudiu].
- **What comes in:** the connected user's cloud recordings, one MP4 per meeting. Zoom's own transcript files are NOT imported; V3 transcribes the video itself, which is on by default.
- **Manual import:** Apps → your Zoom account → **Import recordings** → **Last 7 days** or **Last 30 days** → tick up to 50 per import [PL 68cc8162f].
- **Auto-import (per connection since 10-26/27):**
  - Each Zoom connection has its own **Automatic import** switch, on its Zoom card under Apps → **Your apps** (Account → Integrations was removed as a duplicate page [MIO-6677, PL 1.42.1]). Owner only; others see it disabled. When on, it shows "since <date>" [MIO-5966 Deployed 10-26; admin MIO-6052, PL 1.34.0].
  - **New connections start with auto-import OFF.** Connections that already existed before the switch stayed ON. The V2 hand-off copies the team's V2 setting [MIO-5966].
  - **Target playlists:** each connection can send new recordings into up to 10 of the team's playlists, in order. Without targets they land in the team **Library** only [MIO-5967 Deployed 10-26; MIO-6052].
  - New recordings arrive about 5 to 10 minutes after Zoom finishes them. V3 checks Zoom every 5 minutes, because Zoom's webhooks never arrived [MIO-5336, S 10-21].
  - It looks back 2 days, and only takes recordings that started after the connection was made.
  - A recording deleted in V3 never comes back on its own; manual import still works.
  - Files now keep the Zoom meeting's start time as the recorded date, not import time (MIO-5965, Deployed 2026-10-26). Check the admin to confirm dates show correctly.
  - Auto-import pauses when storage is full; the Zoom card on Apps says so [MIO-5167].
  - The download limit is 5 GB per recording.
- **Moving from V2:** engineering can copy a team's V2 Zoom connection at cut-over, so the owner doesn't reconnect [MIO-5780, on prod 10-22]. It's run per team by an operator, not automatically.
- **🛑 Never connect the same Zoom user in V2 and V3 at the same time.** Zoom keeps one login per Zoom user. The other side silently stops working at its next refresh (on V2, with no error) [S 10-20 Claudiu].

### Podcast RSS ✅ live in prod

- **Where:** Apps → Podcast → paste the feed link [PL 1.22.0, MIO-4937 Merged 2026-11-16]. Merged to main, not confirmed live yet; check Apps → Podcast before trusting the old 13/13 prod check [S 10-17].
- **How it syncs:** it checks for new episodes about hourly. More than 10 new episodes in one check pauses the feed; the sheet says they were held back, and you import the ones you want, then resume.
- **Episode dates:** imported episodes keep the feed's publish date as the recorded date [MIO-5965, live 10-27].
- **Known bug:** an mp3 without an ID3 tag doesn't play in Safari or on iPhone [MIO-5257].

### Google Drive 🧪 only where offered

- The backend exists [MIO-4896]. The Apps page shows Google Drive **only when the backend offers it**, and then its Import sheet browses folders and shared drives [code 10-27]. Whether prod offers it isn't verified. If the customer doesn't see Drive under Apps, it isn't available to them yet.

### Stripe ✅ live in prod

- **Where:** Account → Payment accounts → **Connect Stripe**. If setup isn't finished, it shows **Continue in Stripe**.
  - Connecting starts from one of the team's hubs. With no hub, the button is hidden and it says **Create a hub first**.
  - The hub's Home page also shows a **Connect Stripe** step.
  - [docs guides/platform-account, admin-hub-home]
- **Account Payments now shows which Stripe account is connected** [PL 1.42.0].
- **One Stripe account per team.** It pays for all of the team's hubs.
- **🛑 Disconnecting Stripe does NOT stop subscriptions already billing.** They keep renewing at Stripe [MIO-4013, open].
- **A disconnected Stripe account stays tied to its old team.** Another team gets "already connected to a different team" (409) [MIO-5512, open].
- **Import from Stripe:**
  - API only. It only picks up Stripe products marked `metadata.platform_managed_by = membership.io`.
  - It runs products → prices → subscriptions → customers, and imported subscriptions grant access [code 10-23].
- **Stripe API version:** prod has been on Stripe API `2026-09-30.endive` since 10-21. Legacy billing reads stay pinned to `2023-10-16` [S 10-21 Jarius].

## 3. Custom domains (Cloudflare for SaaS) ✅ live in prod admin and API/MCP

- **Where:** Hub → Settings → Domain, live in prod since admin v1.35.0 (`settingsV2`, MIO-6176) [PL 1.35.0]. Support or eng can still register the domain through the API (`POST /teams/{t}/hubs/{h}/custom-domains`) or the MCP tools [MIO-5535]. Only the team or hub owner can manage domains.
- **DNS records** now show on Hub → Settings → Domain, in order (also returned by the API) [PL 1.38.1, MIO-6413]:
  - **Step 1, TXT records:**
    - `_member-dev-challenge.<host>` (our ownership check)
    - `_cf-custom-hostname.<host>` (Cloudflare's ownership check)
    - one or more `_acme-challenge.<host>` (SSL certificate)
  - **Step 2, a CNAME:** `<host>` → `<32-hex>.ssl.member.dev`. The target is **different for every domain**; copy it from the Domain page or the API response.
  - [MIO-3847, on prod 10-20]
- **🛑 The CNAME must be DNS-only (grey cloud) in Cloudflare.** This is the OPPOSITE of V2, where the CNAME is proxied (orange) → `ingress.membership.io`. An orange-cloud CNAME never verifies, and there's no error message [MIO-2865, open].
- **Stages:** provisioning → add TXT records → ready for CNAME → live. Only "live" is done; emails, magic links and checkout links switch to the custom domain then. Verify is limited to 5 times a minute.
- **Limits:**
  - one live custom domain per hub
  - at most 5 pending domains per team
  - a pending domain expires after 7 days
  - in practice, subdomains only (`members.example.com`), not a bare `example.com`
- **Moving a live V2 domain to V3** [S 10-23 Atanas, #8-mio-development 1792699081.823049]:
  1. Register the domain on the V3 hub.
  2. Add all the TXT records. The V2 site keeps working during this step.
  3. Once it's validated, **edit the ONE existing V2 CNAME.** Change the target from `ingress.membership.io` to the `….ssl.member.dev` target, and set it to DNS-only. No other V2 record needs deleting.
  - Timing: DNS up to about an hour, the certificate minutes to about an hour. Moving the CNAME before the TXT records validate means hours of certificate warnings.
- **After the move:**
  - `hub.member.dev/<slug>` still works, and search engines are pointed at the custom domain [MIO-5722].
  - Old V2 links like `/playlist/123`, `/file/…` and `/directory` are **not redirected** [MIO-5186].
  - White-label app links open in the browser, not the app [MIO-5908].
- **Removing a domain:** the DNS records are deleted by hand. A hub that has a custom domain can't be deleted until the domain is removed.
- **First real move:** ManTalks, `alliance.mantalks.com`, Tue 27 Oct, in the same window as their billing move [MIO-5539].
- **Not the same thing:** "verified domains" under Developer tools are for external login (an email-domain check), not hub domains.
- **Default address:** the hub's default address is `https://hub.member.dev/<slug>`. A `<slug>.membership.io` address mentioned in some docs is NOT live; that host still points at V2 [live 10-23].

## 4. Payments and checkout

- **✅ Refunds:**
  - Payments → **Orders** → the order's **•••** → **Refund**, full or **Part of it**. The dialog lists a subscription's payments [PL 68cc8162f].
  - A full refund ends the subscription and removes access within seconds; a partial refund keeps access [MIO-5021; S 10-22 MIO-5714 rehearsal].
  - If Stripe fails during a refund, the admin shows an error and nothing is refunded [MIO-5302].
- **✅ Payment failed:** members see a notice while Stripe retries [MIO-5037]. Only subscription charges send the payment-failed email, not an abandoned one-time checkout [MIO-5571].
- **✅ Access rules:**
  - Ended, unpaid or paused subscriptions stop granting access [MIO-4979].
  - Buying again restores access [MIO-5128].
  - A second live subscription on the same hub is refused [MIO-5020].
  - A paid price link sells even when free sign-up is off [MIO-5587].
- **✅ Receipt emails:** the button goes to the member's Plan & Billing page after sign-in [MIO-5518].
- **One-time purchase receipts:** shipped (MIO-5474, Live 2026-12-22); check Plan & Billing for the receipt or invoice link.
- **Coupons:**
  - They exist under the hub's Payments, and the screen is cramped on phones [MIO-5805].
  - They moved to Stripe promotion codes [MIO-5236, Done 2026-10-28]: Stripe checks the code at checkout. They're created in the admin, never in Stripe. The admin's **New coupon** form has no duration field (Code, Discount, Works on, Ends, Uses, First purchase only) [PL 68cc8162f].
- **Products:** Payments → Products shows each product as **Active** or **Inactive** [PL 1.39.0]. Each price has its own **•••** (**Price options**): **Hide from this hub** makes it **Link only** (off the join page, still sells by its direct link) and **Deactivate** stops new sales; buyers keep access [PL 787a3cba4].
- **✅ Live in prod:** one-time plan purchases now open a buyer checkout page on Stripe Elements instead of redirecting to Stripe hosted checkout [HUB v0.148.0]. Subscriptions still redirect to Stripe hosted checkout. The rest of the embedded "Checkouts" system [MIO-5691/5692/5693] stays dev only; the Payments → Checkouts tab is now hidden instead of showing an error, since the backend doesn't serve checkouts yet [PL 1.39.0, MIO-6452].
- **Known bugs:**
  - Two open checkout tabs can both be paid [MIO-5260].
  - Trial start and end dates aren't stored [MIO-5251].

## 5. Members, access and community

- **Hub privacy:**
  - A private hub opens only for its own members [MIO-659].
  - On a public hub, discussions can be members-only [MIO-4582], and a paid hub's discussions are members-only [MIO-5582].
- **Signed-out visitors:**
  - can't play paid or scheduled lessons [MIO-5589/5698]
  - going to a gated playlist, lesson or piece of content now sends them to sign-in instead of a 404 [MIO-5708, HUB v0.144.0]
  - are sent to login from the member directory
  - can see attachments on public posts [MIO-5427]
  - a private hub now shows its own login page instead of the wrong screen [MIO-4440, HUB v0.146.0]
- **Spaces and playlists:** spaces can be hidden [MIO-4711] or given explicit access grants [MIO-3235]. Playlists can be locked to "Specific people" [MIO-4947].
- **Team admins** (not just owners) can use the admin: open the hub, edit pages and customize, with refusal messages now naming the real reason when something's owner-only. Money, credentials and access changes stay owner-only [MIO-4575, MIO-6074, PL 1.41.0]. Team invites go out by email [MIO-4629].
- **Member roles in the admin:** hub → Members → a member's row menu, or **Role** in their record, sets **Admin**, **Moderator** or **Member** [MIO-6040, PL 1.29.0]. The docs say only the team owner can change roles; release 1.32.0 lets team admins set Moderator or clear a role [MIO-6081]. Banned, suspended or removed members have no role choices.
- **Resend welcome email or send a sign-in link:** hub → Members → a member's row menu now has **Resend welcome email** and **Send sign-in link** [MIO-6289, PL 1.40.0].
- **Warning or banning a member** isn't done in the admin. **Members → Moderation** lists **Reports**, **Removed content**, **Muted and banned** and an **Audit log**; acting on a report, warning and banning happen in the hub [PL 68cc8162f].
- **Muted members:** a muted member now sees a muted notice when trying to comment, instead of a retry error [MIO-5070, HUB v0.144.0].
- **Notify All for posts:** hub owners and admins can turn on Notify All when posting a discussion, so every member gets notified; it also works for scheduled posts and drafts [MIO-5905, MIO-6292, HUB v0.148.0].
- **Achievements in the admin:** hub → Members → **Achievements** creates badges [MIO-6030, PL 1.31.0].
  - A badge is either given by hand, or earned automatically by a rule: log in N times, search N times, member for N days, or complete content (up to 50 items).
  - "Notify members who already qualify" only controls the backfill notifications; qualifying members get the badge either way.
- **Members can connect an AI app** (Claude, ChatGPT or another MCP client) to their own hub access, by approving a consent screen on the hub's login [docs guides/connect-ai-apps-to-a-hub]. This is the member's own AI app, not a built-in chat.
- **Connected apps screen:** members now get their own Connected apps screen in their hub account settings, to see and disconnect the AI apps they've approved [MIO-6090, HUB v0.147.0].
- **Connected AI apps:** Account → **Profile & security** → **Connected AI apps** lists the AI apps (Claude, ChatGPT, MCP clients) you approved for your own account, each with **Disconnect** [MIO-5264, MIO-4416, PL 1.40.0].
- **A floating Wisdom chat bubble now shows on hub pages for the Alliance account only** [MIO-6188, HUB v0.145.0, Merged 2026-10-28]. It reopens the legacy V2 chat panel, not a new built-in AI assistant, and isn't offered to other hubs. Don't promise it to other customers.
- **Member sign-in:** members sign in by magic link (email). Creators sign in to the admin with a password.
- **Member online status window:** a member now counts as online for 30 minutes instead of 5 [MIO-6640, HUB v0.152.0].

## 6. Email and sequences

- **✅ Sequence delivery is live in prod again** [MIO-5018, admin-map 11-13]. Activate, Resume, Add someone and Enroll in sequence work normally; the hold has been lifted.
- **Own SMTP:** when a hub sends through its own SMTP server, sequences pause (they only run on Membership.io sending) [docs admin-hub-settings]. The SMTP screen is in Hub → Settings → Email, live in prod since admin v1.35.0 (MIO-6176).
- **Sender name and reply-to:** hub → Email → **Sending** now shows and saves the hub's sender even without SMTP [MIO-6092, PL 1.34.0, 10-27].
- **Templates:** hub → Email → **Templates** lists reusable email templates; composing a sequence email now offers **Save as a template** to add it there [PL 1.39.0, MIO-5564].

## 6b. Automations

- **Content automations (new):** an automation can run once per **file** instead of per member [docs guides/content-automations; PL 1.30.0, MIO-5744].
  - Triggers: a file lands in a folder, or gets a content tag.
  - Steps: add it to playlists, publish it, change its privacy, or call a webhook. For example, "recordings with Q&A in the title go to the Q&A Replays playlist".
  - This replaces V2's folder-to-playlist rules.
  - Library files can carry content tags.
- **Turning an automation on** publishes its draft first, then activates it [PL 1.34.0].
- **Library delete:** deleting a file now warns where it's used, and offers "Delete anyway". Support can restore a deleted file for 30 days [PL 1.28.0, 1.29.0, MIO-6039].
- **Sign-in emails:** member sign-in and magic-link emails always go through Membership.io, never the hub's SMTP [MIO-5594].

## 7. Pages and the editor

- **Sign In / Sign Up pages:** every hub has default Sign In and Sign Up pages [MIO-4532]. The onboarding page is editable [MIO-5017].
- **Opening the editor:** Hub → Pages → a row's **Edit page**, and every other hub-editor entry point, now sign you in automatically, with no separate login step [MIO-6183, PL 1.36.0].
- **Preview before first publish:** a page that has never been published can now be previewed from its draft, instead of needing a first publish before preview works [PL 1.40.0].
- **Undo/Redo:** the editor's Undo/Redo now covers every staged change, not just the last one or two [MIO-5632, HUB v0.149.0].
- **Page header controls:** a page can be set to hide the header search box, Sign In and Sign Up buttons [MIO-5287, HUB v0.144.0].
- **Header visibility:** when a page's header is set to not visible (`settings.header.visibility` false), signed-out viewers see no header at all [MIO-5079, HUB v0.146.0].
- **Phone header:** Sign In and Sign Up buttons aren't shown there anymore; they're in the hamburger menu instead [HUB v0.152.0].
- **Footer visibility:** when a page's footer is set to not visible (`settings.footer.visibility` false), signed-out viewers see no footer either [MIO-6226, HUB v0.148.0].
- **Footer menu, phone tab bar and footer visitor switch:** now edited from the hub editor [MIO-6273, HUB v0.152.0].
- **Countdown blocks:** the editor has a Countdown section with a Deadline control [HUB v0.144.0].
- **Entrance animations:** the editor can set an authored entrance animation per section, rendered on the live page. This is authored by the creator, not automatic like V2's platform AOS [MIO-3344, HUB v0.150.0].
- **Button scroll-to-section:** an editor button can now target a section on the same page, scrolling to it instead of navigating away [HUB v0.150.0].
- **Per-node logo version:** an editor node can override the hub logo to Auto, Light or Dark instead of always inheriting the hub-wide theme logo [HUB v0.151.0, MIO-6174].
- **Embed node kind:** the editor has a new embed node for chat widgets, calendars and maps, alongside the existing allowlisted iframe embed block [HUB v0.151.0].
- **Contact form blocks:** the editor can add a contact form section to a hub page, and visitors can submit it [HUB v0.147.0]. The admin Forms tab, drill-in and contact provenance shipped (MIO-5737, Live 2026-11-25); check the admin for current Forms tab behavior. A form-submission automation trigger and **Notify the team** step are now on (`formAutomations`) [admin-map 11-14].
- **Deleting pages:** a deleted page goes to trash for 30 days and can be restored.
- **Personal greetings:** text like `{{viewer.first_name|friend}}` personalises headlines, text and buttons. These tokens don't work in page titles, menu labels or emails yet.
- **Google Tag Manager:** a hub can store a GTM ID (`settings.tracking.gtm_container_id`) through the API, or now in Hub → Settings → Tracking & footer, live since admin v1.35.0 (MIO-6176). Whether hubs load it isn't verified [docs admin-hub-settings].

## 8. Analytics and media

- **🛑 V2 analytics don't move to V3.** Page views, plays, watch time and retention live in V2's Elasticsearch and aren't migrated [S 10-22 scrum, Adam].
- **Transcription:** new uploads are transcribed automatically, up to 10 hours per team [MIO-5588].
- **Captions and chapters:** caption and chapter files (WebVTT) can be imported through the API [MIO-5759].

## 9. Things that differ from V2 (quick list)

| Topic | V2 | V3 |
|---|---|---|
| Custom domain CNAME | Proxied (orange) → `ingress.membership.io` | DNS-only (grey) → `<token>.ssl.member.dev`, TXT records first |
| Zoom auto-import | Off by default, can feed playlists | A switch per connection, new connections start off; can feed up to 10 playlists [MIO-5966, MIO-6052] |
| Hub address | `<slug>.membership.io` / custom domain | `hub.member.dev/<slug>` / custom domain |
| Analytics history | Page views, plays, watch time | Not migrated |
| Member sign-in | Password | Magic link |
| Sequences | Running | Live again in prod (MIO-5018) |
