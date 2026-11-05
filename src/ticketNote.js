// src/ticketNote.js
// ticketNote — the DA's finished ticket draft as a HubSpot note (after-hours auto DA, 2026-11-05):
// heading, the value/caution line first, the draft, the second-opinion verdict, a link to the Slack
// thread, and the screenshots as PRIVATE attachments.
const MAX = 60000; // HubSpot's note body limit is 65,536; leave room for the tail.
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Slack-flavoured markdown → simple HTML for a HubSpot note (bold, code, links, bullets, paragraphs).
function mdToHtml(md) {
  const inline = (s) => esc(s)
    .replace(/&lt;(https?:\/\/[^|&]+)\|([^&]+)&gt;/g, '<a href="$1">$2</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2">$2</a>')
    .replace(/\*\*([^*]+)\*\*|\*([^*\n]+)\*/g, (_, a, b) => `<b>${a || b}</b>`)
    .replace(/`([^`]+)`/g, "<code>$1</code>");
  return String(md).trim().split(/\n{2,}/).map((para) => {
    const lines = para.split("\n");
    if (lines.every((l) => /^\s*([•\-*]|\d+[.)])\s+/.test(l))) {
      const tag = /^\s*\d/.test(lines[0]) ? "ol" : "ul";
      return `<${tag}>${lines.map((l) => `<li>${inline(l.replace(/^\s*([•\-*]|\d+[.)])\s+/, ""))}</li>`).join("")}</${tag}>`;
    }
    return `<p>${lines.map(inline).join("<br>")}</p>`;
  }).join("");
}

// auto: how an automatic run is labelled ("automatic (after hours)", or "automatic" for the
// poller's on-shift new-ticket draft). by: who clicked Run DA.
function buildBody({ draft, trigger, by = null, auto = "automatic (after hours)", caution = "", review = "", slackUrl = "", shots = 0, timedOut = false }) {
  const who = by ? `run by ${by}` : auto;
  const head = `<p><b>Mio DA · ${esc(trigger)} · ${esc(who)}</b></p>`;
  const warn = caution ? `<p>${esc(caution)}</p>` : "";
  const banner = timedOut ? "<p><b>Timed out: partial findings below. Use Run DA to finish.</b></p>" : "";
  let md = String(draft || "");
  if (timedOut) md = md.replace(/\n?[*_]{0,2}\s*Suggested reply[\s\S]*$/i, "");
  else md = md.replace(/[*_]{0,2}\s*Suggested reply\s*[*_]{0,2}\s*:?\s*[*_]{0,2}/i, "**Suggested reply (review before sending):** ");
  const tail = [
    review ? `<p>Second opinion: ${esc(review).replace(/\n/g, "<br>")}</p>` : "",
    shots ? `<p>${shots} screenshot${shots > 1 ? "s" : ""} attached.</p>` : "",
    slackUrl ? `<p>Discussion: <a href="${esc(slackUrl)}">Slack thread</a></p>` : "",
  ].join("");
  let body = mdToHtml(md);
  const room = MAX - head.length - warn.length - banner.length - tail.length - 200;
  if (body.length > room) body = `${body.slice(0, room)}…</p><p>(cut here: full answer in the ${slackUrl ? `<a href="${esc(slackUrl)}">Slack thread</a>` : "Slack thread"})</p>`;
  return `${head}${warn}${banner}${body}${tail}`.slice(0, MAX);
}

// The reviewer's Slack block (reviewLoop.formatReviewBlock) as plain text for the note:
// "🧪 *Codex second opinion:* ✅ agrees (91/100)" → "Codex: ✅ agrees (91/100)".
const plainReview = (block) => String(block || "")
  .replace(/\*/g, "")
  .replace(/(^|[\s(])_(.+?)_(?=$|[\s).,:;])/gm, "$1$2")
  .replace(/^🧪\s*/, "")
  .replace(/^(.*?) second opinion:/, "$1:")
  .trim();

// Write one note for one run. Never throws: → { ok, noteId, attached, failedUploads } | { ok:false, error }
// | { dry:true, body } | { skipped:true }.
async function write({ hubspot, ticket, contactId = null, draft, trigger, by = null, auto, caution = "", review = "", slackUrl = "", images = [], timedOut = false, env = process.env, log = () => {} }) {
  if (env.DA_TICKET_NOTES === "0") return { skipped: true };
  if (String(env.AUTO_DA || "").toLowerCase() === "dry") {
    const body = buildBody({ draft, trigger, by, auto, caution, review, slackUrl, shots: images.length, timedOut });
    log(`[dry] note for ticket ${ticket.id} (${body.length} chars, ${images.length} screenshots)`);
    return { dry: true, body };
  }
  const ids = [];
  let failed = 0;
  for (const img of images.slice(0, 10)) {
    try { ids.push(await hubspot.uploadPrivateFile({ path: img.path, name: `ticket-${ticket.id}-${ids.length + 1}.png` })); }
    catch (e) { failed++; log(`note screenshot upload failed: ${e.message}`); }
  }
  let body = buildBody({ draft, trigger, by, auto, caution, review, slackUrl, shots: ids.length, timedOut });
  if (failed) body += `<p>${failed} screenshot${failed > 1 ? "s" : ""} couldn't be attached: screenshots in the Slack thread.</p>`;
  try {
    const r = await hubspot.createNote({ body, ticketId: ticket.id, contactId, attachmentIds: ids });
    return { ok: true, noteId: r.id, attached: ids.length, failedUploads: failed };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
}

module.exports = { buildBody, mdToHtml, plainReview, write, MAX };
