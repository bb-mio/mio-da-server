# Moving a hub from V2 to V3: what carries over

Written for support, for "will X move over?" questions. Last reviewed: 2026-10-23.

**How a move happens:** eng runs the official migration (MIO-3889) per hub. It is not self-serve, and customers can't trigger it. The first hub to move is ManTalks' Alliance (`alliance.mantalks.com`) on Tue 27 Oct, with billing and the domain switched in the same window (MIO-5539). Nothing on the V2 side is changed or deleted by the migration.

## What carries over

| V2 thing | Moves to V3? | Notes |
|---|---|---|
| Pages and sections | ✅ Yes | Converted into V3's page builder. The layout carries over closely, but not pixel for pixel. |
| Colours, fonts, light/dark | ✅ Yes | Very light main colours get a dark-mode lock (MIO-4071). |
| Navigation menus | ✅ Yes | A calendar page becomes V3's built-in Events page. |
| Videos, audio, files | ✅ Yes | They keep playing from the V2 storage, so no re-upload is needed (MIO-3889). |
| Playlists, covers, attachments | ✅ Yes | |
| Text lessons | ✅ Yes | |
| Personal greetings (`{{ first_name }}`) | ✅ Yes | They become V3 tokens like `{{viewer.first_name}}`. |
| Image widths and rounded corners | ✅ Yes | |
| Discussions (spaces, posts, guidelines) | ✅ Yes | Post titles over 280 characters were clipped until MIO-5563 fixed it (10-23). |
| Members' browser push notifications | ✅ Yes | Members with push on stay on (MIO-4576). |
| Team staff accounts and roles | ✅ Yes | MIO-4575 |
| Member passwords | Optional | Copied only if eng turns it on for that hub (MIO-5319). Otherwise members sign in by magic link. |
| Paying members' subscriptions | ✅ Yes, with the billing cut-over | Run by eng with the domain move (MIO-5539). The live-Stripe rehearsal passed (MIO-5714). |
| Zoom connection | ✅ Yes, at cut-over | Eng copies it, so the owner doesn't reconnect (MIO-5780). Never connect the same Zoom user on V2 and V3 at once. |
| Podcast feed subscriptions | ✅ Yes | MIO-5134 |
| Custom domain | ✅ Yes, by DNS change | See v3-facts.md §3: TXT records first, then edit the one CNAME to DNS-only. |
| **Custom CSS** | ❌ No | Dropped and reported. V2's CSS doesn't match V3's page structure (0 of 33 real selectors matched in tests), so it has to be rewritten by hand in V3. |
| **Analytics history** (page views, plays, watch time, retention) | ❌ No | Lives in V2's Elasticsearch and isn't migrated. |
| **Tracking pixels / Google Analytics / Facebook Pixel** | ❌ Not automatically | Hub → Settings → **Tracking & footer** → **Google Tag Manager** holds a GTM container ID. There's no field for GA or Facebook IDs (load them inside GTM), and whether hubs load the GTM container isn't verified yet. |
| Embedded code blocks | ❌ No | Only allowlisted iframes work in V3. |
| **Old V2 links** (`/playlist/…`, `/file/…`, `/directory`) | ❌ Not redirected | MIO-5186. Bookmarks and old emails stop working; links inside migrated pages are rewritten. |
| Native mobile app links | ❌ Not yet | Links open in the browser instead of the app (MIO-5908). The app itself is decided per customer (MIO-4574). |

## What support should tell a customer before their move

- **Their hub's address changes** to `hub.member.dev/<slug>`, unless they keep a custom domain. If they do, they make one DNS change: it can't be proxied (orange) in Cloudflare.
- **Their own CSS tweaks need redoing** in V3.
- **Their stats history stays in V2.**
- **Members sign in by magic link** unless their password copy is switched on.
- **Sequences (drip emails) can be activated in V3 again:** the delivery hold was lifted (MIO-5018, admin-map 11-13).
