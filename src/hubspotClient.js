// Minimal HubSpot ticket reader (Node port of HubSpotReader's Python client).
// Reads recent tickets via the CRM search API. Read-only — never writes.

const SEARCH_API = "https://api.hubapi.com/crm/v3/objects/tickets/search";
const PIPELINES_API = "https://api.hubapi.com/crm/v3/pipelines/tickets";
const PROPERTIES = ["subject", "content", "hs_pipeline", "hs_pipeline_stage", "hs_ticket_priority", "createdate", "source_type", "hubspot_owner_id", "closed_date", "hs_last_message_received_at"];
// HubSpot record URL: /contacts/{portalId}/record/0-5/{ticketId} (0-5 = ticket object).
const PORTAL_ID = process.env.HUBSPOT_PORTAL_ID || "23365482";

function ticketUrl(id) {
  return `https://app.hubspot.com/contacts/${PORTAL_ID}/record/0-5/${id}`;
}

function normalize(r) {
  const p = r.properties || {};
  return {
    id: r.id,
    subject: p.subject || "",
    body: p.content || "",
    createdAt: p.createdate || null,
    priority: p.hs_ticket_priority || null,
    pipelineId: p.hs_pipeline || null,
    stageId: p.hs_pipeline_stage || null,
    sourceType: p.source_type || null,
    ownerId: p.hubspot_owner_id || null,
    closedAt: p.closed_date || null,
    lastCustomerResponseAt: p.hs_last_message_received_at || null,
    url: ticketUrl(r.id),
  };
}

// pipelines = { labels: {pipelineId: label}, stages: {pipelineId: {stageId: label}} }
function resolveNames(ticket, pipelines) {
  ticket.pipelineName = (pipelines.labels || {})[ticket.pipelineId] || null;
  ticket.stageName = ((pipelines.stages || {})[ticket.pipelineId] || {})[ticket.stageId] || null;
  return ticket;
}

// Ticket-search filters. Without a pipelineId this is byte-identical to what the
// DA has always sent, so its poll is unchanged.
function buildTicketSearchFilters(sinceMs, pipelineId) {
  const filters = [{ propertyName: "createdate", operator: "GTE", value: sinceMs }];
  if (pipelineId) filters.push({ propertyName: "hs_pipeline", operator: "EQ", value: String(pipelineId) });
  return filters;
}

function createHubspotClient({ token } = {}) {
  token = token || process.env.HUBSPOT_TOKEN;
  let pipelinesCache = null; // { labels, stages }

  async function ensurePipelines(axios) {
    if (pipelinesCache) return pipelinesCache;
    const resp = await axios.get(PIPELINES_API, {
      headers: { Authorization: `Bearer ${token}` }, timeout: 15000,
    });
    const labels = {}, stages = {};
    for (const p of resp.data.results || []) {
      labels[p.id] = p.label;
      stages[p.id] = {};
      for (const s of p.stages || []) stages[p.id][s.id] = s.label;
    }
    pipelinesCache = { labels, stages };
    return pipelinesCache;
  }

  // Enrich tickets with the associated contact's name + email (the sender).
  // Two batched calls (associations, then contacts) per chunk of 100 — best
  // effort: on any failure the sender fields are simply left null.
  async function attachSenders(tickets, axios) {
    const auth = { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 15000 };
    for (let i = 0; i < tickets.length; i += 100) {
      const chunk = tickets.slice(i, i + 100).filter((t) => t.id);
      if (!chunk.length) continue;
      try {
        const ar = await axios.post(
          "https://api.hubapi.com/crm/v4/associations/tickets/contacts/batch/read",
          { inputs: chunk.map((t) => ({ id: String(t.id) })) }, auth
        );
        const ticketToContact = {}; const contactIds = new Set();
        for (const r of ar.data.results || []) {
          const cid = r.to && r.to[0] && r.to[0].toObjectId;
          if (cid != null) { ticketToContact[r.from.id] = String(cid); contactIds.add(String(cid)); }
        }
        if (!contactIds.size) continue;
        const cr = await axios.post(
          "https://api.hubapi.com/crm/v3/objects/contacts/batch/read",
          { properties: ["email", "firstname", "lastname"], inputs: [...contactIds].map((id) => ({ id })) }, auth
        );
        const byId = {};
        for (const c of cr.data.results || []) byId[c.id] = c.properties || {};
        for (const t of chunk) {
          const p = byId[ticketToContact[t.id]];
          if (!p) continue;
          t.senderEmail = p.email || null;
          t.senderName = [p.firstname, p.lastname].filter(Boolean).join(" ") || null;
        }
      } catch { /* leave sender null on any error */ }
    }
    return tickets;
  }

  async function fetchRecentTickets(limit = 20) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const pipelines = await ensurePipelines(axios).catch(() => ({ labels: {}, stages: {} }));
    const resp = await axios.post(
      SEARCH_API,
      {
        sorts: [{ propertyName: "createdate", direction: "DESCENDING" }],
        properties: PROPERTIES,
        limit,
      },
      { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 15000 }
    );
    return attachSenders((resp.data.results || []).map((r) => resolveNames(normalize(r), pipelines)), axios);
  }

  // All tickets created at/after `sinceIso`, oldest-first, paginated. Guarantees
  // no gap misses: on resume after downtime, this backfills everything since the
  // watermark regardless of volume. `cap` bounds a runaway first-run backfill.
  async function fetchTicketsSince(sinceIso, { cap = 300, pipelineId = null } = {}) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const pipelines = await ensurePipelines(axios).catch(() => ({ labels: {}, stages: {} }));
    const sinceMs = String(Date.parse(sinceIso));
    const out = [];
    let after;
    do {
      const resp = await axios.post(
        SEARCH_API,
        {
          filterGroups: [{ filters: buildTicketSearchFilters(sinceMs, pipelineId) }],
          sorts: [{ propertyName: "createdate", direction: "ASCENDING" }],
          properties: PROPERTIES,
          limit: 100,
          after,
        },
        { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 15000 }
      );
      for (const r of resp.data.results || []) out.push(resolveNames(normalize(r), pipelines));
      after = resp.data.paging && resp.data.paging.next && resp.data.paging.next.after;
    } while (after && out.length < cap);
    return attachSenders(out, axios);
  }

  async function fetchTicket(id) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const pipelines = await ensurePipelines(axios).catch(() => ({ labels: {}, stages: {} }));
    const resp = await axios.get(
      `https://api.hubapi.com/crm/v3/objects/tickets/${id}?properties=${PROPERTIES.join(",")}`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    );
    const [ticket] = await attachSenders([resolveNames(normalize(resp.data), pipelines)], axios);
    return ticket;
  }

  // Email-based tickets keep the conversation in associated EMAIL engagements,
  // not the ticket body. Returns the thread (chronological): {from, direction, subject, text}.
  async function getTicketEmails(id, limit = 6) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const auth = { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 };
    const assoc = await axios.get(`https://api.hubapi.com/crm/v4/objects/tickets/${id}/associations/emails`, auth);
    // Every email (up to 100, one batch read), sorted by its own time, then the last N.
    // hs_timestamp is an ISO string: Number() of it was 0 for every email, so the "sort"
    // did nothing and the order was whatever HubSpot returned (fixed 2026-10-22).
    const ids = (assoc.data.results || []).map((r) => r.toObjectId).filter(Boolean).slice(-100);
    if (!ids.length) return [];
    const batch = await axios.post(
      "https://api.hubapi.com/crm/v3/objects/emails/batch/read",
      { properties: ["hs_email_subject", "hs_email_text", "hs_email_html", "hs_email_from_email", "hs_email_direction", "hs_timestamp"], inputs: ids.map((i) => ({ id: String(i) })) },
      { headers: { ...auth.headers, "Content-Type": "application/json" }, timeout: 15000 }
    );
    return (batch.data.results || [])
      .map((e) => {
        const p = e.properties || {};
        return { from: p.hs_email_from_email || "", direction: p.hs_email_direction || "", subject: p.hs_email_subject || "", text: p.hs_email_text || htmlToText(p.hs_email_html), ts: Date.parse(p.hs_timestamp) || 0 };
      })
      .sort((a, b) => a.ts - b.ts)
      .slice(-limit);
  }

  // owner_id -> email, fetched once and cached (owners rarely change mid-run).
  let ownersCache = null;
  async function fetchOwners(axios) {
    if (ownersCache) return ownersCache;
    const map = {};
    try {
      let after;
      do {
        const resp = await axios.get("https://api.hubapi.com/crm/v3/owners", {
          headers: { Authorization: `Bearer ${token}` }, params: { limit: 100, after }, timeout: 15000,
        });
        for (const o of resp.data.results || []) if (o.id && o.email) map[String(o.id)] = o.email;
        after = resp.data.paging && resp.data.paging.next && resp.data.paging.next.after;
      } while (after);
      ownersCache = map;
    } catch { return map; }
    return ownersCache;
  }

  // Every currently-open ticket (closed_date not set), oldest-first, with owner
  // email resolved. Used by the SLA pass — the open backlog is the real working
  // set. `cap` bounds a pathological backlog.
  async function fetchOpenTickets({ cap = 500 } = {}) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const pipelines = await ensurePipelines(axios).catch(() => ({ labels: {}, stages: {} }));
    const owners = await fetchOwners(axios);
    const out = [];
    let after;
    do {
      const resp = await axios.post(
        SEARCH_API,
        {
          filterGroups: [{ filters: [{ propertyName: "closed_date", operator: "NOT_HAS_PROPERTY" }] }],
          sorts: [{ propertyName: "createdate", direction: "ASCENDING" }],
          properties: PROPERTIES,
          limit: 100,
          after,
        },
        { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 15000 }
      );
      for (const r of resp.data.results || []) {
        const t = resolveNames(normalize(r), pipelines);
        t.ownerEmail = t.ownerId ? owners[String(t.ownerId)] || null : null;
        out.push(t);
      }
      after = resp.data.paging && resp.data.paging.next && resp.data.paging.next.after;
    } while (after && out.length < cap);
    return out;
  }

  // ACV for a ticket's associated company (drives the SLA tier). Only worth
  // calling for high-priority tickets, where tier changes the deadline. Cached
  // per ticket for the process lifetime. Returns null when unknown.
  const acvCache = new Map();
  async function fetchTierAcv(ticketId) {
    if (acvCache.has(ticketId)) return acvCache.get(ticketId);
    const axios = require("axios");
    const auth = { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 15000 };
    let acv = null;
    try {
      const ar = await axios.post(
        "https://api.hubapi.com/crm/v4/associations/tickets/companies/batch/read",
        { inputs: [{ id: String(ticketId) }] }, auth
      );
      const to = ar.data.results && ar.data.results[0] && ar.data.results[0].to;
      const companyId = to && to[0] && (to[0].toObjectId != null ? String(to[0].toObjectId) : null);
      if (companyId) {
        const cr = await axios.post(
          "https://api.hubapi.com/crm/v3/objects/companies/batch/read",
          { properties: ["name", "annualrevenue", "hs_annual_revenue"], inputs: [{ id: companyId }] }, auth
        );
        const props = (cr.data.results && cr.data.results[0] && cr.data.results[0].properties) || {};
        const raw = props.annualrevenue || props.hs_annual_revenue || "";
        const n = parseFloat(raw);
        acv = Number.isFinite(n) ? n : null;
      }
    } catch { acv = null; }
    acvCache.set(ticketId, acv);
    return acv;
  }

  // Full investigation context for one ticket (mirrors /engineer Step 0.5): the
  // customer's own email, the email thread text, and DOWNLOADED attachments AND
  // inline screenshots (signed-url resolved). Returns paths the DA can Read.
  // This is what turns "no id / no screenshot supplied" into a real answer — the
  // ticket almost always contains the customer email + hub URL + the broken screen.
  async function fetchTicketExtras(id, { downloadDir } = {}) {
    const axios = require("axios");
    const fs = require("fs"); const path = require("path");
    const auth = { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 };
    const out = { senderEmail: "", thread: [], contactHistory: [], screenshots: [], attachments: [] };
    // 1. customer email (ticket -> contacts)
    let cid = null;
    try {
      const a = await axios.get(`https://api.hubapi.com/crm/v4/objects/tickets/${id}/associations/contacts`, auth);
      cid = ((a.data.results || [])[0] || {}).toObjectId;
      if (cid) {
        const c = await axios.get(`https://api.hubapi.com/crm/v3/objects/contacts/${cid}?properties=email`, auth);
        out.senderEmail = (c.data.properties || {}).email || "";
      }
    } catch {}
    // 2. the WHOLE email thread, first email to latest (Brandon, 2026-10-22: "start from the
    // first message of the hubspot ticket to the latest"; it was the last 6, unsorted), each
    // with its time, and the attachment + inline-image file ids, newest email's first.
    const fileIds = [];
    const ticketEmailIds = new Set();
    try {
      const assoc = await axios.get(`https://api.hubapi.com/crm/v4/objects/tickets/${id}/associations/emails`, auth);
      const ids = (assoc.data.results || []).map((r) => r.toObjectId).filter(Boolean).slice(-100);
      ids.forEach((i) => ticketEmailIds.add(String(i)));
      if (ids.length) {
        const batch = await axios.post("https://api.hubapi.com/crm/v3/objects/emails/batch/read",
          { properties: ["hs_email_subject", "hs_email_text", "hs_email_html", "hs_email_from_email", "hs_email_direction", "hs_timestamp", "hs_attachment_ids"], inputs: ids.map((i) => ({ id: String(i) })) },
          { headers: { ...auth.headers, "Content-Type": "application/json" }, timeout: 20000 });
        const emails = (batch.data.results || []).map((e) => ({ p: e.properties || {}, ts: Date.parse((e.properties || {}).hs_timestamp) || 0 })).sort((x, y) => x.ts - y.ts);
        for (const { p, ts } of emails) {
          const files = (p.hs_attachment_ids || "").split(";").map((f) => f.trim()).filter(Boolean);
          // 16k: a forwarded chain with signatures runs 9-12k (Victoria Westcott, 2026-10-27).
          out.thread.push({ ts, from: p.hs_email_from_email || "", direction: p.hs_email_direction || "", subject: p.hs_email_subject || "", text: (p.hs_email_text || "").slice(0, 16000), attachments: files.length });
        }
        for (const { p } of [...emails].reverse()) { // newest first: the latest screenshots always make the cut
          for (const fid of (p.hs_attachment_ids || "").split(";")) if (fid.trim() && !fileIds.includes(fid.trim())) fileIds.push(fid.trim());
          for (const m of (p.hs_email_html || "").matchAll(/filemanager\/api\/v\d+\/files\/(\d+)\/signed-url/g)) if (!fileIds.includes(m[1])) fileIds.push(m[1]);
        }
      }
    } catch {}
    // 2b. the CONTACT's broader email history across OTHER threads. Cancellations,
    // prior refunds, and earlier support replies frequently live on a DIFFERENT ticket
    // than the one in hand — reading only the current thread is exactly what turns a
    // real cancellation into a false "no cancellation history" (the Vicki case,
    // 2026-08). Pull the contact's emails, drop the ones already in this ticket's
    // thread, and hand back a dated timeline so the DA can reconstruct what happened.
    try {
      if (cid) {
        out.contactHistory = await contactEmails(cid, { exclude: ticketEmailIds });
      }
    } catch {}
    // 3. resolve signed URL + download each file — images go to `screenshots` (the DA Reads them)
    if (downloadDir && fileIds.length) {
      for (const fid of fileIds.slice(0, Number(process.env.TICKET_MAX_FILES || 12))) {
        try {
          const s = await axios.get(`https://api.hubapi.com/files/v3/files/${fid}/signed-url`, auth);
          const url = (s.data || {}).url; if (!url) continue;
          const ext = ((s.data || {}).extension || "").toLowerCase();
          const isImg = /^(png|jpe?g|gif|webp)$/.test(ext) || /image/i.test((s.data || {}).type || "");
          const dest = path.join(downloadDir, `hs-${id}-${fid}.${ext || (isImg ? "png" : "bin")}`);
          const bin = await axios.get(url, { responseType: "arraybuffer", timeout: 30000 });
          fs.writeFileSync(dest, Buffer.from(bin.data));
          if (isImg) out.screenshots.push(dest); else out.attachments.push({ path: dest, name: (s.data || {}).name || `file-${fid}` });
        } catch {}
      }
    }
    return out;
  }

  // ── writes. Everything above this line is read-only; these three are the only
  // methods that mutate HubSpot, and they exist so a previewed draft can be filed
  // verbatim instead of being regenerated.
  const writeHeaders = () => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

  // A contact's emails across all threads, oldest first (the last `limit`), minus `exclude`.
  // maxChars: 900 keeps prompts small; dispute evidence (dispute.js) needs whole emails.
  async function contactEmails(cid, { exclude = new Set(), limit = 30, maxChars = 900 } = {}) {
    const axios = require("axios");
    const auth = { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 };
    const ca = await axios.get(`https://api.hubapi.com/crm/v4/objects/contacts/${cid}/associations/emails`, auth);
    const ids = (ca.data.results || []).map((r) => r.toObjectId).filter(Boolean).filter((i) => !exclude.has(String(i))).slice(-limit);
    if (!ids.length) return [];
    const cb = await axios.post("https://api.hubapi.com/crm/v3/objects/emails/batch/read",
      { properties: ["hs_email_subject", "hs_email_text", "hs_email_html", "hs_email_from_email", "hs_email_direction", "hs_timestamp"], inputs: ids.map((i) => ({ id: String(i) })) },
      { headers: { ...auth.headers, "Content-Type": "application/json" }, timeout: 20000 });
    // hs_timestamp is an ISO string (e.g. "2026-03-18T…Z"), NOT epoch — Date.parse it.
    const parseTs = (v) => (/^\d+$/.test(v) ? Number(v) : Date.parse(v)) || 0;
    return (cb.data.results || [])
      .map((e) => { const p = e.properties || {}; return { from: p.hs_email_from_email || "", direction: p.hs_email_direction || "", subject: p.hs_email_subject || "", text: (p.hs_email_text || htmlToText(p.hs_email_html)).replace(/\s+\n/g, "\n").slice(0, maxChars), ts: parseTs(p.hs_timestamp) }; })
      .sort((a, b) => a.ts - b.ts);
  }
  // The same history starting from an email address (prefetch.js, when Jev says a request
  // needs the customer's earlier conversations and no ticket carried them in).
  async function contactHistoryByEmail(email, { limit = 12, maxChars } = {}) {
    const cid = await findContactIdByEmail(email);
    return cid ? { found: true, contactId: cid, emails: await contactEmails(cid, { limit, maxChars }) } : { found: false, emails: [] };
  }
  // One contact's properties by email (null when there's no such contact).
  async function contactByEmail(email, properties = []) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const r = await axios.post(
      "https://api.hubapi.com/crm/v3/objects/contacts/search",
      { filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: String(email) }] }], properties: ["email", ...properties], limit: 1 },
      { headers: writeHeaders(), timeout: 15000 }
    );
    const hit = (r.data.results || [])[0];
    return hit ? { id: String(hit.id), properties: hit.properties || {} } : null;
  }
  async function findContactIdByEmail(email) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    if (!email) return null;
    const axios = require("axios");
    const r = await axios.post(
      "https://api.hubapi.com/crm/v3/objects/contacts/search",
      { filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: String(email) }] }], properties: ["email"], limit: 1 },
      { headers: writeHeaders(), timeout: 15000 }
    );
    const hit = (r.data.results || [])[0];
    return hit ? String(hit.id) : null;
  }

  async function createTicket(opts) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const r = await axios.post("https://api.hubapi.com/crm/v3/objects/tickets", buildTicketPayload(opts), { headers: writeHeaders(), timeout: 20000 });
    return { id: String(r.data.id), url: ticketUrl(r.data.id) };
  }

  async function createNote(opts) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const r = await axios.post("https://api.hubapi.com/crm/v3/objects/notes", buildNotePayload(opts), { headers: writeHeaders(), timeout: 20000 });
    return { id: String(r.data.id) };
  }

  // Open Mio - Support tickets with the fields autoRun.waitingOnUs needs (≤ 200, newest first).
  async function searchOpenSupport({ pipelineId = "26983269" } = {}) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const axios = require("axios");
    const props = ["subject", "createdate", "hs_pipeline", "hs_pipeline_stage", "hs_is_closed", "hs_last_message_received_at", "hs_last_message_sent_at"];
    const out = [];
    let after;
    do {
      const r = await axios.post(
        SEARCH_API,
        {
          filterGroups: [{ filters: [{ propertyName: "hs_pipeline", operator: "EQ", value: pipelineId }, { propertyName: "hs_is_closed", operator: "EQ", value: "false" }] }],
          sorts: [{ propertyName: "createdate", direction: "DESCENDING" }],
          properties: props,
          limit: 100,
          after,
        },
        { headers: writeHeaders(), timeout: 20000 }
      );
      out.push(...(r.data.results || []));
      after = r.data.paging && r.data.paging.next && r.data.paging.next.after;
    } while (after && out.length < 200);
    return out;
  }

  // A write: one screenshot into HubSpot Files as PRIVATE (see privateUploadForm). → the file id.
  async function uploadPrivateFile({ path: p, name }) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const bytes = require("fs").readFileSync(p);
    const r = await fetch("https://api.hubapi.com/files/v3/files", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: privateUploadForm({ name: name || require("path").basename(p), bytes }), signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`HubSpot file upload ${r.status}`);
    return String((await r.json()).id);
  }

  return { fetchRecentTickets, fetchTicketsSince, fetchTicket, getTicketEmails, fetchTicketExtras, fetchOpenTickets, fetchOwners, fetchTierAcv, findContactIdByEmail, contactByEmail, contactEmails, contactHistoryByEmail, createTicket, createNote, searchOpenSupport, uploadPrivateFile };
}

// Association type ids, read from /crm/v4/associations/{from}/{to}/labels rather
// than assumed.
const ASSOC = { NOTE_TO_TICKET: 228, NOTE_TO_CONTACT: 202, TICKET_TO_CONTACT: 16 };

const assocTo = (id, typeId) => ({
  to: { id: String(id) },
  types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: typeId }],
});

function buildTicketPayload({ subject, content, pipelineId, stageId, ownerId, contactId }) {
  if (!subject) throw new Error("ticket subject is required");
  if (!pipelineId || !stageId) throw new Error("ticket pipeline and stage are required");
  const properties = {
    subject: String(subject),
    hs_pipeline: String(pipelineId),
    hs_pipeline_stage: String(stageId),
  };
  if (content) properties.content = String(content);
  if (ownerId) properties.hubspot_owner_id = String(ownerId);
  const payload = { properties };
  if (contactId) payload.associations = [assocTo(contactId, ASSOC.TICKET_TO_CONTACT)];
  return payload;
}

// attachmentIds: HubSpot file ids (uploadPrivateFile) shown on the note, e.g. the DA's screenshots.
function buildNotePayload({ body, timestamp, ticketId, contactId, attachmentIds = [] }) {
  if (!body) throw new Error("note body is required");
  const payload = {
    properties: { hs_note_body: String(body), hs_timestamp: String(timestamp || Date.now()) },
  };
  if (attachmentIds && attachmentIds.length) payload.properties.hs_attachment_ids = attachmentIds.join(";");
  const associations = [];
  if (ticketId) associations.push(assocTo(ticketId, ASSOC.NOTE_TO_TICKET));
  if (contactId) associations.push(assocTo(contactId, ASSOC.NOTE_TO_CONTACT));
  if (associations.length) payload.associations = associations;
  return payload;
}

// A screenshot as a PRIVATE HubSpot file (only signed-in HubSpot users can open it). Customer
// hubs and member views can show personal data, so never PUBLIC (2026-11-05).
function privateUploadForm({ name, bytes }) {
  const fd = new FormData();
  fd.append("file", new Blob([bytes], { type: "image/png" }), name);
  fd.append("folderPath", "/Mio DA screenshots");
  fd.append("options", JSON.stringify({ access: "PRIVATE", overwrite: false }));
  return fd;
}

// An email with no plain-text part, read from its HTML: some mail clients send HTML only, and HubSpot then has an
// empty hs_email_text (Yvette Erger's replies on ticket 51667054454 came through as "", so drafts and escalations
// never saw what she wrote; found 2026-11-26). The quoted earlier thread (Gmail, Outlook, Apple Mail) is dropped,
// so our own words quoted back aren't read as the customer's.
function htmlToText(html) {
  let h = String(html || "");
  if (!h) return "";
  const cut = h.search(/<div[^>]*class="[^"]*gmail_quote|<blockquote|<div[^>]*id="(appendonsend|divRplyFwdMsg|mail-editor-reference-message-container)"/i);
  if (cut > 0) h = h.slice(0, cut);
  h = h.replace(/<(style|script|head|title)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr|h[1-6]|table)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, "&");
  return h.split("\n").map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

module.exports = {
  htmlToText,
  createHubspotClient, normalize, resolveNames, buildTicketSearchFilters,
  buildTicketPayload, buildNotePayload, privateUploadForm, ASSOC,
};
