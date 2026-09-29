// escalation — has this ticket been escalated anywhere? First hit wins:
//   1. the DA's Escalate button confirmation in the ticket's thread
//   2. a HubSpot "Waiting on Development Team Action" stage
//   3. Slack search (user token) finding the ticket id/link in an escalation channel.
//      `channels` is the Escalate button's own allowlist (escalate.js): a bot feed
//      that auto-posts every ticket (#mio-hubspot-assist) is not an escalation.
const DA_ESCALATE = /🚨 Escalated to <#([A-Z0-9]+)(?:\|[^>]*)?>(?: — <([^|>]+)\|view the escalation>)?/;
const DEV_STAGE = /Development Team Action/i;

async function findEscalation({ ticket, threadMessages = [], searchSlack = null, ownChannel = "", channels = null }) {
  for (const m of threadMessages) {
    const x = DA_ESCALATE.exec(String((m && m.text) || ""));
    if (x) return { source: "da-escalate", where: `<#${x[1]}>`, link: x[2] || null };
  }
  if (DEV_STAGE.test(ticket.stageName || "")) return { source: "stage", where: `HubSpot (${ticket.stageName})`, link: ticket.url || null };
  if (searchSlack) {
    const id = String(ticket.id);
    const hit = ((await searchSlack(id)) || []).find((h) => h.channelId && h.channelId !== ownChannel &&
      (!channels || channels.has(h.channelId)) && String(h.text || "").includes(id));
    if (hit) return { source: "slack", where: `<#${hit.channelId}>`, link: hit.permalink || null };
  }
  return null;
}

module.exports = { findEscalation, DEV_STAGE };
