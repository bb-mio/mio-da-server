// src/autoRun.js
// autoRun — the DA runs by itself on Mio - Support tickets while the team is off shift (Brandon,
// 2026-11-05: off Mon-Fri 9-5 ET, on otherwise and all weekend). Design:
// docs/plans/2026-11-05-after-hours-auto-da-design.md.
const ET_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" });

// AUTO_DA=schedule (default) | on | off | dry (follows the schedule, writes and queues nothing).
function mode(env = process.env) {
  const m = String(env.AUTO_DA || "schedule").toLowerCase();
  return ["schedule", "on", "off", "dry"].includes(m) ? m : "schedule";
}
function onShift(now) {
  const p = Object.fromEntries(ET_PARTS.formatToParts(now).map((x) => [x.type, x.value]));
  const weekday = !["Sat", "Sun"].includes(p.weekday);
  const h = Number(p.hour);
  return weekday && h >= 9 && h < 17;
}
function isOn(now = new Date(), env = process.env) {
  const m = mode(env);
  if (m === "on") return true;
  if (m === "off") return false;
  return !onShift(now);
}

// Mio - Support (stage ids read from the pipeline, 2026-11-05).
const SUPPORT = { pipeline: "26983269", stageNew: "61795075", waitingOnDev: "70927720" };
const ms = (v) => (v ? Date.parse(v) || 0 : 0);

// Pure: a ticket search result → is the customer waiting on us? Our first reply always comes
// minutes to hours after a ticket opens (no auto-acknowledgments, checked 2026-11-05), so "sent"
// means a person answered.
function waitingOnUs(t) {
  const p = t.properties || {};
  if (String(p.hs_pipeline) !== SUPPORT.pipeline) return false;
  if (String(p.hs_is_closed) === "true") return false;
  if (String(p.hs_pipeline_stage) === SUPPORT.waitingOnDev) return false;
  const rec = ms(p.hs_last_message_received_at), sent = ms(p.hs_last_message_sent_at);
  if (rec) return rec > sent;
  return !sent && String(p.hs_pipeline_stage) === SUPPORT.stageNew;
}
// The store key that marks "the DA already ran for this customer message".
const runKey = (t) => `autorun:${t.id}:${(t.properties || {}).hs_last_message_received_at || (t.properties || {}).createdate}`;

module.exports = { isOn, mode, onShift, SUPPORT, waitingOnUs, runKey };
