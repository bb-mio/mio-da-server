#!/usr/bin/env node
// Daily rollup — launchd @ ~23:00 America/Toronto.
// Saves the day's HubSpot tickets Brandon handled + his Slack activity into
// state.db so the Friday drafter never has to re-pull heavy APIs ("save locally
// so runner jobs aren't exhausted"). HubSpot + Slack only (Claude sessions live
// on the main Mac and are out of scope by decision).
//
// Usage: node collectDaily.js [YYYY-MM-DD]   (default: today in WEEKLY_TZ)
require("../env");
const axios = require("axios");
const { WebClient } = require("@slack/web-api");
const { createWeeklyStore } = require("./weeklyStore");
const { ymdInTz, dayBoundsMs, ymdShift } = require("./dates");

const OWNER_ID = process.env.WEEKLY_HUBSPOT_OWNER_ID || "1958763385"; // brandon.b@membership.io
const HS_PORTAL = process.env.WEEKLY_HUBSPOT_PORTAL || "23365482";
const SLACK_AUTHOR = process.env.WEEKLY_SLACK_AUTHOR || "brandon.b";
const SEARCH_API = "https://api.hubapi.com/crm/v3/objects/tickets/search";

function log(...a) { console.log(new Date().toISOString(), "[weekly-collect]", ...a); }

// stageId -> { label: "Pipeline · Stage", closed: bool }. "Handled" tickets are
// those in ACTIVE stages; Closed stages are excluded because closed tickets get
// auto-modified constantly (newsletter replies etc.) and aren't real work.
async function loadStageMap() {
  const headers = { Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}` };
  const r = await axios.get("https://api.hubapi.com/crm/v3/pipelines/tickets", { headers, timeout: 15000 });
  const map = {};
  for (const p of r.data.results || []) {
    for (const s of p.stages || []) {
      const closed = String((s.metadata && s.metadata.isClosed) || "").toLowerCase() === "true" || /closed/i.test(s.label || "");
      map[String(s.id)] = { label: `${p.label} · ${s.label}`, closed };
    }
  }
  return map;
}

async function collectTickets(day) {
  if (!process.env.HUBSPOT_TOKEN) { log("no HUBSPOT_TOKEN — skipping tickets"); return []; }
  const { startMs, endMs } = dayBoundsMs(day);
  const headers = { Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}`, "Content-Type": "application/json" };
  const stageMap = await loadStageMap().catch((e) => { log("pipelines fetch failed:", e.message); return {}; });
  const out = [];
  let after, scanned = 0, skippedClosed = 0;
  do {
    const body = {
      filterGroups: [{ filters: [
        { propertyName: "hubspot_owner_id", operator: "EQ", value: OWNER_ID },
        { propertyName: "hs_lastmodifieddate", operator: "GTE", value: String(startMs) },
        { propertyName: "hs_lastmodifieddate", operator: "LT", value: String(endMs) },
      ] }],
      properties: ["subject", "hs_pipeline_stage", "hs_lastmodifieddate"],
      sorts: [{ propertyName: "hs_lastmodifieddate", direction: "DESCENDING" }],
      limit: 100, after,
    };
    const r = await axios.post(SEARCH_API, body, { headers, timeout: 20000 });
    for (const t of r.data.results || []) {
      scanned++;
      const p = t.properties || {};
      const info = stageMap[String(p.hs_pipeline_stage)] || null;
      if (info && info.closed) { skippedClosed++; continue; } // active work only
      out.push({
        day, ticket_id: t.id, subject: p.subject || "(no subject)",
        stage: info ? info.label : (p.hs_pipeline_stage || ""),
        url: `https://app.hubspot.com/contacts/${HS_PORTAL}/record/0-5/${t.id}`,
        last_modified: p.hs_lastmodifieddate || "",
      });
    }
    after = r.data.paging && r.data.paging.next && r.data.paging.next.after;
  } while (after && scanned < 2000);
  log(`tickets: scanned ${scanned}, kept ${out.length} active, skipped ${skippedClosed} closed`);
  return out;
}

async function collectSlack(day) {
  const token = process.env.SLACK_USER_TOKEN;
  if (!token) { log("no SLACK_USER_TOKEN — skipping slack"); return []; }
  const web = new WebClient(token);
  const { startMs, endMs } = dayBoundsMs(day);
  // Slack search date operators are day-granular and TZ-fuzzy; bracket the day
  // with after:/before: (exclusive), then filter precisely by message ts.
  const query = `from:@${SLACK_AUTHOR} after:${ymdShift(day, -1)} before:${ymdShift(day, 1)}`;
  const out = [];
  let page = 1, pages = 1;
  do {
    const r = await web.search.messages({ query, count: 100, page, sort: "timestamp" });
    const matches = (r.messages && r.messages.matches) || [];
    for (const m of matches) {
      const tsMs = Math.floor(parseFloat(m.ts) * 1000);
      if (tsMs < startMs || tsMs >= endMs) continue;
      out.push({
        day, ts: m.ts,
        channel: (m.channel && (m.channel.name || m.channel.id)) || "",
        text: (m.text || "").slice(0, 1200),
        permalink: m.permalink || "",
        thread_ts: (m.thread_ts && String(m.thread_ts)) || "",
      });
    }
    pages = (r.messages && r.messages.paging && r.messages.paging.pages) || 1;
    page++;
  } while (page <= pages && page <= 10);
  return out;
}

(async () => {
  const day = process.argv[2] || ymdInTz();
  const store = createWeeklyStore();
  try {
    const tickets = await collectTickets(day).catch((e) => { log("hubspot error:", e.message); return []; });
    for (const t of tickets) store.upsertTicket(t);
    const slack = await collectSlack(day).catch((e) => { log("slack error:", e.message); return []; });
    for (const s of slack) store.upsertSlack(s);
    store.setMeta(`collected:${day}`, new Date().toISOString());
    log(`day ${day}: saved ${tickets.length} tickets, ${slack.length} slack messages`);
  } finally {
    store.close();
  }
})().catch((e) => { console.error("[weekly-collect] fatal:", e); process.exit(1); });
