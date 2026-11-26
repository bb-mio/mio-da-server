// HubSpot support ticket -> Slack thread. Each new ticket opens a thread (into
// which classification + mio-da drafts will later reply). Idempotent per ticket id.

const { fmtDate, excerpt, cleanBody, MAX_BODY } = require("./format");
const { classifyTicket } = require("./classifier");
const { detectSpam } = require("./spam");

const SOURCE = "ticket";

// Custom Slack emoji per pipeline family (TME vs Mio); default folder otherwise.
function pipelineEmoji(name) {
  if (/^TME/i.test(name)) return ":white-tme-logo:";
  if (/^Mio/i.test(name)) return ":mio:";
  return "🗂️";
}

// Short ticket category (pipeline family) — "TME", "Mio", else the pipeline
// name (or a generic label when the pipeline is unknown).
function pipelineCategory(name) {
  if (/^TME/i.test(name)) return "TME";
  if (/^Mio/i.test(name)) return "Mio";
  return name || "Support ticket";
}

// Colored attachment bar per category — the at-a-glance visual indicator that
// replaces the emoji + name header. Spam always overrides to red.
function categoryColor(name) {
  if (/^TME/i.test(name)) return "#2F6FED"; // blue
  if (/^Mio/i.test(name)) return "#16A34A"; // green
  return "#6B7280";                          // gray (unknown)
}
function ticketColor(ticket, { store, spam } = {}) {
  const s = spam || detectSpam(ticket, { store });
  return s.spam ? "#DC2626" : categoryColor(ticket.pipelineName);
}

// Plain-text fallback (notifications / clients without Block Kit).
function formatTicket(ticket, { store, spam: pre } = {}) {
  const spam = pre || detectSpam(ticket, { store });
  const lines = [];
  if (spam.spam) lines.push(`🚫 *Possible Spam*${spam.reasons.length ? ` — ${spam.reasons.join(", ")}` : ""}`);
  lines.push(`🎫 *${pipelineCategory(ticket.pipelineName)}* — <${ticket.url}|open in HubSpot>`);
  if (ticket.pipelineName) {
    lines.push(`${pipelineEmoji(ticket.pipelineName)} *Pipeline:* ${ticket.pipelineName}${ticket.stageName ? ` · ${ticket.stageName}` : ""}`);
  }
  if (ticket.senderName || ticket.senderEmail) {
    lines.push(`👤 *From:* ${[ticket.senderName, ticket.senderEmail].filter(Boolean).join(" · ")}`);
  }
  lines.push(`*Subject:* ${ticket.subject || "(no subject)"}`);
  if (ticket.createdAt) {
    const dt = fmtDate(ticket.createdAt);
    if (dt) lines.push(`📅 ${dt}`);
  }
  lines.push("", `> ${excerpt(ticket.body)}`);
  return lines.join("\n");
}

// True when the cleaned body is longer than the inline preview, so there's more
// to reveal via the "Full message" expander.
function bodyIsTruncated(body) {
  return cleanBody(body).length > MAX_BODY;
}

// Inner blocks (rendered inside the colored attachment). No category header —
// the attachment's colored bar carries the category; a compact context line
// keeps a small text label for legibility/accessibility.
function buildTicketBlocks(ticket, { store, spam: pre } = {}) {
  const blocks = [];

  // Possible-spam banner sits above everything so it's the first thing seen.
  const spam = pre || detectSpam(ticket, { store });
  if (spam.spam) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `🚫 *POSSIBLE SPAM*${spam.reasons.length ? ` — ${spam.reasons.join(", ")}` : ""}` }],
    });
  }

  // Header leads with the ticket subject (what it's actually about).
  blocks.push({ type: "header", text: { type: "plain_text", text: (ticket.subject || "(no subject)").slice(0, 150), emoji: true } });

  // One compact context line: category · stage · received.
  const meta = [];
  if (ticket.pipelineName) meta.push(`*${pipelineCategory(ticket.pipelineName)}*${ticket.stageName ? ` · ${ticket.stageName}` : ""}`);
  if (ticket.createdAt) { const dt = fmtDate(ticket.createdAt); if (dt) meta.push(`📅 ${dt}`); }
  if (meta.length) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: meta.join("   ·   ") }] });

  // Sender (associated contact) on its own line below the pipeline/date.
  if (ticket.senderName || ticket.senderEmail) {
    const who = ticket.senderName || "";
    const mail = ticket.senderEmail ? `<mailto:${ticket.senderEmail}|${ticket.senderEmail}>` : "";
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `👤 ${[who, mail].filter(Boolean).join("   ·   ")}` }] });
  }

  // What they're worth and who they work for (clientValue.js, set by the poller): a caution line
  // when a reply needs checking first, e.g. a VIP's assistant writing in.
  const valueLine = ticket._value && !spam.spam ? require("./clientValue").cardLine(ticket._value) : "";
  if (valueLine) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: valueLine }] });
  // Black Friday: sneak peek replies stay open until their plan is verified; paying ones and plan
  // holders' Black Friday questions go to Karleigh (Success). blackFriday.js, 2026-11-11.
  const bf = !spam.spam ? require("./blackFriday").bfLine(ticket, ticket._value || null) : "";
  if (bf) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: bf }] });

  // Cleaned, truncated body as an inline preview (raw email HTML is stripped).
  const preview = excerpt(ticket.body);
  if (preview) blocks.push({ type: "section", text: { type: "mrkdwn", text: `>${preview}` } });
  // A common case Jev matched (src/commonCases.js): what it is and what to check first.
  if (ticket._case && !spam.spam) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: require("./commonCases").cardNote(ticket._case) }] });

  const actions = [
    { type: "button", text: { type: "plain_text", text: "🤖 Run DA", emoji: true }, action_id: "run_va", value: ticket.id, style: "primary" },
  ];
  // The rest of the body is collapsed behind "📄 Full message" (opens a modal) —
  // only when there's more than the preview shows.
  if (bodyIsTruncated(ticket.body)) {
    actions.push({ type: "button", text: { type: "plain_text", text: "📄 Full message", emoji: true }, action_id: "show_body", value: ticket.id });
  }
  actions.push({ type: "button", text: { type: "plain_text", text: "💳 Customer info", emoji: true }, action_id: "customer_info", value: ticket.id });
  // Success escalation (successEscalation.js, PRD 2026-11-23): live once switched on (the button on the DA's status
  // message in #mio-agent-logs; successMode.js).
  if (require("./successMode").mode() === "on") actions.push(require("./successEscalation").cardButton(ticket.id));
  actions.push({ type: "button", text: { type: "plain_text", text: "🚫 Mark as Spam", emoji: true }, action_id: "mark_spam", value: ticket.id });
  // One click each way: a flagged card can be cleared (trains "never flag this
  // sender"); see spamActions.js.
  if (spam.spam) actions.push({ type: "button", text: { type: "plain_text", text: "✅ Not spam", emoji: true }, action_id: "not_spam", value: ticket.id });
  // "unsubscribe me" tickets are a steady trickle. Two one-click controls for the
  // sender: community notifications is a state-aware TOGGLE (on↔off); HubSpot email
  // is one-way opt-out (HubSpot blocks programmatic re-subscribe — compliance).
  actions.push({ type: "button", text: { type: "plain_text", text: "🔔 Toggle community notifications", emoji: true }, action_id: "unsub_community", value: ticket.id });
  actions.push({ type: "button", text: { type: "plain_text", text: "🚫 Unsubscribe from all emails", emoji: true }, action_id: "unsub_email", value: ticket.id });
  actions.push({ type: "button", text: { type: "plain_text", text: "Open in HubSpot", emoji: true }, url: ticket.url });
  blocks.push({ type: "actions", elements: actions });
  return blocks;
}

// Colored attachment card. `fallback` (plain text) is only used for mobile push
// / unsupported clients — it is NOT rendered above the card, so nothing is
// duplicated. The colored bar is the category indicator (red when spam).
function buildTicketMessage(ticket, { store, spam: pre } = {}) {
  // Detect once and thread the verdict through: three independent detectSpam
  // calls per card meant three corpus comparisons, and (before this) all three
  // ran WITHOUT the store, so the red bar and banner ignored everything an agent
  // had ever marked.
  const spam = pre || detectSpam(ticket, { store });
  return { attachments: [{ color: ticketColor(ticket, { spam }), fallback: formatTicket(ticket, { spam }), blocks: buildTicketBlocks(ticket, { spam }) }] };
}

// Turn cleaned marker-text into structured modal blocks: paragraphs become
// sections (chunked under Slack's 3000-char limit, split on blank lines), and
// `[image: ref]` markers become an image block (real URL) or a labeled
// placeholder (attachment filename with no public URL, e.g. HubSpot inline).
function bodyBlocks(text) {
  const blocks = [];
  const pushText = (t) => {
    let s = t.replace(/\n{3,}/g, "\n\n").trim();
    if (!s) return;
    while (s.length > 2900) {
      let cut = s.lastIndexOf("\n\n", 2900);
      if (cut < 1000) cut = s.lastIndexOf("\n", 2900);
      if (cut < 1000) cut = 2900;
      blocks.push({ type: "section", text: { type: "mrkdwn", text: s.slice(0, cut).trim() } });
      s = s.slice(cut).trim();
    }
    if (s) blocks.push({ type: "section", text: { type: "mrkdwn", text: s } });
  };
  const parts = String(text || "").split(/\[image:\s*([^\]]+)\]/gi); // odd indices = image ref
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      const ref = parts[i].trim();
      if (/^https?:\/\//i.test(ref)) blocks.push({ type: "image", image_url: ref, alt_text: "attached image" });
      else blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `🖼️ _${ref}_ (attachment — view in HubSpot)` }] });
    } else {
      pushText(parts[i]);
    }
  }
  if (!blocks.length) blocks.push({ type: "section", text: { type: "mrkdwn", text: "(no message body)" } });
  return blocks.slice(0, 100);
}

async function handleTicketEvent(ticket, { slack, store, spam }) {
  if (store.get(SOURCE, ticket.id)) return; // already threaded (poll/webhook retry)
  if (!ticket.type) ticket.type = classifyTicket(ticket);
  // Stash the full body so the "Full message" modal can retrieve it without a
  // fresh HubSpot fetch. (InMemory store used in tests has no setMeta — guard.)
  if (store.setMeta && ticket.body) store.setMeta(`body:${ticket.id}`, cleanBody(ticket.body).slice(0, 2900));
  if (store.setMeta && ticket.senderEmail) store.setMeta(`sender:${ticket.id}`, ticket.senderEmail);
  if (store.setMeta && ticket.subject) store.setMeta(`subject:${ticket.id}`, String(ticket.subject).slice(0, 300));
  // `spam` is the verdict the poller already computed (it includes the Chargebee
  // "not a customer" bump, which a fresh detectSpam here could not reproduce).
  const { ts } = await slack.post(buildTicketMessage(ticket, { store, spam }));
  store.set(SOURCE, ticket.id, ts);
}

module.exports = { formatTicket, buildTicketBlocks, buildTicketMessage, bodyBlocks, handleTicketEvent, pipelineCategory, categoryColor, ticketColor };
