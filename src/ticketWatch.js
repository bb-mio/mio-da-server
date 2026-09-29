// ticketWatch — one pass over open tickets (six mapped owners only): note
// escalations, auto-close thank-you reopens (shadow mode first), and SLA pings
// (75% warning, breach, re-ping every 4 business hours). Replaces pollSlaOnce.
// Design: docs/plans/2026-09-29-ticket-watch-design.md
const sla = require("./sla");

const REPING_HOURS = Number(process.env.SLA_REPING_BUSINESS_HOURS || 4);

// Pure: what should happen to this ticket now? Returns { actions, state }.
// Order matters: escalated → nothing else; a thank-you close → no SLA ping.
function decide({ ticket, state = {}, now, escalation = null, emails = [], thankYou = null, slaRes = null, autoclose = "shadow" }) {
  const next = { ...state };
  const actions = [];

  if (escalation) {
    if (!state.escalated) { actions.push({ type: "escalated", ...escalation }); next.escalated = escalation.where; }
    return { actions, state: next };
  }

  const ourCourt = sla.stageIsOurCourt(ticket.stageName);
  if (ourCourt && autoclose !== "off") {
    const latest = emails[emails.length - 1], before = emails[emails.length - 2];
    if (latest && latest.inbound && before && !before.inbound && thankYou && thankYou.match && state.closedEmailId !== latest.id) {
      actions.push({ type: autoclose === "on" ? "close" : "shadow-close", emailId: latest.id, quote: thankYou.text, fromStage: ticket.stageId });
      next.closedEmailId = latest.id;
      return { actions, state: next };
    }
  }

  if (!ourCourt || !slaRes) {
    if (state.sla) { next.sla = ""; next.lastPingAt = null; }
    return { actions, state: next };
  }
  const stamp = now.toISOString();
  if (slaRes.status === "breached") {
    if (state.sla !== "breached") {
      actions.push({ type: "sla", level: "breached", res: slaRes }); next.sla = "breached"; next.lastPingAt = stamp;
    } else if (state.lastPingAt && sla.toEst(now) >= sla.businessHoursDeadline(state.lastPingAt, REPING_HOURS)) {
      actions.push({ type: "sla", level: "reping", res: slaRes }); next.lastPingAt = stamp;
    }
  } else if (slaRes.status === "warning") {
    if (!state.sla) { actions.push({ type: "sla", level: "warning", res: slaRes }); next.sla = "warning"; next.lastPingAt = stamp; }
  } else if (state.sla) {
    next.sla = ""; next.lastPingAt = null; // customer replied: clock restarted
  }
  return { actions, state: next };
}

module.exports = { decide };
