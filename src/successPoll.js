// src/successPoll.js
// Pure helpers for the Success pipeline poller. Kept side-effect free so the
// first-run behaviour is covered by tests rather than discovered in Slack: the
// Mio - Customer Success pipeline holds 8k+ tickets, so a missing watermark that
// defaulted to the epoch would card the entire backlog.

const unseenTickets = (tickets, isSeen) =>
  (tickets || []).filter((t) => t && t.id != null && !isSeen(String(t.id)));

const nextWatermark = (current, tickets) => {
  let best = current;
  for (const t of tickets || []) {
    const c = t && t.createdate;
    if (!c) continue;
    const parsed = Date.parse(c);
    if (!Number.isNaN(parsed) && parsed > Date.parse(best)) best = c;
  }
  return best;
};

// First run: start from NOW. Never backfill.
const seedWatermark = (now = new Date()) => now.toISOString();

module.exports = { unseenTickets, nextWatermark, seedWatermark };
