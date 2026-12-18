# V3 admin guide (app.member.dev)

Built from the production admin source (Searchie-Inc/mio-platform @ 82e19edae, Admin v1.43.0) on 2026-11-08.
Bold text is the exact on-screen label; → separates clicks; `{hubId}` paths are inside a hub (Home → a hub card).
If generated/admin-map.md or generated/releases.md is newer and disagrees with a line here, they win.
"Owner only" marks controls only the team owner can use. Team admins can open the hub, edit pages and customize.
Sequence delivery was held in prod but is live again (admin-map 11-13): Activate, Resume, Add someone and Enroll in sequence work normally [MIO-5018].
Hub Settings became one page with no separate `settings/…` sub-pages after this build (admin-map 11-24) [MIO-6952].
The rail's top-level landing screen was renamed from **Dashboard** to **Home** (`/`) [admin-map 12-18]; it's a different screen from a hub's own Home page below.

## Home (`/`)
- **What's here:** greeting, a **Mio** box with a line showing when Mio is working, **Connect an AI assistant** card, then **Your hubs** with a **List**/**Cards** switch and **New hub**, and a teams card. A team with no hubs sees **Start your first hub** instead [PL 1.82.0, #1592].
- **Create a hub:** Home → **New hub** → **Hub name** (the slug fills in) → **Create hub**. The new hub opens on its Home.
- **Start the first hub from a template:** with no hubs yet, Home → **Start your first hub** → **Blank hub** or a template card (only templates the backend offers) → name it → **Create hub**.
- **Open a hub's admin:** Home → **Your hubs** → click the hub card, or the **Hubs** row at the top of the rail → pick the hub. There is no All hubs page; **See all hubs** goes back to **Home**.
- **Open a hub as members see it:** Home → the eye button on a hub card (**Open as members see it**) opens the live hub in a new tab, signed in as you.
- **See every alert:** rail → **Notifications** (failed payments, reports and domain problems). The Home page's **Needs you** section was removed [MIO-6675, PL 1.42.1]; a teams card returned to **Home** in admin v1.82.0 [#1592].
- **Connect Claude, ChatGPT or Grok:** Home → **Connect an AI assistant** → pick the assistant tab → **Copy URL** (or **Copy command** / **Copy message**) → follow its steps, then sign in and approve the consent screen.
- **Switch team:** rail → **Account** (your avatar) → the team switcher → pick the team. Hubs, Library and Contacts belong to the active team.
- **Search everything:** rail → **Search**, or **⌘K** anywhere in the admin, is meant to open the Spotlight search panel. MIO-6799 shipped (Done, 2026-11-08); check admin-map to confirm it's live.

## Library (`/library`)
- **What's here:** left column with **All files**, **Playlists**, **Folders** (+ **New folder**), **Connections** (+ **Connect a source**) and **Preferences**; the main area has search, **Source**, a **Cards**/**List** switch, **New folder** and **Upload**.
- **Upload files:** Library → **All files** or a folder → **Upload**, or drop videos, audio or documents anywhere on the page.
- **Find a file:** Library → **Search, or just start typing**; it matches titles and what is said in transcripts. **Source** narrows to one source (Zoom, a podcast).
- **Organize:** **New folder**; a file's **•••** → **Rename**, **Move to**, **Download**; a folder's **•••** → **New folder**, **Rename**, **Move to**, **Delete folder** (only an empty folder can be deleted).
- **Replace a file and keep its links:** file **•••** → **Replace file** (owner only). It keeps the file's ID, folder and playlists.
- **Delete a file:** file **•••** → **Delete file** (owner only); the dialog warns where it's used and offers **Delete anyway**.
- **Bulk changes:** tick files → **Edit** → **Move to**, **Add to playlist**, **Change visibility** or **Download**; the bar also has **Add content tag** and a trash button (**Delete N files**, owner only).
- **Chapters, cards, transcripts:** click a file → **Chapters** (**Add chapter**), **Cards** (**Add card**, video only) or **Transcript** (edit and save; **•••** → **Version history**, **Download captions**).
- **See where a file is used:** click a file → **Used in** lists the hubs and Library playlists that hold it.
- **Bring in Zoom, podcast or Drive files:** Library → **Connections** → **+** (**Connect a source**) → pick the app; it opens the same sheet as **Apps**.
- **Share a video outside the hub:** set the file to **Public** (tick it → **Edit** → **Change visibility**) → file **•••** → **Copy link** (a public watch page). There is no embed code, and the page can't be framed.

## Library playlists (`/library/playlists`)
- **What's here:** **Playlists** with **All** and **Deleted** tabs and **New playlist**. Library playlists are team-wide lists of files that hubs can add.
- **Create one:** Library → **Playlists** → **New playlist** (it starts as "Untitled playlist" with the name ready to type) → open it → **Add content**.
- **Rename, settings, delete:** the playlist's **•••** → **Settings**, **Rename** or **Delete**.
- **Choose which hubs can use it:** playlist **•••** → **Settings** → **Visibility** and **Available in** (**Every hub**, **Current hub** or **Only** one hub).
- **Restore a deleted playlist:** Library → **Playlists** → **Deleted** → **Restore**.
- **Put it in a hub:** hub → **Content** → **Playlists** → **New playlist** → **From your Library**.

## Library preferences (`/library/settings`)
- **What's here:** **Preferences** → **Uploads** → **Default language**.
- **Open it:** Library → **Preferences** at the bottom of the left column (on a phone, a row under **All files**).
- **Set the transcript language:** **Preferences** → **Default language**; it's the language transcripts are written in unless a file says otherwise.
- **Who can see it:** the team owner or a hub admin; others see "Ask the team owner or a hub admin for access to library settings."

## Contacts (`/contacts`)
- **What's here:** tabs **Contacts**, **Segments**, **Tags**, **Attributes**, **Import**. Contacts are everyone in any of the team's hubs; team owner or team admin only.
- **Find a contact:** Contacts → start typing (or the search icon); it matches a name, part of an email or a tag name. **Filters** adds Segment, Hub, Tag, Plan, attribute, Source and **Deleted** chips.
- **Add a contact and invite them:** Contacts → **New contact** → **Name**, **Email** → **Send an invitation email** on → pick the **Hub** → **Add contact**. Off adds them quietly.
- **Tag or add to a hub in bulk:** tick contacts → **Add tag**, **Remove tag** or **Add to hub** (pick the hub). New tags: **Tags** → **New tag**.
- **Contact menu:** row **•••** → **View contact**, **Copy email**, **Delete**.
- **Restore a deleted contact:** **Filters** → **Deleted** → row **•••** → **Restore**. Their hub access does not come back.
- **Export to CSV:** Contacts → **Import** → **Export** (everyone or one segment), or tick contacts → **Export**.
- **Build a segment:** **Segments** → **New segment** → rules on profile, hubs and plans, activity (**Completed content**, **Playlist progress**, **Logins**, **Achievement**) or tags.
- **Custom fields:** **Attributes** → **New attribute**.
- **Import contacts from a CSV:** Contacts → **Import** → **Import contacts** → **Upload** a UTF-8 .csv → **Match columns** → import. Past imports and exports are listed on the same tab [PL 787a3cba4].

## Apps (`/apps`)
- **What's here:** **Your apps** (connected accounts with **On**, **Paused**, **Not syncing** or **Needs reconnecting**) and **Bring in content** (Zoom, Podcast, and Google Drive only when offered). Imported files land in the Library.
- **Connect Zoom:** Apps → **Zoom** → **Connect** → approve in Zoom. Another account: open the Zoom sheet → **Connect another Zoom account** → **Connect**.
- **Import Zoom recordings by hand:** Apps → your Zoom account → **Import recordings** → **Last 7 days** or **Last 30 days** → tick recordings → import.
- **Zoom auto-import and target playlists:** Apps → your Zoom account → **Automatic import** and **Edit playlists** (previously only on Account → Integrations, removed as a duplicate page) [MIO-6677, PL 1.42.1].
- **Connect a podcast:** Apps → **Podcast** → **Connect a podcast** → paste the RSS feed or Apple Podcasts link; optionally pick playlists under **Also add new episodes to**.
- **Manage a podcast:** open it under **Your apps** → **Add new episodes automatically**, **Also add them to playlists**, **Check now**, **Feed link** or **Import episodes**.
- **Reconnect or disconnect:** **Your apps** → **Reconnect** on a row that needs it, or open the app → **Disconnect** (files already brought in stay in the Library).
- **Google Drive:** shown only when the backend offers it; its sheet has **Import files** and **Synced folders** (**Keep this folder in sync**).
- **Building your own:** the **Building your own?** line links to API keys in Account → **Developer tools**.

## API keys (`/api-keys`)
- **What's here:** no page of its own in prod. The rail has no API keys item, and `/api-keys` opens **Account** → **Developer tools**.
- **Get there:** rail **Account** (your avatar) → **API keys**, or **Account** → **Developer tools**.
- **Create a key:** **Developer tools** → **Create key** → **Name**, **Expiry**, **What it can do** → **Create key** → copy the **Secret key** now (owner only).
- **Change or revoke a key:** key row → **Edit permissions** or **Revoke** → **Revoke key**; **Show revoked** lists old keys (owner only).

## Notifications (`/notifications`)
- **What's here:** the team's open alerts grouped **Payments**, **Emails** and **Other**. Only the team owner or a team admin can see them.
- **Close an alert:** row → **Mark as fixed** (it was handled) or **Dismiss** (clears it without fixing). Neither can be undone.
- **Track what you've seen:** row → **Mark as read** or **Mark as unread**.
- **Filtered view:** a filtered link shows one category with a strip; **Show everything** clears it. **Load older alerts** checks older pages.
- **Preferences:** not in the admin yet.

## Account (`/account`)
- **What's here:** the rail's **Account** row (your avatar) opens the account menu: team switcher, **Theme**, **Settings**, **API keys**, **What's New?**, **Getting started**, **Help** → **Docs**, **Sign Out**.
- **Open Account:** account menu → **Settings**. It lands on **Profile & security**.
- **Account sections:** **Team**, **Profile & security**, **Payment accounts**, **Developer tools**, **Billing**, **Referrals**, and **Text Mio** when the deployment turns it on (a left column on desktop, pill tabs on a phone).
- **Switch team:** account menu → the team switcher (**Teams**) → pick a team.
- **Light or dark admin:** account menu → **Theme** → **Light**, **Dark** or **System**.
- **Sign out:** account menu → **Sign Out**.

## Account → Team (`/account/team`)
- **What's here:** tabs **People** (teammates, and **Invites** for the owner) and **Team settings**. These are people who run the account, not hub members.
- **Invite a teammate:** **Team** → **Invite** → **Email**, **Role** (**Admin**, **Member** or a custom role) → **Send invite** (owner only). A hub must exist first; invites are emailed from one, and the invite page names the custom role it grants [PL 1.71.0, #1354, #1409].
- **Resend or revoke an invite:** **People** → **Invites** → row **•••** → **Resend invite** or **Revoke invite** (owner only).
- **Change a teammate's role:** **People** → the role picker on their row (owner only).
- **Remove a teammate:** row **•••** → **Remove from team**; they lose access to the team's hubs right away (owner only).
- **Rename the team:** **Team settings** → **Team name** → **Save** (owner only). The team **Slug** can't be changed.

## Account → Profile & security (`/account/profile`)
- **What's here:** **Profile** (**First name**, **Last name**, **Email**), **Security** (**Password** → **Change**), **Google sign-in**, and **Connected AI apps**.
- **Change your name:** **Profile** → **First name** / **Last name** → **Save**.
- **Change your password:** **Security** → **Password** → **Change** → **Current password**, **New password**, **New password again** → **Change password**. **Also disconnect connected apps** signs your AI apps out too.
- **Link Google sign-in:** **Google sign-in** → confirm your current password → choose the Google account. Accounts are never linked by email alone.
- **Disconnect an AI app:** **Connected AI apps** → the app's row → **Disconnect**. These are the AI apps (Claude, ChatGPT, MCP clients) you approved for your own account.

## Account → Payment accounts (`/account/payments`)
- **What's here:** the team's Stripe status: **Connect Stripe**, **Payments aren't enabled** (with **Continue in Stripe**) or **Ready to accept payments**, now naming which Stripe account is connected. One Stripe account pays for every hub on the team. Owner only [PL 1.42.0].
- **Connect Stripe:** **Payment accounts** → **Connect Stripe** → finish on Stripe and return. With no hub yet it shows **Create a hub first**.
- **Finish an unfinished setup:** **Payment accounts** → **Continue in Stripe**.
- **Disconnect Stripe:** there is no disconnect button in the admin.
- **Hub revenue:** not here; see each hub's **Payments**.

- **Podcast controls:** podcast card → **Automatic import**, **Check now** (or **Resume**), **Edit playlists**, **Browse episodes**, **Update URL**, **Disconnect podcast**; **Connect a podcast** adds a feed.
- **Disconnect Zoom:** Zoom card → **Disconnect** → confirm **Disconnect**. Recordings already in the Library stay.

## Account → Developer tools (`/account/developer`)
- **What's here:** **API keys** (**Create key**, **Show revoked**), **Webhooks**, then **Advanced**: **External login**, **Verified domains**, **OAuth clients**. Owner only.
- **Create an API key:** **Developer tools** → **Create key** → **Name**, **Expiry**, **What it can do** → **Create key** → copy the **Secret key** (shown once).
- **Change or revoke a key:** key row → **Edit permissions** or **Revoke** → **Revoke key**.
- **Add a webhook:** **Webhooks** → **Add endpoint** → **Name**, **Endpoint URL** (https), **Hub** → **Add endpoint** → copy the **Signing secret** (shown once). Each endpoint gets one hub's events.
- **Remove a webhook:** endpoint row **•••** → **Delete**. The admin has no event picker and no test send.
- **Company login (SSO):** **Advanced** → **External login** → **Add login provider** → **Name**, **Type**, **Client ID**, **Client secret**, **Issuer URL** → **Add provider**.
- **Verified domains:** **Advanced** → **Verified domains** → **Add domain** (**Domain**, **Hub**) → **Verify now**. These are email domains for company login, not hub custom domains.
- **OAuth clients:** **Advanced** → **OAuth clients** → **New OAuth client** → **Name**, **Redirect URL** → **Create client** → copy the **Client ID** and **Client secret**.

## Account → Billing (`/account/billing`)
- **What's here:** a real Billing page since admin v1.67.0, with a checkout card; it replaced the old "Billing isn't in the API yet" placeholder. Exactly what plan, seat and invoice detail it shows isn't documented yet [PL 1.67.0, #1269].
- **The creator's Membership.io plan:** previously not shown in the admin at all; check the new Billing page's checkout card (#1269) before saying it's invisible.
- **Hub revenue:** not here; see each hub's **Payments**.

## Preview (`/hubs/{hubId}/preview`)
- **What's here:** the live hub in a frame, signed in as you, with a page picker, **Switch to mobile** / **Switch to desktop**, and **Customize** (shown only on Preview).
- **Preview a page:** hub → **Preview** → pick the page in the page picker; clicking links inside the frame moves the picker too.
- **Check the phone layout:** **Preview** → **Switch to mobile**.
- **Edit what you're looking at:** **Preview** → **Customize** opens that page in the hub editor, signed in (team owner or team admin with a confirmed email).
- **Preview won't load:** use **Open hub** (opens the hub signed in) or **Try again** if the sign-in was refused.
- **Change or leave the hub:** the hub tile at the top of the rail → pick another hub or **See all hubs**; **Exit to platform** at the bottom of the rail.

## Home (`/hubs/{hubId}`)
- **What's here:** **Overview** cover (hub name, address with **Copy URL**, favicon), stats, **Needs you** (now also surfaces unseen member reports) and **Get started**, and **Activity** (**All**, **Joined**, **Posted**, **Paid**) [MIO-5843, PL 1.42.0].
- **Copy the hub link:** Home → **Copy URL** on the cover.
- **Change the favicon:** Home → the pen on the cover picture (**Change favicon**).
- **Clear an alert:** Home → **Needs you** → **Mark as fixed** or **Dismiss**.
- **Setup steps:** Home → **Get started** → **Create your first page** (opens Pages) or **Connect Stripe** / **Finish connecting Stripe** (opens Payments).
- **Recent activity:** Home → **Activity** → **Joined**, **Posted** or **Paid** to filter.
- **See one member's recent posts:** **Home** → **Activity** → **Posted** → start typing the member's name to filter. There is no full per-member post history in the admin.

## Content (`/hubs/{hubId}/content`)
- **What's here:** tabs **Playlists** and **Content** (the hub's pieces), with search, **Filters** (**Status**, **Type**, **Placement**) and **New playlist** or **Add content**. A playlist or piece opens in a sheet.
- **Add a playlist:** Content → **Playlists** → **New playlist** → **Create a playlist**, or **From your Library** for a Library playlist.
- **Add content to the hub:** Content → **Content** → **Add content** → **Upload a file**, **Add from the Library** or **Start from scratch**.
- **Add files to a playlist:** open the playlist → **Content** tab → **Add content** → **Upload a file** or **Add from the Library**.
- **Publish, unpublish, schedule:** row **•••** → **Publish**, **Unpublish** or **Schedule…** (once scheduled: **Change schedule**, **Publish now**). MIO-5626 (Merged 2026-11-27) shipped to main; check the admin to see if unpublish now shows an Undo.
- **Who can see a piece:** the **Visible to** column → **Everyone**, **Members** or **Hidden from the hub**.
- **Lock a playlist:** playlist **•••** → **Who can access** → add conditions: saved segments, a product they bought, named people, an unlock date or days after buying.
- **Downloads for members:** open the playlist or piece → **Attachments** → **Add attachment**.
- **Playlist settings:** open the playlist → **Settings** → **Podcast feed**, **Access** (**Who can see it**), **Sharing** (**Web address**). **Edit thumbnail** is on its header.
- **Remove or check live:** row **•••** → **Remove from hub** (playlists also have **Copy link**); the arrow on a published row is **Open in Preview**.
- **Move a lesson to another playlist:** **Content** → **Content** → the lesson's **•••** → **Add to playlist** → pick it; then open the old playlist → the lesson's **•••** → **Remove from playlist**.
- **Limit a playlist to paying or certain members (gating, drip):** playlist **•••** → **Who can access** → **Specific people** → **Add rule** → **Product** or **Segment**, **On a date** or **Days after buying** (drip), or a Segment matching **Content completed in a hub** (unlock after finishing). **Schedule…** publishes on a date for everyone [PL 787a3cba4].

## Pages (`/hubs/{hubId}/pages`)
- **What's here:** tabs **All** and **Drafts**, **Filters** (**Visible to**, **Type**), **Recently deleted** and **New page**. Each row has **Edit page** and a **•••** menu.
- **Create a page:** Pages → **New page** → name it (the address is filled in from the name).
- **Edit a page's content:** Pages → the row's **Edit page** opens the hub editor signed in; also **Preview** → **Customize**, or `?edit=1` on the hub page. Needs the team owner or a team admin with a confirmed email.
- **Publish:** row **•••** → **Publish**. **Drafts** lists pages with **Unpublished changes**; **Discard draft** throws the changes away.
- **Preview before publishing:** row **•••** → **Open in Preview** opens the latest draft, even on an already-published page with unpublished edits, or one that's never been published [PL 1.40.0, PL 1.83.0, #1616].
- **Who can see a page:** row **•••** → **Settings** → **Visible to** → **Everyone**, **Members**, **Segment** (pick one or more saved segments) or **Nobody yet**. A Segment page can't be the homepage.
- **Turn off sign-up from Pages:** Pages → the **Sign Up** row → **Hidden** turns sign-up off too, the same as Settings → Sign-up → **Registration** off [PL 1.71.0, #1304].
- **Homepage:** row **•••** → **Set as Homepage** (publish the page first).
- **Address and search:** row **•••** → **Settings** → **Address**, **Search title**, **Search description**; **Parent page** sets where Back goes.
- **Copy, rename, delete:** row **•••** → **Duplicate**, **Rename**, **Delete page**. Deleted pages wait 30 days in **Recently deleted** → **Restore**.
- **Header, Footer, Phone menu toggles:** removed from Pages in v1.39.1; the footer menu, phone tab bar and footer visitor switch are now edited in the hub editor instead [HUB v0.152.0, MIO-6273].

## Members (`/hubs/{hubId}/members`)
- **What's here:** tabs **All members**, **Achievements**, **Attributes**, **Moderation**. **All members** has **Filters** (**Role**, **Plan**, **Status**, **Removed**) and **Add people**; a row opens the member's page.
- **Add people:** Members → **Add people** → find contacts by name or email → tick them → **Add people**. An empty hub also offers **Copy the join link**.
- **Remove or add back:** row **•••** → **Remove from hub**; **Filters** → **Removed** → row **•••** → **Add back to hub**.
- **Change a role:** row **•••** → **Role** → **Admin**, **Moderator** or **Member**. Only the team owner sets or removes **Admin**; team admins set Moderator or Member.
- **Resend welcome email or sign-in link:** row **•••** → **Resend welcome email** or **Send sign-in link** (active members).
- **Give free access:** open the member → **Access** → **Free access** → **Give** → **Full access** or **Basic access**, for **1 month**, **3 months**, **1 year** or **For good**.
- **Cancel their subscription:** open the member → **Access** → **Cancel at period end**. It can't be taken back.
- **Transfer hub ownership:** open the member → **•••** → **Transfer ownership**.
- **Badges:** **Achievements** → **New achievement** (given by hand or earned by a rule). If off, turn it on there or in **Settings** → **Basics** → **Achievements**.
- **Reports and bans:** **Moderation** → **Reports**, **Removed content**, **Muted and banned**, **Audit log**. Acting on a report, warning and banning happen in the hub.

## Community (`/hubs/{hubId}/community`)
- **What's here:** the **Spaces** tab with search, **Filters** and **New space**; each space has a **•••** menu.
- **Create a space:** Community → **New space** → **Name**, **Description**, **Who can open it**, **Who posts** → **Create space**.
- **Restrict a space:** space **•••** → **Edit space** → **Who can open it** → **One segment** → pick it. **Moderators can open it** lets moderators in too.
- **Who starts discussions:** **Edit space** → **Who posts** → **Any member**, **Admins only** or **One segment**.
- **Default and pinned:** **Edit space** → **Default space** (new members join it) and **Pin to top**.
- **Hide, reorder, delete:** space **•••** → **Hide from members** / **Show to members**, **Move up** / **Move down**, **Rename**, **Delete**.
- **Turn Discussions or DMs off:** **Settings** → **Basics** → **Hub sections**.
- **Reports and bans:** see **Members** → **Moderation**.
- **Turn the community on for members:** **Settings** → **Basics** → **Hub sections** → **Discussions** (on by default), then **Community** → **New space**.
- **Get told about new posts in a space:** the admin has no alert. From **Home** → eye button **Open as members see it** → account menu → **Settings** → **Notifications** → **Space Notifications** → the space → **All posts**. Admin side: hub **Home** → **Activity** → **Posted**.

## Events (`/hubs/{hubId}/events`)
- **What's here:** tabs **Upcoming**, **Past**, **Cancelled**, a **Timeline**/**Calendar** switch, **Filters** and **New event**.
- **Create an event:** Events → **New event** → name, **Date**, **Time**, **Time zone**, **Location** (**Online** link or **In person** place) → **Create event**.
- **Event cover:** event → **Cover image** → **Upload** or pick one from the **Library** [PL 1.75.0, #1513].
- **Who can see it:** event → **Who can attend?** → **Who can see it** → **Everyone in the hub** or **One segment**.
- **Announce it:** event → **Announce to members** → **Announce as a broadcast**.
- **Seats and guests:** event → **Seat limit**, **Show who is going**, **Tag people who RSVP**; the **Going** list shows answers.
- **Hosts:** event → **Host** / **Hosts** row → **Add host** (pick members → **Add hosts**), or **Change** on a host → **Replace host**.
- **Share:** event row **•••** → **Copy link**, **Copy join link**, **Add to Google Calendar**.
- **Cancel:** event row **•••** → **Cancel event** → confirm. A cancelled event can't be brought back.

## Email (`/hubs/{hubId}/email`)
- **What's here:** tabs **Sequences**, **Templates**, **Deliverability**, **Blocked addresses**, **Sending**. **Forms** and **Broadcasts** are not in prod.
- **Create a sequence:** Email → **Sequences** → **New sequence** → **Name** → **How people enter** (**None** or **From a segment**) → **New email** for each step.
- **Write a step:** in a sequence → **New email** → **When it sends** (**Right away**, after some days, or **On a date**) → **Message** (**Use a template** or **Write one here**) → **Add step**. **Save as a template** keeps a copy.
- **Turn a sequence on:** **Turn on** and **Add someone** work normally now that sequence delivery is live again [MIO-5018]. **Pause** still works.
- **Sequence menu:** row **•••** → **Open**, **Pause** / **Turn on**, **Rename**, **Duplicate** (owner only), **Delete drip campaign**.
- **Templates:** Email → **Templates** → **New template** → **Name**, **Subject**, **Message** → save.
- **Sender name and reply-to:** Email → **Sending** → **Sender** → **From name**, **Reply-to email**. The **From name** field now notes that member emails come from it [MIO-6385, PL 1.43.0]. The from address is Membership.io's and can't be changed.
- **Own SMTP server:** Email → **Sending** → **Your mail server** → server details and sender → **Test and turn on** (owner only). Sequences pause while it's on.
- **Delivery stats and blocks:** **Deliverability** shows the last 24 hours; **Blocked addresses** → **Block address** or **Remove block** (owner only).

## Automations (`/hubs/{hubId}/automations`)
- **What's here:** the list with a **Status** filter and **New automation**; an automation opens on **Builder**, plus **People** (member automations) or **Runs** (file automations), **Test with a contact** and **Pause** / **Turn on**.
- **Create one:** Automations → **New automation** (empty list: **Welcome new members**, **Tag buyers** or **Start from scratch**) → **Choose what starts it** → **Add a step**.
- **Triggers:** joining, payments, lessons and achievements, community and events, logins and searches, a form is submitted, or files (**A file lands in a folder**, **A file is tagged**).
- **Steps:** **Send email** (right away or **on a date**), **Wait** (a duration or **until a date**), **If / else**, **Add tag**, **Remove tag**, **Send to webhook**, **Notify the team**, **Stop**; file automations add **Add to playlist**, **Remove from playlist**, **Publish to hub**, **Set privacy** [PL 1.78.0, #1553].
- **Sequence step:** **Start sequence** can be added now that sequence delivery is live again [MIO-5018].
- **Test it:** open it → **Test with a contact** → pick a contact → **Run test** (a dry run; nothing is sent).
- **Turn it on:** open it → **Turn on** publishes the saved draft and starts it. **Pause** stops new people starting; people already in it finish.
- **Row menu:** **Open**, **Test with a contact**, **Pause** / **Turn on**, **Rename**, **Duplicate** (owner only), **Delete automation** (pause it first).

## Payments (`/hubs/{hubId}/payments`)
- **What's here:** tabs **Orders**, **Subscriptions**, **Products**, **Coupons**. A banner shows **Connect Stripe** or **Continue in Stripe** until Stripe is ready.
- **Connect Stripe:** Payments → **Connect Stripe**, or Account → **Payment accounts** (owner only). One Stripe account serves every hub on the team.
- **Add a product and price:** **Products** → **New product** → **Name**, **Description**, **Kind**, **Prices** (amount, currency, how often), **What it unlocks** (**Hub access**), **Active** → **Create product**.
- **Change a product:** product **•••** → **Rename**, **Edit prices and access**, **Deactivate** / **Activate**, **Duplicate**, **Delete**. An inactive product can't be bought; buyers keep it.
- **Refund:** **Orders** → the order's **•••** → **Refund** → pick the **Payment**, full or **Part of it**, **Reason** → **Refund** / **Refund part**. A full refund ends their access.
- **Cancel a subscription:** **Subscriptions** → row **•••** → **Cancel at period end** → **End at period end**. They keep access until then.
- **Details:** order or subscription row **•••** → **View details**.
- **Create a coupon:** **Coupons** → **New coupon** → **Code**, **Discount** (**% off** or **Amount off**), **Apply in products**, **Limit uses**, **First purchase only**, **Ends on a date**, **Active** → **Create coupon**. There is no duration field (for "first months free" use a free trial on the price).
- **Stop a coupon:** coupon row → **Turn off** (reversible).
- **Take one price off the join page, keep its subscribers:** **Products** → open the product (or **•••** → **Edit prices and access**) → the price's **•••** (**Price options**) → **Hide from this hub** (status **Link only**, still sells by its direct link) or **Deactivate** (no new sales). Existing subscribers keep it.
- **Secret or private price:** the same **Price options** → **Hide from this hub**; share the price's direct link. A discount can also be a coupon.
- **First months free:** **Products** → open the product → **Add price** or **Edit price** → a recurring price → **Free trial** on → **Trial days** (e.g. 180). Coupons can't do this; they have no duration.
- **Member cancels their own plan (hub side):** in the hub, account menu → **Settings** → **Plan & Billing** → **Cancel subscription** → **Cancel plan**; access lasts to the period end. **Manage billing** opens Stripe for the card. Admins can also cancel in **Members** → the member → **Access** or **Subscriptions** → **Cancel at period end**.

## Analytics (`/hubs/{hubId}/analytics`)
- **What's here:** **Active members**, **Engagement**, **Email delivered · 24h**, **New members per week**, then **Top content**, **Top spaces**, **Top posts**, **Top commenters**, **Top posters**, **Top achievements**. Team owner or team admin only.
- **Change the period:** Analytics → the range menu → **Last 7 days**, **Last 30 days**, **Last 90 days** or **Last 12 months**.
- **See a whole top list:** the list's card → **See all**.
- **What the numbers count:** **Top content** counts completions; **Engagement** is active members seen in the last 30 days. There are no plays or watch time.

## Settings (`/hubs/{hubId}/settings`)
- **What's here:** **Hub settings** lists **General** (**Basics**, **Sign-up**, **Domain**, **Email**), **Legal** (**Policies**, **Tracking & footer**) and **Danger zone** (**Delete hub**), all as sections on this one page since MIO-6952. The rail's **Settings** item expands to the same list.
- **Open a section:** hub → **Settings** → pick the section; it jumps to that section on the same page, not a separate screen. Each card has its own **Save**.
- **Old links:** `/settings/general` opens **Basics**. Transcript options (**Speaker labels**, **Filter profanity**, **Hide personal details**) live at `/settings/transcripts`, with no menu entry.

## Settings → Basics (`/hubs/{hubId}/settings`)
- **What's here:** **Hub name**, **Slug**, **Description**, **Visibility**, **Language**, **Appearance**, then **Hub sections** and **Features** (**Achievements**).
- **Rename the hub:** **Settings** → **Basics** → **Hub name** → **Save**.
- **Change the hub address:** **Basics** → **Slug** (lowercase letters, numbers, hyphens) → **Save**. The default address is `hub.member.dev/<slug>`.
- **Private or public:** **Basics** → **Visibility** → **Private** (only invited members) or **Public** → **Save**.
- **Hub language:** **Basics** → **Language** → **English** or **German** (buttons, menus, automatic emails; your own content stays as written).
- **Light or dark:** **Basics** → **Appearance** → **Auto**, **Light** or **Dark**.
- **Turn hub areas on or off:** **Basics** → **Hub sections** → **Events**, **Discussions**, **Members-only discussions**, **Direct messages**, **Member directory**.
- **Achievements on or off:** **Basics** → **Features** → **Achievements**.

## Settings → Sign-up (`/hubs/{hubId}/settings`)
- **What's here:** **Registration** (free self sign-up) and **Social sign-in** (shown only when the hub has sign-in providers).
- **Free sign-up on or off:** **Settings** → **Sign-up** → **Registration**. Off makes joining invite-only, or purchase-only when the hub sells access.
- **Remove the Sign Up link from the login page:** **Settings** → **Sign-up** → **Registration** off, or Pages → the **Sign Up** row → **Hidden**; either drops the Sign Up page and its link [PL 1.71.0, #1304].
- **Private hubs:** sign-up applies only once the hub is public; switch that in **Basics** → **Visibility**.
- **Social sign-in:** **Sign-up** → **Social sign-in** → turn each provider on or off.

## Settings → Domain (`/hubs/{hubId}/settings`)
- **What's here:** **Custom domain** with its status (**Not verified**, **Connected**, **Failed**, **Disabled**), **Verify**, **Remove** and **Add custom domain**. Owner only (team or hub owner).
- **Add a custom domain:** **Settings** → **Domain** → **Add custom domain** → type the host, like members.example.com → **Connect**.
- **Get the DNS records:** **Domain** → **Verify** opens "Verify <domain>" listing each record's type, host and value with copy buttons.
- **Verify it:** add the records where the domain was bought → **Verify** (it shows **Checking records**). See v3-facts §3 for record order and the grey-cloud rule.
- **Remove a domain:** **Domain** → **Remove** → **Remove domain**.
- **Default address:** `hub.member.dev/<slug>`; change the slug in **Basics**.

## Settings → Email (`/hubs/{hubId}/settings`)
- **What's here:** **Your mail server**, **Deliverability** and **Blocked addresses**, plus a link to **Email → Sending** for the sender name and reply-to instead of repeating that form [MIO-6307, PL 1.42.0].
- **Sender name and reply-to:** **Settings** → **Email** links to **Email → Sending** → **From name**, **Reply-to email** → **Save** [MIO-6307].
- **Use your own SMTP:** **Email** → **Your mail server** → **Server address**, **Port**, **Encryption**, **Username**, **Password**, sender → **Test and turn on** (owner only). Sequences pause while it's on.
- **Test or switch off SMTP:** **Your mail server** → **Send test** (to your own address), or **Turn off** → **Turn off**.
- **Block an address:** **Blocked addresses** → **Block address** → **Email address** (owner only). Unsubscribes and spam reports are listed here too.

## Settings → Policies (`/hubs/{hubId}/settings`)
- **What's here:** the **Enforce policies** switch, then the **Terms of Service** and **Privacy Policy** documents (Markdown; raw HTML isn't allowed).
- **Make members accept the policies:** **Settings** → **Policies** → **Enforce policies** on. Members see both documents and accept them to join.
- **Edit the Terms or Privacy Policy:** **Policies** → the document → edit → **Save**. Saving publishes it.
- **Ask everyone to accept again:** while editing the Terms → **Ask members to accept the Terms again** → **Save** (this edit only).

## Settings → Tracking & footer (`/hubs/{hubId}/settings`)
- **What's here:** **Google Tag Manager**, **Magic-link redirect origins**, **Mio watermark** and **Custom CSS**.
- **Add Google Tag Manager:** **Settings** → **Tracking & footer** → **Google Tag Manager** → paste the Container ID (GTM-XXXXXXX) → **Save**. There are no separate GA4 or Pixel fields.
- **Custom CSS:** **Tracking & footer** → **Custom CSS** → paste → **Save**. It loads on every hub page after the theme.
- **"Made with Mio" badge:** **Tracking & footer** → **Mio watermark** on or off.
- **Send members back to your site after a magic link:** **Magic-link redirect origins** → **Add an origin** (like https://yourwebsite.com).

## Settings → Delete hub (`/hubs/{hubId}/settings`)
- **What's here:** **Danger zone** → **Delete hub**: members lose access; files stay in the Library.
- **Delete a hub:** **Settings** → **Delete hub** → **Delete hub** → type the hub's name → **Delete hub** (owner only). It can't be undone in the admin.
- **What goes:** the hub and its pages; Library files stay.

## Not in prod yet
- **Email → Forms:** off (`emailForms`). Contact-form submissions from hub pages aren't listed in the admin.
- **Email → Broadcasts:** off (`emailBroadcasts`), and broadcast sending is held in prod.
- **Contact form history on a contact:** off (`contactFormRecord`).
- **Payments → Checkouts:** tab hidden; the backend doesn't serve checkouts yet.
- **Notifications → Preferences:** hidden; no API.
- **Ask:** a rail item with no page of its own yet; off in prod.
- **Account → Text Mio:** only shown when the deployment sets `VITE_TEXT_AGENT_URL`; not verified for any prod team.
- **Content pieces mode (featured files):** only on hubs where the backend sets `content_pieces_enabled`; not verified for any prod hub.
- **No admin control at all:** webhook event picking and test sends, disconnecting Stripe, warning or banning members.
