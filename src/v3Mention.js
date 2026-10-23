// v3Mention: turns a Slack app_mention into what the V3 worker needs, plus the
// 👎 "Wrong" correction box. Pure functions; index.js does the Slack calls.
// Design: docs/plans/2026-10-23-v3-assistant-design.md
const SESSION_PREFIX = "v3session:"; // the DA uses chatsession:, never collide

// A mention with an uploaded screenshot (file_share) or "also send to channel" reply (thread_broadcast) is still a real ask.
const OK_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

const MENTION = /<@[A-Z0-9]+(?:\|[^>]*)?>/g;

const attachText = (msg) => (msg.attachments || [])
  .map((a) => [a.author_name, a.title, a.text || a.fallback].filter(Boolean).join(" — "))
  .join(" ").replace(/\s+/g, " ").trim();

function parseMention(event) {
  if (!event || event.bot_id || (event.subtype && !OK_SUBTYPES.has(event.subtype))) return null;
  const typed = String(event.text || "").replace(MENTION, "").replace(/\s+/g, " ").trim();
  const fwd = attachText(event);
  const ask = [typed, fwd].filter(Boolean).join(" | ");
  return { ask, channel: event.channel, rootTs: event.thread_ts || event.ts, user: event.user, inThread: Boolean(event.thread_ts) };
}

const sessionKey = (rootTs) => SESSION_PREFIX + rootTs;

// The thread as "who: text" lines for the prompt, without our own status line or the
// mention itself (the ask is stated separately).
function threadText(messages, { skipTs = [], max = 6000 } = {}) {
  const skip = new Set(skipTs.filter(Boolean));
  const lines = (messages || [])
    .filter((msg) => !skip.has(msg.ts))
    .map((msg) => {
      const who = msg.user ? `<@${msg.user}>` : (msg.username || "message");
      const text = String(msg.text || "").replace(MENTION, "").replace(/\s+/g, " ").trim();
      const body = [text, attachText(msg)].filter(Boolean).join(" | ");
      return body ? `${who}: ${body}` : "";
    })
    .filter(Boolean);
  // Keep the NEWEST context: drop whole oldest lines until it fits.
  while (lines.length > 1 && lines.join("\n").length > max) lines.shift();
  const out = lines.join("\n");
  return out.length > max ? out.slice(-max) : out;
}

function correctionModal({ channel, answerTs, threadTs }) {
  return {
    type: "modal", callback_id: "v3_correction",
    title: { type: "plain_text", text: "Correct this answer" },
    submit: { type: "plain_text", text: "Send" },
    private_metadata: JSON.stringify({ channel, answerTs, threadTs }),
    blocks: [{
      type: "input", block_id: "fix",
      label: { type: "plain_text", text: "What's wrong, and what's the right answer?" },
      element: { type: "plain_text_input", action_id: "fix_text", multiline: true },
    }],
  };
}

const correctionText = (view) => String(((((view || {}).state || {}).values || {}).fix || {}).fix_text?.value || "").trim();

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function correctionAlert({ user, link, text }) {
  return `[V3] 👎 correction from <@${user}> on ${link ? `<${link}|this answer>` : "an answer"}: "${esc(text)}"`;
}

module.exports = { parseMention, sessionKey, threadText, correctionModal, correctionText, correctionAlert, SESSION_PREFIX };
