// ticketThread — a HubSpot ticket's whole email conversation the way the DA reads it: every
// email, oldest first, numbered, dated, marked CUSTOMER or US, and the last one labelled the
// latest (Brandon, 2026-10-22: "when the DA is invoked in a new thread, start from the first
// message of the hubspot ticket to the latest"). Asked to "read latest", the DA had taken a
// thank-you for the newest reply because the Slack cards cut each message off and don't date
// the second one.
//
// Each reply repeats the ones before it, so quoted history and signatures are trimmed. A long
// ticket keeps its newest emails whole and shortens the older ones until it fits `cap`.
//
// Except what's nowhere else in the ticket (Brandon, 2026-10-27: the DA misses forwarded emails,
// HubSpot's "See more"; "We're getting a lot of those lately"). A FORWARDED email keeps everything
// it forwarded: Victoria Westcott's member's own messages were cut at the forward's "From:" line
// and the DA said the forward was empty. The FIRST email keeps a short part of the history it
// quotes (often the email they're replying to).
const { stripReply, quoteStart } = require("./thankYou");

const FORWARD = /-{2,}\s*Forwarded message\s*-{2,}|^\s*Begin forwarded message\s*:|-{2,}\s*Original Message\s*-{2,}/im;
// A forward of its own: the marker comes before any quoted history. A reply that QUOTES an earlier
// forward ("On Mon … wrote:" above the marker) isn't one, or every reply would repeat it.
const isForward = (m) => {
  if (/^\s*(fwd?|fw)\s*:/i.test(String(m.subject || ""))) return true;
  const q = quoteStart(m.text);
  const f = q.text.search(FORWARD);
  return f >= 0 && f <= q.cut;
};
// Where the reply ends: the quoted history, or the forward's own marker line when that comes first.
function split(m) {
  const q = quoteStart(m.text);
  const f = q.text.search(FORWARD);
  return { text: q.text, at: f >= 0 && f < q.cut ? f : q.cut };
}
// The part below the reply, readable: quote marks off, image placeholders out, blank lines squeezed.
function below(m) {
  const { text, at } = split(m);
  return text.slice(at).split("\n").map((l) => l.replace(/^\s*(?:>\s?)+/, "").trimEnd()).join("\n")
    .replace(/\[image:[^\]]*\]/gi, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

const when = (ts) => (ts ? `${new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ts)} ET` : "date unknown");
const who = (direction) => (/INCOMING/i.test(direction || "") ? "CUSTOMER" : "US");

// Pure: the conversation as text. thread = [{ ts, from, direction, subject, text, attachments }], oldest first.
function format(thread, { cap = 24000, keepWhole = 3, wholeChars = 4000, olderChars = 1200, forwardChars = 9000, firstQuotedChars = 1500 } = {}) {
  const n = thread.length;
  if (!n) return "";
  const items = thread.map((m, i) => {
    const latest = i === n - 1;
    const files = m.attachments ? ` · 📎 ${m.attachments} attachment${m.attachments > 1 ? "s" : ""}` : "";
    const head = `[#${i + 1} of ${n}${latest ? " · LATEST" : ""} · ${when(m.ts)} · ${who(m.direction)} · ${m.from || "?"}${files}]${i === 0 && m.subject ? ` Subject: ${m.subject}` : ""}`;
    const fwd = isForward(m);
    const own = fwd ? split(m).text.slice(0, split(m).at) : m.text;
    let body = stripReply(own) || (fwd ? "" : String(m.text || "").replace(/\s+/g, " ").trim()) || (fwd ? "(forwarded with no note)" : "(no plain-text body)");
    const extra = fwd || i === 0 ? below(m) : "";
    if (extra) {
      body += fwd
        ? `\n⤷ FORWARDED IN THIS EMAIL (not anywhere else in the ticket; usually the actual problem, read it all):\n${extra.slice(0, forwardChars)}${extra.length > forwardChars ? "… (cut)" : ""}`
        : `\n⤷ The email they quoted (earlier history, for context):\n${extra.slice(0, firstQuotedChars)}${extra.length > firstQuotedChars ? "… (cut)" : ""}`;
    }
    const base = i >= n - keepWhole ? wholeChars : olderChars;
    return { head, body, limit: fwd ? base + forwardChars : extra ? base + firstQuotedChars : base };
  });
  const render = () => items.map((x) => `${x.head}\n${x.body.length > x.limit ? `${x.body.slice(0, x.limit)}… (cut)` : x.body}`).join("\n---\n");
  let text = render();
  // Too long: shorten the older emails, oldest first, then leave only their header lines.
  for (const limit of [400, 0]) {
    for (let i = 0; i < n - keepWhole && text.length > cap; i++) { items[i].limit = limit; text = render(); }
  }
  return text.slice(0, cap + 2000);
}

// The ticket section for a DA prompt, from hubspotClient.fetchTicketExtras(): who wrote in, the
// whole conversation, the contact's other threads, and the downloaded screenshots/attachments.
function block(id, x) {
  const parts = [];
  if (x.senderEmail) parts.push(`== CUSTOMER EMAIL (ticket sender) ==\n${x.senderEmail}\n(resolve their whole account from this via the Nova email→user→team→hubs traversal — you do NOT need an id from the ticket text)`);
  if (x.thread && x.thread.length) {
    parts.push(`== THE WHOLE TICKET CONVERSATION (HubSpot ticket ${id}): all ${x.thread.length} email${x.thread.length > 1 ? "s" : ""}, oldest first. The LAST one is the latest: "the latest" or "their reply" means that one, not anything a Slack card quoted ==\n${format(x.thread)}`);
  }
  if (x.contactHistory && x.contactHistory.length) {
    const iso = (ts) => { try { return new Date(ts).toISOString().slice(0, 10); } catch { return "?"; } };
    parts.push(`== THIS CONTACT'S EARLIER EMAILS (OTHER threads — a cancellation, refund, or prior support reply often lives HERE, not in the ticket above) ==\nRead this as a timeline. A billing/cancellation dispute is NOT resolved until you've checked here: "remove me from the program/coaching" is a REAL cancellation request even if it's on another thread and even if it's not the membership.io subscription itself.\n` +
      x.contactHistory.map((m) => `[${iso(m.ts)} · ${m.direction || "?"} · ${m.from}] ${m.subject || ""}\n${m.text}`).join("\n---\n"));
  }
  if (x.screenshots && x.screenshots.length) parts.push(`== SCREENSHOTS (newest emails first) — READ each of these image files (they show the actual screen / hub URL / broken step) ==\n${x.screenshots.join("\n")}`);
  if (x.attachments && x.attachments.length) parts.push(`== ATTACHMENTS ==\n${x.attachments.map((a) => `${a.name}: ${a.path}`).join("\n")}`);
  return parts.join("\n\n");
}

module.exports = { format, block, when };
