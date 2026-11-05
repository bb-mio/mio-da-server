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

function buildBody({ draft, trigger, by = null, caution = "", review = "", slackUrl = "", shots = 0, timedOut = false }) {
  const who = by ? `run by ${by}` : "automatic (after hours)";
  const head = `<p><b>Mio DA · ${esc(trigger)} · ${esc(who)}</b></p>`;
  const warn = caution ? `<p>${esc(caution)}</p>` : "";
  const banner = timedOut ? "<p><b>Timed out: partial findings below. Use Run DA to finish.</b></p>" : "";
  let md = String(draft || "");
  if (timedOut) md = md.replace(/\n?[*_]{0,2}\s*Suggested reply[\s\S]*$/i, "");
  else md = md.replace(/[*_]{0,2}\s*Suggested reply\s*[*_]{0,2}\s*:?\s*[*_]{0,2}/i, "**Suggested reply (review before sending):** ");
  const tail = [
    review ? `<p>Second opinion: ${esc(review)}</p>` : "",
    shots ? `<p>${shots} screenshot${shots > 1 ? "s" : ""} attached.</p>` : "",
    slackUrl ? `<p>Discussion: <a href="${esc(slackUrl)}">Slack thread</a></p>` : "",
  ].join("");
  let body = mdToHtml(md);
  const room = MAX - head.length - warn.length - banner.length - tail.length - 200;
  if (body.length > room) body = `${body.slice(0, room)}…</p><p>(cut here: full answer in the ${slackUrl ? `<a href="${esc(slackUrl)}">Slack thread</a>` : "Slack thread"})</p>`;
  return `${head}${warn}${banner}${body}${tail}`.slice(0, MAX);
}

module.exports = { buildBody, mdToHtml, MAX };
