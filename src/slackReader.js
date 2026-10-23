// Reads any Slack thread the workspace can see, from a permalink.
//
// TWO TOKENS, deliberately — do not collapse them into one:
//   SLACK_USER_TOKEN (xoxp) → conversations.replies. The BOT token only sees
//     channels the app was invited to, so a link to a channel the app isn't in
//     comes back "channel_not_found". The user token inherits Brandon's own
//     channel membership, so it reads anything he can read.
//   SLACK_BOT_TOKEN (xoxb) → users.info. Only the bot token carries users:read;
//     on the user token every author renders as a raw U0123ABC id.
//
// Scopes in play: user = channels:history, groups:history, im:history,
// mpim:history. bot = users:read. Adding channels:read to the bot would also
// let us name the channel; without it we just show the id.

const { WebClient } = require("@slack/web-api");

// https://<workspace>.slack.com/archives/<CHANNEL>/p1784219706739779[?thread_ts=…&cid=…]
// The p-number is the message ts with the dot removed: 10 digits + 6 microseconds.
const PERMALINK_RE = /https?:\/\/([a-z0-9._-]+)\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(\?[^\s>|"']*)?/gi;

// Pull every Slack permalink out of a blob of text (Slack wraps URLs in <…>, and
// may append |label — the regex stops at both).
function parsePermalinks(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text || "").matchAll(PERMALINK_RE)) {
    const [, workspace, channel, secs, micros, query = ""] = m;
    const ts = `${secs}.${micros}`;
    // A link to a REPLY carries ?thread_ts=<parent>; without it the message is
    // its own root. Read the parent so we get the whole conversation either way.
    const q = query.match(/[?&]thread_ts=(\d{10}\.\d{6})/);
    const rootTs = q ? q[1] : ts;
    const key = `${channel}/${rootTs}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ workspace, channel, ts, threadTs: rootTs, key, url: m[0] });
  }
  return out;
}

// A message's visible content is NOT necessarily in m.text. Anything posted as a
// rich card — which is every message the DA itself posts — carries a one-line
// header in m.text ("Mio DA — findings") and the actual body in blocks/attachments.
// Reading m.text alone makes a thread of DA cards look empty, which is exactly
// what happened when we tried to read back an investigation thread.
function blockText(b) {
  if (!b || typeof b !== "object") return "";
  const out = [];
  if (typeof b.text === "string") out.push(b.text);
  else if (b.text && typeof b.text.text === "string") out.push(b.text.text);
  if (typeof b.alt_text === "string") out.push(b.alt_text);
  for (const key of ["elements", "fields", "blocks", "accessory"]) {
    const v = b[key];
    if (Array.isArray(v)) out.push(...v.map(blockText));
    else if (v) out.push(blockText(v));
  }
  return out.filter(Boolean).join(" ");
}

// Everything readable in one message, de-duplicated: a card's body routinely
// appears in BOTH attachment.text and attachment.blocks, and echoing it twice
// wastes the char budget on a thread that is already long.
function messageText(m) {
  const parts = [m.text];
  parts.push(...(m.blocks || []).map(blockText));
  for (const a of m.attachments || []) {
    parts.push(a.author_name, a.title, a.text || a.fallback);
    parts.push(...(a.blocks || []).map(blockText));
  }
  const seen = new Set();
  return parts
    .map((p) => String(p || "").replace(/\s+/g, " ").trim())
    .filter((p) => {
      if (!p || seen.has(p)) return false;
      // Drop a fragment already contained in something we kept (the common
      // attachment.text vs attachment.blocks overlap).
      for (const s of seen) if (s.includes(p)) return false;
      seen.add(p);
      return true;
    })
    .join(" | ");
}

// Render in the SERVER's local timezone, not UTC, so timestamps line up with
// what Brandon sees in the Slack client when he cross-checks a quote.
function localStamp(ts) {
  const d = new Date(Number(ts) * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function createSlackReader({ userToken, botToken, log = () => {} } = {}) {
  userToken = userToken || process.env.SLACK_USER_TOKEN;
  botToken = botToken || process.env.SLACK_BOT_TOKEN;
  const reader = userToken ? new WebClient(userToken) : null;
  const namer = botToken ? new WebClient(botToken) : null;
  const nameCache = new Map();

  async function resolveUser(id) {
    if (!id) return "unknown";
    if (nameCache.has(id)) return nameCache.get(id);
    let name = id;
    if (namer) {
      try {
        const r = await namer.users.info({ user: id });
        const p = (r.user && r.user.profile) || {};
        name = p.real_name || p.display_name || (r.user && r.user.name) || id;
      } catch (e) {
        // missing_scope means users:read was never granted — degrade to raw ids
        // rather than failing the whole read.
        log(`slack-reader: users.info(${id}) failed: ${e.data ? e.data.error : e.message}`);
      }
    }
    nameCache.set(id, name);
    return name;
  }

  // Replace inline <@U123> mentions with the person's name.
  async function humanizeMentions(text) {
    const ids = [...new Set([...String(text || "").matchAll(/<@([A-Z0-9]+)>/g)].map((m) => m[1]))];
    let out = String(text || "");
    for (const id of ids) out = out.split(`<@${id}>`).join("@" + (await resolveUser(id)));
    return out;
  }

  // → { channel, threadTs, messages: [{ ts, at, who, text, files }] }
  async function fetchThread({ channel, threadTs, limit = 60 }) {
    if (!reader) throw new Error("SLACK_USER_TOKEN not set");
    let r = await reader.conversations.replies({ channel, ts: threadTs, limit });
    let messages = r.messages || [];
    // If the link pointed at a reply and carried no thread_ts, Slack hands back
    // just that one message — follow its thread_ts up to the real parent.
    if (messages.length === 1 && messages[0].thread_ts && messages[0].thread_ts !== threadTs) {
      threadTs = messages[0].thread_ts;
      r = await reader.conversations.replies({ channel, ts: threadTs, limit });
      messages = r.messages || [];
    }
    const out = [];
    for (const m of messages) {
      const who = m.user ? await resolveUser(m.user) : (m.username || m.bot_id || "message");
      const text = (await humanizeMentions(messageText(m))).replace(/\s+/g, " ").trim();
      const files = (m.files || []).map((f) => f.name).filter(Boolean);
      out.push({ ts: m.ts, at: localStamp(m.ts), who, text, files });
    }
    return { channel, threadTs, messages: out, raw: messages };
  }

  // The images in raw Slack messages, downloaded for the DA (src/slackThreadImages.js). Bot token first:
  // it has files:read; the user token reaches more conversations but needs that scope too.
  function downloadImages(messages, opts = {}) {
    const si = require("./slackThreadImages");
    return si.download(si.imageFiles(messages, opts), { tokens: [botToken, userToken], log });
  }

  return { fetchThread, resolveUser, parsePermalinks, downloadImages };
}

function formatThread(thread, { maxChars = 6000 } = {}) {
  const lines = thread.messages.map((m) => {
    const files = m.files.length ? ` [files: ${m.files.join(", ")}]` : "";
    return `[${m.at}] ${m.who}: ${m.text}${files}`;
  });
  let body = lines.join("\n");
  if (body.length > maxChars) body = body.slice(0, maxChars) + "\n… (truncated)";
  return body;
}

// Mirrors fetchLinkedTickets: scan text for links, fetch them, return a prompt
// block ready to append. Never throws — a thread we can't read becomes a note.
async function fetchLinkedSlackThreads(text, reader, log, { skip = [], maxThreads = 2 } = {}) {
  if (!reader) return "";
  const links = parsePermalinks(text).filter((l) => !skip.includes(l.key)).slice(0, maxThreads);
  if (!links.length) return "";
  const parts = [];
  for (const link of links) {
    try {
      const thread = await reader.fetchThread({ channel: link.channel, threadTs: link.threadTs });
      if (!thread.messages.length) continue;
      // Its screenshots too: a forwarded thread's evidence is often an image, not text.
      let images = "";
      if (reader.downloadImages && thread.raw) {
        try { images = require("./slackThreadImages").block(await reader.downloadImages(thread.raw), "the forwarded thread"); } catch (e) { if (log) log(`slack-link images failed for ${link.key}: ${e.message}`); }
      }
      parts.push([
        `--- SLACK THREAD ${link.channel}/${link.threadTs} (${thread.messages.length} messages) ---`,
        link.url,
        formatThread(thread),
        images,
      ].filter(Boolean).join("\n"));
    } catch (e) {
      const err = e.data ? e.data.error : e.message;
      // Worth telling the model: "I couldn't see it" beats silently answering
      // as though the link wasn't there.
      const hint = err === "channel_not_found" || err === "not_in_channel"
        ? " (the reader account is not in that channel)" : "";
      parts.push(`--- SLACK THREAD ${link.channel}/${link.threadTs} — COULD NOT READ: ${err}${hint} ---`);
      if (log) log(`slack-link fetch failed for ${link.channel}/${link.threadTs}: ${err}`);
    }
  }
  return parts.length
    ? "\n\nThe referenced Slack thread(s) below were fetched for you — read them directly; do NOT try to fetch Slack yourself.\n\n" + parts.join("\n\n")
    : "";
}

module.exports = { createSlackReader, parsePermalinks, formatThread, fetchLinkedSlackThreads, messageText, blockText };
