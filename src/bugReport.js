// bugReport — answers the weekly "Bug Report Request" (C069EHJBV8W, Mondays
// 09:15 ET) with every ticket waiting on the dev team, how long it has waited,
// and an urgency read from how often the customer is writing in.
// Design: docs/plans/2026-09-29-ticket-watch-design.md
const { DEV_STAGE } = require("./escalation");
const DAY = 864e5;
const PLACEHOLDER = new Set(["SRCH-1234"]);

function srchKeys(...texts) {
  const keys = [];
  for (const t of texts) for (const k of String(t || "").match(/SRCH-\d{3,5}/g) || []) if (!PLACEHOLDER.has(k) && !keys.includes(k)) keys.push(k);
  return keys;
}

// 14 days, not "since escalation": customers almost never write after a ticket
// moves to the dev stage (0 for all 23 on 2026-09-29); the 14-day count is what
// separates them.
function urgencyFor({ inbound14, priority }) {
  if (inbound14 >= 2 || (inbound14 >= 1 && /HIGH|CRITICAL|URGENT/i.test(priority || ""))) return "high";
  if (inbound14 === 1) return "medium";
  return "low";
}

async function collectDevTickets({ hubspot, hsTickets, readThread = async () => [], threadOf = () => null, now = new Date() }) {
  const t0 = now instanceof Date ? now.getTime() : Number(now);
  const open = await hubspot.fetchOpenTickets({ cap: 500 });
  const rows = [];
  for (const t of open.filter((x) => DEV_STAGE.test(x.stageName || ""))) {
    const [entered, emails] = await Promise.all([
      hsTickets.stageEnteredAt(t.id).catch(() => null),
      hsTickets.emails(t.id, 40).catch(() => []),
    ]);
    const inbound = emails.filter((e) => e.inbound && e.ts);
    const inbound14 = inbound.filter((e) => e.ts >= t0 - 14 * DAY).length;
    const lastInbound = inbound.length ? Math.max(...inbound.map((e) => e.ts)) : null;
    const ts = threadOf(t.id);
    const thread = ts ? await readThread(ts).catch(() => []) : [];
    rows.push({
      id: t.id, url: t.url, subject: t.subject, owner: t.ownerEmail, priority: t.priority,
      daysInStage: entered ? Math.floor((t0 - entered) / DAY) : null,
      inbound14, daysSinceCustomer: lastInbound ? Math.floor((t0 - lastInbound) / DAY) : null,
      srch: srchKeys(t.subject, ...thread.map((m) => m.text)),
      urgency: urgencyFor({ inbound14, priority: t.priority }),
    });
  }
  const order = { high: 0, medium: 1, low: 2 };
  return rows.sort((a, b) => order[a.urgency] - order[b.urgency] || b.inbound14 - a.inbound14 || (b.daysInStage || 0) - (a.daysInStage || 0));
}

const nameOf = (email) => { const n = String(email || "").split("@")[0].split(/[._]/)[0]; return n ? n[0].toUpperCase() + n.slice(1) : "Unassigned"; };
// Slack mrkdwn: & < > inside a <url|label> would end or garble the link.
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cleanSubject = (s) => esc(String(s || "(no subject)").replace(/\[?SRCH-\d+\]?\s*\|?\s*/g, "").trim().slice(0, 70) || "(no subject)");
const ago = (d) => (d === 0 ? "today" : `${d}d ago`);

function line(r) {
  const bits = [`<${r.url}|${cleanSubject(r.subject)}>`];
  if (r.srch && r.srch.length) bits.push(r.srch.join(", "));
  bits.push(r.daysInStage != null ? `${r.daysInStage}d in dev` : "time in dev unknown");
  if (r.inbound14) bits.push(`${r.inbound14} customer message${r.inbound14 === 1 ? "" : "s"} in 14d, last ${ago(r.daysSinceCustomer)}`);
  bits.push(nameOf(r.owner));
  return `• ${bits.join(" · ")}`;
}

function formatReport(rows, now = new Date()) {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric" }).format(now);
  const out = [`*Bug tickets waiting on the dev team: ${rows.length}* (Waiting on Development Team Action, as of ${day})`,
    "_Urgency is by how often the customer has written in the last 14 days._"];
  const groups = [["high", "🔴 *High"], ["medium", "🟠 *Medium"], ["low", "⚪ *Low"]];
  for (const [key, label] of groups) {
    const g = rows.filter((r) => r.urgency === key);
    if (!g.length) continue;
    out.push("", `${label} (${g.length})*${key === "low" ? ": no customer messages in 14+ days" : ""}`, ...g.map(line));
  }
  if (!rows.length) out.push("", "Nothing is waiting on the dev team right now. 🎉");
  return out.join("\n");
}

const TRIGGER = /weekly Bug Report/i;

// Called on every poll. Reads the channel since the last seen message; the first
// run looks back one day, so an old request is never answered late.
async function pollBugReportOnce({ web, channel, botId, store, collect, now = new Date(), log = () => {} }) {
  const key = `bugreport:lastTs:${channel}`;
  const oldest = store.getMeta(key) || String(Math.floor((now.getTime() - DAY) / 1000));
  const r = await web.conversations.history({ channel, oldest, limit: 200 });
  const msgs = (r.messages || []).slice().sort((a, b) => Number(a.ts) - Number(b.ts));
  let replied = 0;
  for (const m of msgs) {
    if (m.bot_id !== botId || !TRIGGER.test(String(m.text || ""))) continue;
    if (store.getMeta(`bugreport:${m.ts}`)) continue;
    const rows = await collect(); // throws → nothing posted, lastTs not advanced, retried next poll
    await web.chat.postMessage({ channel, thread_ts: m.ts, text: formatReport(rows, now), unfurl_links: false, unfurl_media: false });
    store.setMeta(`bugreport:${m.ts}`, now.toISOString());
    replied++;
    log(`bug report posted in ${channel} thread ${m.ts} (${rows.length} tickets)`);
  }
  if (msgs.length) store.setMeta(key, msgs[msgs.length - 1].ts);
  return replied;
}

function depsFromEnv({ hubspot, store, log }) {
  const { WebClient } = require("@slack/web-api");
  const { createHubspotTickets } = require("./hubspotTickets");
  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  const hsTickets = createHubspotTickets();
  const ticketChannel = process.env.SLACK_TICKET_CHANNEL;
  const readThread = async (ts) => ((await web.conversations.replies({ channel: ticketChannel, ts, limit: 200 })).messages || []);
  return {
    web, store, log,
    channel: process.env.BUG_REPORT_CHANNEL || "C069EHJBV8W",
    botId: process.env.BUG_REPORT_BOT_ID || "B076J3B6W1L",
    collect: () => collectDevTickets({ hubspot, hsTickets, readThread, threadOf: (id) => store.get("ticket", id) }),
  };
}

module.exports = { urgencyFor, srchKeys, collectDevTickets, formatReport, pollBugReportOnce, depsFromEnv };

if (require.main === module) {
  require("./env");
  if (!process.argv.includes("--dry-run")) { console.log("usage: node src/bugReport.js --dry-run"); process.exit(2); }
  (async () => {
    const path = require("path");
    const { createHubspotClient } = require("./hubspotClient");
    const { createStore } = require("./store");
    const store = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
    const deps = depsFromEnv({ hubspot: createHubspotClient(), store, log: () => {} });
    console.log(formatReport(await deps.collect(), new Date()));
    store.close();
  })().catch((e) => { console.error("dry run failed:", e.message); process.exit(1); });
}
