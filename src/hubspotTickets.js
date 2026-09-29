// hubspotTickets — the few HubSpot calls the ticket watch and bug report need,
// kept out of hubspotClient.js (another session's WIP). Emails come back with
// REAL timestamps: hs_timestamp is an ISO string, so it is Date.parse'd.
// The only write is setStage (auto-close and its Reopen button).
const API = "https://api.hubapi.com";

function createHubspotTickets({ token = process.env.HUBSPOT_TOKEN, http = require("axios") } = {}) {
  const auth = () => ({ headers: { Authorization: `Bearer ${token}` }, timeout: 20000 });
  let closedByPipeline = null;

  async function emails(ticketId, limit = 10) {
    const a = await http.get(`${API}/crm/v4/objects/tickets/${ticketId}/associations/emails`, auth());
    const ids = ((a.data && a.data.results) || []).map((r) => String(r.toObjectId)).slice(-limit); // ids grow over time
    if (!ids.length) return [];
    const b = await http.post(`${API}/crm/v3/objects/emails/batch/read`, {
      properties: ["hs_email_text", "hs_email_direction", "hs_timestamp", "hs_email_from_email"],
      inputs: ids.map((id) => ({ id })),
    }, auth());
    return ((b.data && b.data.results) || []).map((e) => {
      const p = e.properties || {};
      return { id: String(e.id), direction: p.hs_email_direction || "", inbound: /INCOMING/i.test(p.hs_email_direction || ""),
        text: p.hs_email_text || "", from: p.hs_email_from_email || "", ts: Date.parse(p.hs_timestamp) || 0 };
    }).sort((x, y) => x.ts - y.ts);
  }

  async function stageEnteredAt(ticketId) {
    const r = await http.get(`${API}/crm/v3/objects/tickets/${ticketId}?properties=hs_v2_date_entered_current_stage`, auth());
    return Date.parse(((r.data && r.data.properties) || {}).hs_v2_date_entered_current_stage) || null;
  }

  async function closedStageFor(pipelineId) {
    if (!closedByPipeline) {
      const r = await http.get(`${API}/crm/v3/pipelines/tickets`, auth());
      closedByPipeline = {};
      for (const p of (r.data && r.data.results) || []) {
        const s = (p.stages || []).find((x) => (x.metadata || {}).ticketState === "CLOSED");
        if (s) closedByPipeline[String(p.id)] = String(s.id);
      }
    }
    return closedByPipeline[String(pipelineId)] || null;
  }

  async function setStage(ticketId, stageId) {
    await http.patch(`${API}/crm/v3/objects/tickets/${ticketId}`, { properties: { hs_pipeline_stage: String(stageId) } }, auth());
  }

  return { emails, stageEnteredAt, closedStageFor, setStage };
}

module.exports = { createHubspotTickets };
