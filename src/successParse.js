// src/successParse.js
// Pull the ticket URL the success surface prints as its FINAL line
// (`TICKET_URL=<url>`). The sentinel is matched anchored per line, and the LAST
// such line wins — the model may narrate "TICKET_URL=" in prose earlier, so only
// the real final-line token counts. Falls back to the first HubSpot ticket-record
// link in the output. Returns null when there is none (including the sentinel
// "none").
function extractTicketUrl(out) {
  const s = String(out || "");
  const matches = [...s.matchAll(/^\s*TICKET_URL=(\S+)\s*$/gim)];
  if (matches.length) { const v = matches[matches.length - 1][1]; return /^none$/i.test(v) ? null : v; }
  const link = s.match(/https:\/\/app\.hubspot\.com\/contacts\/\d+\/record\/0-5\/\d+/);
  return link ? link[0] : null;
}
module.exports = { extractTicketUrl };
