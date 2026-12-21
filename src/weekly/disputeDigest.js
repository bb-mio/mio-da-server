// disputeDigest: the monthly Stripe dispute digest for the Support Team group DM (C09PUA2AK6G).
// Design: docs/plans/2026-12-21-stripe-dispute-digest-design.md. Runs daily (launchd com.mioda.dispute-digest, 08:00
// Eastern): records when each dispute is decided, then posts last month's digest once, through an incoming webhook.
//   node src/weekly/disputeDigest.js                       → capture, then post last month if it's due (scheduled run)
//   node src/weekly/disputeDigest.js --capture             → capture only (seeding); never posts
//   node src/weekly/disputeDigest.js --dry [--month YYYY-MM | --to-date]  → print the message, send nothing
//   node src/weekly/disputeDigest.js --dm  [--month YYYY-MM | --to-date]  → post to Brandon's DM only (tests)
//   --dry and --dm read Stripe and build in memory; they never write the state file.
// A month that can never post blocks later ones; to give up on it, add "YYYY-MM": { "skipped": true } under "posted" in data/dispute-digest-state.json.
// Stripe is read through the billing vault (GET only), membership.io account only. Customer emails are fetched
// when a message is built and never written to disk.
"use strict";
if (require.main === module) require("../env"); // before ./dates reads WEEKLY_TZ, like the other weekly jobs
const fs = require("fs");
const path = require("path");
const { TZ, ymdInTz, zonedMidnightMs } = require("./dates");
const { link } = require("../mioStripe");

const STATE_PATH = path.join(__dirname, "..", "..", "data", "dispute-digest-state.json");
const BRANDON = "U07EHN238HZ";
const OPEN = new Set(["needs_response", "under_review", "warning_needs_response", "warning_under_review"]);
const DECIDED = new Set(["won", "lost"]);
const LATE_DAY = 4; // from the 4th of a month, an unposted digest DMs Brandon (once per month while it stays stuck)
const EVENT_DAYS = 30; // Stripe keeps events for 30 days
const KNOWN = new Set(["--dry", "--dm", "--month", "--to-date", "--capture"]);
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
  verdict: verdict(rec), url: link.dispute(rec.id) });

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
// Stripe reads go through mioStripe's vault client (GET only, the mio account). This only turns [key, value] pairs into a query.
function stripeGet(fetchImpl) {
  const get = require("../mioStripe").makeGet({ fetchImpl, timeoutMs: 30000 });
  return (p, params = []) => get(params.length ? `${p}?${new URLSearchParams(params)}` : p);
}
const MAX_PAGES = 50; // 5,000 records, far above this account's volume; stops a runaway loop
async function listAll(get, p, params = []) {
  const out = [];
  for (let page = 0, after = null; ; page++) {
    if (page >= MAX_PAGES) throw new Error(`stripe: more than ${MAX_PAGES} pages of ${p}`);
    const j = await get(p, [...params, ["limit", "100"], ...(after ? [["starting_after", after]] : [])]);
    if (!j || !Array.isArray(j.data)) throw new Error(`stripe: unexpected response on ${p}`);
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
  const unknown = args.filter((a, i) => !KNOWN.has(a) && args[i - 1] !== "--month");
  if (unknown.length) throw new Error(`unknown argument(s): ${unknown.join(" ")}`);
  const has = (f) => args.includes(f);
  const monthArg = has("--month") ? args[args.indexOf("--month") + 1] : null;
  if (has("--month") && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthArg))) throw new Error("--month needs YYYY-MM");
  const manual = has("--dry") || has("--dm");
  if ((has("--to-date") || has("--month")) && !manual) throw new Error("--to-date and --month only go with --dry or --dm");
  const lastMonth = prevYm(ymOf(ymdInTz(new Date(nowMs))));
  const state = loadState(statePath, nowMs);

  // Which month: --month / --to-date for tests. A scheduled run takes the oldest month not yet posted (normally last
  // month), so a month that failed to post goes out on a later run instead of being lost.
  function pick() {
    if (has("--to-date")) return null;
    if (monthArg) return monthArg;
    let m = state.firstMonth;
    while (m <= lastMonth && state.posted[m]) m = nextYm(m);
    return m <= lastMonth ? m : lastMonth;
  }
  let ym = pick();
  // The scheduled run: a month is due once, only after recording has started, and never one from before that.
  const isDue = () => !manual && !has("--capture") && Boolean(state.seededAt) && ym >= state.firstMonth && !state.posted[ym];
  async function failed(error) {
    state.lastError = `${ym}: ${error}`;
    const lateAt = zonedMidnightMs(`${ymOf(ymdInTz(new Date(nowMs)))}-${String(LATE_DAY).padStart(2, "0")}`);
    if (isDue() && nowMs >= lateAt && !state.lateAlerted[lastMonth]) {
      const queue = ym < lastMonth ? ` Months after it (through ${lastMonth}) are waiting behind it.` : "";
      const sent = await sendDm({ text: `The dispute digest for ${monthWindow(ym).label} hasn't posted yet.${queue} Last error: ${state.lastError}` });
      if (sent && sent.ok) state.lateAlerted[lastMonth] = nowMs;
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
    if (!manual) saveState(statePath, state); // test runs (--dry / --dm) never write the state file
  } catch (e) {
    if (manual || has("--capture")) throw e;
    return failed(e.message);
  }
  ym = pick(); // seeding may have moved firstMonth
  if (has("--capture")) {
    log(`captured: ${Object.keys(state.decided).length} decided disputes on record`);
    return { action: "captured" };
  }
  if (!manual && !isDue()) {
    const reason = ym < state.firstMonth ? `${ym} is before ${state.firstMonth}, the first month on record` : `${ym} already posted`;
    log(`skip: ${reason}`);
    return { action: "skip", reason };
  }
  const win = ym ? monthWindow(ym) : toDateWindow(nowMs);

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
  const { WebClient } = require("@slack/web-api");
  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  const args = process.argv.slice(2);
  const log = (m) => console.log(args.includes("--dry") ? m : `${new Date().toISOString()} ${m}`); // --dry output stays plain JSON
  const hook = process.env.DISPUTE_DIGEST_WEBHOOK_URL;
  const sendWebhook = (payload) => (hook ? postWebhook(hook, payload)
    : Promise.resolve({ ok: false, status: 0, body: "DISPUTE_DIGEST_WEBHOOK_URL not set" }));
  const sendDm = async (payload) => {
    try {
      await web.chat.postMessage({ channel: BRANDON, unfurl_links: false, unfurl_media: false, ...payload });
      return { ok: true, status: 200, body: "ok" };
    } catch (e) {
      const slackError = e.data && e.data.error;
      return { ok: false, status: slackError ? 400 : 0, body: slackError || e.message };
    }
  };
  const res = await run({ args, get: stripeGet(), sendWebhook, sendDm, log });
  if (res.action === "failed") process.exitCode = 1;
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(`${new Date().toISOString()} dispute digest: ${e.stack || e}`);
    process.exitCode = 1;
    // A scheduled run that crashes outside run()'s own handling (e.g. an unreadable state file) still reaches
    // Brandon, once per daily run until it's fixed. A manual run just prints the error.
    if (process.argv.length > 2) return;
    try {
      const { WebClient } = require("@slack/web-api");
      await new WebClient(process.env.SLACK_BOT_TOKEN).chat.postMessage({ channel: BRANDON,
        text: `The dispute digest job failed and will run again tomorrow: ${String((e && e.message) || e).slice(0, 300)}` });
    } catch (_) { /* nothing more to do */ }
  });
}

module.exports = { STATE_PATH, OPEN, monthWindow, toDateWindow, prevYm, nextYm, emptyState, capture, decidedIn,
  pendingCount, money, reasonLabel, verdict, toRow, summary, message, postWebhook, deliver, listAll, fetchStripe,
  stripeGet, emailFor, loadState, saveState, run };
