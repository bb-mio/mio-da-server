// The Membership Workshop's two lead tools on the office TV (Brandon, 2026-11-11): Niche Check
// (idea.membershipworkshop.com) and the Sales Page Grader (grademysalespage.com).
//   - Leads per Sunday-to-Saturday week, from PostHog's TME project (lead_captured: a keyword means
//     Niche Check, a grade means the Grader).
//   - This week's leads by HubSpot's "50. Mechanical - Platform - Segmentation" answer: Niche Check
//     leads looked up by email, Grader leads by when their "SPA - Page graded" was saved.
//   - This week's cost per lead (2026-11-11): Meta ad spend from PostHog's data warehouse (the Meta
//     Ads source, tables northresultsmetaads_*) for the tool's campaign (Niche Check: "listbuilder…",
//     Grader: any "…grader…" campaign; it runs on Facebook group posts, so it's $0 today), divided by
//     the leads that campaign brought in (their utm_campaign). Plus pages graded and Grader leads from
//     its Facebook group posts.
// Emails are only used here to look leads up in HubSpot (read-only); only counts leave this module.
// The last good result is kept in data/tme-tools-cache.json for HubSpot or PostHog blips.

const fs = require("fs");
const path = require("path");

const TME_PROJECT = "49811";
const API = "https://api.hubapi.com";
const TZ = "America/Toronto";
const CACHE = path.join(__dirname, "..", "..", "data", "tme-tools-cache.json");
const SEG = "n50__mechanical___platform___segmentation";
const WEEKS = 8; // bars on each chart, this week included
const ROW_CAP = 1000; // posthog-ro's most rows per query

// The four answers, in order, with the short labels the TV shows.
const SEGMENTS = [
  { key: "1", label: "No idea, list or audience yet", answer: "I don’t have an idea, email list or audience yet" },
  { key: "2", label: "Audience, not making money yet", answer: "I have an audience, but not making any money yet" },
  { key: "3", label: "Making money, not recurring", answer: "I’m making money off my idea, but it’s not recurring" },
  { key: "4", label: "Membership, wants to optimize", answer: "I have a membership and want to optimize it" },
];
const norm = (s) => String(s || "").replace(/[‘’]/g, "'").trim().toLowerCase();
const segmentKey = (answer) => SEGMENTS.find((s) => norm(s.answer) === norm(answer))?.key || "none";

const STAFF = /@(membership\.io|searchie\.io|northresults\.)/i;
const notStaffSql = ["%@membership.io", "%@searchie.io", "%@northresults.%"]
  .map((d) => `lower(coalesce(toString(properties.email), '')) NOT LIKE '${d}'`).join(" AND ");

// The Sunday (Eastern) that starts each of the last `n` weeks, oldest first, as "YYYY-MM-DD".
function weekStarts(weekStartMs, n = WEEKS) {
  const day = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: TZ });
  const noon = weekStartMs + 12 * 3600e3;
  return Array.from({ length: n }, (_, i) => day(noon - (n - 1 - i) * 7 * 864e5));
}

const weeksQuery = () => `SELECT toString(toStartOfWeek(toTimeZone(timestamp, '${TZ}'), 0)) AS week,
  count(DISTINCT if(properties.keyword IS NOT NULL AND ${notStaffSql}, person_id, NULL)) AS niche,
  count(DISTINCT if(properties.grade IS NOT NULL, person_id, NULL)) AS grader
FROM events
WHERE timestamp >= now() - INTERVAL ${WEEKS * 7 + 7} DAY AND event = 'lead_captured'
  AND coalesce(toString(properties.bot_flagged), '') != 'true'
GROUP BY week ORDER BY week`;

const nicheEmailsQuery = (fromSec) => `SELECT DISTINCT lower(toString(properties.email)) AS email
FROM events
WHERE timestamp >= now() - INTERVAL 8 DAY AND timestamp >= fromUnixTimestamp(${fromSec})
  AND event = 'lead_captured' AND properties.keyword IS NOT NULL AND properties.email IS NOT NULL
  AND coalesce(toString(properties.bot_flagged), '') != 'true'`;

// This week's spend on Meta campaigns whose name matches `pattern` (an ILIKE pattern, fixed in code).
const spendQuery = (fromDay, pattern) => `SELECT round(sum(toFloat(s.spend)), 2) AS spend
FROM northresultsmetaads_campaign_stats s LEFT JOIN northresultsmetaads_campaigns c ON c.id = s.campaign_id
WHERE toDate(s.date_start) >= toDate('${fromDay}') AND c.name ILIKE '${pattern}'`;

// This week's Niche Check leads from its Meta campaign, pages graded, and Grader leads from its
// Facebook group posts (utm_campaign grader_beta_testers).
const weekStatsQuery = (fromSec) => `SELECT
  count(DISTINCT if(event = 'lead_captured' AND properties.keyword IS NOT NULL AND toString(properties.utm_campaign) ILIKE '%listbuilder%' AND ${notStaffSql}, person_id, NULL)) AS niche_meta_leads,
  countIf(event = 'grade_completed') AS pages_graded,
  count(DISTINCT if(event = 'lead_captured' AND properties.grade IS NOT NULL AND toString(properties.utm_campaign) ILIKE '%grader%', person_id, NULL)) AS grader_group_leads
FROM events
WHERE timestamp >= now() - INTERVAL 8 DAY AND timestamp >= fromUnixTimestamp(${fromSec})
  AND event IN ('lead_captured', 'grade_completed')
  AND coalesce(toString(properties.bot_flagged), '') != 'true'`;

const perLead = (spend, leads) => (spend == null || !leads ? null : Math.round((100 * spend) / leads) / 100);

// rows of [week, niche, grader] → { niche: [{from, leads}], grader: [{from, leads}] }. Niche Check
// shows the last WEEKS weeks; the Grader starts at its first week with a lead (it launched Oct 22).
function weeklyLeads(rows, starts) {
  const by = new Map(rows.map(([w, n, g]) => [String(w).slice(0, 10), { niche: Number(n) || 0, grader: Number(g) || 0 }]));
  const series = (k) => starts.map((from) => ({ from, leads: by.get(from)?.[k] || 0 }));
  const grader = series("grader");
  const first = grader.findIndex((w) => w.leads > 0);
  return { niche: series("niche"), grader: first < 0 ? grader.slice(-1) : grader.slice(first) };
}

async function hubspot(p, { token, body, fetchImpl = fetch }) {
  const r = await fetchImpl(API + p, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok && r.status !== 207) throw new Error(`HubSpot ${r.status} on ${p}`);
  return r.json();
}

// emails → segment key counts, looked up in HubSpot 100 at a time (staff addresses skipped).
async function nicheSegments(emails, opts) {
  const counts = {};
  const list = [...new Set(emails.filter((e) => e && e.includes("@") && !STAFF.test(e)))];
  for (let i = 0; i < list.length; i += 100) {
    const j = await hubspot("/crm/v3/objects/contacts/batch/read", { ...opts, body: { idProperty: "email", properties: [SEG], inputs: list.slice(i, i + 100).map((id) => ({ id })) } });
    for (const c of j.results || []) { const k = segmentKey(c.properties?.[SEG]); counts[k] = (counts[k] || 0) + 1; }
  }
  return counts;
}

// Contacts whose graded page was saved since `fromMs` → segment key counts (staff skipped).
async function graderSegments(fromMs, opts) {
  const ids = [];
  let after;
  do {
    const j = await hubspot("/crm/v3/objects/contacts/search", { ...opts, body: { filterGroups: [{ filters: [{ propertyName: "spa_page_url", operator: "HAS_PROPERTY" }] }], properties: ["email"], limit: 100, after } });
    ids.push(...(j.results || []).map((c) => c.id));
    after = j.paging?.next?.after;
  } while (after && ids.length < 10000);
  const counts = {};
  for (let i = 0; i < ids.length; i += 50) {
    const j = await hubspot("/crm/v3/objects/contacts/batch/read", { ...opts, body: { properties: [SEG, "email"], propertiesWithHistory: ["spa_page_url"], inputs: ids.slice(i, i + 50).map((id) => ({ id })) } });
    for (const c of j.results || []) {
      if (STAFF.test(c.properties?.email || "")) continue;
      const last = Math.max(...(c.propertiesWithHistory?.spa_page_url || []).map((h) => Date.parse(h.timestamp)));
      if (last >= fromMs) { const k = segmentKey(c.properties?.[SEG]); counts[k] = (counts[k] || 0) + 1; }
    }
  }
  return counts;
}

const segmentRows = (niche, grader) => SEGMENTS.map(({ key, label }) => ({ key, label, niche: niche[key] || 0, grader: grader[key] || 0 }));

// → { data, error? }. `posthog(args)` runs posthog-ro against the TME project and returns its JSON.
async function tmeTools({ weekStartMs, posthog, token = process.env.HUBSPOT_TOKEN, cache = CACHE, fetchImpl, now = Date.now() }) {
  const cached = () => { try { return JSON.parse(fs.readFileSync(cache, "utf8")); } catch { return null; } };
  try {
    const starts = weekStarts(weekStartMs);
    const weeks = weeklyLeads(posthog(["query", weeksQuery(), "--limit", String(ROW_CAP)]).rows, starts);
    const [nicheMetaLeads, pagesGraded, graderGroupLeads] = (posthog(["query", weekStatsQuery(Math.floor(weekStartMs / 1000))]).rows[0] || []).map((v) => Number(v) || 0);
    // A warehouse hiccup leaves spend unknown (null) rather than failing the whole read.
    const spendOf = (pattern) => { try { return Number(posthog(["query", spendQuery(starts[starts.length - 1], pattern)]).rows?.[0]?.[0]) || 0; } catch { return null; } };
    const nicheSpend = spendOf("%listbuilder%");
    const graderSpend = spendOf("%grader%");
    let segments = null, segmentsError;
    if (!token) segmentsError = "no HUBSPOT_TOKEN";
    else {
      try {
        const emails = posthog(["query", nicheEmailsQuery(Math.floor(weekStartMs / 1000)), "--limit", String(ROW_CAP)]).rows.map(([e]) => String(e || ""));
        const opts = { token, fetchImpl };
        const niche = await nicheSegments(emails, opts);
        const grader = await graderSegments(weekStartMs, opts);
        segments = { rows: segmentRows(niche, grader), unanswered: { niche: niche.none || 0, grader: grader.none || 0 }, capped: emails.length >= ROW_CAP };
      } catch (e) { segmentsError = e.message; }
    }
    const prev = cached();
    const data = {
      checkedAt: new Date(now).toISOString(),
      weekStart: new Date(weekStartMs).toISOString(),
      niche: { weeks: weeks.niche, metaSpend: nicheSpend, metaLeads: nicheMetaLeads, costPerLead: perLead(nicheSpend, nicheMetaLeads) },
      grader: { weeks: weeks.grader, pagesGraded, groupLeads: graderGroupLeads, adSpend: graderSpend, costPerLead: graderSpend === 0 ? 0 : perLead(graderSpend, weeks.grader.at(-1)?.leads) },
      // A HubSpot blip keeps the last good segments if they're for this same week.
      segments: segments || (prev?.weekStart === new Date(weekStartMs).toISOString() ? prev.segments : null),
    };
    fs.writeFileSync(cache, JSON.stringify(data));
    return segmentsError ? { data, error: segmentsError } : { data };
  } catch (e) {
    return { data: cached(), error: e.message };
  }
}

module.exports = { tmeTools, weekStarts, weeklyLeads, segmentKey, segmentRows, weeksQuery, nicheEmailsQuery, spendQuery, weekStatsQuery, perLead, SEGMENTS, TME_PROJECT };
