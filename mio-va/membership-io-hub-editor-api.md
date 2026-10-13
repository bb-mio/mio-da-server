# Membership.io Hub Editor — API Reference

How to read, build, and populate hub pages/sections programmatically — everything confirmed via live testing in the **Test Environment** hub (`hash KrplbarR18`, `id 53911`, subdomain `https://hub-4yw4l182x7.membership.io`). Companion to `membership-io-internal-api.md` (general internal API) and the `/mio-va` agent ("Mio VA").

*Last verified: 2026-06-11. Account: Brandon's own (owner id 66202, team 66252 / `V53nWL8`).*

---

## 1. Authentication

| Purpose | How |
|---|---|
| **Platform/editor writes** (pages, sections, playlists, files, segments) | Owner **bearer token** on `https://app.membership.io/api/v2/*` and `/api/internal/v2/*` |
| **Read sections / view as member** | **Hub session** — bearer can't GET sections |
| Member session (true front-end) | `GET {hub-subdomain}/login` (cookies) → `POST {hub-subdomain}/api/hub/{hub}/auth` `{"email","password"}` |
| Member session (no password) | Impersonation: `PUT /api/internal/v2/teams/{teamHash}/switch` → `POST /api/audience/{audienceHash}/impersonate/{hubHash}` → returns a magic-link URL (carries the `hub-{id}.membership.io` host) → follow with a cookie jar |

**Prefix rule:** try `/api/v2/{resource}` first; on 404 fall back to `/api/internal/v2/{resource}`. The prefix varies per resource and even per verb.

---

## 2. Pages

Routes in `routes/app_internal_api.v2.php` (mounted at `/api/internal/v2/hubs`), except create which is on `/api/v2`.

| Method | Endpoint | Notes |
|---|---|---|
| GET | `/api/internal/v2/hubs/{hub}/pages` | list (`id, hash, type, is_homepage, page_layout, title`) |
| GET | `/api/internal/v2/hubs/{hub}/pages/{page}` | detail |
| POST | `/api/v2/hubs/{hub}/pages` | create — body `{"title", "privacy"?}`. **Returns HTTP 500 but the page IS created** (post-persist serialization bug) — verify by GET. |
| PUT | `/api/internal/v2/hubs/{hub}/pages/{page}` | **sections-aware update** (see §3). Binds by **hash**. PATCH → 405. |
| DELETE | `/api/internal/v2/hubs/{hub}/pages/{page}` | by hash |
| PUT | `/api/internal/v2/hubs/{hub}/pages/{page}/homepage` | set as homepage |
| PUT | `/api/internal/v2/hubs/{hub}/pages/{page}/parent` | set parent (nesting) |
| POST | `/api/internal/v2/hubs/{hub}/pages/dashboard` | change page type |
| GET/POST | `…/pages/{page}/revisions` | list / rollback |
| POST | `…/pages/{page}/duplicate`, `…/duplicate-to-hub` | duplicate |

- **Privacy options:** `members`, `private`, `public`.
- **Page types:** `dashboard` (homepage), `onboarding`, `login`, `register`, `discussions`, `content` (system), plus custom `page`.

---

## 3. Sections (the section builder)

Sections are edited **declaratively through the page update** — there is no per-section write endpoint (`HubSectionController` is read-only).

`PUT /api/internal/v2/hubs/{hub}/pages/{page}` with a `sections` array:
- **missing/null** `sections` → preserve existing
- **`[]`** → delete all sections
- otherwise → declarative set: items **with** `id` are updated, **without** `id` are created, omitted are deleted

### Critical rules
1. **`page_id` on EVERY node** (top-level and nested blocks) — without it the node is created but orphaned (invisible).
2. **`label` on EVERY node** — the editor's element name comes from `label`; unlabeled nodes show as "null".
3. **The PUT response always reports `sections: []`** even on success — a false negative. Verify by reading sections through a hub session.
4. **The PUT is ALL-OR-NOTHING** — the array you send becomes the entire page. A malformed/partial PUT (or crashed loop) wipes every section. Snapshot first; re-send the full preserved set with each node's `id` + `label`.

### Section fields (`Arr::only` in `SectionService::update`)
`type, page_id, parent_id, model_type, model_id, hidden, title, label, settings, segment_id, position` + synced relations `segment_ids`, `playlist_ids`, and nested `blocks`.
- `title` = rich-text ProseMirror doc as a JSON string (supports personalisation tokens, e.g. `{{ first_name }}`)
- `label` = plain-text element name
- `settings` = styling/config JSON (see §5)

### Reading sections (bearer — no session needed)
`GET /api/internal/v2/hubs/{hub}/pages/{page}?include[]=sections&include[]=sections.model&include[]=playlistStats`
- **Response is the page object at the TOP LEVEL — NOT wrapped in `data`.** Parse `.sections` directly.
- `sections[]` = full section tree (nested `blocks`); `sections[].model` = each section's bound model (e.g. a `scroll`'s playlist, with its `files`); `page_layout[]` = flat list of every node `type` in order.
- Works with the **bearer token** — impersonation is NOT required just to read sections. (The bare PUT/GET *without* `include[]` returns no sections; always add the include params to read/verify.)
- A member-session GET `{hub-subdomain}/api/hub/{hub}/pages/{page}/sections` also works, but is only needed when you must see it **as a member** (e.g. segment gating — the owner/bearer bypasses gating).

---

## 4. Section types (the "New Section" palette)

**Only these 7 are placeable** (editor palette / `SelectType.vue`):

| Palette | stored `type` | content |
|---|---|---|
| **Columns** (Custom Layout) | `row` | equal `column` blocks (size 50/50) |
| **Sidebars** (Custom Layout) | `row` | asymmetric `column` blocks (e.g. size 66/33) |
| **Scroll** | `scroll` | content modes — §6 |
| **Grid** | `grid` | content modes — §6 |
| **Feature** | `feature` | `settings.thumbnail.url` (image) + `title` |
| **Search** | `search` | settings: `title, subtitle, searchPlaceholder, showTitle, showSubtitle, searchLocation` |
| **Carousel** | `carousel` | child blocks of type `carousel-slide` (each `settings.thumbnail.url` + `title`) |

**Block element types** (inside a `column`): `column` (`settings.size`, `settings.styles.align`), `image` (`settings.thumbnail.url`), `headline` (rich-text `title`), `text` (rich-text `title`).

**Nesting:** `row → column → [image / headline / text]`.

### Legacy / NOT placeable (never create)
Per https://help.membership.io/changes-made-to-legacy-hub-sections: **`playlist`, `compact`, `cta`, `cta-grid`** are deprecated (builder shows a "legacy hub section" banner). Replacements: Playlist→Scroll/Grid, CTA→Feature, Compact/CTA-Grid→Feature/Columns. Also `content-grid` is a system-page section, not placeable.

---

## 5. Section styling (`settings`)

| Key | Example |
|---|---|
| `background` | `{"type":"custom-color","color":"#101828"}` (also `primary-color`) |
| `textTheme` | `"dark"` / `"light"` |
| `columns` | `{"count":2}` (on a `row`) |
| `column` size | `settings.size` = 50 (equal) or 66/33 (sidebar) |
| `thumbnail` | `{"url":"https://…"}` for images; `{"designId":null,"is_thumbnail_transparent":false}` otherwise |

---

## 6. Grid & Scroll content modes

`settings.type` is one of **`playlist`**, **`custom`**, or **`recently-watched`**:
- **Playlist:** `settings.type:"playlist"` + bind via **`model_type:"App\\Playlist"`, `model_id:<playlistId>`**. (NOT `playlist_ids` — that does not persist a bind.)
- **Custom:** `settings.type:"custom"` + child **card** blocks. Confirmed `grid-url` (URL card): `settings.link.url` = rich-text doc wrapping the URL, plus `settings.background.color` + `textTheme`. Other cards are `grid-*` (e.g. `grid-page`, `grid-file`).
- **Recently Watched:** `settings.type:"recently-watched"` — auto-populated.

---

## 7. Playlists & content

| Method | Endpoint | Notes |
|---|---|---|
| POST | `/api/internal/v2/hubs/{hub}/playlists` | **hub** playlist (`hub_id` auto-set); body `{"title"}` |
| POST | `/api/v2/playlists` | **library** playlist (hub_id null) |
| GET/POST/PUT/DELETE | `/api/v2/playlists/{playlist}/files` | list / attach / update / detach; body `{"files":[fileId,...]}`; binds by **hash** |
| POST | `/api/internal/v2/playlists/{playlist}/documents` | **Text Content** item (see below) |
| POST | `…/playlists/{playlist}/thumbnail`, `…/folders`, `…/attachments` | thumbnail / folders / attachments |

**Playlists hold recordings (video/audio/docs), NOT loose images** — a standalone image attached to a hub playlist won't render.

**Text Content** (`PlaylistDocument`, `content_type:"text"`) — the way to add an image/rich item to a playlist:
`POST /api/internal/v2/playlists/{playlist}/documents`
- `title` (required)
- `description` (RTF — a ProseMirror doc; supports heading / bold / bulletList)
- `featured_file_hash` (optional — an image/video/PDF file hash for featured media)
- `folder_id` (optional — defaults to a text-document folder)

---

## 8. Files / media

| Method | Endpoint | Notes |
|---|---|---|
| GET | `/api/v2/files?filter[folder_id]={id}` | files in a Library folder (folder **name** is in `folder.title`, via `GET /api/folders`) |
| POST | `/api/v2/files` | **URL import** — body `{"folder_id", "source_url", "title"?}`; fetches + processes like a UI upload |
| DELETE | `/api/v2/files/{hash}` | delete a file |
| GET | `/api/folders` | list Library folders |

Direct binary (presigned-S3) upload: not yet probed.

---

## 9. Segments & access gating

- **Section gating uses the many-to-many `segment_ids`** (array) on a section — NOT the scalar `segment_id` (which does not gate the member API).
- Gating is enforced **server-side** in the member sections endpoint: a member only receives sections whose `segment_ids` they qualify for.
- **The hub OWNER bypasses all segmentation** — test gating as a real member (front-end login or impersonation; role `member`).
- Segment CRUD: `POST /api/internal/v2/segments` `{title, logic, type:"audience", hidden:false, groups:[{logic, conditions:[…]}]}`; edit/delete by **hash**; membership computes async. **Note:** the browser uses `POST /api/segments/` but that endpoint is **session-only** — via the bearer token it returns a non-saving preview; use `/api/internal/v2/segments` to persist. Read conditions back with `?include[]=groups&include[]=groups.conditions`.
- **Condition types** (the `groups[].conditions[]` shape): `tags` (`tag_id`+`value`); date (`date_registered`, `date_last_seen`); `plans`; attribute (numeric `condition` id, `type:"attribute_*"`); `hub_audience_registration` (`condition`=hubId, days); **content completion (FILE)** = **`{type:"hub_file_activity", condition:<hubId>, operator:"completed", value:<fileId>}`** (member has completed a specific video/file in that hub); and **content completion (PLAYLIST)** = **`{type:"hub_playlist_activity", condition:<hubId>, operator:"not_started"|"completed", value:<playlistId>}`** (discovered live 2026-09-04, not previously documented).
- 🔴 **CONFIRMED BUG (2026-09-04, repro on KrplbarR18, HubSpot 48223198269):** `hub_playlist_activity`/`operator:"completed"` is **fail-open** — it matches the ENTIRE audience regardless of actual completion. Proven: a segment gating on a brand-new playlist (created seconds earlier, zero possible watch history) matched `audiences_count: 15058` = 100% of the team's audience. Isolated via a same-shape `hub_file_activity` control (0 matches, correct) — the bug is specific to the playlist-activity condition type, not the AND-combination or the completion mechanism generally. Any hub gating a section by "Has Completed [a Playlist]" is currently exposing that content to every member. No existing Jira ticket found — needs filing as high-severity/high-priority (broken access control). Do NOT recommend "gate by playlist completion" as a working pattern until this is fixed; the only currently-safe completion gate is `hub_file_activity` (single File).
- **Sequential completion drip (per Bonnie's ticket):** put each video in its own section (single-file playlist → `scroll`), and gate each one with `segment_ids:[<segment that = completed the previous video>]`. Gating is at the individual-content level, not just the playlist. Verified end-to-end in "Sequential Drip Demo" (page `veNL5`): Video 2 gated by *Completed Video 1* (hub_file_activity), Video 3 by *Completed Video 2*; a member sees only Video 1 until they complete it.
- Tag a member: `POST /api/v2/audience/{id}/tags/attach` `{"tags":["name"]}` (creates missing); detach `…/tags/detach`.

---

## 10. Hub front-end auth (for the rendered hub)

Routes on the hub subdomain (`hub-{id}.membership.io`), `routes/web/hubs.php`:
| Method | Endpoint | Notes |
|---|---|---|
| POST | `/api/hub/{hub}/register` | **email-only / passwordless** (`RegisterController@register`); no password set at registration |
| POST | `/api/hub/{hub}/auth` | password login → 200 + audience (incl. `role`, `is_hub_owner`) |
| POST | `/api/hub/{hub}/auth/magic` | passwordless magic login |
| POST | `/api/hub/{hub}/auth/forgot` · `/auth/reset` · `PUT /auth/update` | set/reset password |

---

## 11. Header menu / navigation

Editor location: **Header → Header Menu**. Items are **`MenuItem` records in the `menu_items` table** — NOT stored in the theme. (`theme.settings.sections.header.menuLayout` is just the layout style, e.g. `hamburger`/`row`/`tabs`.)

**`menu_items` table:**
| column | notes |
|---|---|
| `hub_id` | the hub |
| `menu` | `header` or `footer` |
| `type` | `page` (link to a hub page) or `url` (external) |
| `model_type` | `App\Page` for a page link (NULL for built-ins like Member Directory) |
| `model_id` | the page `id` (numeric) — e.g. Mio Test = 384680 |
| `title` | display label |
| `position` | order within the menu |
| `settings` (json), `segment_id` | styling + per-item segment gating |
| `hidden` | NULL/0 = visible |

So a header page-link is: `{menu:"header", type:"page", model_type:"App\\Page", model_id:<pageId>, title, position}`.

**Read:** `GET {hub-subdomain}/api/hub/{hub}/menu` (session) — there is NO standalone menu-write route.

**Write — via the HUB update (confirmed, bearer):** `PUT /api/internal/v2/hubs/{hub}` (`HubController@update`) accepts a **`menu_items`** field, handled by `MenuService::updateMenuItems`:
```json
{ "menu_items": {
    "header": [ {"id":162278,"menu":"header","type":"page","title":"Member Directory","model_type":null,"model_id":null,"position":1},
                {"menu":"header","type":"page","title":"Mio Test","model_type":"App\\Page","model_id":384680,"position":2} ],
    "footer": [ ... ] } }
```
- **Item shape:** `menu` (`header`/`footer`), `type` (`page`/`url`, required), `title`, `model_type` (`App\Page` for a page; null for built-ins like Member Directory), `model_id` (page id), `settings`, `segment_id`, `position`. Item **with** `id` → update; **without** `id` (or `id` containing `create-`) → create.
- **DECLARATIVE & processes BOTH header and footer.** Omitted items are deleted, and **omitting a menu type wipes all its items** (empty `whereNotIn` deletes everything). So always send the FULL current state of both `header` and `footer` (pull existing first, modify, re-send).
- **Returns HTTP 500 but succeeds** (false-negative, like page-create) — verify via `GET …/menu` or the DB.
- `menu_items.title` is a stored copy — renaming the linked page does NOT update the menu label.

⚠️ **`model_type` is a backslashed class name (`App\Page`) — NEVER round-trip it through JSON re-encoding.** When you preserve existing items for the declarative PUT, do NOT pull them via `JSON_ARRAYAGG` / re-serialize — JSON double-escapes the backslash, corrupting `App\Page` (8 chars) → `App\\Page` (9 chars), which is an invalid class. That triggers `Class "App\Page" not found` at `HubController.php:208` (QueryBuilder eager-loading each item's polymorphic `model`), which **500s the ENTIRE menu — both `GET /menu` reads AND every future PUT** (the response loads the bad item and rolls back, so the menu can't self-heal). Always send `model_type` as a **hardcoded single-backslash** value (`"App\\Page"` in JSON → stored `App\Page`, `LENGTH`=8). Valid page items = `App\Page` (8); corrupted = `App\\Page` (9).
- **Recovery if corrupted:** you can't fix the bad item in place (every PUT 500s + rolls back). Instead **omit the corrupted item** from the PUT (declarative delete → 200, menu loads again), then **re-add** it with a correct hardcoded `model_type`.

*Confirmed 2026-06-11: added "Mio Test" (`App\Page` #384680) to the Test Environment header via this PUT (bearer token, no DB write).*

---

## 12. Standing test fixtures (Test Environment)

| Thing | Value |
|---|---|
| Hub | Test Environment — `KrplbarR18` / id 53911 / `hub-4yw4l182x7.membership.io` |
| Test member | `brandon.b+1@membership.io` / `testtest` (role member, `is_hub_owner=false`) |
| Canonical test page | **"Mio Test"** — `hash 5AgLd` (one page for all section testing) |
| Sample hub playlist | "Mio Sample Playlist" — `y4LKznYXbk` / id 332996 (7 TPIRR recordings + 1 Text Content) |

### Button element (Columns) — link target  ✅ confirmed via editor network capture (2026-06-15)
A `button` block inside a `column`. The editor's **Target** dropdown offers: **URL, User Name, User First Name, User Last Name, User Email, Attributes, Hubs** (this is the article's "Choose Hubs"). Confirmed shape for a **Hub** target:
```json
{"type":"button","label":"<element name>",
 "settings":{
   "link":{"type":"hub","model_id":<hubId>,"model_type":"App\\Hub","label":"<button text>"},
   "label":"<button text>",
   "thumbnail":{"is_thumbnail_transparent":false}}}
```
- ⚠️ The button **text must be set in BOTH `settings.label` AND `settings.link.label`**. If `link.label` is omitted (only `settings.label` set), the editor form does NOT bind — it shows Target=URL(empty) + button text "Call to action", even though the data stored. Adding `link.label` makes it render/bind correctly.
- `link.type` values seen: `url` (settings.link.url), `hub` (model_type App\Hub + model_id). Other Target options (User*, Attributes) presumably set other `link.type`/personalization tokens — not yet captured.
- Rich-text `title` on headline/text blocks must be a **clean** JSON string `{"type":"doc",...}` — do NOT pre-escape quotes (`\"`), or it double-escapes and renders as raw JSON in the editor.

### Menu — READ route (2026-06-15)
There is **no** `GET …/menu` (returns **404**). Read the current menu with **`GET /api/internal/v2/hubs/{hub}?include[]=menuItems`** → `data.menu_items.{header,footer}[]`. Write still via hub-update `PUT /api/internal/v2/hubs/{hub}` with `menu_items` (declarative — preserve full set; hardcode `model_type:"App\\Page"`). Built-in items (e.g. Member Directory) have `model_type:null` + `settings.page_id:"member-directory"`. Page slug is set via `PUT …/pages/{pageHash}` with `{"slug":"..."}` (omit `sections` to preserve them).

### ⭐ Cross-hub buttons = HUB SWITCHER token (codebase-confirmed 2026-06-15)
The article's "Choose Hubs" button does NOT work via `settings.link.type:"hub"`. The functional mechanism (per `resources/modules/hub/js/Components/Section/Row/Items/Button.vue` `sendEvent()`) is a **custom-URL button whose `settings.link.url` contains the token `{{ mio-hub-switcher-{destHubHash} }}`**:
```json
"settings":{"link":{"url":"{{ mio-hub-switcher-<destHubHash> }}","label":"<text>","newTab":true},"label":"<text>"}
```
On click (live front-end only — `if (hub.isInternal) return` skips it in the editor): extracts the hash → `POST /api/hub/{currentHubHash}/me/switch/{destHubHash}` → returns a MagicLink URL → `window.open(link)`.
- A button saved as `link:{type:"hub",model_id}` with NO switcher token falls through to `window.open(formattedUrl)` where formattedUrl resolves to empty (`//` / `https:`) → **broken click** (SyntaxError). This is the "buttons not working" bug.
- Same `mio-hub-switcher` token path also in `Image.vue`, `Feature.vue`, `Grid/CustomGridBlock.vue`. Editor inserts the token via `resources/2.0/js/core/Components/Sidepanel/Model/URL.vue` (`{{ mio-hub-switcher-${hub.hash} }}`); resolved in `resources/2.0/js/core/tiptap/Personalisation.js`.
- **`HubSwitcherService::switchHub`** (`app/Services/Hubs/HubSwitcherService.php`): if dest hub is **public** (`auth=false`) → returns `APP_URL/hub/{hash}` (or custom domain) directly. If **private** (`auth=true`) → the audience MUST belong to the dest hub (`audienceHubs` pivot) or it throws `UnauthorizedException` → **HTTP 500**. For members, mints a **MagicLink** (7-day, 3-use, LoginAction 'audience') = the cross-hub SSO ("Hub Magic Link").
- Route: `POST /me/switch/{new_hub}` → `HubAudienceSwitcherController@switchHub` (`routes/web/hubs.php`). The Switcher *nav UI* (Glider.vue) checks `hub->isHubSwitcherEnabled()`, but the button-token path calls `switchHub` directly and only requires dest-hub membership.

### Paragraph element rich-text field — `settings.value` (confirmed 2026-06-17, editor capture)
The page-builder **Paragraph** element (section `type:"text"`) stores its rich-text content in **`settings.value`** (a JSON-STRING of a ProseMirror doc) — **NOT in `title`**.
- A doc placed in `title` on a `text` block is **silently ignored**: the element renders BLANK on the member-facing hub AND shows an empty "Type here…" box in the editor. (Only the `headline`/Subheadline element reads `title`, and it renders PLAIN text — it does not turn `link` marks into anchors.)
- Paragraph is the rich-text element: it renders **links as real `<a>`** and supports text-size restyling ("Change to Heading 1/2/3").
- **Link mark:** `{"type":"link","attrs":{"href":"<url>","target":"_self","rel":"noopener noreferrer nofollow","class":null,"appearance":"default"}}`
- **Heading look on a paragraph:** add a sibling mark `{"type":"textSize","attrs":{"size":"heading-1"}}`.
- Other observed `settings` keys on a Paragraph: `margins:{top:N}`, `thumbnail:{is_thumbnail_transparent:false}`.
- Build (Python): `text_block = {"type":"text","label":"Paragraph","page_id":PID,"position":p, "settings":{"value": json.dumps(doc), "thumbnail":{"is_thumbnail_transparent":False}}}` where `doc = {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":NAME,"marks":[<linkmark>]}]}, ...]}`.
- ✅ Verified live: 9 hyperlinked recipe names rendered as clickable `<a>` on Test Env page `zDX1L` (slug `recipe-toc`), viewed as the test member.
