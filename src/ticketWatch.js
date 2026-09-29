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

function mentionFor(ticket, mapping = {}) {
  const id = ticket.ownerEmail && mapping[String(ticket.ownerEmail).toLowerCase()];
  return id ? `<@${id}>` : "";
}
const quoteOf = (s) => String(s || "").slice(0, 300).split("\n").map((l) => `> ${l}`).join("\n");
const overdue = (m) => (m < 60 ? `${m}m overdue` : `${Math.floor(m / 60)}h ${m % 60}m overdue`);

// Slack only notifies on mentions in `text`, so the mention always lives there.
function messageFor(action, { ticket, mention }) {
  switch (action.type) {
    case "escalated":
      return { text: `📌 *Escalated* in ${action.where}${action.link ? ` (<${action.link}|view>)` : ""}. SLA pings are paused for this ticket.` };
    case "shadow-close":
      return { text: `🧪 *Would close as resolved* (test mode, nothing changed in HubSpot). The customer's latest reply looks like a thank-you:\n${quoteOf(action.quote)}` };
    case "close": {
      const text = `✅ *Closed as resolved* ${mention}: the customer's latest reply was a thank-you.\n${quoteOf(action.quote)}`;
      return { text, blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "↩️ Reopen", emoji: true }, action_id: "ticket_reopen", value: `${ticket.id}|${action.fromStage}` }] },
      ] };
    }
    case "sla": {
      const r = { ...action.res, mention };
      if (action.level === "warning") return { text: sla.warningReply(r) };
      if (action.level === "breached") return { text: sla.breachReply(r) };
      return { text: `⏰ *Still past SLA* ${mention}: this ${sla.PRIORITY_LABEL[r.priority]} ticket was due *${sla.fmtEst(r.deadlineEst)}* (${overdue(r.overdueMinutes)}). I'll remind again in ${REPING_HOURS} business hours unless it's answered or escalated.` };
    }
    default:
      throw new Error(`unknown action ${action.type}`);
  }
}

module.exports = { decide, messageFor, mentionFor };
