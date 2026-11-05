// Thin Slack adapter matching the interface handleCommunityEvent expects:
//   post({ text, thread_ts }) -> { ts }
// dryRun logs what it would send instead of calling Slack.

const { WebClient } = require("@slack/web-api");

// Half an emoji (a lone UTF-16 surrogate, left by cutting text mid-character) makes Slack reject the
// whole message with "internal_error". Drop any from everything we send (2026-10-27: one ticket
// card's cut preview blocked the ticket feed for 2 hours).
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function wellFormed(x) {
  if (typeof x === "string") return x.replace(LONE_SURROGATE, "");
  if (Array.isArray(x)) return x.map(wellFormed);
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, wellFormed(v)]));
  return x;
}

function createSlackClient({ token, channel, dryRun = false, log = console.log } = {}) {
  token = token || process.env.SLACK_BOT_TOKEN;
  channel = channel || process.env.SLACK_CHANNEL || "#mio-da";
  // Post as the app's own identity (name "Membership.io Digital Assistant" + its uploaded icon).
  // We deliberately do NOT override username/icon_emoji: customizing them forces
  // the app icon off (a robot emoji) AND makes Slack append an "Added by …"
  // footer. Only override if these env vars are explicitly set.
  const username = process.env.SLACK_USERNAME || null;
  const icon = process.env.SLACK_ICON_EMOJI || null;
  const web = dryRun ? null : new WebClient(token);
  let dryTs = 0;

  // Native markdown block renders **bold**, lists, and headers properly.
  const blocksFor = (markdown) => (markdown ? [{ type: "markdown", text: markdown }] : undefined);
  // chat.update requires the channel ID (not the "#name"); capture it from the
  // first postMessage response, which returns the resolved channel id.
  let resolvedChannel = null;

  return {
    // asUser: { username, icon_url } — a PER-MESSAGE identity override, used by
    // the community mirror so each card posts under the member who wrote it.
    // Needs chat:write.customize on the token; without it Slack ignores/rejects
    // the fields. It overrides the env-level username/icon_emoji for this call.
    async post({ text, thread_ts, markdown, blocks, attachments, asUser, unfurl }) {
      if (dryRun) {
        const ts = `dry-${++dryTs}.0000`;
        const where = thread_ts ? `reply→${thread_ts}` : "root";
        log(`[dry-run] ${where}${asUser ? ` as ${asUser.username}` : ""}: ${String(markdown || text).replace(/\s+/g, " ").slice(0, 140)}`);
        return { ts };
      }
      const r = await web.chat.postMessage(wellFormed({
        channel, thread_ts,
        ...(asUser && asUser.username ? { username: asUser.username } : (username ? { username } : {})),
        ...(asUser && asUser.icon_url ? { icon_url: asUser.icon_url } : (icon ? { icon_emoji: icon } : {})),
        // When an attachment is present it carries the colored bar + all blocks,
        // and its `fallback` covers notifications — so we omit top-level text to
        // avoid rendering a duplicate summary above the card.
        text: text || (attachments ? undefined : "Membership.io Digital Assistant"),
        blocks: attachments ? undefined : (blocks || blocksFor(markdown)),
        attachments,
        // unfurl:false turns off link previews (a previewed Slack message link shows as
        // "Part of this message can't be shown here"). Omitted = Slack's defaults, as before.
        ...(unfurl === false ? { unfurl_links: false, unfurl_media: false } : {}),
      }));
      resolvedChannel = r.channel;
      return { ts: r.ts, channel: r.channel };
    },

    async update({ ts, text, markdown, blocks }) {
      if (dryRun) { log(`[dry-run] update ${ts}: ${String(markdown || text).replace(/\s+/g, " ").slice(0, 120)}`); return; }
      let b = blocks || blocksFor(markdown);
      // A DA run's status message keeps its Cancel button through every update (src/runControl.js).
      const runId = process.env.MIODA_RUN_ID;
      if (runId && ts && String(ts) === process.env.MIODA_STATUS_TS) b = require("./runControl").withControls({ text, blocks: b }, runId);
      await web.chat.update(wellFormed({ channel: resolvedChannel || channel, ts, text: text || "Membership.io Digital Assistant", blocks: b }));
    },

    // Ephemeral message — visible ONLY to `user` in the channel ("Only visible to you").
    // Transient (not persisted, can't be edited/threaded like a normal message). Used for
    // guest-accessible channels where replies must stay private to the asker.
    async postEphemeral({ user, text, thread_ts, markdown, blocks }) {
      if (dryRun) { log(`[dry-run] ephemeral→${user}: ${String(markdown || text).replace(/\s+/g, " ").slice(0, 120)}`); return { ts: `dry-eph` }; }
      const r = await web.chat.postEphemeral({ channel: resolvedChannel || channel, user, thread_ts,
        text: text || "Membership.io Digital Assistant", blocks: blocks || blocksFor(markdown) });
      return { ts: r.message_ts };
    },

    async uploadImage({ path: filePath, thread_ts, title, comment }) {
      if (dryRun) { log(`[dry-run] upload ${filePath}${thread_ts ? " -> " + thread_ts : ""}`); return; }
      const fs = require("fs");
      await web.files.uploadV2({
        channel_id: resolvedChannel || channel,
        thread_ts,
        file: fs.createReadStream(filePath),
        filename: require("path").basename(filePath),
        title,
        initial_comment: comment,
      });
    },

    // Any file (a CSV export, a report): the same upload as an image.
    async uploadFile(opts) { return this.uploadImage(opts); },

    // Upload MANY files in ONE message (single initial_comment) via uploadV2's
    // file_uploads array — so N attachments post as one consolidated message
    // instead of N separate uploads. `files` = [{ path, title? }].
    async uploadImages({ files, thread_ts, comment }) {
      const list = (files || []).filter((f) => f && f.path);
      if (!list.length) return;
      if (list.length === 1) return this.uploadImage({ path: list[0].path, thread_ts, title: list[0].title, comment });
      if (dryRun) { log(`[dry-run] upload ${list.length} files${thread_ts ? " -> " + thread_ts : ""}`); return; }
      const fs = require("fs");
      const basename = require("path").basename;
      await web.files.uploadV2({
        channel_id: resolvedChannel || channel,
        thread_ts,
        initial_comment: comment,
        file_uploads: list.map((f) => ({ file: fs.createReadStream(f.path), filename: basename(f.path), title: f.title })),
      });
    },

    async react({ thread_ts, emoji }) {
      if (dryRun) {
        log(`[dry-run] react :${emoji}: on ${thread_ts}`);
        return;
      }
      try {
        await web.reactions.add({ channel, timestamp: thread_ts, name: emoji });
      } catch (e) {
        const err = e.data ? e.data.error : e.message;
        if (err === "already_reacted") return; // idempotent, fine
        log(`[warn] reaction failed (${err}) — needs 'reactions:write' scope?`);
      }
    },

    // A link to a thread, for the HubSpot note. chat.getPermalink needs no extra scope.
    async permalink(ts) {
      if (dryRun || !ts) return "";
      const r = await web.chat.getPermalink({ channel: resolvedChannel || channel, message_ts: ts }).catch(() => null);
      return (r && r.permalink) || "";
    },
  };
}

module.exports = { createSlackClient, wellFormed };
