// Routes Mio community events into Slack:
//   post    -> create a root thread, record (community, postId) -> thread_ts
//   comment -> reply into the post's thread (added test-first, next)

const { fmtDate, fmtDateLong, relativeAge, excerpt } = require("./format");

const SOURCE = "community";

// Slack's own generic avatar. Used when a member has no photo (has_photo:false),
// which mirrors what the community itself shows — deliberately NOT the app's own
// icon, so a card never looks like the bot wrote it.
const DEFAULT_AVATAR = process.env.COMMUNITY_DEFAULT_AVATAR
  || "https://a.slack-edge.com/df10d/img/avatars/ava_0000-72.png";

// Per-message Slack identity for the member who wrote this post/reply.
//
// The CDN genuinely serves paths with literal spaces
// ("…Screenshot-2025-09-15-at-9.26.15 AM-audience_photo_optimized.jpg"), which
// Slack rejects. Encoding is decode-then-encode rather than a bare encodeURI:
// encodeURI escapes '%' too, so applying it to an already-encoded URL turns
// %20 into %2520 and 404s the avatar. Round-tripping is idempotent for both.
function identityFor(event) {
  let icon = DEFAULT_AVATAR;
  if (event.authorPhoto) {
    try { icon = encodeURI(decodeURI(event.authorPhoto)); }
    catch { icon = DEFAULT_AVATAR; }   // malformed escape sequence
  }
  return { username: event.author || "Membership.io Community", icon_url: icon };
}

// Rich layout for a new community post. Enrichment fields (spaceName, createdAt,
// url) are optional so unit fixtures without them still render.
function formatPost(event) {
  const mention = process.env.SLACK_MENTION || "@miosupport";
  const title = event.title && event.title.trim() ? event.title : "(Untitled)";
  const lines = ["New community post in <https://community.membership.io|Membership.io> Community!"];
  if (event.spaceName) lines.push(`🗂️ *Space:* ${event.spaceName}`);
  lines.push(`*Title:* ${title}`);
  lines.push(`👤 ${event.author}`);
  if (event.authorEmail) lines.push(`📧 ${event.authorEmail}`);
  if (event.createdAt) {
    const dt = fmtDate(event.createdAt);
    if (dt) lines.push(`📅 ${dt}`);
  }
  lines.push("", `> ${excerpt(event.body)}`);
  if (event.url) lines.push("", `${mention}  Reply here: <${event.url}>`);
  return lines.join("\n");
}

// Reply layout.
//
// The message posts under the member's own name and avatar (see identityFor), so
// "Reply from <name>" in the body just said the same thing twice. The header line
// carries only what the avatar cannot: whether this answers someone, and the id.
//
//   New Reply · comment ID `832767`                     <- top-level comment
//   Replying to *Karen Monroe* · comment ID `832767`    <- reply to that comment
//
// A threaded reply shows the PARENT's id, not its own. In Slack every reply lands
// flat under the post, so the id has to point at the comment being answered —
// that is what makes the two lines above visibly refer to the same thing. Showing
// the reply's own id there links to nothing.
function formatComment(event, now = Date.now(), watchMap = null) {
  const own = event.commentId || event.id;
  const parent = event.parentId || event.parentHash;
  const label = (v) => (v ? ` · comment ID \`${v}\`` : "");
  // When the reply is to a WATCHED agent, @mention them so they're pinged right
  // here — this single mirror message stands in for the old separate "replied to
  // your comment" alert (Brandon, 2026-08-25). Falls back to the plain *name* for
  // replies to anyone not on the watch map.
  const parentSlackId = watchMap && event.parentAudienceId != null ? watchMap[String(event.parentAudienceId)] : undefined;
  const parentName = parentSlackId ? `<@${parentSlackId}>` : (event.parentAuthor ? `*${event.parentAuthor}*` : null);
  const lines = [parentName
    ? `Replying to ${parentName}${label(parent)}`
    : `New Reply${label(own)}`];
  if (event.createdAt) {
    const dt = fmtDateLong(event.createdAt);
    // Relative age stays: it is how the team eyeballs whether something has been
    // sitting unanswered, and it drives the SLA read of the channel.
    const rel = relativeAge(event.createdAt, now);
    lines.push(`${dt}${rel ? ` (${rel})` : ""}`);
  }
  lines.push(`> ${excerpt(event.body)}`);
  return lines.join("\n");
}

function formatPlaceholder(postId) {
  return `📝 Community post \`${postId}\` — original not yet captured`;
}

// The attachment bar colour tells you which Space a post came from at a glance.
// Your Questions keeps the original white so the support queue still reads as the
// default; anything unlisted (VIP Room, Test, …) falls back to it too.
const COMMUNITY_COLOR = "#FFFFFF";
const SPACE_COLORS = {
  24313: "#7C3AED", // 📰 What's Happening   — purple
  170:   "#14B8A6", // 🚀 Product Updates    — teal
  171:   "#EAB308", // 👍 Feedback           — yellow
  26571: "#F97316", // 🤝 Affiliate Partners — orange
  36584: "#3B82F6", // 📱 Mobile App Bootcamp— blue
};
function spaceColor(categoryId) {
  return SPACE_COLORS[Number(categoryId)] || COMMUNITY_COLOR;
}

// Block Kit card mirroring the DA ticket layout (buildTicketBlocks): header =
// post title, one compact context line (space · date), author on its own line,
// body blockquote, then an "Open in Community" link button.
function buildCommunityBlocks(event) {
  const blocks = [];
  const title = event.title && event.title.trim() ? event.title : "(Untitled)";
  blocks.push({ type: "header", text: { type: "plain_text", text: title.slice(0, 150), emoji: true } });

  const meta = [event.spaceName ? `🗂️ *${event.spaceName}*` : "*Community post*"];
  if (event.createdAt) { const dt = fmtDate(event.createdAt); if (dt) meta.push(`📅 ${dt}`); }
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: meta.join("   ·   ") }] });

  // Author line carries the email when we could resolve one — that is what an
  // agent needs to open/attach a HubSpot ticket without hunting for the person.
  const who = [`👤 ${event.author}`];
  if (event.authorEmail) who.push(`📧 ${event.authorEmail}`);
  if (event.author) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: who.join("   ·   ") }] });

  const preview = excerpt(event.body);
  if (preview) blocks.push({ type: "section", text: { type: "mrkdwn", text: `>${preview}` } });

  // 🤖 Ask DA runs the Digital Assistant's usual answer process on this post and
  // replies in-thread (handled by the community app's Socket Mode listener). The
  // handler reads the post content back out of these blocks, so no value payload
  // is needed beyond a marker.
  const elements = [
    { type: "button", text: { type: "plain_text", text: "🤖 Ask DA", emoji: true }, action_id: "ask_da", value: event.id || "community", style: "primary" },
  ];
  // 📄 Full message opens the untruncated post body in a modal (the card shows an
  // excerpt). Mirrors the ticket card's show_body button; the body is stashed in
  // meta under cbody:<postHash> when the card is posted.
  if (event.id) {
    elements.push({ type: "button", text: { type: "plain_text", text: "📄 Full message", emoji: true }, action_id: "show_post_body", value: event.id });
  }
  if (event.url) elements.push({ type: "button", text: { type: "plain_text", text: "💬 Open in Community", emoji: true }, url: event.url });
  blocks.push({ type: "actions", elements });
  return blocks;
}

// Colored attachment card. `fallback` (plain text) only shows on push /
// unsupported clients — it is not rendered above the card, so nothing dupes.
function buildCommunityMessage(event) {
  return { attachments: [{ color: spaceColor(event.categoryId), fallback: formatPost(event), blocks: buildCommunityBlocks(event) }] };
}

async function handleCommunityEvent(event, { slack, store, directory, watchMap = null }) {
  if (event.type === "post") {
    if (store.get(SOURCE, event.id)) return; // already threaded (webhook retry)
    if (directory && event.authorHash && !event.authorEmail) {
      event.authorEmail = await directory.emailFor(event.authorHash);
    }
    // Stash the untruncated body for the "📄 Full message" modal.
    if (store.setMeta && event.body) store.setMeta(`cbody:${event.id}`, String(event.body));
    const { ts } = await slack.post({ ...buildCommunityMessage(event), asUser: identityFor(event) });
    store.set(SOURCE, event.id, ts);
  } else if (event.type === "comment") {
    let thread_ts = store.get(SOURCE, event.postId);
    if (!thread_ts) {
      const { ts } = await slack.post({ text: formatPlaceholder(event.postId) });
      store.set(SOURCE, event.postId, ts);
      thread_ts = ts;
    }
    await slack.post({ text: formatComment(event, Date.now(), watchMap), thread_ts, asUser: identityFor(event) });
    // SLA: a moderator/staff reply means our team responded -> mark the parent
    // thread with a checkmark (idempotent; Slack ignores a repeat reaction).
    if (event.isModerator && slack.react) {
      await slack.react({ thread_ts, emoji: "white_check_mark" });
    }
  }
}

module.exports = { handleCommunityEvent, formatPost, formatComment, buildCommunityBlocks, buildCommunityMessage, spaceColor, SPACE_COLORS, identityFor, DEFAULT_AVATAR };
