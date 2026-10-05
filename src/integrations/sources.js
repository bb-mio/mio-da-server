// Readers for vendor status pages and changelogs. Parsers are pure (tested against the
// real shapes, 2026-10-05); fetchSource() does the network part.

const decode = (s) => String(s || "")
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#x?[0-9a-f]+;/gi, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
const text = (s) => decode(decode(s)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const tag = (xml, name) => { const m = String(xml).match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "i")); return m ? m[1] : ""; };

// statuspage.io summary.json → overall status, active incidents and degraded components that
// matter to us (by component name). An incident tagged with no components counts only when
// its title matches `incidentName` (OpenAI leaves ChatGPT incidents untagged).
function parseStatuspage(json, components = /.*/, incidentName = null) {
  const j = typeof json === "string" ? JSON.parse(json) : json;
  const relevant = (names, title) => (names.length ? names.some((n) => components.test(n)) : (!incidentName || incidentName.test(title)));
  const incidents = (j.incidents || []).map((i) => ({
    id: i.id, name: i.name, status: i.status, impact: i.impact, url: i.shortlink || (j.page && j.page.url) || "",
    startedAt: i.started_at || i.created_at, updatedAt: i.updated_at, components: (i.components || []).map((c) => c.name),
  })).filter((i) => relevant(i.components, i.name));
  const degraded = (j.components || []).filter((c) => c.status && c.status !== "operational" && components.test(c.name)).map((c) => ({ name: c.name, status: c.status }));
  return { indicator: (j.status || {}).indicator || "none", description: (j.status || {}).description || "", incidents, degraded };
}

// Wistia's page answers {"page":{"status":"UP"}}; Stripe's /current answers {"statuses":{api:"up",…}}.
function parseSimpleStatus(json) {
  const j = typeof json === "string" ? JSON.parse(json) : json;
  const s = String((j.page || {}).status || "").toUpperCase();
  return { indicator: s === "UP" ? "none" : "major", description: s === "UP" ? "All systems up" : `Status ${s || "unknown"}`, incidents: [], degraded: s === "UP" ? [] : [{ name: "service", status: s }] };
}
function parseStripeStatus(json) {
  const j = typeof json === "string" ? JSON.parse(json) : json;
  const degraded = Object.entries(j.statuses || {}).filter(([, v]) => v !== "up").map(([k, v]) => ({ name: k, status: v }));
  return { indicator: degraded.length ? "major" : "none", description: j.message || "", incidents: [], degraded };
}

// Google Workspace incidents.json → incidents touching our products in the last `days`.
function parseGoogleStatus(json, products, { now = Date.now(), days = 7 } = {}) {
  const j = typeof json === "string" ? JSON.parse(json) : json;
  const since = now - days * 864e5;
  const incidents = (j || []).filter((i) => (i.affected_products || []).some((p) => products.test(p.title)) && Date.parse(i.end || i.begin) >= since)
    .map((i) => ({ id: i.id, name: text(i.external_desc).slice(0, 160), status: i.end ? "resolved" : "ongoing", impact: i.severity || "", url: `https://www.google.com/appsstatus/dashboard/incidents/${i.id}`, startedAt: i.begin, updatedAt: i.modified || i.end || i.begin, components: (i.affected_products || []).map((p) => p.title) }));
  return { indicator: incidents.some((i) => i.status === "ongoing") ? "minor" : "none", description: "", incidents, degraded: [] };
}

// Discourse category latest.json (Zoom's developer-forum changelog).
function parseDiscourse(json, base) {
  const j = typeof json === "string" ? JSON.parse(json) : json;
  return ((j.topic_list || {}).topics || []).filter((t) => !/^About the /i.test(t.title))
    .map((t) => ({ id: `d${t.id}`, title: t.title, url: `${base}${t.slug}/${t.id}`, json: `${base}${t.id}.json`, date: t.created_at, summary: t.excerpt ? text(t.excerpt) : "" }));
}

// A Discourse topic's first post as text (the category list carries titles only).
async function discourseBody(jsonUrl) {
  const j = JSON.parse(await fetchText(jsonUrl, { maxBytes: 2e6 }));
  return text(((j.post_stream || {}).posts || [{}])[0].cooked || "").slice(0, 1500);
}

// RSS <item> or Atom <entry>.
function parseFeed(xml) {
  const s = String(xml);
  const blocks = s.match(/<item\b[\s\S]*?<\/item>/gi) || s.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  return blocks.map((b) => {
    const link = (b.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || text(tag(b, "link"));
    const id = text(tag(b, "guid")) || text(tag(b, "id")) || link;
    return { id, title: text(tag(b, "title")), url: link, date: text(tag(b, "pubDate")) || text(tag(b, "published")) || text(tag(b, "updated")), summary: text(tag(b, "description") || tag(b, "summary") || tag(b, "content")).slice(0, 600) };
  }).filter((i) => i.title);
}

// Visible text of a page, one line per block, for change tracking.
function pageLines(html) {
  return String(html)
    .replace(/<(script|style|noscript|svg|nav|header|footer)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|p|div|li|tr|h[1-6]|section|article|dt|dd|td)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ").split("\n").map((l) => decode(l).replace(/\s+/g, " ").trim())
    .filter((l) => l.length >= 25 && l.length <= 500);
}

// Lines that are new since the last snapshot, in page order.
function newLines(prev, cur, cap = 20) {
  const seen = new Set(prev || []);
  return (cur || []).filter((l) => !seen.has(l)).slice(0, cap);
}

// Meta's Graph API versions table: version, release date, available-until date.
function parseMetaVersions(html) {
  const lines = String(html).replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<(tr|br|p|div|li|td|th)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, " ")
    .split("\n").map((l) => decode(l).replace(/\s+/g, " ").trim()).filter(Boolean);
  const isDate = (l) => /^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(l);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^v\d+\.\d+$/.test(lines[i]) || out.some((v) => v.version === lines[i])) continue;
    const dates = lines.slice(i + 1, i + 4).filter(isDate);
    if (dates.length >= 2) out.push({ version: lines[i], released: dates[0], availableUntil: dates[1] });
  }
  return out;
}

// Pure: is a pinned version past its end date, and what does Meta run it as now?
function pinnedVersionStatus(versions, pinned, now = Date.now()) {
  const v = versions.find((x) => x.version === pinned);
  if (!v) return null;
  const live = versions.filter((x) => Date.parse(x.availableUntil) > now).sort((a, b) => Date.parse(a.availableUntil) - Date.parse(b.availableUntil));
  const expired = Date.parse(v.availableUntil) <= now;
  return { pinned, availableUntil: v.availableUntil, expired, runsAs: expired && live[0] ? live[0].version : pinned, runsAsUntil: expired && live[0] ? live[0].availableUntil : v.availableUntil };
}

async function fetchText(url, { maxBytes = 5e6, timeoutMs = 30000 } = {}) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Macintosh) mio-da-integration-watch", Accept: "*/*" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${r.status} from ${new URL(url).hostname}`);
  const t = await r.text();
  return t.length > maxBytes ? t.slice(0, maxBytes) : t;
}

// One source → { kind: "status", status } | { kind: "items", items } | { kind: "page", lines } | { kind: "versions", versions }.
async function fetchSource(src) {
  const body = await fetchText(src.url, { maxBytes: src.maxBytes || 5e6 });
  switch (src.type) {
    case "statuspage": return { kind: "status", status: parseStatuspage(body, src.components, src.incidentName) };
    case "simpleStatus": return { kind: "status", status: parseSimpleStatus(body) };
    case "stripeStatus": return { kind: "status", status: parseStripeStatus(body) };
    case "googleStatus": return { kind: "status", status: parseGoogleStatus(body, src.products) };
    case "discourse": return { kind: "items", items: parseDiscourse(body, src.base) };
    case "feed": return { kind: "items", items: parseFeed(body) };
    case "page": return { kind: "page", lines: pageLines(body) };
    case "metaVersions": return { kind: "versions", versions: parseMetaVersions(body) };
    default: throw new Error(`unknown source type ${src.type}`);
  }
}

module.exports = { discourseBody, parseStatuspage, parseSimpleStatus, parseStripeStatus, parseGoogleStatus, parseDiscourse, parseFeed, pageLines, newLines, parseMetaVersions, pinnedVersionStatus, fetchSource, text };
