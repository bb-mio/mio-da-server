# V2 → V3 parity map

V2 = membership.io (app.membership.io). V3 = member.dev (admin app.member.dev, hubs hub.member.dev/<slug>). Find the row by its V2 name, answer from the V3 side.
V3 status: `same` (works as in V2) · `moved` (exists, different place or name) · `partial` (exists with a real limit, named in the row) · `missing` (not in V3) · `planned` (ticket or roadmap item, not live in prod) · `unclear` (sources conflict or say nothing).
Newer files win: if generated/admin-map.md, generated/releases.md or live/jira.md says otherwise, trust them over a row here, and check every ticket's status in live/jira.md. Settings V2 (`settingsV2`) turned on in prod 2026-10-27 (admin v1.35.0, MIO-6176); since MIO-6952 hub Settings is one page with no separate `settings/…` sub-pages. Check admin-map for current status.
`unclear` means don't assert anything: check v3-facts.md and the docs, or say "I don't know yet". Rows tagged "gap scan 10-08" rest on an older survey; recheck before promising.
Built 2026-10-27 from admin-map, releases, live/jira, v3-facts, known-gaps, migration, docs.member.dev and the V2 → V3 migration reference.

## Content & media

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Library uploads (video, audio, PDF, files) | Library | same | Library → Upload; files over 100 MB upload in parts automatically | [docs] |
| Library folders | Library folders | same | Library → Folders (nested; members never see folders) | [docs] |
| Library playlists | Library playlists | same | Library → Playlists (All and Deleted tabs; a deleted playlist can be restored) | [docs] |
| Hub playlists and lessons (what a hub shows) | Hub playlists, placed through the hub editor | moved | Hub → Content: tabs **Playlists** and **Content**; a playlist has its own **Settings** tab | [admin-guide] |
| Text lessons and playlist documents | Text/document upload (all plans) | same | Text lessons carry over; a playlist's documents show on the playlist page | [migration] |
| Lesson attachments and downloads | Files attached to playlists and lessons | same | Attachments open in an in-page viewer; paid lessons and downloads are locked to signed-out visitors | MIO-5589 |
| Custom lesson thumbnails | File thumbnail upload | same | Hub → Content: the owner sets or removes a lesson's thumbnail | MIO-5631 |
| Replace a file (keeps its links) | Library file → Replace (Grow+) | partial | Library → file **•••** → **Replace file** (owner only); keeps id, folder and playlists; admin limit 100 MB, larger files via the CLI | [admin-guide] |
| Delete and restore files | Library | partial | Delete warns where a file is used ("Delete anyway"); only support can restore it, within 30 days | MIO-6039 |
| Automatic transcription | Library (upload hours by plan) | partial | On by default for new uploads, up to 10 hours per team; legacy imports are not re-transcribed | MIO-5588 |
| Transcript editing | File transcript editor | same | Library → click a file → **Transcript** (edit and save; **•••** → **Version history**, **Download captions**) | [admin-guide] |
| Caption files (replace SRT) | Replace SRT (all plans) | partial | WebVTT caption and chapter files import through the API only; no admin upload | MIO-5759 |
| Player cards | Player cards on files (all plans) | partial | Library → click a file → **Cards** → **Add card** (video files only) | [admin-guide] |
| Video trim | Trim (all plans) | unclear | No V3 source covers trimming | [docs] |
| Spotlight search (incl. transcripts) | Spotlight / hub search (all plans) | same | Hub search covers content and transcripts; hub pages also have a Search section | [docs] |
| Scheduled release dates | Playlist schedule (Grow+) | moved | Hub → Content → row **•••** → **Schedule…** (then **Change schedule** or **Publish now**); future V2 dates not migrated (gap scan 10-08) | MIO-4711 |
| Lesson progress and progress rings | Hub progress tracking | same | Progress is tracked per lesson; a signed-in member now resumes a lesson from their saved position, lessons can auto-complete, and rewatching a lesson now counts | MIO-5612, MIO-4312, MIO-6587, HUB v0.152.0, v0.153.0 |
| Comments on lessons | Hub comments (all plans) | same | Comments on lessons in the hub; viewers who can't post see them read-only | [docs] |
| Comments inbox for owners | Comments inbox (unread count, reply, delete, restore) | planned | No hub-wide list of new lesson comments yet | MIO-6108 |
| My List | My List (all plans) | same | Saved items (My List) in the hub | [docs] |
| Embed content on other sites | Embed content and widgets (all plans) | missing | No embed player or widget for outside sites (gap scan 10-08) | MIO-3897 |

## Integrations & apps

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Zoom recordings import | Connected apps → Zoom | same | Apps → Zoom → Import, up to 50 per import; never connect one Zoom user on V2 and V3 at once | MIO-5337 |
| Zoom auto-import into playlists | Zoom auto-sync with folder → playlist (Grow+) | same | Apps → your Zoom account → **Automatic import** switch (new connections start off) and **Edit playlists** (up to 10); Account → Integrations was removed as a duplicate page | MIO-5966, MIO-6677 |
| Zoom connection at the move | Connected apps → Zoom | moved | Eng copies the V2 Zoom connection at cut-over, so the owner doesn't reconnect | MIO-5780 |
| Podcast RSS import | Connected apps → podcasts | same | Apps → Podcast: checks hourly; more than 10 new episodes in one check pauses the feed | MIO-5134 |
| Google Drive import | Connected apps → Google Drive | unclear | Apps shows Drive only when the backend offers it; prod availability not verified | MIO-4896 |
| Dropbox import | Connected apps → Dropbox | planned | Backend parts deployed 10-27; no admin release yet | MIO-6055 |
| Vimeo import | Connected apps → Vimeo | unclear | Merged to main, not confirmed live; check admin-map for Vimeo in Connected apps (MIO-6112, Merged 2026-11-13) | MIO-6112 |
| YouTube import | Connected apps → YouTube | unclear | No V3 source since the gap scan (10-08 called it planned) | [gap-scan] |
| Wistia, OneDrive and Kit connections | Connected apps | missing | Gap scan 10-08: no V3 ticket for these | [gap-scan] |
| AI Chat (Wisdom) and Copilot | Hub menu → AI Tools; Customize → Wisdom | partial | No general built-in member AI chat; a floating Wisdom chat bubble (legacy V2 chat) shipped for the Alliance account only; other members can connect their own AI app (Claude, ChatGPT) to their hub access, and manage connections from a Connected apps screen | MIO-6188, MIO-6090 |
| AI Hub Builder | Create a hub with the AI Hub Builder | moved | Home → Connect an AI assistant; build the hub from an AI app over MCP | MIO-5415 |

## Pages & design

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Page builder | Hub Preview → Customize | moved | Inline editor: open a hub page and add ?edit=1, or Hub → Pages → row → Edit page; every entry point now opens the editor signed in | MIO-6183 |
| Pages list | Hub pages | same | Hub → Pages: tabs **All** and **Drafts**, **Filters**, **New page**, row **Edit page**; deleted pages wait 30 days in **Recently deleted** | [admin-guide] |
| Section types (Feature, Scroll, Grid, Carousel, Columns, Search) | Customize → New Section | moved | V3 sections (feature, row, grid, carousel, search, scroll); migration converts layouts closely, not pixel for pixel | [migration] |
| Section visibility by segment | Section eye icon → Visibility → Segments | same | Editor: section Segments (changes stay a draft until Publish) | MIO-5812 |
| Desktop and mobile section visibility | Section visibility setting | same | Mobile or desktop visibility, switching at the 660px hub breakpoint | [releases] |
| Section animations (Animate On Scroll) | Platform AOS on sections | moved | Editor: per-section entrance animation setting, authored by the creator (not automatic like V2's platform AOS) | MIO-3344 |
| Personalisation tokens ({{ first_name }}) | Text and button tokens | partial | Become {{viewer.first_name}}; work in headlines, text and buttons, not in page titles, menu labels or emails | [v3-facts] |
| Embed code blocks and iframes | Embed-code block; iframes (Grow+) | partial | Only allowlisted iframe hosts work; a new embed node kind in the editor adds chat widgets, calendars and maps | [HUB v0.151.0] |
| Custom CSS | Theme → Custom CSS (Scale) | moved | Hub → Settings → **Tracking & footer** → **Custom CSS** → **Save**; V2 CSS doesn't carry and is rewritten by hand | [admin-guide] |
| Colours, fonts, logo, light/dark | Hub theme (Customize) | same | Hub editor appearance panel; branding image edits stay a draft until Publish; a node can override the logo to Auto, Light or Dark; carried by migration (very light primaries get a dark-mode lock) | MIO-4071, MIO-4289, MIO-6174 |
| Navigation menus | Header and footer menu | same | Editor nav panel, icons from the icon grid; also edit the footer menu, phone tab bar and footer visitor switch; carried by migration | [migration], MIO-6273 |
| Hub templates | Standard (Grow+) and premium (Scale) templates; Copy Template URL | partial | Only a team with no hubs sees **Start your first hub** with **Blank hub** and template cards; **New hub** has no template picker | [admin-guide] |
| Login and register pages | System login and register pages | same | Default Sign In and Sign Up pages with an editable brand panel | MIO-4532 |
| Register / checkout page | Hub register page with plans | partial | Sign Up page plus price links; one-time plans open a buyer checkout page on Stripe Elements, subscriptions still redirect to Stripe hosted checkout; the rest of the embedded Checkouts system stays dev only | [v3-facts] |
| Hub Switcher (cross-hub buttons) | Hub Switcher token on buttons (Grow+) | unclear | No V3 source covers linking hubs together | [docs] |
| "Back to Home" link on subpages | Rendered by V2 on non-home pages | unclear | Migration reference (09-15) listed it as missing with no ticket; not rechecked since | [migration-ref] |

## Members & access

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Audience (contact list) | Audience | moved | Contacts (team-wide; team owner or team admin); search matches a name, part of an email or a tag | [admin-guide] |
| Hub member list | Audience filtered by hub | moved | Hub → Members (All members, Team and Removed filters) | [docs] |
| Add or invite a member | Audience → add a contact to a hub | moved | Members → **Add people** (existing contacts), or Contacts → **New contact** with **Send an invitation email** and the **Hub** → **Add contact** | MIO-5618 |
| Remove a member from a hub | Audience → hub status | moved | Hub → Members → row menu → Remove from hub; Add back from Removed | [docs] |
| Member roles (admin, moderator) | Hub roles | moved | Hub → Members → row menu or Role: Admin, Moderator or Member | MIO-6040 |
| Free access to a paid tier (comp) | Audience → give a paid price for free | same | Members → the member → **Access** → **Free access** → **Give** (Full or Basic access, 1 month up to For good) | MIO-6032 |
| Tags | Audience tags | same | Contacts → Tags; bulk add or remove on selected contacts | [docs] |
| Segments | Segments (Grow+) | same | Contacts → Segments: country, last seen, product, plan, hub logins, tags, achievements, attributes | [docs] |
| Content-completion segments | Segment: started or completed a playlist | same | Contacts → **Segments** → **New segment** → activity rules **Completed content** and **Playlist progress** | [admin-guide] |
| Audience attributes (custom fields) | Audience attributes (Grow+) | same | Contacts → Attributes (team); Hub → Members → Attributes per hub | [docs] |
| Onboarding page and questions | Custom hub onboarding (Grow+) | same | Editable onboarding page with question steps; attributes set "Asked at signup" | MIO-5826 |
| Page and content access levels | Page and section gating | same | Page Privacy (Members by default); content privacy public, members or paid | [docs] |
| Paid content gating | Sections gated on Plans | moved | Content → playlist **•••** → **Who can access** → **Specific people** → **Add rule** → **Product** or **Segment**; pages: row **•••** → **Settings** → **Visible to** → **Segment**. The admin has no 'paid' option | MIO-5589 |
| Drip by date or days since joining | Sequential drip segments | moved | Content → playlist **•••** → **Who can access** → **Specific people** → **Add rule** → **On a date** or **Days after buying** (or **Segment** → **Content completed in a hub**); **Schedule…** publishes on a date for everyone | MIO-3911 |
| Private or public hub | Hub privacy setting | same | Hub → Settings → **Basics** → **Visibility** → **Private** or **Public** | [admin-guide] |
| Free self-registration on/off | Hub registration (free sign-up) | moved | Hub → Settings → Sign-up, live since admin v1.35.0 (MIO-6176); previously only the API, CLI or MCP update_hub | MIO-6176 |
| Terms of Service and Privacy Policy acceptance | Hub settings → TOS and Privacy Policy | same | Hub → Settings → Policies, live in prod since admin v1.35.0 (MIO-6176) | MIO-6176 |
| Member password login | Hub login with email and password | partial | Magic link by email; passwords only if eng copies them for that hub at the move | MIO-5319 |
| Member directory | Audience directory (all plans) | same | Hub member directory; signed-out visitors are sent to login | [v3-facts] |
| Member activity (logins, searches) | Audience activity tracking (Grow+) | same | Member record → History: logins, last login, searches | [docs] |
| Achievements and badges | Achievements (Grow+) | same | Hub → Members → Achievements: by hand, or by rule (logins, searches, days, completed content) | MIO-6030 |
| Bans and warnings | Hub moderation → Bans | partial | Members → **Moderation** shows **Muted and banned** and an **Audit log**; warning and banning are done in the hub | [admin-guide] |
| Member-to-member blocks | Hub community | same | Members can block each other in the hub | [docs] |
| Email opt-outs | Member notification settings | partial | Unsubscribe and notification preferences work; the admin Blocked addresses list is in Hub → Settings, live since admin v1.35.0 (MIO-6176) | MIO-6176 |

## Payments & billing

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Stripe connection | Hub billing gateway | moved | Account → Payment accounts → Connect Stripe; one Stripe account pays for all the team's hubs | [v3-facts] |
| Disconnect Stripe | Billing gateway | partial | Disconnecting doesn't stop live subscriptions; the account stays tied to its old team | MIO-4013 |
| Prices (monthly, annual, lifetime) | Hub prices | moved | Hub → Payments → **Products** → **New product** → **Prices** (recurring or one-time) | [admin-guide] |
| Free plan | Free plan (fixed label) | moved | A product shown as the hub's free tier; MIO-5983 would stop paid hubs offering Free | MIO-5983 |
| Coupons | Billing options → coupons | partial | Hub → Payments → **Coupons** → **New coupon** (Code, Discount, Works on, Ends, Uses, First purchase only); no duration field in the admin; Stripe promotion codes underneath | MIO-5236 |
| Member checkout | Hub register page → Stripe checkout | partial | One-time plans use a buyer checkout page on Stripe Elements; subscriptions still use Stripe hosted checkout; known bug: two open tabs (MIO-5260) | [known-gaps] |
| Refunds | Not mapped | moved | Hub → Payments → **Orders** → the order's **•••** → **Refund** (full or **Part of it**); a full refund ends the subscription and access | MIO-5021 |
| Member billing self-service | Stripe customer portal (billing options) | same | Hub Plan & Billing: billing history, cancel at period end, update card through the billing portal | [docs] |
| Failed renewal notice | Payment failed email | same | Members see a notice while Stripe retries, plus the renewal-failure email | MIO-5037 |
| Member receipts | Stripe receipts | unclear | Subscriptions have receipts in Plan & Billing; one-time purchase receipts shipped (MIO-5474, Live 2026-12-22), check the admin | MIO-5474 |
| Member plan switching | Upgrade, downgrade, monthly to yearly | planned | Members still can't change plan in V3; the scope question is resolved, not the build (MIO-6001, Done 2026-10-28) | MIO-6001 |
| Existing member subscriptions | V2 Stripe subscriptions | moved | Moved by eng in the billing cut-over, with the domain move (live-Stripe rehearsal passed) | MIO-5539 |
| Stripe Tax | Stripe Tax on checkout | unclear | Not in V3 docs or notes; gap scan 10-08 found no automatic tax | [gap-scan] |
| Prices in several currencies | Multi-currency prices | unclear | One currency per price; gap scan 10-08 listed USD, CAD, GBP, EUR and AUD only | [gap-scan] |

## Community

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Discussion spaces | Discussions → spaces (categories) | same | Hub → Community; spaces carried by migration | [migration] |
| Secret and segment-gated spaces | Space access: public, secret, segment | partial | Restricted spaces (segment, access grants, moderators) and hidden spaces; admin screen coverage unverified | MIO-3235 |
| Space posting permissions | Space post permissions (Grow+) | same | Posting set to any member, admins only, or a segment | [docs] |
| Posts, comments, reactions, mentions | Discussions | same | Carried by migration and live in the hub | [migration] |
| Post attachments | Images, videos and files on posts | same | Attachments on posts; signed-out visitors see them on public posts | MIO-5427 |
| Pinned posts | Pinned discussions | same | Pinning by elevated members; a Pinned posts section for pages | MIO-5881 |
| Broadcast posts | Broadcast posts (Grow+): in-app, email, push | same | A discussion marked broadcast notifies members (the toggle is now called Notify All); owners and admins only, and works for scheduled posts and drafts too | MIO-5905 |
| Direct messages | Conversations | same | 1:1 and group DMs in the hub; gap scan 10-08 said group DM history isn't migrated | [docs] |
| Moderation reports | Hub reports and removed content | moved | Hub → Members → **Moderation** (**Reports**, **Removed content**, **Muted and banned**, **Audit log**); unseen reports also show in Home → **Needs you**; acting on reports happens in the hub | MIO-5843 |
| Community guidelines and banner | Discussions page | same | Edit the Discussions banner and Guidelines card in the editor | MIO-5628 |
| Events and calendar | Calendar page | moved | Hub → Events with RSVPs (going, maybe, not going) and an .ics calendar feed | [docs] |
| In-hub notifications | Hub notifications | same | Notification inbox and preferences in the hub | [docs] |

## Email & automations

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Custom SMTP host | Settings → Emails → Email Configuration → Custom Host (Grow+) | moved | Hub → Settings → Email, live in prod since admin v1.35.0 (MIO-6176); sign-in emails never use it | MIO-6176 |
| From name and reply-to | Settings → Emails → Email Configuration | moved | Hub → Email → Sending (saves without SMTP since 10-27) | MIO-6092 |
| Email templates (system emails) | Settings → Emails → templates; Send preview | partial | Hub → Email → Templates lists reusable templates, and composing a sequence email can Save as a template; editing system emails (welcome, receipts) isn't covered by V3 sources | MIO-5564 |
| Welcome email and resend | Audience → send welcome email | same | Hub → Members: a member's row menu now has Resend welcome email and Send sign-in link | MIO-6289 |
| Email sequences (drip emails) | Not in V2 (no sequence builder) | moved | Hub → Email: build and activate sequences; delivery is live again in prod [MIO-5018] | MIO-5018 |
| Folder → playlist rules | Playlist automation (Grow+) | moved | Hub → Automations, content automations: file in a folder or tagged → add to playlists, publish | MIO-5744 |

## Analytics & reporting

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Google Tag Manager | Hub tracking settings (Grow+) | moved | Hub → Settings → **Tracking & footer** → **Google Tag Manager**; whether hubs load it isn't verified | [admin-guide] |
| GA4 and Facebook Pixel | Hub tracking settings (Grow+) | missing | No GA4 or pixel fields; load them inside a GTM container | [migration] |
| Hub analytics | Hub analytics (page views, plays, watch time) | partial | Hub → Analytics: active members, engagement, email delivered, new members per week, Top lists (content, spaces, posts, commenters, posters, achievements) and a period menu; no plays or watch time | [admin-guide] |
| Analytics history | V2 stats (Elasticsearch) | missing | Not migrated; it stays in V2 | [migration] |
| Activity feed | Hub activity | moved | Hub → Home → **Activity** (**All**, **Joined**, **Posted**, **Paid**) | [admin-guide] |
| CSV import and export | Audience import and export | same | Contacts → **Import** → **Import contacts** (Upload, Match columns) or **Export** (everyone or one segment) | [admin-guide] |

## Domains, branding & SEO

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Custom domain | CNAME, proxied (orange), to ingress.membership.io | partial | Hub → Settings → Domain, live since admin v1.35.0 (MIO-6176); the page now shows the DNS records to add (TXT first, then a DNS-only grey CNAME), or use API/MCP | MIO-6413 |
| Default hub address | <slug>.membership.io | moved | hub.member.dev/<slug>; <slug>.membership.io still points at V2 | [v3-facts] |
| Old V2 links | /playlist, /file and /directory URLs | missing | Not redirected after a move; links inside migrated pages are rewritten | MIO-5186 |
| Change the hub address (slug) | Hub subdomain | same | Hub → Settings → **Basics** → **Slug** → **Save**; links with the old slug stop working | [admin-guide] |
| Custom labels | Hub labels (Grow+) | partial | Gap scan 10-08: 3 nouns renameable, API only; V2 labels aren't migrated | MIO-77 |
| Hub language | Hub language (whole member UI) | partial | English or German only; the Language picker is in Hub → Settings, live since admin v1.35.0 (MIO-6176) | MIO-6176 |
| "Powered by membership.io" badge | Hub footer link with the affiliate code | partial | Powered-by link keeps the ?fpr= code; the Mio watermark switch is in Hub → Settings → Tracking & footer, live since admin v1.35.0 (MIO-6176) | MIO-5543 |

## Mobile app

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Branded iOS and Android app | Branded app (OneSignal push) | unclear | Decided per customer; the notes give no general V3 app plan | MIO-4574 |
| Native app push | OneSignal push to app users | same | Shipped (MIO-5669, Deployed 2026-10-27); check the admin for what members now see | MIO-5669 |
| App deep links | Links open in the white-label app | planned | Links on V3 hub domains open in the browser, not the app | MIO-5908 |
| Browser push notifications | Web push | same | Members with push on stay on after the move | MIO-4576 |

## Team & account

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Team accounts | Team accounts (1, 5 or 10 by plan) | moved | Account → Team; invite teammates by email | MIO-4629 |
| Team admin access | Team account roles | partial | Team admins can open the hub, edit pages and customize; money, credentials and access changes stay owner-only, with refusal messages naming the reason | MIO-4575, MIO-6074 |
| Creator plan billing | Chargebee plan (Start, Grow, Scale) | partial | Account → Billing now has a real page with a checkout card since admin v1.67.0; full plan, seat and invoice detail isn't confirmed yet | PL 1.67.0 |
| Multiple hubs | Hubs list (1, 3 or 10 by plan) | moved | Home lists the hubs; there is no All hubs page | MIO-5459 |
| Hub preview as owner | Hub Preview | same | Hub → Preview; **Open hub**, **Open in Preview** and **Open as members see it** sign the owner into the hub | MIO-4344 |
| Creator sign-up | Self-serve sign-up at app.membership.io | moved | Public sign-up on app.member.dev is closed; creators get accounts from us | MIO-5684 |
| Admin profile and password | Account settings | same | Account → Profile & security | [admin-map] |

## Developer (API, webhooks, Zapier)

| V2 feature | Where it was in V2 | V3 status | Where it is in V3 | Ticket |
|---|---|---|---|---|
| Public API | Public API (searchie.readme.io, all plans) | moved | New API at api.member.dev (docs.member.dev); V2 keys and scripts don't carry (gap scan 10-08) | [docs] |
| API keys | Team API key | moved | Account → **Developer tools** (owner only, with scoped permissions); /api-keys redirects there | [admin-guide] |
| Webhooks | Webhooks (Scale) | partial | Account → Developer tools → Webhooks, 13 event types; most V2 event types have no V3 match | MIO-5644 |
| Zapier app | Zapier app (18 triggers, 16 actions) | missing | No Zapier app; rebuild on the API or automation webhook steps (gap scan 10-08) | [gap-scan] |
