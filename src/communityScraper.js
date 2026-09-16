// Community reader — ported from KibanaToolUI backend/routes/community.js and
// adapted from an Express route into a reusable scraper. Internal-API only (no DB),
// so it's tablet-safe. Reuses the same hub, categories, auth, and body parsing.

const axios = require("axios");

const COMMUNITY_BASE = "https://community.membership.io";
const HUB_PATH = "/api/hub/gVJ4wv5Rxb";
// Post attachments (screenshots/videos/files) are NOT in the feed body — they live
// only on the single-post SHOW endpoint's `attachments` relation, and that endpoint
// is scoped to the post's OWN hub hash (not the aggregator HUB_PATH above). For the
// Membership.io Community (hub 30051) that hash is 54V7rOaR3m. Segment-gated spaces
// (e.g. VIP Room) 404 unless the scraper account is a member of the segment.
const SHOW_HUB_HASH = process.env.COMMUNITY_SHOW_HUB_HASH || "54V7rOaR3m";
const ATTACH_INCLUDE = "include[]=attachments&include[]=embeds";
// Which Spaces to mirror. Empty/unset = ALL Spaces the scraper bot can see
// (it is a hub moderator, so the discussions feed also returns segment-gated
// Spaces such as Mobile App Bootcamp that the Spaces sidebar hides from it).
const CATEGORY_IDS = String(process.env.COMMUNITY_CATEGORY_IDS || "")
  .split(",").map((x) => Number(x.trim())).filter((n) => n && !Number.isNaN(n));
const MAX_PAGES = 6;
const MAX_POSTS = 50;
const SESSION_TTL = 23 * 60 * 60 * 1000; // 23h

function parseCookies(setCookieHeaders, jar = {}) {
  (setCookieHeaders || []).forEach((header) => {
    const [pair] = header.split(";");
    const eqIdx = pair.indexOf("=");
    if (eqIdx > 0) jar[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
  });
  return jar;
}

function buildCookieStr(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
}

// "Our team" detection (from KibanaToolUI): moderator, team member, or a
// Membership.io staff display name.
function isStaff(audience) {
  audience = audience || {};
  return !!(
    audience.is_moderator ||
    audience.is_team_member ||
    (typeof audience.name === "string" && audience.name.includes("@ Membership.io"))
  );
}

function extractBodyText(body) {
  try {
    const doc = typeof body === "string" ? JSON.parse(body) : body;
    const texts = [];
    (function walk(node) {
      if (!node) return;
      if (node.type === "text" && node.text) texts.push(node.text);
      if (node.type === "mention" && node.attrs && node.attrs.label) texts.push(`@${String(node.attrs.label).trim()}`);
      if (Array.isArray(node.content)) node.content.forEach(walk);
    })(doc);
    return texts.join(" ").trim();
  } catch {
    return "";
  }
}

// Mentions are ProseMirror nodes carrying the mentioned member's audience HASH:
//   {"type":"mention","attrs":{"id":"NenwglrBWon9B","label":"Lyanne Campbell"}}
// The reply resource also exposes `mentioned_audiences` (with numeric ids), but
// the top-level comment resource does NOT — so we always parse the body too.
function extractMentionHashes(body) {
  try {
    const doc = typeof body === "string" ? JSON.parse(body) : body;
    const out = [];
    (function walk(node) {
      if (!node) return;
      if (node.type === "mention" && node.attrs && node.attrs.id) out.push(String(node.attrs.id));
      if (Array.isArray(node.content)) node.content.forEach(walk);
    })(doc);
    return out;
  } catch {
    return [];
  }
}

// Normalize one attachment from the show endpoint's `attachments` relation.
//   {id, file_name, mime_type, url, type:"image"|"video"|..., size, poster,
//    optimized_image:{big,small}}  →  a flatter shape the callers use.
function normalizeAttachment(a) {
  a = a || {};
  const opt = a.optimized_image || {};
  return {
    id: a.id,
    fileName: a.file_name || `attachment-${a.id}`,
    mime: a.mime_type || "",
    type: a.type || (String(a.mime_type || "").split("/")[0] || "file"),
    size: a.size || 0,
    url: a.url || null,                 // full-resolution original (may contain spaces)
    small: opt.small || null,
    big: opt.big || null,
    poster: a.poster || null,
    isImage: a.type === "image" || /^image\//.test(a.mime_type || ""),
  };
}

// Shared normalizer for a comment or a reply.
function normalizeComment(c, parentHash = null) {
  return {
    id: c.hash || String(c.id),
    hash: c.hash,
    numericId: c.id,
    parentId: c.parent_id || null,
    parentHash,
    bodyText: extractBodyText(c.body),
    authorName: (c.audience || {}).name || "Unknown",
    // null when the member never uploaded one (has_photo:false) — the mirror
    // falls back to a neutral placeholder rather than the app's own icon.
    authorPhoto: (c.audience || {}).photo || null,
    audienceId: c.audience_id != null ? String(c.audience_id) : String((c.audience || {}).id || ""),
    audienceHash: (c.audience || {}).hash || null,
    createdAt: c.created_at,
    isModerator: isStaff(c.audience),
    // Numeric ids when the resource provides them, plus hashes parsed from the body.
    mentionedIds: (c.mentioned_audiences || []).map((a) => String(a.id)),
    mentionedHashes: extractMentionHashes(c.body),
  };
}

function createScraper({ email, password } = {}) {
  email = (email || process.env.COMMUNITY_EMAIL || "").trim();
  password = (password || process.env.COMMUNITY_PASSWORD || "").trim();
  let session = { cookieStr: null, xsrf: null, expiresAt: 0 };

  async function authenticate() {
    if (!email || !password) throw new Error("COMMUNITY_EMAIL or COMMUNITY_PASSWORD not set");
    const jar = {};
    // The login page seeds the session cookies. It used to 302-redirect (so cookies
    // arrived on the error response under maxRedirects:0); it now returns 200 and
    // sets them directly — AND adds CloudFront signed cookies the API host requires.
    // Parse set-cookie off whatever it returns (2xx or 3xx); only a real network
    // failure (no response) means the community is unreachable.
    let loginResp;
    try {
      loginResp = await axios.get(`${COMMUNITY_BASE}/login`, { maxRedirects: 0, timeout: 15000, validateStatus: () => true });
    } catch (err) {
      throw new Error(`Community unreachable: ${err.message}`);
    }
    parseCookies(loginResp.headers["set-cookie"], jar);
    const rawXsrf = jar["XSRF-TOKEN"];
    if (!rawXsrf || !jar["membershipio_session"]) throw new Error("Failed to obtain community session cookies");
    const xsrf = decodeURIComponent(rawXsrf);

    const authResp = await axios.post(
      `${COMMUNITY_BASE}${HUB_PATH}/auth`,
      { email, password },
      { headers: { "Content-Type": "application/json", "X-XSRF-TOKEN": xsrf, Cookie: buildCookieStr(jar) }, timeout: 15000 }
    );
    if (authResp.status !== 200) throw new Error(`Auth returned ${authResp.status}`);
    parseCookies(authResp.headers["set-cookie"], jar);
    session.xsrf = jar["XSRF-TOKEN"] ? decodeURIComponent(jar["XSRF-TOKEN"]) : xsrf;
    session.cookieStr = buildCookieStr(jar);
    session.expiresAt = Date.now() + SESSION_TTL;
  }

  async function ensureSession() {
    if (!session.cookieStr || Date.now() >= session.expiresAt) await authenticate();
  }

  async function get(path) {
    await ensureSession();
    const resp = await axios.get(`${COMMUNITY_BASE}${HUB_PATH}${path}`, {
      headers: { Cookie: session.cookieStr }, timeout: 15000,
    });
    return resp.data;
  }

  // Attachments (screenshots/videos/files) for one discussion. Uses the SHOW
  // endpoint under the post's own hub hash with `include[]=attachments` — the only
  // place they exist (the feed body carries none). Returns:
  //   {ok:true, attachments:[...], embeds:[...], bodyText}
  //   {ok:false, gated:true}   — 404: segment-gated space the bot can't open
  //   {ok:false, status}       — any other non-200
  // Never throws — attachment fetching is best-effort enrichment.
  async function fetchAttachments(hash, { hubHash = SHOW_HUB_HASH } = {}) {
    try {
      await ensureSession();
      const url = `${COMMUNITY_BASE}/api/hub/${hubHash}/discussions/${hash}?${ATTACH_INCLUDE}`;
      const resp = await axios.get(url, {
        headers: { Cookie: session.cookieStr, Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
        timeout: 15000, validateStatus: () => true,
      });
      if (resp.status === 404) return { ok: false, gated: true, status: 404 };
      if (resp.status !== 200) return { ok: false, status: resp.status };
      const d = (resp.data && resp.data.data) || resp.data || {};
      return {
        ok: true,
        attachments: (d.attachments || []).map(normalizeAttachment),
        embeds: d.embeds || [],
        bodyText: extractBodyText(d.body),
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // Download one attachment to destPath. Prefers the full-resolution original;
  // the CDN is public (no cookies needed). Filenames can contain spaces → encode.
  async function downloadAttachment(att, destPath, { preferSmall = false } = {}) {
    const src = preferSmall ? (att.small || att.url || att.big) : (att.url || att.big || att.small);
    if (!src) throw new Error("attachment has no downloadable url");
    const resp = await axios.get(src.replace(/ /g, "%20"), { responseType: "arraybuffer", timeout: 30000, validateStatus: () => true });
    if (resp.status !== 200) throw new Error(`download ${att.id} -> HTTP ${resp.status}`);
    require("fs").writeFileSync(destPath, Buffer.from(resp.data));
    return destPath;
  }

  // New posts to mirror: discussions in the tracked categories.
  async function fetchDiscussions() {
    const out = [];
    for (let page = 1; page <= MAX_PAGES && out.length < MAX_POSTS; page++) {
      const data = await get(`/discussions?per_page=25&page=${page}`);
      const items = data.data || [];
      if (items.length === 0) break;
      for (const d of items.filter((d) => !CATEGORY_IDS.length || CATEGORY_IDS.includes(d.category_id))) {
        out.push({
          hash: d.hash,
          title: d.title,
          bodyText: extractBodyText(d.body),
          authorName: (d.audience || {}).name || "Unknown",
          authorPhoto: (d.audience || {}).photo || null,
          authorHash: (d.audience || {}).hash || null,
          authorIsStaff: isStaff(d.audience),
          spaceName: (d.category || {}).name || "",
          categoryId: d.category_id,
          slug: d.slug,
          createdAt: d.created_at,
          commentsCount: d.comments_count,
          url: `${COMMUNITY_BASE}/discussions/${d.hash}/${d.slug}`,
        });
      }
      const meta = data.meta || {};
      if (page >= (meta.last_page || 1)) break;
    }
    return out.slice(0, MAX_POSTS);
  }

  // A single discussion, for posts the watcher hears about that aren't in the
  // mirrored categories (so we can still open a Slack thread for them).
  async function fetchDiscussion(hash) {
    const data = await get(`/discussions/${hash}`);
    const d = data.data || data;
    if (!d || !d.hash) return null;
    return {
      hash: d.hash,
      title: d.title,
      bodyText: extractBodyText(d.body),
      authorName: (d.audience || {}).name || "Unknown",
      authorHash: (d.audience || {}).hash || null,
      authorIsStaff: isStaff(d.audience),
      spaceName: (d.category || {}).name || "",
      categoryId: d.category_id,
      slug: d.slug,
      createdAt: d.created_at,
      commentsCount: d.comments_count,
      url: `${COMMUNITY_BASE}/discussions/${d.hash}/${d.slug}`,
    };
  }

  // ⚠️ This returns TOP-LEVEL comments only — threaded replies are a separate
  // resource (fetchReplies). Diffing this alone silently misses every reply,
  // which is why replies never reached Slack before.
  async function fetchComments(hash) {
    const data = await get(`/discussions/${hash}/comments`);
    return (data.data || []).map((c) => normalizeComment(c));
  }

  // Replies to one comment (cursor-based upstream; one page is plenty here).
  async function fetchReplies(commentHash) {
    const data = await get(`/comments/${commentHash}/replies`);
    return (data.data || []).map((c) => normalizeComment(c, commentHash));
  }

  // Who Liked a comment — this is how "replied or interacted with" is resolved.
  async function fetchReactions(commentHash) {
    const data = await get(`/comments/${commentHash}/reactions`);
    return (data.data || []).map((a) => ({
      audienceId: String(a.id), audienceHash: a.hash, name: a.name, isModerator: isStaff(a),
    }));
  }

  // The logged-in account's own notification feed. Only useful for the scraper
  // identity itself; other people's notifications arrive over Pusher instead.
  async function fetchNotifications() {
    const data = await get("/notifications");
    return data.notifications || [];
  }

  return {
    fetchDiscussions, fetchDiscussion, fetchComments,
    fetchReplies, fetchReactions, fetchNotifications,
    fetchAttachments, downloadAttachment,
  };
}

module.exports = {
  createScraper, extractBodyText, extractMentionHashes, isStaff, normalizeComment, normalizeAttachment,
  COMMUNITY_BASE, HUB_PATH,
};
