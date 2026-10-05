// Third-party apps membership.io connects to, what our code actually uses from each, how
// customers describe a breakage, and where each vendor publishes changes and outages.
// Used by integrationWatch.js (Brandon, 2026-10-05): "identify if it's a Zoom issue/API
// update or if it's something we need to check on our end".
//
// `code` paths are in searchie-inc/searchie (read with github-ro). `uses` is what the code
// calls, read from the source on 2026-10-05; keep it current when the code changes.
// `watch` narrows vendor feeds to changes that could touch what we use. `notes` are facts
// a bug check needs and can't get from the vendor (our own known causes).

// Remote-sync plumbing shared by every content import: a change here hits all of them.
const SYNC_CORE = [
  "app/Console/Commands/SyncFiles.php",
  "app/Services/RemoteSources/RemoteSource.php",
  "app/Services/ConnectionService.php",
  "app/Jobs/ProcessFileToMedia.php",
  "app/Listeners/File/FileCreatedAutoProcess.php",
  "app/Models/Folder.php",
];
const BREAKING = /deprecat|sunset|end[- ]of[- ]life|\beol\b|breaking|removed|no longer|retire|discontinu|migrat|require|reject|must|will stop|shut ?down|upcoming change/i;

const integrations = [
  {
    key: "zoom", name: "Zoom", area: "content import",
    code: ["app/Services/RemoteSources/ZoomRemoteSource.php", "app/Providers/Socialite/ZoomProvider.php", "app/Http/Controllers/Auth/ZoomController.php", ...SYNC_CORE],
    uses: "OAuth user app. Lists recordings with GET api.zoom.us/v2/users/me/recordings (page_size 300, one call per month, 36 months back); downloads each recording's MP4 download_url with ?access_token= in the query string; refreshes tokens through ConnectionService.",
    tickets: /\bzoom\b/i,
    symptoms: /import|sync|record|upload|connect|library|missing|not (showing|appearing|coming)|failed/i,
    watch: /record|download|oauth|token|scope|rate.?limit|users\/me|webhook|marketplace|rest api|api\b/i,
    sources: [
      { id: "zoom-status", type: "statuspage", url: "https://status.zoom.us/api/v2/summary.json", components: /^(REST API|Cloud Recording|Recordings?|Recording Service|Integration \(API\/Webhook\)|Marketplace|Developer Platform \(APIs\/Webhooks\)|Webhooks)$/i, incidentName: /record|\bapi\b|webhook|marketplace|oauth|integration/i },
      // Zoom posts every product's changes here; recordings live under Meetings.
      { id: "zoom-changelog", type: "discourse", url: "https://devforum.zoom.us/c/changelog/l/latest.json", base: "https://devforum.zoom.us/t/", titleFilter: /^Changelog: (Meetings|Upcoming change|Marketplace|Developer Platform|Platform|OAuth|Authorization|Webhooks?|API)\b/i },
    ],
    notes: [
      "fetchFiles() catches every exception and returns an empty list, so a failed token refresh or a Zoom API error never reaches Sentry. It shows up only as \"no new recordings\".",
      "Since Sep 4, 2026 (SRCH-7660), folders with auto-import off get no scheduled fetch. New recordings appear only after a manual Sync or a reconnect, which is why \"disconnect and reconnect fixes it\" and the ticket comes back a week later.",
      "SRCH-7690 (live Sep 21, 2026): renaming a folder or reconnecting Zoom silently switched auto-import off. Folders hit before the fix stay off until restored (SRCH-7692 folders:restore-auto-sync).",
      "Zoom has rejected tokens in URL query strings since Feb 14, 2023, yet our download appends ?access_token= and was still working on 2026-10-05 (Loki: ffprobe reading ssrweb.zoom.us replay URLs). If downloads start failing with 401/403, this is the first suspect.",
    ],
  },
  {
    key: "meta", name: "Instagram / Facebook", area: "content import",
    code: ["app/Services/RemoteSources/InstagramRemoteSource.php", "app/Services/RemoteSources/FacebookRemoteSource.php", "app/Providers/Socialite/FacebookProvider.php", ...SYNC_CORE],
    uses: "Instagram media through the Meta Graph API, pinned to graph.facebook.com/v18.0. Facebook video import was disabled in 2023 (SRCH-1431).",
    pinned: { metaGraph: "v18.0" },
    tickets: /\b(instagram|facebook|\binsta\b|reels?)\b/i,
    symptoms: /import|sync|connect|missing|not (showing|appearing)|reel|video|post/i,
    watch: /graph api|instagram|version|permission|token|media|reels?|deprecat|webhook/i,
    sources: [
      { id: "meta-versions", type: "metaVersions", url: "https://developers.facebook.com/docs/graph-api/changelog/versions/" },
      { id: "meta-blog", type: "feed", url: "https://developers.facebook.com/blog/feed/" },
    ],
    notes: ["Graph API v18.0 expired January 26, 2026. Meta now silently upgrades our calls to the oldest live version, so field or permission changes in that version apply to us without any code change."],
  },
  {
    key: "youtube", name: "YouTube", area: "content import",
    code: ["app/Services/RemoteSources/YoutubeRemoteSource.php", "app/Services/RemoteSources/NonOAuthYoutubeRemoteSource.php", "app/Providers/Socialite/YoutubeProvider.php", ...SYNC_CORE],
    uses: "YouTube Data API v3 through OAuth (channel uploads), plus a non-OAuth importer for public links.",
    tickets: /\byou ?tube\b/i,
    symptoms: /import|sync|connect|missing|not (showing|appearing)|video|channel|quota/i,
    watch: /data api|quota|oauth|token|playlist|upload|channel|video|deprecat/i,
    sources: [{ id: "youtube-revisions", type: "page", url: "https://developers.google.com/youtube/v3/revision_history" }],
    notes: [],
  },
  {
    key: "google-drive", name: "Google Drive", area: "content import",
    code: ["app/Services/RemoteSources/GoogleDriveRemoteSource.php", "app/Providers/Socialite/GoogleDriveProvider.php", ...SYNC_CORE],
    uses: "Google Drive API v3 files list and download through OAuth.",
    tickets: /\b(google drive|gdrive|g drive)\b/i,
    symptoms: /import|sync|connect|missing|not (showing|appearing)|folder|video/i,
    watch: /drive|files|oauth|scope|thumbnail|download|deprecat/i,
    sources: [{ id: "google-workspace-status", type: "googleStatus", url: "https://www.google.com/appsstatus/dashboard/incidents.json", products: /google drive/i }],
    notes: ["Drive auto-sync skips files with no thumbnail (hasThumbnail=false), which looks like \"some videos never import\"."],
  },
  {
    key: "vimeo", name: "Vimeo", area: "content import",
    code: ["app/Services/RemoteSources/VimeoRemoteSource.php", ...SYNC_CORE],
    uses: "Vimeo API (OAuth) video list and download.",
    tickets: /\bvimeo\b/i,
    symptoms: /import|sync|connect|missing|not (showing|appearing)|video|download/i,
    watch: /api|oauth|token|download|video|scope|rate|deprecat/i,
    sources: [
      { id: "vimeo-status", type: "statuspage", url: "https://www.vimeostatus.com/api/v2/summary.json", components: /api|upload|video|playback|transcod/i, incidentName: /\bapi\b|upload|video|playback/i },
      { id: "vimeo-changelog", type: "page", url: "https://developer.vimeo.com/api/changelog" },
    ],
    notes: [],
  },
  {
    key: "dropbox", name: "Dropbox", area: "content import",
    code: ["app/Services/RemoteSources/DropboxRemoteSource.php", ...SYNC_CORE],
    uses: "Dropbox API v2 (api.dropboxapi.com) file list and download, OAuth with refresh tokens.",
    tickets: /\bdropbox\b/i,
    symptoms: /import|sync|connect|missing|not (showing|appearing)|folder|video/i,
    watch: /api|oauth|token|refresh|scope|files|deprecat/i,
    sources: [
      { id: "dropbox-status", type: "statuspage", url: "https://status.dropbox.com/api/v2/summary.json", components: /api|sync|file|web/i, incidentName: /\bapi\b|sync|file/i },
      { id: "dropbox-blog", type: "feed", url: "https://dropbox.tech/feed" },
    ],
    notes: [],
  },
  {
    key: "onedrive", name: "OneDrive", area: "content import",
    code: ["app/Services/RemoteSources/MicrosoftGraphRemoteSource.php", ...SYNC_CORE],
    uses: "Microsoft Graph v1.0 /me/drive/items, OAuth through login.microsoftonline.com.",
    tickets: /\b(onedrive|one drive|sharepoint)\b/i,
    symptoms: /import|sync|connect|missing|folder|video/i,
    watch: /drive|driveitem|files|onedrive|sharepoint|v1\.0|deprecat/i,
    sources: [{ id: "msgraph-changelog", type: "feed", url: "https://developer.microsoft.com/en-us/graph/changelog/rss", maxBytes: 600000 }],
    notes: [],
  },
  {
    key: "wistia", name: "Wistia", area: "content import",
    code: ["app/Services/RemoteSources/WistiaRemoteSource.php", ...SYNC_CORE],
    uses: "Wistia API v1 (api.wistia.com/v1) media list.",
    tickets: /\bwistia\b/i, symptoms: /import|sync|connect|missing|video/i,
    watch: /api|token|media|deprecat/i,
    sources: [{ id: "wistia-status", type: "simpleStatus", url: "https://status.wistia.com/api/v2/summary.json" }],
    notes: [],
  },
  {
    key: "tiktok", name: "TikTok", area: "content import",
    code: ["app/Services/RemoteSources/TikTokRemoteSource.php", "app/Providers/Socialite/TikTokProvider.php", ...SYNC_CORE],
    uses: "TikTok Open API v2 (open.tiktokapis.com/v2) video list, OAuth.",
    tickets: /\btik ?tok\b/i, symptoms: /import|sync|connect|missing|video/i,
    watch: /video|list|oauth|token|scope|v2|deprecat/i,
    sources: [{ id: "tiktok-changelog", type: "page", url: "https://developers.tiktok.com/doc/changelog" }],
    notes: [],
  },
  {
    key: "stripe", name: "Stripe", area: "payments",
    code: ["app/Services/PaymentGateway", "app/Services/Stripe", "app/Providers/Socialite/StripeProvider.php"],
    uses: "Stripe Connect for hub checkout, subscriptions, prices and webhooks.",
    tickets: /\bstripe\b/i, symptoms: /payment|charge|checkout|connect|webhook|subscription|invoice|tax/i,
    watch: /api|webhook|checkout|connect|subscription|deprecat/i,
    sources: [{ id: "stripe-status", type: "stripeStatus", url: "https://status.stripe.com/current" }],
    notes: [],
  },
  {
    key: "zapier", name: "Zapier", area: "automation",
    code: [], uses: "The membership.io Zapier app (triggers and actions on audiences, tags, purchases).",
    tickets: /\bzapier\b|\bzap\b/i, symptoms: /trigger|action|zap|not (working|firing)|connect|error/i,
    watch: /platform|trigger|action|auth|deprecat/i,
    sources: [{ id: "zapier-status", type: "statuspage", url: "https://status.zapier.com/api/v2/summary.json", components: /.*/, incidentName: /.*/ }],
    notes: [],
  },
  {
    key: "openai", name: "OpenAI", area: "AI features",
    code: ["app/Services/OpenAi", "app/Services/Copilot"],
    uses: "OpenAI API for AI Chat (Copilot), content generation and suggestions.",
    tickets: /\b(ai chat|copilot|ai assistant|chatbot)\b/i, symptoms: /not (working|answering|responding)|error|wrong|slow/i,
    watch: /deprecat|model|retire|shut ?down|api/i,
    sources: [{ id: "openai-status", type: "statuspage", url: "https://status.openai.com/api/v2/summary.json", components: /^(Chat Completions|Responses|Embeddings|Moderations|Files|Batch)$/i, incidentName: /\bapi\b|completions|responses|embeddings/i }],
    notes: [],
  },
  {
    key: "chargebee", name: "Chargebee", area: "our billing",
    code: ["app/Services/Chargebee"], uses: "Chargebee for membership.io's own subscriptions, plans and entitlements.",
    tickets: /\bchargebee\b|\binvoice\b|\bbilling\b/i, symptoms: /charge|card|invoice|payment|plan/i,
    watch: /api|webhook|deprecat/i,
    sources: [{ id: "chargebee-status", type: "statuspage", url: "https://status.chargebee.com/api/v2/summary.json", components: /api|webhook|checkout|billing/i, incidentName: /\bapi\b|webhook|checkout|billing|invoice/i }],
    notes: [],
  },
  {
    key: "app-stores", name: "Apple App Store / Google Play", area: "mobile apps",
    code: ["app/Services/MobileAppBuild"], uses: "Branded mobile app builds submitted to the App Store and Google Play.",
    tickets: /\b(app store|apple|testflight|google play|play console|app review|rejection|rejected)\b/i, symptoms: /reject|review|guideline|submit|build|publish/i,
    watch: /app review|guideline|app store connect|submission|requirement|deadline|sdk|xcode/i,
    sources: [{ id: "apple-news", type: "feed", url: "https://developer.apple.com/news/rss/news.rss" }],
    notes: [],
  },
];

const byKey = (k) => integrations.find((i) => i.key === String(k).toLowerCase() || i.name.toLowerCase() === String(k).toLowerCase());

module.exports = { integrations, byKey, BREAKING, SYNC_CORE };
