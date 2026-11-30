// What a resumed DA chat session hasn't seen yet in its Slack thread.
//
// A follow-up @mention in a thread that already has a DA session resumes that session and,
// before 2026-11-30, sent ONLY the agent's new line. Anything posted in between never
// reached the model: a "Customer replied" card, an escalation status, a teammate's note.
// Melissa Fairhurst (HS 51918636155): her refund plea arrived as a Customer replied card
// after the DA's cancellation answer, then "Reply with that we are reviewing the request"
// produced a one-line holding reply about "your request" with no idea what she'd asked.
//
// The worker stamps meta chatseen:<rootTs> when a run that used the thread's session ends
// (src/askWorker.js). On the next resume, everything after that stamp, minus the DA's own
// status lines, goes into the prompt. Threads from before the stamp existed fall back to
// the DA's last "Mio DA finished" ping.

const SEEN_PREFIX = "chatseen:";
const seenKey = (rootTs) => `${SEEN_PREFIX}${rootTs}`;
const nowTs = (ms = Date.now()) => (ms / 1000).toFixed(6);

// The DA's own run chatter: status lines and done pings, never content.
const STATUS_RE = /Mio DA (?:finished|timed out|is working)|Requesting Mio DA|drafting the customer reply|is escalating…|^\s*(?:⏳|:hourglass)/i;
const DONE_RE = /Mio DA (?:finished|timed out)/i;
const CUSTOMER_REPLY_RE = /Customer replied/i;

const attachText = (m) => (m.attachments || [])
  .map((a) => [a.author_name, a.title, a.text || a.fallback].filter(Boolean).join(" — ").replace(/\s+/g, " ").trim())
  .filter(Boolean).join("\n");

const bodyOf = (m) => [String(m.text || "").trim(), attachText(m)].filter(Boolean).join("\n");
const cmpTs = (a, b) => Number(a) - Number(b);

// Messages after the watermark, oldest first. Without a watermark (a session from before
// the stamp existed) the last done ping stands in for it; with neither, nothing is "new".
function newMessages(messages, { sinceTs, skipTs = [], rootTs } = {}) {
  const all = (messages || []).filter((m) => m && m.ts && m.ts !== rootTs).sort((a, b) => cmpTs(a.ts, b.ts));
  let since = sinceTs || null;
  if (!since) {
    const done = all.filter((m) => DONE_RE.test(m.text || ""));
    since = done.length ? done[done.length - 1].ts : null;
  }
  if (!since) return [];
  const skip = new Set(skipTs.filter(Boolean));
  return all.filter((m) => cmpTs(m.ts, since) > 0 && !skip.has(m.ts) && !STATUS_RE.test(m.text || "") && bodyOf(m));
}

const etTime = (ts) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(Number(ts) * 1000));

function render(msgs, { maxEach = 3000, maxTotal = 9000 } = {}) {
  if (!msgs.length) return "";
  const lines = msgs.map((m) => {
    const who = m.bot_id ? "Mio DA bot card" : m.user ? `<@${m.user}>` : (m.username || "message");
    const body = bodyOf(m);
    return `[${etTime(m.ts)} ET] ${who}: ${body.length > maxEach ? `${body.slice(0, maxEach)}…` : body}`;
  });
  return lines.join("\n\n").slice(0, maxTotal);
}

const hasCustomerReply = (msgs) => msgs.some((m) => CUSTOMER_REPLY_RE.test(m.text || ""));

// The prompt for a resumed session: the agent's new message, then what's new in the thread.
function resumePrompt({ ask, updates, ticketWhole, images }) {
  if (!updates && !ticketWhole) return [ask || "(continue)", images].filter(Boolean).join("\n\n");
  return [
    ask || "(continue)",
    "",
    "--- NEW IN THIS THREAD SINCE YOUR LAST ANSWER (you have not seen these; read them before you answer, and if the agent asks for a reply, it answers the latest customer message) ---",
    updates || "(only the customer's new email, below)",
    "--- END NEW ---",
    ...(ticketWhole ? ["", ticketWhole] : []),
    ...(images ? ["", images] : []),
  ].join("\n");
}

module.exports = { SEEN_PREFIX, seenKey, nowTs, newMessages, render, hasCustomerReply, resumePrompt, STATUS_RE };
