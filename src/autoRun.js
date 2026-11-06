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

// The day log (meta autorun:log:<YYYY-MM-DD, Eastern>) the 9 AM summary reads.
const etDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);
function logOutcome(store, entry) {
  const key = `autorun:log:${entry.day || etDay()}`;
  let list = [];
  try { list = JSON.parse(store.getMeta(key) || "[]"); } catch {}
  list.push({ at: new Date().toISOString(), ...entry });
  store.setMeta(key, JSON.stringify(list.slice(-300)));
}
function summaryText(entries, { label = "Overnight" } = {}) {
  if (!entries.length) return `*${label}:* no automatic DA runs.`;
  const ok = entries.filter((e) => e.status === "ok" || e.status === "timeout");
  const failed = entries.filter((e) => e.status === "failed");
  const skipped = entries.filter((e) => e.status === "skipped");
  const caution = ok.filter((e) => e.caution);
  const reasons = [...new Set(skipped.map((e) => e.reason))].join(", ");
  const link = (e) => `<${e.url}|${String(e.subject || e.ticketId).replace(/[<>|]/g, "").slice(0, 60)}>`;
  const L = [`*${label}:* ${ok.length} ticket${ok.length === 1 ? "" : "s"} run, ${caution.length} ⚠️ caution, ${failed.length} failed, ${skipped.length} skipped${reasons ? ` (${reasons})` : ""}`];
  if (caution.length) L.push(`⚠️ ${caution.map(link).join(" · ")}`);
  if (ok.length) L.push(`Notes written: ${ok.filter((e) => !e.caution).map(link).join(" · ") || "(all listed above)"}`);
  if (failed.length) L.push(`failed: ${failed.map((e) => `${link(e)} (${e.reason || "?"})`).join(" · ")}`);
  return L.join("\n").slice(0, 3900);
}

// Spam is never auto-run: flagged by the poller (meta spam:<id>, "0" after Not spam) or marked by an agent.
const isSpam = (store, id) => !!(store.getSpamMark && store.getSpamMark(String(id))) || store.getMeta(`spam:${id}`) === "1";

// A DA run of any kind (Run DA, the poller's draft, an after-hours run) that started after the
// customer's latest message already covered it: draftWorker records autorun:ran:<id> on success.
function covered(store, t) {
  const ran = Date.parse(store.getMeta(`autorun:ran:${t.id}`) || "") || 0;
  const p = t.properties || {};
  return !!ran && ran > (ms(p.hs_last_message_received_at) || ms(p.createdate));
}

const ET_WHEN = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
// One pass (every poll tick). deps: { hubspot, store, enqueue(ticket, trigger), dropQueued(), now, env, log }.
async function tick({ hubspot, store, enqueue, dropQueued, now = new Date(), env = process.env, log = () => {} }) {
  const m = mode(env);
  if (!isOn(now, env)) {
    if (m !== "off" && store.getMeta("autorun:was_on") === "1") {
      const n = dropQueued();
      log(`auto DA off (shift started): dropped ${n || 0} queued automatic run(s)`);
    }
    store.setMeta("autorun:was_on", "0");
    return;
  }
  store.setMeta("autorun:was_on", "1");
  const cap = Number(env.AUTO_DA_MAX_PER_DAY == null ? 40 : env.AUTO_DA_MAX_PER_DAY);
  const countKey = `autorun:count:${etDay(now)}`;
  let count = Number(store.getMeta(countKey) || 0);
  const open = await hubspot.searchOpenSupport();
  const { isThankYouOnly } = require("./thankYou");
  for (const t of open.filter(waitingOnUs).reverse()) { // oldest first
    const key = runKey(t);
    if (store.getMeta(key) || isSpam(store, t.id) || covered(store, t)) continue;
    // No Slack card yet: the poller posts it first (next tick), or suppressed it as spam (never).
    if (store.get && !store.get("ticket", String(t.id))) continue;
    if (m === "dry" && store.getMeta(`${key}:dry`)) continue; // dry mode logs each message once
    const emails = await hubspot.getTicketEmails(t.id, 1).catch(() => []);
    const last = emails[emails.length - 1];
    if (last && /INCOMING/i.test(last.direction) && isThankYouOnly(last.text).match) { store.setMeta(key, "thanks"); continue; }
    const rec = t.properties.hs_last_message_received_at;
    const trigger = rec && rec !== t.properties.createdate && Date.parse(rec) - Date.parse(t.properties.createdate) > 60000
      ? `after the customer's message on ${ET_WHEN.format(new Date(rec))} ET` : "new ticket";
    if (m === "dry") { log(`[dry] would run ticket ${t.id} (${trigger}): ${String(t.properties.subject || "").slice(0, 60)}`); store.setMeta(`${key}:dry`, "1"); continue; }
    if (count >= cap) { log(`auto DA daily cap (${cap}) reached: ticket ${t.id} not auto-run`); store.setMeta(key, "cap"); logOutcome(store, { ticketId: t.id, subject: t.properties.subject, status: "skipped", reason: "the daily cap" }); continue; }
    store.setMeta(key, "queued");
    store.setMeta(countKey, String(++count));
    enqueue(t, trigger);
    log(`auto DA queued ticket ${t.id} (${trigger})`);
  }
}

module.exports = { isOn, mode, onShift, SUPPORT, waitingOnUs, runKey, etDay, logOutcome, summaryText, isSpam, covered, tick };
