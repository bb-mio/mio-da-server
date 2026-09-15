// src/successCard.js
// Cards for the Success Bot.
//
// buildCard       — threaded under a Zapier DFY inquiry in #mio-success-inquiries
//                   (posted by the DA bot; the button value is the SOURCE msg ts).
// buildTicketCard — posted by the SUCCESS bot for a ticket the pipeline poller
//                   found (the button value is the HUBSPOT TICKET ID). Different
//                   action_ids because the two carry different value types and are
//                   served by different Slack apps / sockets.

// NOTE: the card text intentionally contains "Generate a response?" so
// successMatch.isDfyInquiry rejects it (we must never card our own card).
function buildCard(sourceTs) {
  return {
    text: "🎯 Generate a response?",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "🎯 *DFY inquiry* — generate the verified draft + ticket?" } },
      { type: "actions", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Generate Response" }, action_id: "gen_success_response", value: sourceTs },
      ] },
    ],
  };
}

function buildTicketCard(ticket) {
  const t = ticket || {};
  const subject = t.subject || "(no subject)";
  const who = [t.senderName, t.senderEmail].filter(Boolean).join(" · ");
  const lines = [`🎫 *${subject}*`];
  if (t.stageName) lines.push(`_${t.stageName}_`);
  if (who) lines.push(`👤 ${who}`);
  if (t.url) lines.push(`<${t.url}|open in HubSpot>`);
  const id = String(t.id);
  return {
    text: `🎫 ${subject}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
      { type: "actions", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "🎯 Generate Response" }, action_id: "gen_success_from_ticket", value: id },
        { type: "button", text: { type: "plain_text", text: "📄 Full message" }, action_id: "success_show_body", value: id },
        { type: "button", text: { type: "plain_text", text: "💳 Plan" }, action_id: "success_plan", value: id },
      ] },
    ],
  };
}

module.exports = { buildCard, buildTicketCard };
