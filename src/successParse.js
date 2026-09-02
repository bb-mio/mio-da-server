// src/successParse.js
// Pull the ticket URL the success surface prints as its final line
// (`TICKET_URL=<url>`). Falls back to the first HubSpot ticket-record link in
// the output. Returns null when there is none (including the sentinel "none").
function extractTicketUrl(out) {
  const s = String(out || "");
  const m = s.match(/TICKET_URL=(\S+)/);
  if (m) return /^none$/i.test(m[1]) ? null : m[1];
  const link = s.match(/https:\/\/app\.hubspot\.com\/contacts\/\d+\/record\/0-5\/\d+/);
  return link ? link[0] : null;
}
module.exports = { extractTicketUrl };
