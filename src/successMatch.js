// src/successMatch.js
// Detect a Zapier "New DFY Inquiry" post in #mio-success-inquiries.
// Zapier posts as a bot; we match on the inquiry text so we never depend on a
// specific bot_id. We explicitly reject our own button card text.
function isDfyInquiry(ev) {
  if (!ev || typeof ev.text !== "string") return false;
  if (/Generate a response\?/i.test(ev.text)) return false; // our own card
  return /New DFY Inquiry/i.test(ev.text) && /Email:/i.test(ev.text);
}

function extractInquiryText(ev) {
  return (ev && ev.text) ? String(ev.text) : "";
}

module.exports = { isDfyInquiry, extractInquiryText };
