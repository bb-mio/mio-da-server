// hubspotTickets — the few HubSpot calls the ticket watch and bug report need,
// kept out of hubspotClient.js (another session's WIP). Emails come back with
// REAL timestamps: hs_timestamp is an ISO string, so it is Date.parse'd.
// The only write is setStage (auto-close and its Reopen button). The bug report
// adds read-only lookups: open Jira-linked tickets, the customer, their spend.
const API = "https://api.hubapi.com";
// The Jira integration stores several keys on one ticket, comma-separated.
const splitKeys = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);

function createHubspotTickets({ token = process.env.HUBSPOT_TOKEN, http = require("axios") } = {}) {
  const auth = () => ({ headers: { Authorization: `Bearer ${token}` }, timeout: 20000 });
  let closedByPipeline = null;

  async function emails(ticketId, limit = 10) {
    const a = await http.get(`${API}/crm/v4/objects/tickets/${ticketId}/associations/emails`, auth());
    const ids = ((a.data && a.data.results) || []).map((r) => String(r.toObjectId)).slice(-limit); // ids grow over time
    if (!ids.length) return [];
    const b = await http.post(`${API}/crm/v3/objects/emails/batch/read`, {
      properties: ["hs_email_text", "hs_email_direction", "hs_timestamp", "hs_email_from_email", "hs_attachment_ids", "hs_email_subject"],
      inputs: ids.map((id) => ({ id })),
    }, auth());
    return ((b.data && b.data.results) || []).map((e) => {
      const p = e.properties || {};
      return { id: String(e.id), direction: p.hs_email_direction || "", inbound: /INCOMING/i.test(p.hs_email_direction || ""),
        text: p.hs_email_text || "", from: p.hs_email_from_email || "", subject: p.hs_email_subject || "", ts: Date.parse(p.hs_timestamp) || 0,
        attachments: String(p.hs_attachment_ids || "").split(";").filter((x) => x.trim()).length };
    }).sort((x, y) => x.ts - y.ts);
  }

  async function stageEnteredAt(ticketId) {
    const r = await http.get(`${API}/crm/v3/objects/tickets/${ticketId}?properties=hs_v2_date_entered_current_stage`, auth());
    return Date.parse(((r.data && r.data.properties) || {}).hs_v2_date_entered_current_stage) || null;
  }

  let pipelineList = null;
  async function pipelines() {
    if (!pipelineList) pipelineList = ((await http.get(`${API}/crm/v3/pipelines/tickets`, auth())).data || {}).results || [];
    return pipelineList;
  }
  const isClosed = (s) => (s.metadata || {}).ticketState === "CLOSED" || String((s.metadata || {}).isClosed) === "true";

  async function closedStageFor(pipelineId) {
    if (!closedByPipeline) {
      closedByPipeline = {};
      for (const p of await pipelines()) {
        const s = (p.stages || []).find((x) => (x.metadata || {}).ticketState === "CLOSED");
        if (s) closedByPipeline[String(p.id)] = String(s.id);
      }
    }
    return closedByPipeline[String(pipelineId)] || null;
  }

  // Every stage the ticket has been in, oldest first: [{ stageId, at (ms) }] (HubSpot property history).
  async function stageHistory(ticketId) {
    const r = await http.get(`${API}/crm/v3/objects/tickets/${ticketId}?propertiesWithHistory=hs_pipeline_stage`, auth());
    const h = (((r.data || {}).propertiesWithHistory) || {}).hs_pipeline_stage || [];
    return h.map((x) => ({ stageId: String(x.value), at: Date.parse(x.timestamp) || 0 })).filter((x) => x.at).sort((a, b) => a.at - b.at);
  }
  // When the ticket was closed (entered a closed stage), oldest first. Each close restarts the
  // escalation count (src/turns.js).
  async function closeTimes(ticketId) {
    const closed = new Set((await pipelines()).flatMap((p) => (p.stages || []).filter(isClosed).map((s) => String(s.id))));
    return (await stageHistory(ticketId)).filter((x) => closed.has(x.stageId)).map((x) => x.at);
  }

  async function setStage(ticketId, stageId) {
    await http.patch(`${API}/crm/v3/objects/tickets/${ticketId}`, { properties: { hs_pipeline_stage: String(stageId) } }, auth());
  }

  // Every open ticket (any pipeline) linked to a Jira issue, most recently modified
  // first: KibanaToolUI's bug-tickets query, which the weekly bug report mirrors.
  // A ticket can carry several Jira keys ("SRCH-1, SRCH-2"), index-aligned with
  // its status and priority lists.
  async function openJiraTickets() {
    const closed = (await pipelines()).flatMap((p) => (p.stages || []).filter(isClosed).map((s) => String(s.id)));
    const split = splitKeys;
    const out = [];
    let after;
    do {
      const r = await http.post(`${API}/crm/v3/objects/tickets/search`, {
        filterGroups: [{ filters: [{ propertyName: "si_jira_issue_key", operator: "HAS_PROPERTY" },
          ...(closed.length ? [{ propertyName: "hs_pipeline_stage", operator: "NOT_IN", values: closed }] : [])] }],
        properties: ["hubspot_owner_id", "si_jira_issue_key", "si_jira_issue_status", "si_jira_issue_priority"],
        sorts: [{ propertyName: "hs_lastmodifieddate", direction: "DESCENDING" }], limit: 100, ...(after ? { after } : {}),
      }, auth());
      for (const t of (r.data && r.data.results) || []) {
        const p = t.properties || {};
        out.push({ id: String(t.id), ownerId: p.hubspot_owner_id || null, keys: split(p.si_jira_issue_key),
          statuses: split(p.si_jira_issue_status), priorities: split(p.si_jira_issue_priority) });
      }
      after = r.data && r.data.paging && r.data.paging.next && r.data.paging.next.after;
    } while (after && out.length < 1000);
    return out;
  }

  // The CUSTOMER on a ticket, not our own staff: the first external contact, else
  // the first external address on its emails (a ticket is often associated only
  // with the staffer who owns the thread). Same rule as customer-caution/check.py.
  const INTERNAL = /@(membership\.io|searchie\.io|searchie\.com)$/i;
  const external = (list) => list.map((e) => String(e || "").trim().toLowerCase()).find((e) => e.includes("@") && !INTERNAL.test(e)) || null;
  async function customerEmail(ticketId) {
    const a = await http.get(`${API}/crm/v4/objects/tickets/${ticketId}/associations/contacts`, auth());
    const ids = ((a.data && a.data.results) || []).map((r) => String(r.toObjectId));
    if (ids.length) {
      const d = await http.post(`${API}/crm/v3/objects/contacts/batch/read`, { properties: ["email"], inputs: ids.map((id) => ({ id })) }, auth());
      const hit = external(((d.data && d.data.results) || []).map((c) => (c.properties || {}).email));
      if (hit) return hit;
    }
    const ea = await http.get(`${API}/crm/v4/objects/tickets/${ticketId}/associations/emails`, auth());
    const eids = ((ea.data && ea.data.results) || []).map((r) => String(r.toObjectId)).slice(0, 100);
    if (!eids.length) return null;
    const b = await http.post(`${API}/crm/v3/objects/emails/batch/read`, {
      properties: ["hs_email_from_email", "hs_email_to_email", "hs_email_direction", "hs_timestamp"], inputs: eids.map((id) => ({ id })) }, auth());
    const ts = (e) => String((e.properties || {}).hs_timestamp || "");
    for (const e of ((b.data && b.data.results) || []).sort((x, y) => ts(x).localeCompare(ts(y)))) {
      const p = e.properties || {};
      const hit = external(p.hs_email_direction === "INCOMING_EMAIL" ? [p.hs_email_from_email] : [...String(p.hs_email_to_email || "").split(";"), p.hs_email_from_email]);
      if (hit) return hit;
    }
    return null;
  }

  // Lifetime spend on the contact: the larger of Mio customer value and total
  // revenue (check.py's rule, minus TME, which is partner-side). null = no contact.
  async function contactSpend(email) {
    const r = await http.post(`${API}/crm/v3/objects/contacts/search`, {
      filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: email }] }], properties: ["mio_customer_value", "total_revenue"], limit: 1 }, auth());
    const c = ((r.data && r.data.results) || [])[0];
    if (!c) return null;
    const p = c.properties || {};
    return Math.max(Number(p.mio_customer_value) || 0, Number(p.total_revenue) || 0);
  }

  let owners = null;
  async function owner(ownerId) {
    if (!owners) {
      owners = {};
      for (const o of ((await http.get(`${API}/crm/v3/owners?limit=500`, auth())).data || {}).results || []) owners[String(o.id)] = { firstName: o.firstName || null, email: o.email || null };
    }
    return owners[String(ownerId)] || null;
  }
  const ownerFirstName = async (ownerId) => ((await owner(ownerId)) || {}).firstName || null;

  // Tickets linked to one Jira key, open or closed (the deploy watch). CONTAINS_TOKEN
  // finds candidates; the exact split confirms the key (SRCH-76 is not SRCH-7690).
  async function ticketsForJiraKey(key) {
    const closed = new Set((await pipelines()).flatMap((p) => (p.stages || []).filter(isClosed).map((s) => String(s.id))));
    const r = await http.post(`${API}/crm/v3/objects/tickets/search`, {
      filterGroups: [{ filters: [{ propertyName: "si_jira_issue_key", operator: "CONTAINS_TOKEN", value: key }] }],
      properties: ["subject", "hubspot_owner_id", "hs_pipeline_stage", "si_jira_issue_key"],
      sorts: [{ propertyName: "hs_lastmodifieddate", direction: "DESCENDING" }], limit: 50,
    }, auth());
    return ((r.data && r.data.results) || [])
      .filter((t) => splitKeys((t.properties || {}).si_jira_issue_key).includes(key))
      .map((t) => { const p = t.properties || {}; return { id: String(t.id), subject: p.subject || "", ownerId: p.hubspot_owner_id || null, closed: closed.has(String(p.hs_pipeline_stage)) }; });
  }

  return { emails, stageEnteredAt, stageHistory, closeTimes, closedStageFor, setStage, openJiraTickets, customerEmail, contactSpend, ownerFirstName, owner, ticketsForJiraKey };
}

module.exports = { createHubspotTickets };
