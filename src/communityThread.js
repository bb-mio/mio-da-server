// Assemble a FULL community discussion — the parent post plus top-level comments
// and their replies — as plain text, so an investigation sees the WHOLE
// conversation instead of the 240-char Slack excerpt the alert/card shows.
//
// All scraper calls are read-only. Every fetch is wrapped: a failure degrades to
// whatever was gathered so far rather than throwing into the request path. Bounded
// by a char cap AND an early break so a huge thread can't fan out into hundreds of
// reply lookups.
async function fetchFullCommunityThread(scraper, hash, opts = {}) {
  const { maxComments = 20, maxReplies = 15, cap = 8000 } = opts;
  if (!scraper || !hash) return "";
  let d;
  try { d = await scraper.fetchDiscussion(hash); } catch { return ""; }
  if (!d) return "";

  const parts = [
    `POST by ${d.authorName || "Unknown"}` +
    (d.title ? ` — ${d.title}` : "") +
    (d.spaceName ? ` [${d.spaceName}]` : "") +
    `:\n${d.bodyText || ""}`,
  ];
  const len = () => parts.reduce((n, p) => n + p.length + 1, 0);

  let comments = [];
  try { comments = await scraper.fetchComments(hash); } catch {}
  for (const c of comments.slice(0, maxComments)) {
    if (len() > cap) break;
    parts.push(`\nCOMMENT by ${c.authorName || "Unknown"}: ${c.bodyText || ""}`);
    let replies = [];
    try { replies = await scraper.fetchReplies(c.hash); } catch {}
    for (const r of replies.slice(0, maxReplies)) {
      parts.push(`  REPLY by ${r.authorName || "Unknown"}: ${r.bodyText || ""}`);
    }
  }
  return parts.join("\n").slice(0, cap);
}

module.exports = { fetchFullCommunityThread };
