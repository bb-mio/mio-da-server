// Shared formatting helpers for Slack messages.

const MAX_BODY = 240;

function fmtDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: true, timeZoneName: "short",
  }).formatToParts(d);
  const g = (t) => (parts.find((p) => p.type === t) || {}).value;
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")} ${g("dayPeriod")} ${g("timeZoneName")}`;
}

// "August 12, 2026 · 10:07 AM EDT" — the community mirror reads as a
// conversation, so it wants a human date rather than fmtDate's 2026-08-12 log
// style. Same America/New_York basis as fmtDate.
function fmtDateLong(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "long", day: "numeric",
    hour: "numeric", minute: "2-digit",
    hour12: true, timeZoneName: "short",
  }).formatToParts(d);
  const g = (t) => (parts.find((p) => p.type === t) || {}).value;
  return `${g("month")} ${g("day")}, ${g("year")} · ${g("hour")}:${g("minute")} ${g("dayPeriod")} ${g("timeZoneName")}`;
}

function relativeAge(iso, now) {
  const t = Date.parse(iso);
  if (isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s} second${s === 1 ? "" : "s"} ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

// Ticket bodies arrive as raw email HTML (or plain text with newlines) plus
// reply boilerplate. Reduce to readable text while PRESERVING paragraph breaks
// and image references (as `[image: <ref>]` markers, where ref is a URL or a
// filename). Used for the full-message modal; excerpt() flattens it for previews.
function cleanBody(raw) {
  let s = String(raw || "");
  s = s.replace(/--\s*REPLY above this line[\s\S]*?--/gi, " ");     // HubSpot reply marker
  s = s.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, " ");        // drop style/script/head
  s = s.replace(/<!DOCTYPE[^>]*>/gi, " ");
  s = s.replace(/<img[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi, (_m, src) => `\n[image: ${src}]\n`);
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n");      // block tags -> newline
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/?(b|strong)\b[^>]*>/gi, "*");                    // bold
  s = s.replace(/<a[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, txt) => {
    const t = txt.replace(/<[^>]+>/g, "").trim();
    return t && t !== href ? `${t} (${href})` : href;
  });
  s = s.replace(/<[^>]+>/g, " ");                                     // strip remaining tags
  s = s.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<")
       .replace(/&gt;/gi, ">").replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"');
  s = s.replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

// Compact single-line preview: flatten newlines + drop image markers, truncate.
function excerpt(body, max = MAX_BODY) {
  const s = cleanBody(body).replace(/\[image:[^\]]*\]/gi, " ").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  // Never cut an emoji in half: a lone surrogate makes Slack reject the whole card with
  // "internal_error" (2026-10-27: one spam card blocked every ticket behind it for 2 hours).
  return s.slice(0, max).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
}

// mio-da often formats URLs as code (`https://…`), 4-space-indents them, or
// fences them — all of which render as monospace code blocks (not clickable
// links) in a Slack `markdown` block. Un-code-ify bare URLs so they linkify.
function slackifyLinks(md) {
  let s = String(md || "");
  s = s.replace(/```[ \t]*(https?:\/\/[^\n`]+?)[ \t]*```/g, "$1"); // single-URL fence
  s = s.replace(/`[ \t]*(https?:\/\/[^`\s]+)[ \t]*`/g, "$1");       // inline-code URL
  s = s.replace(/^[ \t]{2,}(https?:\/\/\S.*)$/gm, "$1");            // indented URL line
  return s;
}

// A reply as a Slack quote (every line "> "), as many section blocks as it
// needs: a section's text caps at 3000 chars, and a single .slice() cut long
// suggested replies off mid-word. Splits at line breaks; one line longer than a
// whole section breaks at a space.
function quoteSections(text, max = 2900) {
  const chunks = [];
  let cur = "";
  const flush = () => { if (cur) chunks.push(cur); cur = ""; };
  for (let line of String(text).split("\n").map((l) => "> " + l)) {
    while (line.length > max) {
      let cut = line.lastIndexOf(" ", max);
      if (cut <= 2) cut = max;
      flush();
      chunks.push(line.slice(0, cut));
      line = "> " + line.slice(cut).replace(/^ /, "");
    }
    if (cur && cur.length + 1 + line.length > max) flush();
    cur = cur ? `${cur}\n${line}` : line;
  }
  flush();
  return chunks.map((t) => ({ type: "section", text: { type: "mrkdwn", text: t } }));
}

module.exports = { fmtDate, fmtDateLong, relativeAge, excerpt, cleanBody, slackifyLinks, quoteSections, MAX_BODY };
