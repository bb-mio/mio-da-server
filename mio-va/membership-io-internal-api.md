# Membership.io Internal API Documentation

Discovered internal (non-public) API routes on Membership.io hub subdomains. These are web-app routes protected by Laravel CSRF middleware, distinct from the documented public API at `https://app.searchie.io/api/v2`.

**Base URL pattern:** `https://{subdomain}.membership.io/api/hub/{hubHash}/...`

**Test environment:** `https://segment-testing.membership.io` / Hub hash: `NEVenW3pMw`

---

## Table of Contents

### Hub-Level API (Session Auth)
1. [Authentication Flow](#authentication-flow)
2. [Logout / Session Cleanup](#logout--session-cleanup)
3. [XSRF Token Behavior](#xsrf-token-behavior)
4. [Discovered Endpoints](#discovered-endpoints)
5. [Data Exposure Findings](#data-exposure-findings)
6. [Write Operations](#write-operations)
7. [Endpoint Reference](#endpoint-reference)

### Platform-Level API (Bearer Token)
8. [Platform Level Endpoints](#platform-level-endpoints)

---

## Authentication Flow

The internal API uses Laravel's web middleware (CSRF + session cookies), not bearer tokens. Authentication is a two-step process:

### Step 1: Obtain XSRF Token and Session Cookie

Hit any page (e.g., `/login`) to receive the required cookies:

```bash
curl -s -c cookies.txt -L "https://segment-testing.membership.io/login" -o /dev/null
```

This sets two critical cookies:
- `XSRF-TOKEN` — URL-encoded Laravel encrypted token
- `membershipio_session` — encrypted session identifier (HttpOnly)

It also sets CloudFront signed cookies (`.membership.io` domain):
- `CloudFront-Policy`
- `CloudFront-Signature`
- `CloudFront-Key-Pair-Id`

### Step 2: Authenticate with Email/Password

Decode the XSRF token and send it as a header alongside the cookie jar:

```bash
# Extract and URL-decode the XSRF token
XSRF_TOKEN=$(python3 -c "
import http.cookiejar, urllib.parse
cj = http.cookiejar.MozillaCookieJar('cookies.txt')
cj.load()
for c in cj:
    if c.name == 'XSRF-TOKEN':
        print(urllib.parse.unquote(c.value))
        break
")

# Authenticate
curl -s -X POST "https://segment-testing.membership.io/api/hub/NEVenW3pMw/auth" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF_TOKEN" \
    -b cookies.txt \
    -c cookies.txt \
    -d '{"email":"test0002@mail.com","password":"testtest"}'
```

On success, returns HTTP 200 with the full user profile JSON (see [Data Exposure](#data-exposure-findings)). The session cookie is updated in-place — subsequent requests use the same cookie jar.

### Complete One-Liner (both steps)

```bash
# Step 1: Get cookies
curl -s -c cookies.txt -L "https://segment-testing.membership.io/login" -o /dev/null

# Step 2: Auth
XSRF=$(python3 -c "import http.cookiejar,urllib.parse;cj=http.cookiejar.MozillaCookieJar('cookies.txt');cj.load();[print(urllib.parse.unquote(c.value)) for c in cj if c.name=='XSRF-TOKEN']") && \
curl -s -X POST "https://segment-testing.membership.io/api/hub/NEVenW3pMw/auth" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF" \
    -b cookies.txt -c cookies.txt \
    -d '{"email":"test0002@mail.com","password":"testtest"}'
```

---

## Logout / Session Cleanup

### POST /api/hub/{id}/logout

Invalidates the current session. Requires a valid XSRF token + session cookie pair (same as any other POST).

```bash
curl -s -X POST "https://segment-testing.membership.io/api/hub/NEVenW3pMw/logout" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF_TOKEN" \
    -b cookies.txt
```

**Response:** `{"success":true}` (HTTP 200)

After logout, the session is fully invalidated — any subsequent request using the same cookies returns HTTP 302 redirect to `/login`.

### Important Notes

- You **must use the latest XSRF token** from the cookie jar. The token may rotate after authentication, so always re-read it from cookies before calling logout.
- If you try to logout with a stale/mismatched XSRF token, you get HTTP 419 (Page Expired).
- The session cookie becomes invalid server-side — even if the cookie file still contains it, the server will reject it.

### Complete Session Lifecycle

```bash
# 1. Get fresh cookies
curl -s -c cookies.txt -L "https://segment-testing.membership.io/login" -o /dev/null

# 2. Extract XSRF token
XSRF_TOKEN=$(python3 -c "
import http.cookiejar, urllib.parse
cj = http.cookiejar.MozillaCookieJar('cookies.txt')
cj.load()
for c in cj:
    if c.name == 'XSRF-TOKEN':
        print(urllib.parse.unquote(c.value))
        break
")

# 3. Authenticate
curl -s -X POST "https://segment-testing.membership.io/api/hub/NEVenW3pMw/auth" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF_TOKEN" \
    -b cookies.txt -c cookies.txt \
    -d '{"email":"test0002@mail.com","password":"testtest"}' -o /dev/null

# 4. Re-read XSRF token (may have rotated after auth)
XSRF_TOKEN=$(python3 -c "
import http.cookiejar, urllib.parse
cj = http.cookiejar.MozillaCookieJar('cookies.txt')
cj.load()
for c in cj:
    if c.name == 'XSRF-TOKEN':
        print(urllib.parse.unquote(c.value))
        break
")

# 5. ... do work with the session ...

# 6. Logout
curl -s -X POST "https://segment-testing.membership.io/api/hub/NEVenW3pMw/logout" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF_TOKEN" \
    -b cookies.txt

# 7. Clean up cookie file
rm -f cookies.txt
```

---

## XSRF Token Behavior

| Scenario | Result | HTTP Code |
|---|---|---|
| Fresh XSRF token + matching session cookie | **Works** | 200 |
| Reuse same XSRF token + same session cookie (re-auth) | **Works** | 200 |
| XSRF token without any session cookie | **Fails** | 419 (Page Expired) |
| Old XSRF token + different/new session cookie | **Fails** | 419 (Page Expired) |
| No XSRF token at all | **Fails** | 419 (Page Expired) |

**Key takeaway:** The XSRF token is cryptographically tied to its session. You can reuse the same token+session pair for multiple requests, but you cannot mix tokens across sessions. A single `/login` page visit gives you a token+session pair that remains valid for the session lifetime (30 days based on cookie expiry).

---

## Discovered Endpoints

### Working Endpoints (Hub Member Session)

| Method | Endpoint | Response | Description |
|---|---|---|---|
| POST | `/api/hub/{id}/auth` | 200 JSON | Authenticate member, returns full profile + billing |
| POST | `/api/hub/{id}/logout` | 200 JSON | Invalidate session, returns `{"success":true}` |
| GET | `/api/hub/{id}/discussions` | 200 JSON | List all discussions (paginated) |
| POST | `/api/hub/{id}/discussions` | 200 JSON | Create a new discussion post |
| GET | `/api/hub/{id}/discussions/categories` | 200 JSON | List discussion categories |
| POST | `/api/hub/{id}/discussions/{hash}/comments` | 200 JSON | Post a comment on a discussion |
| GET | `/api/hub/{id}/pages` | 200 JSON | List all hub pages with layouts |
| GET | `/api/hub/{id}/notifications` | 200 JSON | User notifications |
| GET | `/api/hub/{id}/me` | 200 JSON | Current user profile (same as auth response) |
| GET | `/api/hub/{id}/my-list` | 200 JSON | User's saved content list |
| GET | `/api/hub/{id}/discussions/{hash}` | 200 JSON | Single discussion detail |
| GET | `/api/hub/{id}/discussions/{hash}/reactions` | 200 JSON | Reactions on a discussion |
| GET | `/api/hub/{id}/comments/{hash}/reactions` | 200 JSON | Reactions on a comment |
| GET | `/api/hub/{id}/conversations` | 200 JSON | DM conversations (paginated) |
| GET | `/api/hub/{id}/playlists` | 200 JSON | Hub playlists with file counts + CDN URLs |
| GET | `/api/hub/{id}/file/{hash}` | 200 JSON | Full file detail (media, embed URLs, status) |
| GET | `/api/hub/{id}/pages/{hash}` | 200 JSON | Page detail with sections |
| GET | `/api/hub/{id}/pages/{hash}/sections` | 200 JSON | Page sections with models + CDN URLs |
| GET | `/api/geo` | 200 JSON | IP geolocation (city, coords, timezone) |
| GET | `/api/hub/{id}/reports` | 200 JSON | Reported discussions/comments (mod only) |
| GET | `/api/hub/{id}/reports?removed=true&sort=-removed_at` | 200 JSON | Removed/moderated content (mod only) |
| GET | `/api/hub/{id}/bans` | 200 JSON | List banned members (mod only) |
| GET | `/api/hub/{id}/bans/reasons` | 200 JSON | Available ban reason codes (mod only) |
| POST | `/api/hub/{id}/bans/{memberHash}` | 200 JSON | Ban a member (mod only) |
| DELETE | `/api/hub/{id}/bans/{memberHash}` | 200 JSON | Unban a member (mod only) |

### 404 Endpoints (Not Found or Different Path)

These returned 404 — may exist under different naming or require different HTTP methods:

| Endpoint | Notes |
|---|---|
| `/api/hub/{id}/members` | Empty response |
| `/api/hub/{id}/settings` | Empty response |
| `/api/hub/{id}/profile` | 404 |
| `/api/hub/{id}/content` | 404 |
| `/api/hub/{id}/files` | 404 |
| `/api/hub/{id}/direct-messages` | 404 — may work as POST |
| `/api/hub/{id}/achievements` | 404 |
| `/api/hub/{id}/activity` | 404 |
| `/api/hub/{id}/wisdom` | 404 |
| `/api/hub/{id}/onboard` | 404 |
| `/api/hub/{id}/checkout` | 404 |
| `/api/hub/{id}/leaderboard` | 404 |
| `/api/hub/{id}/events` | 404 |
| `/api/hub/{id}/directory` | 404 |
| `/api/hub/{id}/audience` | 404 |
| `/api/hub/{id}/spaces` | 404 |
| `/api/hub/{id}/categories` | 404 |
| `/api/hub/{id}/search` | 404 |

### Internal V2 Endpoints (Require Dashboard Auth)

Found in JS bundles (`hub.js`, `client.js`). These redirect to `/login` with a hub member session — they likely require the admin dashboard session from `app.searchie.io`:

| Endpoint | Notes |
|---|---|
| `/api/internal/v2/hubs` | Redirects to login |
| `/api/internal/v2/audience` | Redirects to login |
| `/api/internal/v2/files` | Redirects to login |
| `/api/internal/v2/segments` | Redirects to login |
| `/api/internal/v2/tags` | Redirects to login |
| `/api/internal/v2/apps` | Redirects to login |
| `/api/internal/v2/search/files` | Redirects to login |
| `/api/internal/v2/playlists` | Redirects to login |

### Other Non-Hub Routes Found in JS Bundles

| Endpoint |
|---|
| `/api/audience/` |
| `/api/connections/` |
| `/api/file` |
| `/api/files/` |
| `/api/folders/` |
| `/api/geo` |
| `/api/playlists/` |
| `/api/search/files/` |
| `/api/tags/` |

---

## Data Exposure Findings

### Auth Response Over-Shares Data

When a regular hub member authenticates via `/api/hub/{id}/auth`, the response includes data that should not be visible to members:

**User data returned:**
```json
{
  "id": 464766302,
  "team_id": 66252,
  "email": "test0002@mail.com",
  "name": "test admin",
  "role": "moderator",
  "location": {"type": "Point", "coordinates": [-79.4422, 43.7489]},
  "city": "North York",
  "state": "Ontario",
  "country": "Canada",
  "timezone": "America/Toronto"
}
```

**Team/billing data leaked to member:**
- Chargebee customer ID: `AzqbmsUK1RJSVsqZ`
- Chargebee subscription ID: `16BlUEUK1RNft1ljY`
- Payment source ID: `pm_6oay2UK1RZ3d1nXw`
- Affiliate auth token: `<redacted>`
- Complete feature flags and plan limits
- Team owner ID
- Subscription billing cycle dates
- Custom logo URL and team metadata

### Error Messages Leak Internals

Unauthenticated requests to some endpoints return verbose errors:

```
App\Models\Hub::isOwner(): Argument #1 ($audience) must be of type
App\Models\Audience, null given, called in
/var/www/webapp/releases/build-895/app/Http/Controllers/Api/Hub/Discussion/HubDiscussionController.php on line 55
```

This reveals:
- Framework: **Laravel PHP**
- Deployment path: `/var/www/webapp/releases/build-895/`
- Build number: `895`
- Internal class/namespace structure
- Controller file paths

### Notification Data Exposes Model Types

```json
{
  "target_type": "App\\Discussion",
  "target_id": 113971,
  "channel": "hub"
}
```

---

## Write Operations

### Create a Discussion Post

```bash
curl -s -X POST "https://segment-testing.membership.io/api/hub/NEVenW3pMw/discussions" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF_TOKEN" \
    -b cookies.txt \
    -d '{
  "title": "Post Title",
  "body": "{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"Post body text\"}]}]}",
  "category_id": 26871
}'
```

**Response:** Full discussion object with `id`, `hash`, `slug`, `audience_id`, etc.

### Post a Comment on a Discussion

```bash
curl -s -X POST "https://segment-testing.membership.io/api/hub/NEVenW3pMw/discussions/{discussionHash}/comments" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF_TOKEN" \
    -b cookies.txt \
    -d '{
  "body": "{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"Comment text\"}]}]}",
  "meta": {
    "hash": "{discussionHash}",
    "timestamp": null
  },
  "attachments": [],
  "embeds": []
}'
```

**Response:** Full comment object including `commentable_type: "App\\Discussion"`, audience profile, and `report_count`.

---

## Authorization by Role

Tested with `test1234@mail.com` (role: `member`, ID: `464502588`).

### Moderation endpoints — regular member gets 403

| Endpoint | Method | HTTP Code | Error Message |
|---|---|---|---|
| `/api/hub/{id}/reports` | GET | 403 | `{"message":"Unauthorized"}` |
| `/api/hub/{id}/reports?removed=true` | GET | 403 | `{"message":"Unauthorized"}` |
| `/api/hub/{id}/bans` | GET | 403 | `{"message":"Unauthorized"}` |
| `/api/hub/{id}/bans/reasons` | GET | 403 | `{"message":"Unauthorized"}` |
| `/api/hub/{id}/bans/{hash}` | POST | 403 | `{"message":"You are not authorized to ban members"}` |
| `/api/hub/{id}/bans/{hash}` | DELETE | 403 | `{"message":"You are not authorized to unban members"}` |

### Standard endpoints — regular member gets 200

| Endpoint | Method | HTTP Code |
|---|---|---|
| `/api/hub/{id}/discussions` | GET | 200 |
| `/api/hub/{id}/discussions/categories` | GET | 200 |
| `/api/hub/{id}/pages` | GET | 200 |
| `/api/hub/{id}/notifications` | GET | 200 |
| `/api/hub/{id}/me` | GET | 200 |
| `/api/hub/{id}/my-list` | GET | 200 |

**Conclusion:** Moderation endpoints are properly role-gated. The error messages differ — generic `"Unauthorized"` for read endpoints vs specific `"You are not authorized to ban/unban members"` for write endpoints (minor info leak of action semantics, but not critical).

---

## Moderation Endpoints

### GET /api/hub/{id}/reports

Returns reported content (discussions and comments) that have been flagged by members.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/reports" \
    -b cookies.txt
```

**Response fields per report:**
- `type` — `"discussion"` or `"comment"`
- `hash` — content hash
- `author` — full author profile including `email`, `role`, `is_banned`, `deleted_at`
- `content.body`, `content.title`, `content.created_at`
- `report_count` — number of reports
- `last_report_at` — timestamp of most recent report
- `is_removed` — whether content has been moderated
- `removed_by` — moderator hash and name (if removed)
- `removed_at` — removal timestamp
- `can_restore` — whether removed content can be restored

### GET /api/hub/{id}/reports?removed=true&sort=-removed_at

Returns content that has already been removed by moderators.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/reports?removed=true&sort=-removed_at" \
    -b cookies.txt
```

Supports pagination with `page` and `per_page` query params.

### GET /api/hub/{id}/bans

Returns list of currently banned members with ban details.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/bans" \
    -b cookies.txt
```

**Response:**
```json
{
  "data": [{
    "audience": {
      "id": 476472537,
      "hash": "EynQ3XQzroMb0",
      "name": "test2test2 test",
      "email": "hofagok792@agenra.com"
    },
    "banned_by": {
      "id": 464766302,
      "hash": "W4qAoBbGwmOmo",
      "name": "test admin"
    },
    "banned_at": "2026-04-01T15:42:36.000000Z",
    "ban_reason": {"code": "spamming", "label": "Spamming"},
    "ban_note": "Banned via internal API test"
  }]
}
```

### GET /api/hub/{id}/bans/reasons

Returns the available ban reason codes.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/bans/reasons" \
    -b cookies.txt
```

**Response:**
```json
{
  "data": [
    {"code": "terms_violation", "label": "Terms Violation"},
    {"code": "spamming", "label": "Spamming"},
    {"code": "compromised_account", "label": "Compromised Account"}
  ]
}
```

### POST /api/hub/{id}/bans/{memberHash} — Ban a Member

Bans a member from the hub. Requires XSRF token.

```bash
curl -s -X POST "https://segment-testing.membership.io/api/hub/NEVenW3pMw/bans/EynQ3XQzroMb0" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF_TOKEN" \
    -b cookies.txt \
    -d '{"reason":"spamming","note":"Optional ban note"}'
```

**Payload:**
- `reason` (required) — one of: `terms_violation`, `spamming`, `compromised_account`
- `note` (optional) — free-text note visible to moderators

**Response:**
```json
{
  "success": true,
  "message": "Audience banned successfully",
  "data": {
    "audience_id": 476472537,
    "banned_by": 464766302,
    "banned_at": "2026-04-01T15:42:36.000000Z",
    "ban_reason": {"code": "spamming", "label": "Spamming"},
    "ban_note": "Optional ban note"
  }
}
```

If the member is already banned: `{"message": "This member is already banned"}`

### DELETE /api/hub/{id}/bans/{memberHash} — Unban a Member

Removes a ban from a member. Requires XSRF token.

```bash
curl -s -X DELETE "https://segment-testing.membership.io/api/hub/NEVenW3pMw/bans/EynQ3XQzroMb0" \
    -H 'content-type: application/json' \
    -H "X-XSRF-TOKEN: $XSRF_TOKEN" \
    -b cookies.txt
```

**Response:** `{"success": true, "message": "Audience unbanned successfully"}`

---

## Endpoint Reference

### GET /api/hub/{id}/discussions

Returns paginated discussions with author profiles, category info, and hub metadata.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/discussions" \
    -b cookies.txt
```

### GET /api/hub/{id}/discussions/categories

Returns categories with access levels, posting permissions, and member counts.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/discussions/categories" \
    -b cookies.txt
```

### GET /api/hub/{id}/pages

Returns all hub pages with layout configuration, privacy settings, and parent relationships.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/pages" \
    -b cookies.txt
```

### GET /api/hub/{id}/notifications

Returns notification feed with internal model references (`target_type`, `target_id`).

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/notifications" \
    -b cookies.txt
```

### GET /api/hub/{id}/me

Returns the authenticated member's full profile (same data as auth response).

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/me" \
    -b cookies.txt
```

### GET /api/hub/{id}/my-list

Returns the member's saved content list.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/my-list" \
    -b cookies.txt
```

---

## Additional Tested Endpoints

### IDOR Testing — Hub Hash is Ignored

**Critical finding:** The hub hash in the URL path is not validated. Any string works — `AAAAAAAAAA`, `test`, `1`, etc. — and returns the same data as the real hub hash. The session cookie determines which hub's data is returned, not the URL.

```bash
# All of these return the SAME data:
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/discussions" -b cookies.txt
curl -s "https://segment-testing.membership.io/api/hub/AAAAAAAAAA/discussions" -b cookies.txt
curl -s "https://segment-testing.membership.io/api/hub/anything/discussions" -b cookies.txt
```

This means the hub hash provides zero security — it's purely cosmetic. Access control is entirely session-based.

### Discussion Edit/Delete — Properly Authorized

Regular members cannot edit or delete other users' discussions:

| Method | Endpoint | As non-owner | HTTP Code | Error |
|---|---|---|---|---|
| PUT | `/api/hub/{id}/discussions/{hash}` | Regular member | 403 | `You are not authorized to update this discussion` |
| DELETE | `/api/hub/{id}/discussions/{hash}` | Regular member | 403 | `You are not authorized to delete this discussion` |
| PATCH | `/api/hub/{id}/discussions/{hash}` | — | 405 | Method Not Allowed |

### GET /api/hub/{id}/discussions/{hash} — Discussion Detail

Returns full discussion with comments count, reactions, broadcast status.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/discussions/aRP4ZRZANG" \
    -b cookies.txt
```

### GET /api/hub/{id}/conversations — Direct Messages

Returns paginated DM conversations (empty if none exist).

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/conversations" \
    -b cookies.txt
```

POST to `/conversations` redirects to `/broadcasts` (302) — DM creation may require a different payload or path.

### GET /api/hub/{id}/playlists — Hub Playlists

Returns playlists with file counts, thumbnails, and CDN URLs.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/playlists" \
    -b cookies.txt
```

### GET /api/hub/{id}/file/{fileHash} — File Detail

Returns full file metadata including source IDs, CDN thumbnail URLs, embed URLs, media details, and processing status.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/file/Yq9kOY5QDn" \
    -b cookies.txt
```

**Key fields returned:**
- `source_id` — internal file identifier
- `embed_url`, `watch_url` — playback URLs
- `thumbnail` — CDN URLs (big/small)
- `document_download_url` — download link
- `status_upload`, `status_transcription`, `status_transcode` — processing state
- `media[]` — array with `collection_name`, `file_name`, `mime_type`
- `folder_id`, `origin_folder_id` — internal folder structure
- `chapters`, `playlists` — associated content

**⚠️ Front-end (shareable) content-piece URL formats — DON'T use the API's `watch_url` for a lesson inside a playlist.**
The file-detail payload returns `watch_url` = `https://{hubHost}/watch/{fileHash}`. That is the **standalone single-file player** route (geared toward a video opened on its own); for a lesson that lives inside a playlist/course it drops the playlist/module context and may not render document/text lessons in place. To link a member to a specific content piece **within its playlist**, compose the playlist-scoped route yourself:

- In-playlist content piece (canonical, keeps module context): `https://{hubHost}/playlist/{playlistHash}/file/{fileHash}`
- Standalone single file (`watch_url`, loses playlist context): `https://{hubHost}/watch/{fileHash}`

`{playlistHash}` comes from the playlist section's `model.hash` on the page (`GET …/pages/{pageHash}` → `sections[].model.hash` for `model_type === 'App\Playlist'`); `{fileHash}` is the Hashids-encoded `file_id`. Example (Mobile App Bootcamp, playlist `mlo748A2be`): Part 5 Step 2 = `/playlist/mlo748A2be/file/rDe37ZjaqG`, Step 3 = `/playlist/mlo748A2be/file/4Ny4nRBzDa`.

### GET /api/hub/{id}/pages/{pageHash} — Page Detail with Sections

Returns page with full section tree, including embedded playlist/model data.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/pages/4EA7d" \
    -b cookies.txt
```

### GET /api/hub/{id}/pages/{pageHash}/sections — Page Sections

Returns sections with model references, segment IDs, permissions, and CDN thumbnail URLs.

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/pages/4EA7d/sections" \
    -b cookies.txt
```

### GET /api/hub/{id}/discussions/{hash}/reactions — Reactions (Read)

Returns reactions on a discussion (GET works, POST returns 405).

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/discussions/aRP4ZRZANG/reactions" \
    -b cookies.txt
```

### GET /api/hub/{id}/comments/{commentHash}/reactions — Comment Reactions (Read)

```bash
curl -s "https://segment-testing.membership.io/api/hub/NEVenW3pMw/comments/w6O44EvZOY/reactions" \
    -b cookies.txt
```

### GET /api/geo — Geolocation

Returns IP geolocation data (no auth required beyond session cookie). Exposes the requester's IP, city, coordinates, timezone, and currency.

```bash
curl -s "https://segment-testing.membership.io/api/geo" -b cookies.txt
```

**Response:**
```json
{
  "ip": "207.35.237.132",
  "iso_code": "CA",
  "country": "Canada",
  "city": "North York",
  "state": "ON",
  "postal_code": "M3H",
  "lat": 43.7489,
  "lon": -79.4422,
  "timezone": "America/Toronto",
  "currency": "CAD"
}
```

### Nested Comments

`parent_id` is accepted in the payload but the response shows `parent_id: null` — threading may not be supported on this endpoint, or the field name may differ.

### User Enumeration — Not Possible

Auth failure returns the same redirect-to-login response for all cases:
- Valid email + wrong password → 302 redirect
- Non-existent email → 302 redirect
- Empty payload → 302 redirect

No way to distinguish valid from invalid emails.

---

## Endpoint Discovery Summary

### All Confirmed Working Endpoints

| Method | Endpoint | Auth | Role Required |
|---|---|---|---|
| POST | `/api/hub/{id}/auth` | None (XSRF only) | — |
| POST | `/api/hub/{id}/logout` | Session | — |
| GET | `/api/hub/{id}/me` | Session | Any member |
| GET | `/api/hub/{id}/discussions` | Session | Any member |
| GET | `/api/hub/{id}/discussions/{hash}` | Session | Any member |
| POST | `/api/hub/{id}/discussions` | Session + XSRF | Any member |
| PUT | `/api/hub/{id}/discussions/{hash}` | Session + XSRF | Owner/mod |
| DELETE | `/api/hub/{id}/discussions/{hash}` | Session + XSRF | Owner/mod |
| GET | `/api/hub/{id}/discussions/categories` | Session | Any member |
| POST | `/api/hub/{id}/discussions/{hash}/comments` | Session + XSRF | Any member |
| GET | `/api/hub/{id}/discussions/{hash}/reactions` | Session | Any member |
| GET | `/api/hub/{id}/comments/{hash}/reactions` | Session | Any member |
| GET | `/api/hub/{id}/pages` | Session | Any member |
| GET | `/api/hub/{id}/pages/{hash}` | Session | Any member |
| GET | `/api/hub/{id}/pages/{hash}/sections` | Session | Any member |
| GET | `/api/hub/{id}/playlists` | Session | Any member |
| GET | `/api/hub/{id}/file/{hash}` | Session | Any member |
| GET | `/api/hub/{id}/notifications` | Session | Any member |
| GET | `/api/hub/{id}/conversations` | Session | Any member |
| GET | `/api/hub/{id}/my-list` | Session | Any member |
| GET | `/api/hub/{id}/reports` | Session | Moderator+ |
| GET | `/api/hub/{id}/reports?removed=true` | Session | Moderator+ |
| GET | `/api/hub/{id}/bans` | Session | Moderator+ |
| GET | `/api/hub/{id}/bans/reasons` | Session | Moderator+ |
| POST | `/api/hub/{id}/bans/{memberHash}` | Session + XSRF | Moderator+ |
| DELETE | `/api/hub/{id}/bans/{memberHash}` | Session + XSRF | Moderator+ |
| GET | `/api/geo` | Session | Any |

---

## Platform Level Endpoints

Platform-level endpoints operate on `app.membership.io` (the parent dashboard) using JWT bearer tokens. These are distinct from hub-level endpoints which use session cookies on hub subdomains.

**Base URL:** `https://app.membership.io/api/internal/v2/...`

**Also accessible on hub subdomains:** `https://{subdomain}.membership.io/api/internal/v2/...`

### Two Auth Systems

| System | Auth Method | Scope | Domain |
|---|---|---|---|
| Hub-level | XSRF token + session cookie | `/api/hub/{id}/*` | `{subdomain}.membership.io` |
| Platform-level | Bearer token (JWT) | `/api/internal/v2/*` | `app.membership.io` and subdomains |

These do **not** cross-pollinate:
- Bearer token on hub web routes (`/api/hub/{id}/discussions`) → **500 error**
- Session cookie on internal v2 routes → **302 redirect to login**

### Authentication

Only team owner/admin accounts can obtain a bearer token. Hub member credentials are rejected.

```bash
# Get bearer token (team owner/admin account only)
TOKEN=$(curl -s -X POST "https://app.membership.io/api/v2/authenticate-user" \
    -H 'content-type: application/json' \
    -d '{"email":"owner@example.com","password":"password"}' \
    | python3 -c "import sys,json; print(json.load(sys.stdin)['accessToken'])")
```

Hub member accounts return `{"message":"Unauthorized"}` from this endpoint.

### JWT Token Details

The token is RS256-signed with the following claims:

```json
{
  "typ": "JWT",
  "alg": "RS256"
}
```

```json
{
  "aud": "1",
  "sub": "66202",
  "scopes": [],
  "exp": 1806596135
}
```

| Claim | Value | Notes |
|---|---|---|
| `sub` | `66202` | User ID (team owner) |
| `scopes` | `[]` | Empty array — no scope restrictions |
| `exp` | ~1 year from issue | Long-lived token |
| `alg` | RS256 | RSA signature |

### Working Endpoints

All requests require the `Authorization: Bearer {token}` header.

| Method | Endpoint | Status | Response Size | Description |
|---|---|---|---|---|
| GET | `/api/internal/v2/audience` | 200 | 12.6KB | All audience members across account |
| GET | `/api/internal/v2/audience/?filter[hub]={hash}` | 200 | 11.8KB | Audience filtered by hub |
| GET | `/api/internal/v2/audience/?filter[hub]={hash}&status=pending` | 200 | varies | Audience filtered by hub + status |
| GET | `/api/internal/v2/hubs` | 200 | 36.6KB | All hubs on the account |
| GET | `/api/internal/v2/files` | 200 | 85.1KB | All files |
| GET | `/api/internal/v2/segments` | 200 | 26.8KB | All segments |
| GET | `/api/internal/v2/apps` | 200 | 4.8KB | Connected apps/integrations |
| GET | `/api/internal/v2/playlists` | 200 | 26.3KB | All playlists |
| GET | `/api/internal/v2/search/files` | 200 | 605B | File search |
| — | `/api/internal/v2/tags` | 405 | — | Method not allowed (may need POST) |
| GET | `/api/internal/v2/tags/audience` | 200 | varies | All Contact Tags for the team (id, name, slug, audiences_count) |
| PUT | `/api/internal/v2/tags/audience` | 422 if no body | — | Update/manage audience tags (requires `tags` field) |

### Audience (Contacts)

| Method | Endpoint | Status | Description |
|--------|----------|--------|-------------|
| GET | `/api/audience` | 200 | List all contacts for the team (supports `filter[email]`, `per_page`) |
| GET | `/api/audience/{id}` | 200 | Fetch single contact — **includes `tags` array** (eager-loaded) |
| POST | `/api/audience` | 201 | Create a contact. Accepts `name`, `email`, `tags` (string array of tag names). **Bug: `tags` field saved correctly but omitted from creation response — appears empty until re-fetch.** |
| PUT | `/api/audience/{id}` | 422+ | Update contact |
| DELETE | `/api/audience/{id}` | — | Delete contact |

### Usage Examples

```bash
# List all audience members
curl -s "https://app.membership.io/api/internal/v2/audience" \
    -H "Authorization: Bearer $TOKEN"

# Filter audience by hub and status
curl -s "https://app.membership.io/api/internal/v2/audience/?filter%5Bhub%5D=NEVenW3pMw&status=pending" \
    -H "Authorization: Bearer $TOKEN"

# List all hubs
curl -s "https://app.membership.io/api/internal/v2/hubs" \
    -H "Authorization: Bearer $TOKEN"

# List all files
curl -s "https://app.membership.io/api/internal/v2/files" \
    -H "Authorization: Bearer $TOKEN"

# Same endpoints also work on hub subdomains
curl -s "https://segment-testing.membership.io/api/internal/v2/audience" \
    -H "Authorization: Bearer $TOKEN"
```

### Cross-Domain Behavior

The bearer token is accepted on **any** `*.membership.io` subdomain for internal v2 routes:

| Domain | Internal v2 routes | Hub web routes |
|---|---|---|
| `app.membership.io` | **Works** (Bearer) | N/A |
| `segment-testing.membership.io` | **Works** (Bearer) | **Fails** (expects session) |
| `{any-subdomain}.membership.io` | **Works** (Bearer) | Requires hub session |

Note: On hub subdomains, the audience endpoint returned `total: 10000` (all members) vs the filtered `total: 6` on app.membership.io — the subdomain context may affect default filtering.

---

## Audience Impersonation (Admin)

Generate a one-time magic login link for any audience member — logs into the hub as that member without their password. Requires a valid bearer token (admin account).

**Method:** `PUT /api/internal/v2/teams/{teamHash}/switch` → switch team context first, then:

**Endpoint:** `POST /api/audience/{audienceHash}/impersonate/{hubHash}`

**Auth:** Bearer token (JWT)

**Response:** Raw magic link URL string (200 OK)

```bash
# 1. Switch to the correct team
curl -s -X PUT "https://app.membership.io/api/internal/v2/teams/{teamHash}/switch" \
  -H "Authorization: Bearer $TOKEN"

# 2. Find audience member hash by email
curl -s "https://app.membership.io/api/audience?filter%5Bemail%5D={email}" \
  -H "Authorization: Bearer $TOKEN" \
  | python3 -c "
import sys, json
d = json.load(sys.stdin)
a = d['data'][0]
print(f'id={a[\"id\"]} hash={a[\"hash\"]}')
"

# 3. Generate impersonation magic link
MAGIC_LINK=$(curl -s -X POST \
  "https://app.membership.io/api/audience/{audienceHash}/impersonate/{hubHash}" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/json")
echo $MAGIC_LINK
# → https://{subdomain}.membership.io/magiclink/{uuid}:{token}
```

**Notes:**
- Magic link is **single-use** and expires after 1 minute (per `AudienceAuthService::generateImpersonateLink`)
- `audienceHash` is Hashids-encoded from the numeric audience ID
  - Salt: `App\Audience` + `cee478cf690fc69f058438487a59239a`
  - Length: 13 characters
- Opening the link logs you into the hub as the audience member, with an "ImpersonationBanner" visible at the top
- To end impersonation: `POST /impersonate/reverse` on the hub subdomain (hub session auth)
- The `filter[email]` param is the correct filter syntax for `/api/audience` — bare `email=` or `search=` are ignored

**Source:** `app/Http/Controllers/Api/Audience/AudienceController.php:769`, `app/Services/Audience/AudienceAuthService.php:18`

---

## Member Notification Preferences

Read or update notification preferences for a hub member. Requires an active hub session (obtained via magic link impersonation — see Audience Impersonation above).

**Read endpoint:** `GET /api/hub/{hubHash}/me` — full profile including all pref fields

**Write endpoint:** `PUT /api/hub/{hubHash}/me/preferences`

**Auth:** Hub session cookie + XSRF token (NOT bearer token)

**Method note:** `PATCH` returns 405. Only `PUT` is accepted.

**Preference fields:**

| Field | Type | Notes |
|---|---|---|
| `receive_email_notification` | bool | Hub email notifications on/off |
| `receive_mobile_notification` | bool | Mobile push notifications on/off |
| `allow_email_notification` | bool | Platform-level opt-in (do not set to false) |
| `receive_daily_digest_email` | bool | Daily digest emails |
| `receive_weekly_digest_email` | bool | Weekly digest emails |
| `receive_web_notification` | bool | In-browser notifications |
| `receive_direct_message_email` | bool | DM email alerts |
| `receive_direct_message` | bool | Direct messaging enabled |

**Full unsubscribe payload (email + mobile push off):**
```bash
curl -s -X PUT "https://community.membership.io/api/hub/{hubHash}/me/preferences" \
  -H "Accept: application/json" \
  -H "Content-Type: application/json" \
  -H "X-XSRF-TOKEN: $XSRF" \
  -b cookies.txt \
  -d '{"receive_email_notification": false, "receive_mobile_notification": false}'
```

**Response:** Full audience profile JSON (200 OK). Check `receive_email_notification` and `receive_mobile_notification` in the response to confirm.

**Complete programmatic unsubscribe workflow (no password needed):**

```python
import requests, json

APP_BASE      = 'https://app.membership.io'
COMM_BASE     = 'https://community.membership.io'
HUB_HASH      = '54V7rOaR3m'   # Membership.io Community
TEAM_HASH     = 'J5e6kjw'      # Membership.io Team
TOKEN         = '<bearer_token>'
TARGET_EMAIL  = 'member@example.com'

# 1. Switch team
requests.put(f'{APP_BASE}/api/internal/v2/teams/{TEAM_HASH}/switch',
             headers={'Authorization': f'Bearer {TOKEN}'})

# 2. Look up audience member
r = requests.get(f'{APP_BASE}/api/audience',
    params={'filter[email]': TARGET_EMAIL},
    headers={'Authorization': f'Bearer {TOKEN}', 'Accept': 'application/json'})
member = r.json()['data'][0]
audience_hash = member['hash']

# 3. Generate magic link (impersonate without password)
r = requests.post(f'{APP_BASE}/api/audience/{audience_hash}/impersonate/{HUB_HASH}',
    headers={'Authorization': f'Bearer {TOKEN}', 'Accept': 'application/json'})
magic_link = r.text.strip('"')

# 4. Establish hub session as member
jar = {}
# ... follow magic link with cookie jar (see full example in KibanaToolUI/backend/routes/unsubscribe.js) ...

# 5. Disable notifications
xsrf = decodeURIComponent(jar.get('XSRF-TOKEN', ''))
r = requests.put(f'{COMM_BASE}/api/hub/{HUB_HASH}/me/preferences',
    json={'receive_email_notification': False, 'receive_mobile_notification': False},
    headers={'X-XSRF-TOKEN': xsrf, 'Accept': 'application/json', 'Cookie': '; '.join(f'{k}={v}' for k,v in jar.items())})
print(r.json()['receive_email_notification'])  # False
```

**Source:** `app/Http/Controllers/Api/Audience/AudienceController.php`

**KibanaToolUI:** Available as the **Unsubscribe** tool under User Specific → Unsubscribe.

---

## Team Switching

Switch the active team context for the authenticated user. Required before audience/hub operations on a team you're not currently on.

**Endpoint:** `PUT /api/internal/v2/teams/{teamHash}/switch`

**Auth:** Bearer token (JWT)

**Response:** Team object `{ id, hash, name, photo_url, owner_id, member_count }`

```bash
curl -s -X PUT "https://app.membership.io/api/internal/v2/teams/{teamHash}/switch" \
  -H "Authorization: Bearer $TOKEN"
```

**Notes:**
- `POST` and `GET` return 405 — only `PUT` works
- Team hash is 7 characters (Hashids: salt `App\Team` + `9585700294826959921206961169448946`, length 7)

---

## Security Assessment Summary

| Finding | Severity | Details |
|---|---|---|
| Hub hash not validated (IDOR) | **Medium** | Any string works in URL path; session determines data |
| Auth response leaks billing data | **High** | Chargebee IDs, subscription details, affiliate tokens returned to regular members |
| Verbose error messages | **Low** | Laravel file paths, build numbers, class names in stack traces |
| No rate limiting on auth | **Medium** | No throttling observed on login attempts |
| JWT tokens have no scopes | **Medium** | Empty scopes array — no granular permission control |
| JWT expiry ~1 year | **Low** | Long-lived tokens increase window of exposure if leaked |
| Bearer token works cross-subdomain | **Info** | Same token accepted on any *.membership.io subdomain |
| Moderation properly role-gated | **Good** | Regular members get 403 on all mod endpoints |
| Discussion edit/delete authorized | **Good** | Non-owners cannot modify others' posts |
| User enumeration not possible | **Good** | Same response for valid/invalid emails |
| XSRF properly session-bound | **Good** | Tokens cannot be reused across sessions |
| Hub members can't get v2 tokens | **Good** | Only team owners can authenticate to v2 API |
| Geo endpoint exposes IP/location | **Low** | Returns full geolocation for session holder |

---

## Mio VA discoveries — 2026-06-11

Corrections and confirmations from live probing with the owner bearer token (Brandon's account, owner id `66202`, team `66252` / hash `V53nWL8`). Used by the `/mio-va` agent.

### Platform-level auth is `/api/v2/*`, not only `/api/internal/v2/*`

The working owner bearer token authenticates against **`/api/v2/*`** directly (a JWT, `sub=66202`, `exp` ~2026-09). Many resources that the original doc placed under `/api/internal/v2/*` actually respond on `/api/v2/*`. Both prefixes coexist; resource location differs per endpoint.

| Method | Endpoint | Status | Notes |
|--------|----------|--------|-------|
| GET | `/api/v2/hubs` | 200 | All hubs on the account (12 for this account) |
| GET | `/api/v2/hubs/{hash}` | 200 | Single hub detail |
| GET | `/api/v2/me` | 200 | Owner profile, `current_team_id`, `current_team_hash`, quota, plan, onboard flags |
| GET | `/api/v2/audience` | 200 | All audience |
| GET | `/api/v2/files` | 200 | All files (large) |
| GET | `/api/v2/playlists` | 200 | All playlists |
| GET | `/api/v2/apps` | 200 | Connected apps |
| GET | `/api/internal/v2/segments` | 200 | **Segments live on `/api/internal/v2`, NOT `/api/v2`** (`/api/v2/segments` → 404) |
| GET | `/api/internal/v2/tags/audience` | 200 | **Tags live on `/api/internal/v2`** (`/api/v2/tags/audience` → 404) |
| GET | `/api/internal/v2/hubs` | 200 | Alt hubs list (also works) |
| — | `/api/v2/teams` | 404 | No such route; team switch is `PUT /api/internal/v2/teams/{hash}/switch` |
| — | `/api/v2/hubs/{hash}/pages` | 405 | Route exists but GET not allowed; hub pages are read via hub session at `/api/hub/{hash}/pages` |

**Rule of thumb:** try `/api/v2/{resource}` first; on 404 fall back to `/api/internal/v2/{resource}`.

### Build CRUD — confirmed by live create/edit/delete in Test Environment (KrplbarR18)

All verified with real calls; all probe artifacts were deleted afterward.

**Segments** — entirely on `/api/internal/v2`, single-item ops bind by **hash** (numeric id → 404):
| Method | Endpoint | Required | Result |
|--------|----------|----------|--------|
| GET | `/api/internal/v2/segments` | — | 200 list |
| POST | `/api/internal/v2/segments` | `title`, `logic` (`and`/`or`); `type`=`audience` | 201, returns `id`+`hash` |
| PUT | `/api/internal/v2/segments/{hash}` | — | 200 (edit) |
| DELETE | `/api/internal/v2/segments/{hash}` | — | 200 |

**Audience tags** — on `/api/internal/v2`:
| Method | Endpoint | Notes |
|--------|----------|-------|
| GET | `/api/internal/v2/tags/audience` | 200 list (`id,name,slug,type,audiences_count`) |
| PUT | `/api/internal/v2/tags/audience` | requires `tags` field — appears to be a **bulk set/manage** of the team's tag list. NOT executed during probing (potentially destructive — test carefully). |
| POST | `/api/internal/v2/tags/audience` | 405 not supported |
| — | create a tag safely | `POST /api/audience` with `tags:[names]` creates any missing tags as a side-effect |

**Pages** (per hub) — **create on `/api/v2`, edit/delete on `/api/internal/v2` (by hash).** Controller `app/Http/Controllers/Api/Hub/HubPageController.php`:
| Method | Endpoint | Required | Result |
|--------|----------|----------|--------|
| GET | `/api/internal/v2/hubs/{hub}/pages` | — | 200 list (`id,hash,type,is_homepage,page_layout,title`) |
| POST | `/api/v2/hubs/{hub}/pages` | `title` (+ optional `privacy` in PRIVACY_OPTIONS) | **returns 500 "Server Error" but the page IS created** — `PageResource` serialization / `ProcessPageRevision` dispatch fails *after* persist. Always GET-verify; treat 500 here as success. |
| PUT | `/api/internal/v2/hubs/{hub}/pages/{hash}` | — | 200 (edit). PATCH → 405. |
| DELETE | `/api/internal/v2/hubs/{hub}/pages/{hash}` | — | 200 |

`HubPageController` also exposes (routes not yet mapped): `duplicate`, `duplicateToHub`, `setHomepage`, `setParent`, `changePageType`, `revisions`, `rollbackRevision`. Default page types seen: `dashboard` (homepage), `onboarding`, `login`, `register`, `discussions`, `content`, plus custom `page`. *(TODO: extract `PRIVACY_OPTIONS` values.)*

**Hubs** — create/edit/delete all on `/api/v2`, by **hash**:
| Method | Endpoint | Required | Result |
|--------|----------|----------|--------|
| GET | `/api/v2/hubs` / `/api/v2/hubs/{hash}` | — | 200 |
| POST | `/api/v2/hubs` | `title` | 201, returns `id`+`hash` |
| PUT | `/api/v2/hubs/{hash}` | — | 200 (edit `title`, etc.) |
| DELETE | `/api/v2/hubs/{hash}` | — | 200 |

**Cross-cutting gotchas:** (1) prefix is per-resource and even per-verb — page create is `/api/v2`, page edit/delete are `/api/internal/v2`; (2) segments & pages bind single-item ops by **hash**, not numeric id; (3) **page-create 500 is a false failure** — verify by GET.

### Hub page building — sections (the "Customize" editor save path)

Page route registrations live in `routes/app_internal_api.v2.php` (mounted at `/api/internal/v2/hubs`):
`PUT /{hub}/pages/{page}` → `HubPageController@update`, plus `…/homepage` (setHomepage), `…/parent` (setParent), `POST …/pages/dashboard` (changePageType), `…/revisions` (GET list / POST rollback), `…/duplicate`, `…/duplicate-to-hub`. The web editor at `app.membership.io/hubs/{hash}/editor/pages/{pageHash}` calls this same endpoint.

**Building sections — confirmed working via bearer:**
- `PUT /api/internal/v2/hubs/{hub}/pages/{pageHash}` with a `sections` array. Declarative: missing/null = preserve, `[]` = delete all, else items without `id` are created / with `id` updated / omitted deleted (`SectionService::updateSections`).
- **Each section MUST include `page_id`** (numeric). `SectionService::add()` sets only `hub_id` — omit `page_id` and the section is orphaned (created but never attached to the page; silently invisible). This is the #1 gotcha.
- **The PUT response always reports `sections: []` even on success** — a false negative. Verify by reading sections through a **hub session** (`GET {hub-subdomain}/api/hub/{hub}/pages/{pageHash}/sections`); the bearer token cannot GET sections.

**Section fields** (`Arr::only` in `SectionService::update`): `type, page_id, parent_id, model_type, model_id, hidden, title, label, settings, segment_id, position` + synced relations `segment_ids`, `playlist_ids`, and nested `blocks`.
- `title` = rich-text ProseMirror doc as a JSON string; `label` = plain text.
- `settings` = styling JSON, e.g. `{"background":{"type":"custom-color","color":"#101828"},"textTheme":"dark","columns":1,"thumbnail":{...},"type":"playlist"}`.
- Observed `type` values from live hubs: `row`, `scroll` (others per bible: `grid`, `grid-file`, `url-card`).
- `model_type`/`model_id` reference content (`App\File`, `App\Playlist`); `segment_id`/`segment_ids` gate access; `parent_id`/`blocks` nest.

**Reading sections / hub structure requires a hub session** — bearer GET on `…/pages/{page}/sections` fails. Establish a session via **impersonation magic link** (each hub has a generated `hub-{id}.membership.io` subdomain; the magic link carries the correct host). Note: an impersonated member is role `member`, so it can READ but not run owner-only editor writes — section *writes* go through the bearer `/api/internal/v2` update route above, which passes `authorize('update',$hub)` for the owner token.

*Verified 2026-06-11 in Test Environment (KrplbarR18): created a `row` (#FF8800 bg) + `scroll` heading (#101828 bg, rich-text title), confirmed via session GET, cleaned up. Page-section privacy options: `members`, `private`, `public`.*

### Segmentation, tagging, media, segment-create — confirmed 2026-06-11

**Segment gating of sections (IMPORTANT):**
- The field that actually gates a section for members is the many-to-many **`segment_ids`** (array), synced to a pivot by `SectionService::update`. The **scalar `segment_id` does NOT gate** the member-facing API — a section with only `segment_id` set is still returned to non-members. Always gate with `segment_ids: [id,…]`.
- Gating is enforced **server-side** in `GET {hub-subdomain}/api/hub/{hub}/pages/{page}/sections`: a member receives only the sections whose `segment_ids` they qualify for. Verified: a member not in segment 39626 received only the ungated section; the `segment_ids:[39626]` section was omitted.
- **The hub OWNER bypasses all segmentation** — never validate gating as the owner. Use a real member session (an impersonation magic-link session is role `member` and respects gating).

**Audience tagging** (routes in `app_api.v2.php` under `/api/v2/audience` and `app_internal_api.v2.php` under `/api/internal/v2/tags`):
| Method | Endpoint | Notes |
|--------|----------|-------|
| POST | `/api/v2/audience/{id}/tags/attach` | body `{"tags":["name"]}` (creates missing tags) — 200 |
| POST | `/api/v2/audience/{id}/tags/detach` | body `{"tags":["name"]}` |
| POST | `/api/internal/v2/tags/audiences/bulk-attach` / `…/bulk-detach` | bulk |
| DELETE | `/api/internal/v2/tags/{tagId}` | delete a team tag (`TagController@destroy`) — 200 |
| — | `PUT /api/audience/{id}` with `tags` | does NOT reliably attach — use the attach endpoint instead |

**Segment create with conditions:** `POST /api/internal/v2/segments` with `groups:[{logic, conditions:[{condition:"tags", operator:"equals", value, tag_id, type:"standard"}]}]` → 201. Membership is computed **async** (`queued_at` / ProcessSegment) — poll the segment detail (`GET …/segments/{hash}` → `audiences`) until it populates. Edit/delete by **hash**.

**Media / files:** `POST /api/v2/files` requires `folder_id` + `source_url` (URL import) — **confirmed**: imports any public image/video/PDF/doc URL into a folder (`GET /api/folders` for ids); processes async; `DELETE /api/v2/files/{hash}`. `/api/internal/v2/files` is GET-only. Direct binary upload likely uses a separate presigned-S3 flow (not yet probed).

### Hub front-end auth (registration & login) — confirmed 2026-06-11

Routes (`routes/web/hubs.php`, served on the hub subdomain `hub-{id}.membership.io`):
| Method | Endpoint | Controller | Notes |
|--------|----------|-----------|-------|
| POST | `/api/hub/{hub}/register` | `RegisterController@register` | **email-only / passwordless** — validates `email` (+ optional `preview_only`), creates/attaches the audience and logs them in. No password is set at registration. |
| POST | `/api/hub/{hub}/auth` | `LoginController@login` | password login — `{"email","password"}` → 200 + audience (incl. `role`, `is_hub_owner`). Needs XSRF + session cookie from `GET {subdomain}/login` first. |
| POST | `/api/hub/{hub}/auth/magic` | `MagicLoginController@login` | passwordless magic login |
| POST | `/api/hub/{hub}/auth/forgot` / `/auth/reset` / `/auth/reset/check` | `ForgotPassword`/`ResetPassword` | set/reset password flow |
| PUT | `/api/hub/{hub}/auth/update` | `ResetPasswordController@update` | update password |

**True segmentation test (front-end login), verified end-to-end:** logged in as `brandon.b+1@membership.io` (role `member`, `is_hub_owner=false`) via `POST /api/hub/KrplbarR18/auth` on `hub-4yw4l182x7.membership.io`, then `GET …/pages/{page}/sections` → saw the ungated section + a section gated to a segment the member was in; the section gated (via `segment_ids`) to a segment they were NOT in was omitted. Confirms server-side gating respects a genuine member session. *(Standing test member: `brandon.b+1@membership.io` / `testtest`.)*

### Sandbox for build/test

The canonical write sandbox is now the **Test Environment** hub — `hash KrplbarR18`, `id 53911` (blank template). (The old `NEVenW3pMw` referenced above is actually the hub titled "Hub A".) Hub-member sessions for testing are obtained via **impersonation magic links** (Audience Impersonation section) rather than standalone test passwords.

---

*Last updated: 2026-06-11 (Mio VA discoveries appended; original body 2026-04-01)*
*Build/test sandbox: Test Environment / KrplbarR18 / id 53911*

## Hub sections — current palette vs legacy (2026-06-11)

Placeable section types come ONLY from the editor's "New Section" palette (`SelectType.vue`). Confirmed selector-key → stored `type`:
| Palette | stored type | notes |
|---|---|---|
| Columns | `row` | equal `column` blocks (size 50/50) → image/headline/text |
| Sidebars | `row` | **asymmetric** columns (e.g. size 66/33) — NOT `compact` |
| Scroll | `scroll` | `settings.type:"playlist"` + `playlist_ids:[id]` |
| Grid | `grid` | `settings.type:"custom"` |
| Feature | `feature` | image via `settings.thumbnail.url` + title |
| Search | `search` | settings: title/subtitle/searchPlaceholder/showTitle/showSubtitle |
| Carousel | `carousel` | child blocks `carousel-slide` (each `settings.thumbnail.url` + title) |

Block element types (inside a `column`): `column`, `image` (`settings.thumbnail.url`), `headline`, `text`.

**Legacy / deprecated (cannot add new — https://help.membership.io/changes-made-to-legacy-hub-sections):** `playlist`, `compact`, `cta`, `cta-grid`. The builder shows a "legacy hub section" banner for these. Replacements: Playlist→Scroll/Grid, CTA→Feature, Compact/CTA-Grid→Feature/Columns. Also `content-grid` is a system-page section, not placeable.

### Mio VA discoveries — 2026-06-12
| Method | Endpoint | Auth | Result | Notes |
|--------|----------|------|--------|-------|
| PUT | /api/internal/v2/hubs/{hash} | Bearer | 200 | **Theme/page settings write.** Send `{"theme": {...full theme object with your change...}}`. Returns 200 with the hub object (NOT a false-500 like menu_items). Preserve the whole `theme.settings` and edit the one nested key — confirmed other settings (activity/appearance/comments/discussions/file/progress/sections) survive. |

**Member Directory "Last Seen" / Activity (legacy hub):**
- API: `GET {hub-subdomain}/api/hub/{hub}/member/search` (→ `MemberDirectoryController@index`) returns `last_seen_at` for **every** member to **any** role (member or moderator) — no role gate (`HubAudienceResource` base payload). Only a member who has *blocked* you returns minimal data. Stats: `/stats/total-audience`, `/stats/total-online-audience`, `/stats/total-moderators`. Last-seen heartbeat: `POST /api/hub/{hub}/update-last-seen` (60s interval, paused while impersonating).
- **UI render is gated by a hub setting, NOT by role:** `theme.settings.pages.members.showLoginJoinDate` (default **false**) → editor toggle **"Show Last Seen"**; and `theme.settings.pages.members.showActivityOnProfile` (default **true**) → toggle **"Show Activity on Profile"**. Both in Hub editor → Pages → **Member Directory** settings (`Settings/Audience/Settings.vue`). With showLoginJoinDate off, cards show only the green "Online" dot, not the Last Seen date. Help: `set-up-your-member-directory` (Step 5).

### Mio VA discoveries — 2026-06-15 (Payments / Stripe — SECONDARY account, user 68667 / team W52xnrM)

Secondary account `brandon.b+stripe-testing@membership.io` (id 68667) has a live connected Stripe gateway. Payment work runs here, never on the primary (no gateway). Sandbox hub: **Mio VA Stripe Sandbox** `MPjvoMJRXn`/54242. 🔴 Never a live charge; coupon `FREE` always; prices/products only.

| Method | Endpoint | Auth | Result | Notes |
|--------|----------|------|--------|-------|
| GET | /api/v2/gateways | Bearer(sec) | 200 | connected Stripe gateway(s): id 3732, hash YA3mwBVrbX, type stripe, connect mode standard, acct acct_1SVwDjPaGRYFmbr0, country CA/CAD, charges_enabled+payouts_enabled |
| GET | /api/internal/v2/gateways | Bearer(sec) | 200 | same payload as /api/v2/gateways |
| GET | /api/internal/v2/hubs/{hub}/prices | Bearer(sec) | 200 | pricing tiers: items[] {type single|bundle, id, name, amount(cents), formatted, currency, interval, interval_count, stripe_id, member_count, is_free, is_default_free_tier, sync_status, is_archived}. Default Free tier auto-exists per hub. |
| POST | /api/internal/v2/hubs/{hub}/prices | Bearer(sec) | 422 | create a price/tier. Requires `pricing_model` field — exact enum UNCONFIRMED (standard/single/recurring/one_time/bundle/flexible all rejected). Needs builder network capture (Payments→Pricing→Add Price→Confirm). |
| POST | /api/v2/hubs | Bearer(sec) | 201 | created sandbox hub "Mio VA Stripe Sandbox" MPjvoMJRXn/54242 |
| GET | /api/internal/v2/segments | Bearer(sec) | 200 | **paid-access gating** = segment with condition `{condition:"plans", operator:"equals"|"not_equals", value:"<priceId>", type:"standard"}` → attach to section segment_ids. This is the "pay separately, same hub" loop. |

**Payment→access model:** Prices (tiers, synced to Stripe) → member subscribes → segment with `plans` condition (value = price numeric id) computes membership → section `segment_ids` gates content. Members manage subscription via Billing → Stripe Customer Portal (`/billing-portal`) without leaving the hub.

**Coupons:** created in Stripe, enabled via Payments→Billing Options→Enable Coupons. ⚠️ 100%-off only zeroes RECURRING subscriptions, NOT one-time products (Stripe limit) — for one-time/paid content grant free access via Contacts.

**404 (not at these paths):** /api/*/hubs/{hub}/products, /offers, /coupons, /subscriptions, /transactions, /orders, /checkout, /plans, /pricing, /billing, /paywalls. (Prices endpoint covers tiers; products/offers likely nested under it or named differently — probe + capture.)

### Mio VA discoveries — 2026-08-06 (member-facing search) · REWRITTEN 2026-10-26 from code + a dev test

| Method | Endpoint | Auth | Result | Notes |
|--------|----------|------|--------|-------|
| GET | `{hub-subdomain}/api/hub/{hub}/search/files?query=...` | member session | 200 | **The header/spotlight search bar's real backend** (not in the old "search" 404 list — that was probed on the wrong host). Superseded the earlier "not yet found" note. |

🛑 **SUPERSEDED 2026-10-26.** The 2026-08-06 note here said `search/files` "is not scoped to the hub" and "does not respect segment/section gating". Both are wrong as stated and drove bad answers on the Black Book thread (hub 37374). What the routed code does (`routes/web/hubs.php:195` → `SearchController@searchHubFiles`; `searchHubFilesV3` is routed nowhere) and what a dev test showed (fkw hub `nqj8rYlVvG`/3680, untagged member vs tagged member, 2026-10-26):

| Where the gate sits | Search hides it? | Hub file API `/api/hub/{hub}/file/{hash}` | Playlist route `/{playlist}/{file}` |
|---|---|---|---|
| Visibility on a section that shows a **playlist** (a Feature/Scroll tile) | ❌ no | 200 | 200 |
| Visibility on a tile that links to a **page** (the page's own sections ungated) | ❌ no, and the page itself loads its sections | 200 | 200 |
| Visibility on a section that shows **one video** (`model_type = App\File`) | ✅ yes | 404 | n/a |
| **Segment Access on the playlist itself** (Content → playlist → Segment Access = `PUT /api/v2/playlists/{hash} {"segment_ids":[…]}`) | ✅ yes | ⚠️ still 200 | 404 |

- **Scope:** search covers the hub's own playlists (`playlists.hub_id`, published, `privacy=members`, playlist segments checked — `Playlists.php:52-56`) OR its single-video sections, then subtracts `HubSectionSingleFileVisibilityService::getRestrictedFileIds` (File-type sections only) plus unpublished/scheduled `hub_file` rows. It is hub-scoped. A file "never attached to the hub" turning up means it sits in a hub-owned playlist that isn't placed on any page.
- **Customer fix (proven on dev):** put the Segment on the **playlist** (Segment Access), or on a **single-video** section's Visibility. Visibility on a playlist tile or a page-link tile only hides the tile.
- **Still open after that fix:** the direct file API passes `HubPolicy::viewFile` (it only checks the file is in *some* hub playlist, no segment check), and `/nested/file/{hash}/embed` serves the player + stream to anyone, even logged out, when the file's library Privacy is Public (the default; that route follows file embed privacy, not hub gating). Gating controls discovery, not a known link.
- **Engineering gaps (Jira-worthy):** (1) `getRestrictedFileIds` ignores gated Playlist-type sections; (2) `HubPolicy::viewFile` ignores playlist Segment Access. Page-link tiles are configuration, not a bug.
- Old repro fixtures on KrplbarR18 (segment `PKA3NED`/40675, page `Pper7`) predate this; don't cite them as proof of the old claim.

🔴 **CONFIRMED PLATFORM GAP #2 — per-card segment gating inside Grid/Scroll is accepted but NOT enforced (repro'd 2026-08-07, same thread):** A `grid` section's child `grid-file` blocks accept `segment_ids` in the PUT payload and it **persists** (readback via bearer `?include[]=sections&include[]=sections.model` shows the block's own `segments[]` populated). But the **member-facing** `GET {hub-subdomain}/api/hub/{hub}/pages/{page}/sections` does **NOT** filter on a nested block's `segment_ids` — only the top-level section row's `segment_ids` is enforced. Verified via impersonation: test member (not in the segment) still received both the gated and ungated card in the same Grid section. Same mechanism applies to Scroll sections bound to a playlist (`settings.type:"playlist"` + `playlist_ids`) — a playlist renders as one atomic unit with no per-file gating surface at all. **Net effect: there is no supported way to segment-gate an individual file/card within a Grid or Scroll section.** The only enforced gating unit is the whole SECTION. To drip/gate individual pieces of content, each piece must be its OWN section (one Feature section per file — see the Sequential Drip Demo pattern, page `veNL5`), not a card inside a shared Grid/Scroll. Separately confirmed: **playlists DO have a `segments` relation** (`GET /api/internal/v2/playlists/{hash}?include[]=segments` returns a `segments[]` array, empty by default) — this is the field the teammate's suggested fix ("assign each playlist to its appropriate segment") would write to, and playlist-level segments ARE enforced: verified 2026-10-26 on dev, a playlist with Segment Access disappears from `search/files`, from the sections bound to it, and from the playlist route for a member outside the segment (see the table above). Repro left live on KrplbarR18: page "ZZ Card-Level Segment Test" (hash `DmzX3`, id 412477), reusing segment `PKA3NED`/40675.

### Mio VA discoveries — 2026-06-15 (Payments, part 2 — price-create + billing-options CONFIRMED via builder captures)

| Method | Endpoint | Auth | Result | Notes |
|--------|----------|------|--------|-------|
| POST | /api/internal/v2/hubs/{hub}/prices | Bearer(sec) | 201 | **CREATE shape ≠ read shape.** Body: `{name, <X>_amount, pricing_model}`. `pricing_model` ∈ **monthly**(monthly_amount) / **annual**(annual_amount) / **lifetime**(lifetime_amount). lifetime → response type "one_time". amounts in CENTS. Response wrapper: `{success, products_created, prices:[{id, price_id, product_id, type, interval, amount, currency, requires_stripe_sync, stripe_synced_at}], sync_status:"queued"}`. Stripe sync ASYNC (pending→synced). **Currency from the gateway** (CAD here), not the request. yearly/one_time/single/bundle/flex REJECTED. Bundle/flexible create payload still TBD. |
| PUT | /api/internal/v2/hubs/{hub}/billing-options | Bearer(sec) | 200 | Enable payments/coupons/portal. Body `{enabled, coupons, billingPortalEnabled, allowPlanSwitch, allowCancelation}` (all bool). `coupons:true` = "Enable Coupons". Echoes saved object. |
| DELETE | /api/internal/v2/hubs/{hub}/prices/{priceId} | Bearer(sec) | 200 | **Archives** the price (does NOT hard-delete) — response `{success, message:"Price archived successfully", action_taken:"archived", has_subscribers}`. Archived price disappears from the `GET .../prices` list and its single-price `GET .../prices/{id}` 404s ("No query results"), but the Stripe object itself is only archived, not destroyed. Confirmed 2026-07-15 on `MPjvoMJRXn` (orphaned duplicate "Pro Monthly" price, 0 subscribers). ⚠️ `PUT .../prices/{id}` with `{"is_archived":true}` or `{"archived":true}` returns `{success:true}` but does **NOT** actually set the archived flag (re-GET still shows `is_archived:false`) — PUT only patches name/amount-type fields; DELETE is the real archive action. A price with `has_purchases:true`/`subscriber_count>0` comes back `can_delete:false` in its metadata — untested whether DELETE actually rejects it (didn't attempt since the target price here had 0 subscribers; the surviving price had 1). |

**⚠️ Stripe currency-collision gotcha:** a single Stripe customer cannot mix currencies. Registering/checking out with an email that already has a subscription on the same hub network in a different currency throws *"You cannot combine currencies on a single customer…"*. Gateway is CAD; some fixture prices are USD → use a fresh email per currency.

**Confirmed pricing_model enum:** monthly, annual, lifetime (+ "free" auto-tier per hub). Unconfirmed: bundle/flexible (monthly+annual pair).

### Mio VA discoveries — 2026-06-15 (Payments, part 3 — checkout CONFIRMED via capture)

| Method | Endpoint | Auth | Result | Notes |
|--------|----------|------|--------|-------|
| POST | {hub-subdomain}/api/hub/{hub}/checkout | Hub session | 200 | Body `{"price_id": <numericPriceId>}`. Returns a Stripe-hosted Checkout URL. 🛑 Completing requires a credit card on Stripe's page = MANUAL; gateway is LIVE so a real charge. API can INITIATE but not COMPLETE a purchase. e.g. POST https://hub-q6xzkr1jxm.membership.io/api/hub/MPjvoMJRXn/checkout {price_id:190466}. |

Sandbox MPjvoMJRXn subdomain = `hub-q6xzkr1jxm.membership.io`.
**Implication:** headless paid-access testing must use a FREE-ACCESS GRANT (Contacts), not checkout. Grant endpoint not yet found (/free-access, /grant-access, hub /subscriptions all 404) — needs a builder capture.

### Mio VA discoveries — 2026-06-15 (feature-gap probe)
| Method | Endpoint | Auth | Result | Notes |
|--------|----------|------|--------|-------|
| GET  | /api/internal/v2/hubs/{hub}/pages/{page}/revisions | Bearer | 200 | page revision history: [{revision_id, created_at, revision_group_id, is_current}] |
| POST | /api/internal/v2/hubs/{hub}/pages/{page}/revisions | Bearer | — | rollbackRevision (revert page to a revision — NOT executed; mutates page) |
| POST | /api/internal/v2/hubs/{hub}/pages/{page}/duplicate | Bearer | 201 | needs {"title"}; copies ALL sections/blocks (buttons incl.). Returns new page hash/id |
| POST | /api/internal/v2/hubs/{hub}/pages/{page}/duplicate-to-hub | Bearer | — | duplicate a page into another hub (payload TBD — likely {hub_id/title}) |
| POST | /api/internal/v2/hubs/{hub}/duplicate | Bearer | — | duplicate a whole hub (HubController@duplicate; HubDuplicateService rewrites mio-hub-switcher/file/media refs) |
| POST | /api/internal/v2/playlists/{playlist}/duplicate | Bearer | — | duplicate a playlist |
| GET  | /api/internal/v2/transcriptions/languages | Bearer | 200 | 47 transcription languages (US English, etc.) |
| PUT  | /api/internal/v2/transcriptions/languages | Bearer | — | set default transcription language |
| GET  | /api/internal/v2/transcriptions/{file} | Bearer | — | a file's transcription (⚠️ real library content) |
| PUT  | /api/internal/v2/transcriptions/{file} | Bearer | — | edit transcription text/timing (⚠️ real content) |
| GET/POST | /api/internal/v2/transcriptions/{file}/versions | Bearer | — | transcript version history + revert |
| POST | /api/internal/v2/files/{file}/srt | Bearer | — | CaptionController@uploadSrt — replace transcription with an SRT |
| GET/POST/PUT/DELETE | /api/internal/v2/vocabularies[/{language}] | Bearer | 200 (GET) | custom transcription vocabulary (phrases[], language, state) |
| PUT | /api/transcriptions/{fileHash} | Session (web/v1) | 200 | **Live editor save.** Full-doc: `{"data":"<stringified prosemirror doc>"}` (sync putEditorFile → persists, incl case-only). Incremental: `{"data":"<RFC-6902 json-patch>","type":"json-patch","versionId":"<base>"}` → async `TranscriptUpdateJob` (queue `transcript-update`), 200 returns BEFORE job runs. ⚠️ `TranscriptionFileRepository::putEditorFile` applies the patch against the **client-supplied** S3 `versionId` with **NO concurrency check** → stale-base clobber (consecutive saves overwrite each other). See [[reference_transcript_editor_stale_version_bug]]. |
| GET | /api/transcriptions/{fileHash}/versions | Session/Bearer | 200 | version list `[{versionId,fileSize,isLatest,isCurrent,dateModified,transcriptId,isProofread}]` — use to spot a stale-base save (patch versionId ≠ head). |

**Free-access grant (paid tier without charge) — RESOLVED NEGATIVE:** there is NO hub/internal API to put a member on a paid price for free. `audience_price` (the table `plans`-gated segments check) is written ONLY by Stripe sync services (`SyncSubscriptionService`), Stripe `WebhookHandler` (checkout/payment_intent), or Nova actions. `AudienceHubController@attach` (`POST /api/audience/{hash}/hubs/attach {hubs:[id]}`) always assigns the DEFAULT FREE tier (SRCH-7587) and takes no price. ⇒ Headless paid-access testing is impossible via API; it's Nova-only (hands-off) or a real Stripe checkout (FREE coupon zeroes recurring only).

### Plan entitlements (Chargebee) — 2026-06-16
| Method | Endpoint | Auth | Result | Notes |
|--------|----------|------|--------|-------|
| GET | /api/internal/v2/chargebee/plans?include[]=item&include[]=item.features | Bearer (team.billingaccess) | 200 | All plan/addon price rows w/ `item.features` = entitlements. Filter `item_type=='plan'`, dedupe by `item.name`. Switch features → `pivot.value`="true"; quantity → quota string. Current: start(29)/grow(49)/scale(52); legacy business/pro/basic grandfathered. |
| GET | /api/internal/v2/chargebee/plans/{chargebeeItemPrice} | Bearer | — | single plan (ChargebeeController@show) |

Runtime gate = team `chargebee_permissions` (`canDo()`), middleware `chargebee.permission:{key}` → 403. Grow+ keys: `segmenting`, `hub-switcher`, `audience-attributes`, `achievements`, `download-transcriptions`, `automatic-importing`, `custom-email-host`, `custom-hub-onboarding`, `playlist-automation/schedule`, `replace-file`, `iframes`, `hub-labels`. Scale-only: `custom-css`, `webhooks`, `premium-templates`. AI (`copilot`/`searchie-ai`/`wisdom-*`) = Start base. See mio-va.md → PLAN ENTITLEMENTS for the plan-gap-chart workflow.

### Theme / Custom CSS — 2026-06-16
| Method | Endpoint | Auth | Result | Notes |
|--------|----------|------|--------|-------|
| PUT | /api/internal/v2/hubs/{hash} (body: full `theme`) | Bearer | 200 | Hub appearance/theme. `theme.settings` bag: appearance/colors/fonts/background/darkMode/sections/pages/customCss/etc. Pull-modify-resend full theme. |
| — | theme.settings.customCss (string) | — | confirmed | Hub-level global custom CSS; SPA injects to <style>. Per-section/element CSS also exists (section/element-event-customCSS, `canEditCss`). ⚠️ Entitlement `custom-css` = SCALE-ONLY. |

### Mio VA discoveries — 2026-07-02 (free trials — CONFIRMED NEGATIVE)
Free trials are **NOT natively supported**. Evidence: help `can-i-offer-a-free-trial-to-my-hub-audience` states "Membership.io doesn't yet include a native option for offering Hub free trials"; price read (`GET /api/internal/v2/hubs/{hub}/prices` + `/prices/{id}`) has **no trial field**; `POST /api/internal/v2/hubs/{hub}/prices` with `trial_period_days`/`trial_days`/`trial` → all **silently dropped** (200, price created w/o any trial concept — probe id 192588 on MPjvoMJRXn). Platform-recommended trial workarounds: 100%-off coupon (recurring only, no auto-convert to paid), free tier/product, or manual complimentary access via Contacts. A trial ≠ a coupon (separate Stripe objects, can coexist) but the platform's own checkout doesn't pass a trial, so a Stripe-side trial is bypassed for hub signups.

### Mio VA discoveries — 2026-07-02 (FREE TRIAL mechanism — PROVEN via restricted live Stripe key)
Verified directly against the secondary account's live Stripe (`acct_1SVwDjPaGRYFmbr0`, sandbox hub MPjvoMJRXn):
- **Native hub checkout passes NO trial.** Every membership.io-created Checkout Session has `subscription_data = null` (+ `allow_promotion_codes=true`). The platform never sets `trial_period_days`, and has no native trial UI → members can't get a trial through the normal register/checkout flow.
- **Stripe coupons cannot be day-scoped.** Account coupons are `repeating/1-month` and `forever`; Stripe `duration` is only once / N-months / forever. A "2-day"/"7-day coupon" is not a real coupon — a day-scoped free window is a **trial** (`trial_period_days`), a separate object from coupons (they coexist → no "two coupons" clash).
- **Stripe Prices are immutable** — can't add a trial to an existing plan price; and membership.io is **local-first source of truth** for prices (`platform_managed_by: membership.io`, `sync_source: local_first`), so a Stripe-side price add won't appear in the hub. ⇒ "adding a trial in Stripe" to an existing membership.io plan does not flow into hub signups.
- **✅ WORKING PATH = Stripe Payment Link with a free trial.** `POST /v1/payment_links` with `subscription_data[trial_period_days]=7` + `allow_promotion_codes=true` → link honors the trial; the platform webhook grants hub access by email on the resulting subscription (same payment-link workaround already documented). Pre-existing 1-day-trial subs on this account came from exactly this (product "…with payment link", empty sub metadata). Built demo: `plink_1TomjVPaGRYFmbr08oIjNZ7y` → https://buy.stripe.com/4gM3cx0hfaaK45t1CE5J60n (price_1TibI8, sandbox MPjvoMJRXn).

### Custom email host (ESP / SMTP) settings — READ (confirmed 2026-11-19)
`GET /api/internal/v2/hubs/{hub}?include[]=esp` → `data.esp` = `{is_enabled, mail_host, mail_port, mail_encryption, mail_username, mail_password, mail_from_email, mail_from_name, mail_reply_to, credentials_failed_at, updated_at}` (null when the hub's Settings → Emails → Email Configuration was never saved). `is_enabled` = the **Custom Host** toggle. The plain hub read does NOT carry these fields (`mail_*` are on the ESP relation, not the hub), and `include[]=mailer`/`mailSettings` 400. Works through `owner-read.mjs --get 'hubs/{hub}?include[]=esp'` (allowlisted). Front-end model: hub `esp` attr in app-2.0.js.
