// disputeDigest: the monthly Stripe dispute digest for the Support Team group DM (C09PUA2AK6G).
// Design: docs/plans/2026-12-21-stripe-dispute-digest-design.md. Runs daily (launchd com.mioda.dispute-digest, 08:00
// Eastern): records when each dispute is decided, then posts last month's digest once, through an incoming webhook.
//   node src/weekly/disputeDigest.js                       → capture, then post last month if it's due (scheduled run)
//   node src/weekly/disputeDigest.js --capture             → capture only (seeding); never posts
//   node src/weekly/disputeDigest.js --dry [--month YYYY-MM | --to-date]  → print the message, send nothing
//   node src/weekly/disputeDigest.js --dm  [--month YYYY-MM | --to-date]  → post to Brandon's DM only (tests)
// Stripe is read through the billing vault (GET only), membership.io account only. Customer emails are fetched
// when a message is built and never written to disk.
"use strict";
const fs = require("fs");
const path = require("path");
const { TZ, ymdInTz, zonedMidnightMs } = require("./dates");

const STATE_PATH = path.join(__dirname, "..", "..", "data", "dispute-digest-state.json");
const BRANDON = "U07EHN238HZ";
const OPEN = new Set(["needs_response", "under_review", "warning_needs_response", "warning_under_review"]);
const DECIDED = new Set(["won", "lost"]);
const LATE_DAY = 4; // still unposted on this day of the month → DM Brandon once
const EVENT_DAYS = 30; // Stripe keeps events for 30 days
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const REASONS = {
  fraudulent: "Fraudulent", subscription_canceled: "Subscription canceled", product_unacceptable: "Product unacceptable",
  product_not_received: "Product not received", credit_not_processed: "Credit not processed", duplicate: "Duplicate",
  unrecognized: "Unrecognized", general: "General",
};

// ---- dates (Eastern) ----------------------------------------------------------------------------------------
const ymOf = (ymd) => ymd.slice(0, 7);
function nextYm(ym) {
  const [y, m] = ym.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}
function prevYm(ym) {
  const [y, m] = ym.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}
function longDate(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}
// A calendar month, half-open: [midnight on the 1st, midnight on the next 1st).
function monthWindow(ym, tz = TZ) {
  const end = nextYm(ym);
  return { startMs: zonedMidnightMs(`${ym}-01`, tz), endMs: zonedMidnightMs(`${end}-01`, tz),
    label: `${longDate(`${ym}-01`)} to ${longDate(`${end}-01`)}` };
}
// This month so far: [midnight on the 1st, now).
function toDateWindow(nowMs, tz = TZ) {
  const today = ymdInTz(new Date(nowMs), tz);
  const first = `${ymOf(today)}-01`;
  return { startMs: zonedMidnightMs(first, tz), endMs: nowMs, label: `${longDate(first)} to ${longDate(today)}` };
}

// ---- state: when each dispute was decided -------------------------------------------------------------------
const emptyState = (nowMs, tz = TZ) => ({ firstMonth: ymOf(ymdInTz(new Date(nowMs), tz)), seededAt: null,
  decided: {}, posted: {}, lateAlerted: {}, lastError: null });
const record = (d, decidedAt) => ({ status: d.status, amount: d.amount, currency: d.currency, reason: d.reason,
  submissions: (d.evidence_details && d.evidence_details.submission_count) || 0, charge: d.charge, decidedAt });
function reversalMs(d) {
  const bt = (d.balance_transactions || []).find((b) => b.reporting_category === "dispute_reversal");
  return bt ? bt.created * 1000 : null;
}
// Merge one read of Stripe into the state. A charge.dispute.closed event dates a decision exactly. A decided dispute
// with no event in range is dated by its dispute_reversal (wins); otherwise by this run, except on the seeding run,
// where it's history from before the job existed and stays undated (never counted in any month).
function capture(state, { events, disputes }, nowMs) {
  const seeding = !state.seededAt;
  if (seeding) state.firstMonth = ymOf(ymdInTz(new Date(nowMs)));
  for (const e of events) {
    const d = e.data && e.data.object;
    if (!d || !DECIDED.has(d.status)) continue;
    const prev = state.decided[d.id];
    if (!prev || prev.decidedAt == null) state.decided[d.id] = record(d, e.created * 1000);
  }
  for (const d of disputes) {
    if (!DECIDED.has(d.status) || state.decided[d.id]) continue;
    state.decided[d.id] = record(d, reversalMs(d) ?? (seeding ? null : nowMs));
  }
  state.seededAt = state.seededAt || nowMs;
  return state;
}
const decidedIn = (state, { startMs, endMs }) => Object.entries(state.decided)
  .filter(([, r]) => r.decidedAt != null && r.decidedAt >= startMs && r.decidedAt < endMs)
  .map(([id, r]) => ({ id, ...r }));
const pendingCount = (disputes) => disputes.filter((d) => OPEN.has(d.status)).length;

// ---- the message ---------------------------------------------------------------------------------------------
const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const reasonLabel = (r) => REASONS[r] || String(r || "unknown").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const verdict = (r) => (r.status === "won" ? "Won" : r.submissions > 0 ? "Lost, evidence sent" : "Lost, no response");
const toRow = (rec, email) => ({ status: rec.status, amount: rec.amount, email, reason: reasonLabel(rec.reason),
  verdict: verdict(rec), url: `https://dashboard.stripe.com/disputes/${rec.id}` });

function summary(rows) {
  const byAmount = (a, b) => b.amount - a.amount;
  const won = rows.filter((r) => r.status === "won").sort(byAmount);
  const lost = rows.filter((r) => r.status === "lost").sort(byAmount);
  const total = won.length + lost.length;
  const winPct = total ? Math.round((100 * won.length) / total) : 0;
  const lossPct = total ? 100 - winPct : 0;
  const sum = (rs) => money(rs.reduce((s, r) => s + r.amount, 0));
  return { won, lost, total,
    winLine: `Win: ${won.length} of ${total} (${winPct}%) - ${sum(won)} recovered`,
    lossLine: `Loss: ${lost.length} of ${total} (${lossPct}%) - ${sum(lost)} refunded` };
}

const raw = (text) => ({ type: "raw_text", text });
const rich = (el) => ({ type: "rich_text", elements: [{ type: "rich_text_section", elements: [el] }] });
const HEAD = ["Customer", "Amount", "Reason", "Verdict", "Link"].map((h) => rich({ type: "text", text: h, style: { bold: true } }));
const table = (rs) => ({ type: "table", column_settings: [{ is_wrapped: true }, { align: "right" }, {}, {}, {}],
  rows: [HEAD, ...rs.map((r) => [raw(r.email), raw(money(r.amount)), raw(r.reason), raw(r.verdict),
    rich({ type: "link", url: r.url, text: "View in Stripe" })])] });
// Fallback when Slack refuses tables: one line per dispute, link still clickable.
const lines = (rs) => ({ type: "section", text: { type: "mrkdwn",
  text: rs.map((r) => `• ${r.email} · ${money(r.amount)} · ${r.reason} · ${r.verdict} · <${r.url}|View in Stripe>`).join("\n") } });
const section = (md) => ({ type: "section", text: { type: "mrkdwn", text: md } });

function message({ label, pending, rows }, { tables = true } = {}) {
  const s = summary(rows);
  const none = (what) => ({ type: "context", elements: [{ type: "mrkdwn", text: `_No disputes ${what} in this period._` }] });
  const part = (rs, what) => (rs.length ? (tables ? table(rs) : lines(rs)) : none(what));
  const title = `Stripe Disputes - ${label}`;
  return {
    text: `${title}: ${s.won.length} won, ${s.lost.length} lost, ${pending} pending`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: title } },
      section(`Currently Opened/Pending: ${pending}`),
      section(`*${s.winLine}*`), part(s.won, "won"),
      section(`*${s.lossLine}*`), part(s.lost, "lost"),
    ],
  };
}

// ---- delivery ------------------------------------------------------------------------------------------------
// Incoming webhook: Slack answers 200 "ok", or a 4xx with a short error such as invalid_blocks.
async function postWebhook(url, payload, fetchImpl = fetch) {
  try {
    const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
    const body = (await r.text()).trim();
    return { ok: r.ok && body === "ok", status: r.status, body: body.slice(0, 200) };
  } catch (e) {
    return { ok: false, status: 0, body: String((e && e.message) || e).slice(0, 200) };
  }
}
// Tables first; only if Slack refuses the message (a 4xx), once more as plain lines. Anything else (network error =
// status 0, 5xx, an odd 200) is left for the next daily run.
async function deliver(send, msg, fallbackMsg) {
  const first = await send(msg);
  if (first.ok || !(first.status >= 400 && first.status < 500)) return first;
  const second = await send(fallbackMsg);
  return { ...second, fellBack: true, firstError: first.body };
}

// ---- Stripe (through the vault, GET only) --------------------------------------------------------------------
function vaultGet(fetchImpl = fetch) {
  const bv = require("../billingVault");
  if (!bv.on()) throw new Error("BILLING_VAULT_URL not set: the digest reads Stripe only through the vault");
  return async function get(p, params = []) {
    const q = new URLSearchParams(params).toString();
    const r = await fetchImpl(bv.stripeUrl("mio", `${p}${q ? `?${q}` : ""}`), { method: "GET", signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`stripe ${r.status} on ${p}${j && j.error && j.error.code ? ` (${j.error.code})` : ""}`);
    return j;
  };
}
async function listAll(get, p, params = []) {
  const out = [];
  for (let after = null; ;) {
    const j = await get(p, [...params, ["limit", "100"], ...(after ? [["starting_after", after]] : [])]);
    out.push(...j.data);
    if (!j.has_more || !j.data.length) return out;
    after = j.data[j.data.length - 1].id;
  }
}
async function fetchStripe(get, nowMs) {
  const since = Math.floor(nowMs / 1000) - EVENT_DAYS * 86400;
  const [events, disputes] = await Promise.all([
    listAll(get, "events", [["type", "charge.dispute.closed"], ["created[gte]", String(since)]]),
    listAll(get, "disputes"),
  ]);
  return { events, disputes };
}
async function emailFor(get, chargeId) {
  const ch = await get(`charges/${chargeId}`, [["expand[]", "customer"]]);
  const cust = ch.customer && typeof ch.customer === "object" ? ch.customer : {};
  return (ch.billing_details && ch.billing_details.email) || cust.email || ch.receipt_email || "unknown";
}

// ---- state file ----------------------------------------------------------------------------------------------
function loadState(p, nowMs) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return emptyState(nowMs);
    throw e;
  }
}
function saveState(p, state) {
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, p);
}

// ---- one run -------------------------------------------------------------------------------------------------
// → { action: "captured" | "skip" | "dry" | "dm" | "posted" | "failed", ... }
async function run({ args = [], nowMs = Date.now(), get, sendWebhook, sendDm, statePath = STATE_PATH, log = console.log }) {
  const has = (f) => args.includes(f);
  const monthArg = has("--month") ? args[args.indexOf("--month") + 1] : null;
  if (has("--month") && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthArg))) throw new Error("--month needs YYYY-MM");
  const manual = has("--dry") || has("--dm");
  if ((has("--to-date") || has("--month")) && !manual) throw new Error("--to-date and --month only go with --dry or --dm");
  const today = ymdInTz(new Date(nowMs));
  const ym = has("--to-date") ? null : monthArg || prevYm(ymOf(today));
  const win = ym ? monthWindow(ym) : toDateWindow(nowMs);
  const state = loadState(statePath, nowMs);

  // The scheduled run: a month is due once, only after recording has started, and never one from before that.
  const isDue = () => !manual && !has("--capture") && Boolean(state.seededAt) && ym >= state.firstMonth && !state.posted[ym];
  async function failed(error) {
    state.lastError = `${ym}: ${error}`;
    if (isDue() && Number(today.slice(8, 10)) >= LATE_DAY && !state.lateAlerted[ym]) {
      const sent = await sendDm({ text: `The dispute digest for ${win.label} hasn't posted yet. Last error: ${state.lastError}` });
      if (sent && sent.ok) state.lateAlerted[ym] = nowMs;
    }
    saveState(statePath, state);
    log(`failed: ${state.lastError}`);
    return { action: "failed", error: state.lastError };
  }

  let disputes;
  try {
    const read = await fetchStripe(get, nowMs);
    disputes = read.disputes;
    capture(state, read, nowMs);
    saveState(statePath, state);
  } catch (e) {
    if (manual || has("--capture")) throw e;
    return failed(e.message);
  }
  if (has("--capture")) {
    log(`captured: ${Object.keys(state.decided).length} decided disputes on record`);
    return { action: "captured" };
  }
  if (!manual && !isDue()) {
    const reason = ym < state.firstMonth ? `${ym} is before ${state.firstMonth}, the first month on record` : `${ym} already posted`;
    log(`skip: ${reason}`);
    return { action: "skip", reason };
  }

  let msg, fallback;
  try {
    const rows = [];
    for (const rec of decidedIn(state, win)) rows.push(toRow(rec, await emailFor(get, rec.charge)));
    const input = { label: win.label, pending: pendingCount(disputes), rows };
    msg = message(input);
    fallback = message(input, { tables: false });
  } catch (e) {
    if (manual) throw e;
    return failed(e.message);
  }
  if (has("--dry")) {
    log(JSON.stringify(msg, null, 2));
    return { action: "dry", msg };
  }
  if (has("--dm")) {
    const res = await deliver(sendDm, msg, fallback);
    log(`dm: ${JSON.stringify(res)}`);
    return { action: "dm", res };
  }
  const res = await deliver(sendWebhook, msg, fallback);
  if (!res.ok) return failed(`webhook ${res.status} ${res.body}`);
  state.posted[ym] = { at: nowMs, fellBack: Boolean(res.fellBack) };
  state.lastError = null;
  saveState(statePath, state);
  log(`posted ${ym}${res.fellBack ? ` (as lines: tables refused with ${res.firstError})` : ""}`);
  return { action: "posted", res };
}

async function main() {
  require("../env");
  const { WebClient } = require("@slack/web-api");
  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  const hook = process.env.DISPUTE_DIGEST_WEBHOOK_URL;
  const sendWebhook = (payload) => (hook ? postWebhook(hook, payload)
    : Promise.resolve({ ok: false, status: 0, body: "DISPUTE_DIGEST_WEBHOOK_URL not set" }));
  const sendDm = async (payload) => {
    try {
      await web.chat.postMessage({ channel: BRANDON, unfurl_links: false, unfurl_media: false, ...payload });
      return { ok: true, status: 200, body: "ok" };
    } catch (e) {
      return { ok: false, status: 400, body: (e.data && e.data.error) || e.message };
    }
  };
  const res = await run({ args: process.argv.slice(2), get: vaultGet(), sendWebhook, sendDm });
  if (res.action === "failed") process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`dispute digest: ${e.stack || e}`);
    process.exitCode = 1;
  });
}

module.exports = { STATE_PATH, OPEN, monthWindow, toDateWindow, prevYm, nextYm, emptyState, capture, decidedIn,
  pendingCount, money, reasonLabel, verdict, toRow, summary, message, postWebhook, deliver, listAll, fetchStripe,
  emailFor, loadState, saveState, run };
