// spamActions — one-click spam controls on ticket cards (Brandon, 2026-09-28: "a
// one-click action instead of feedback"). The old button opened a form (reason +
// category); nobody marked anything after 2026-09-15, so the filter stopped
// learning and every new spam wave got through. Now:
//   🚫 Mark as Spam  → trains on the sender, the domain (never a free host) and the
//                      wording, turns the card red with "Marked as spam by @x", and
//                      swaps the button for ↩️ Undo.
//   ↩️ Undo          → takes back exactly what that mark added.
//   ✅ Not spam      → (on flagged cards) clears any mark and tells the filter never
//                      to flag that sender again.
const { FREE_PROVIDERS } = require("./spam");
const { categoryColor } = require("./ticket");

const RED = "#DC2626";

function senderOf(store, ticketId) {
  const email = String((store.getMeta && store.getMeta(`sender:${ticketId}`)) || "").trim().toLowerCase();
  const at = email.lastIndexOf("@");
  return { email, domain: at > 0 ? email.slice(at + 1) : "" };
}

function clearHam(store, email) {
  if (!email) return;
  for (let i = 0; i < 50 && store.spamKnown("ham_sender", email) > 0; i++) store.removeSpamSignal("ham_sender", email);
}

function markSpam(store, ticketId, { by = "" } = {}) {
  if (store.getSpamMark(ticketId)) return { already: true, ...senderOf(store, ticketId) };
  const { email, domain } = senderOf(store, ticketId);
  const trainDomain = domain && !FREE_PROVIDERS.has(domain) ? domain : "";
  if (email) store.addSpamSignal("sender", email);
  if (trainDomain) store.addSpamSignal("domain", trainDomain);
  clearHam(store, email); // marking spam overrides an earlier "Not spam"
  store.addSpamMark({
    ticket_id: String(ticketId), sender: email, domain: trainDomain,
    subject: (store.getMeta && store.getMeta(`subject:${ticketId}`)) || "",
    body: (store.getMeta && store.getMeta(`body:${ticketId}`)) || "",
    reason: "", category: "", marked_by: by, ts: new Date().toISOString(),
  });
  store.mark("ticket", String(ticketId)); // never reprocess
  return { email, domain: trainDomain || null, freeDomain: domain && !trainDomain ? domain : null };
}

function undoSpam(store, ticketId) {
  const m = store.getSpamMark(ticketId);
  if (!m) return { none: true };
  if (m.sender) store.removeSpamSignal("sender", m.sender);
  // Marks made through the old form stored free-host domains too, but never
  // trained on them, so only take back a domain that could have been trained.
  if (m.domain && !FREE_PROVIDERS.has(m.domain)) store.removeSpamSignal("domain", m.domain);
  store.removeSpamMark(ticketId);
  return { email: m.sender || null, domain: m.domain || null };
}

function notSpam(store, ticketId) {
  const undone = store.getSpamMark(ticketId) ? undoSpam(store, ticketId) : null;
  const { email } = senderOf(store, ticketId);
  if (email && !store.spamKnown("ham_sender", email)) store.addSpamSignal("ham_sender", email);
  // Lift the poller's flag, so the after-hours DA may run this ticket (autoRun.isSpam).
  if (store.getMeta && store.getMeta(`spam:${ticketId}`) === "1") store.setMeta(`spam:${ticketId}`, "0");
  return { email, undone };
}

// ---- the card, edited in place ------------------------------------------------

const BANNER = /^(?:🚫 \*POSSIBLE SPAM\*|🚫 \*MARKED AS SPAM\*|✅ \*NOT SPAM\*|↩️ \*Spam mark undone\*)/;
const btn = (text, action_id, value, style) => ({ type: "button", text: { type: "plain_text", text, emoji: true }, action_id, value: String(value), ...(style ? { style } : {}) });

// The card's context line starts with its category ("*Mio* · New"), which is what
// picks the bar color, so an undo can restore it even on cards posted long ago.
function baseColor(blocks) {
  for (const b of blocks || []) {
    if (b.type !== "context") continue;
    const t = (b.elements && b.elements[0] && b.elements[0].text) || "";
    const m = t.match(/^\*([^*]+)\*/);
    if (m && !BANNER.test(t)) return categoryColor(m[1]);
  }
  return categoryColor("");
}

// state: "spam" | "undone" | "ham"
function cardAfter(attachment, state, { by, ticketId, note = "" }) {
  const blocks = ((attachment && attachment.blocks) || []).filter((b) => !(b.type === "context" && BANNER.test((b.elements && b.elements[0] && b.elements[0].text) || "")));
  const banner = {
    spam: `🚫 *MARKED AS SPAM* by <@${by}>${note ? ` — ${note}` : ""}`,
    undone: `↩️ *Spam mark undone* by <@${by}>`,
    ham: `✅ *NOT SPAM* per <@${by}> — this sender won't be flagged again`,
  }[state];
  const out = blocks.map((b) => {
    if (b.type !== "actions") return b;
    const els = [];
    for (const e of b.elements || []) {
      if (e.action_id === "not_spam") continue; // only offered while undecided
      if (e.action_id === "mark_spam" || e.action_id === "undo_spam") {
        els.push(state === "spam" ? btn("↩️ Undo spam", "undo_spam", ticketId) : btn("🚫 Mark as Spam", "mark_spam", ticketId));
        continue;
      }
      els.push(e);
    }
    return { ...b, elements: els };
  });
  const { id, ...rest } = attachment || {};
  return { ...rest, color: state === "spam" ? RED : baseColor(blocks), blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: banner }] }, ...out] };
}

// ---- Slack wiring (registered from index.js) --------------------------------------

function register(boltApp, { store, log = () => {}, usage = null }) {
  const handle = (action, run, state) => boltApp.action(action, async ({ ack, body, client }) => {
    await ack();
    const ticketId = String((body.actions && body.actions[0] && body.actions[0].value) || "").split("|")[0];
    const by = body.user && body.user.id;
    const channel = body.channel && body.channel.id;
    const msg = body.message || {};
    try {
      const r = run(store, ticketId, { by });
      const note = state === "spam"
        ? [r.email ? `sender \`${r.email}\`` : null, r.domain ? `domain \`${r.domain}\`` : null, "similar wording from any sender"].filter(Boolean).join(", ")
        : "";
      if (channel && msg.ts && msg.attachments && msg.attachments[0]) {
        await client.chat.update({ channel, ts: msg.ts, text: msg.text || "ticket", attachments: [cardAfter(msg.attachments[0], state, { by, ticketId, note: note && `now flagging ${note}` })] })
          .catch((e) => log(`${action}: card update failed: ${e.data ? e.data.error : e.message}`));
      }
      if (usage) { try { usage.finish(usage.record({ source: "button", action, user_id: by, user_name: body.user && body.user.name, channel, mode: "spam", prompt: `${ticketId} ${r.email || ""}`, thread_ts: msg.ts }), { status: "ok" }); } catch {} }
      log(`${action} ticket ${ticketId} by ${by} | sender ${r.email || "(none)"}${r.domain ? ` + domain ${r.domain}` : ""}${r.already ? " (already marked)" : ""}${r.none ? " (nothing to undo)" : ""}`);
    } catch (e) {
      log(`${action} error: ${e.data ? JSON.stringify(e.data) : e.message}`);
      if (channel && by) await client.chat.postEphemeral({ channel, user: by, thread_ts: msg.ts, text: `That didn't work: ${String(e.message).slice(0, 150)}` }).catch(() => {});
    }
  });
  handle("mark_spam", markSpam, "spam");
  handle("undo_spam", undoSpam, "undone");
  handle("not_spam", notSpam, "ham");
}

module.exports = { markSpam, undoSpam, notSpam, cardAfter, baseColor, register };
