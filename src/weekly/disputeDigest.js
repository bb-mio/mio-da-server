// disputeDigest: the monthly Stripe dispute digest for the Support Team group DM (C09PUA2AK6G).
// Design: docs/plans/2026-12-21-stripe-dispute-digest-design.md. Runs daily (launchd com.mioda.dispute-digest, 08:00
// Eastern): records when each dispute is decided, then posts last month's digest once, through an incoming webhook.
//   node src/weekly/disputeDigest.js                       → capture, then post last month if it's due (scheduled run)
//   node src/weekly/disputeDigest.js --capture             → capture only (seeding); never posts
//   node src/weekly/disputeDigest.js --dry [--month YYYY-MM | --to-date]  → print the message, send nothing
//   node src/weekly/disputeDigest.js --dm  [--month YYYY-MM | --to-date]  → post to Brandon's DM only (tests)
//   --dry and --dm read Stripe and build in memory; they never write the state file.
// A month that can never post blocks later ones; to give up on it, add "YYYY-MM": { "skipped": true } under "posted" in data/dispute-digest-state.json.
// Stripe (membership.io account) and Chargebee are read through the billing vault (GET only); HubSpot with the DA's
// token (reads only). Customer emails are fetched when a message is built and never written to disk.
"use strict";
if (require.main === module) require("../env"); // before ./dates reads WEEKLY_TZ, like the other weekly jobs
const fs = require("fs");
const path = require("path");
const { TZ, ymdInTz, zonedMidnightMs } = require("./dates");
const { link, isChargebee, metaName } = require("../mioStripe");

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
const NO_PLAN = "-";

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

// ---- possible loss reasons -------------------------------------------------------------------------------------
// Stripe doesn't share the bank's reasoning, so these come from what we sent: evidence field NAMES only, never
// their contents. Items = the evidence Stripe recommends for each dispute type; any one of an item's fields counts.
const AUTO_FILLED = new Set(["customer_email_address", "customer_name", "customer_purchase_ip", "product_description", "billing_address", "shipping_address"]);
const USAGE = [["access_activity_log"], "usage history"];
const EMAILS = [["customer_communication"], "customer emails"];
const RECEIPT = [["receipt"], "receipt"];
const NO_REFUND = [["refund_refusal_explanation"], "why no refund was given"];
const RECOMMENDED = {
  fraudulent: [USAGE, EMAILS, RECEIPT],
  unrecognized: [USAGE, EMAILS, RECEIPT],
  subscription_canceled: [[["cancellation_policy"], "cancellation policy"], [["cancellation_rebuttal"], "cancellation rebuttal"], USAGE],
  product_unacceptable: [NO_REFUND, EMAILS, USAGE],
  credit_not_processed: [NO_REFUND, [["refund_policy"], "refund policy"], EMAILS],
  duplicate: [[["duplicate_charge_explanation"], "why it isn't a duplicate"], [["duplicate_charge_documentation", "duplicate_charge_id"], "the other charge"]],
  product_not_received: [USAGE, [["service_documentation"], "proof of delivery"]],
};
const RECOMMENDED_OTHER = [EMAILS, RECEIPT];
const isSent = (v) => v != null && v !== "" && !(Array.isArray(v) && v.length === 0);

function lossReasons(d) {
  if (!d || !d.evidence_details) return [UNREADABLE];
  const details = d.evidence_details || {};
  if (!details.submission_count) return ["No evidence was sent before the deadline."];
  const ev = d.evidence || {};
  const filled = Object.keys(ev).filter((k) => k !== "enhanced_evidence" && isSent(ev[k]));
  const brand = ((d.payment_method_details || {}).card || {}).brand;
  const ce3 = ((details.enhanced_eligibility || {}).visa_compelling_evidence_3 || {}).status;
  const out = [];
  if (brand === "visa" && (d.reason === "fraudulent" || d.reason === "unrecognized") && ce3 !== "qualified") {
    out.push("Didn't qualify for Visa Compelling Evidence 3.0.");
  }
  if (filled.length && filled.every((k) => AUTO_FILLED.has(k))) out.push("Only the auto-filled details were sent.");
  const missing = (RECOMMENDED[d.reason] || RECOMMENDED_OTHER)
    .filter(([fields]) => !fields.some((f) => isSent(ev[f]))).map(([, label]) => label);
  if (missing.length) out.push(`Not sent: ${missing.join(", ")}.`);
  return out.length ? out : ["Full evidence sent; the bank still sided with the customer."];
}
const UNREADABLE = "Couldn't read the evidence from Stripe.";
// The reasons are a best guess: a failed read shows a note in that cell instead of holding back the whole digest.
async function reasonsFor(get, rec, warn = () => {}) {
  if (rec.status !== "lost") return [];
  try {
    return lossReasons(await get(`disputes/${rec.id}`));
  } catch (e) {
    warn(`dispute digest: dispute ${rec.id}: ${e.message}`);
    return [UNREADABLE];
  }
}

// ---- the message ---------------------------------------------------------------------------------------------
const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const reasonLabel = (r) => REASONS[r] || String(r || "unknown").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const verdict = (r) => (r.status === "won" ? "Won" : r.submissions > 0 ? "Lost, evidence sent" : "Lost, no response");
const toRow = (rec, email, reasons = [], { plan = NO_PLAN, contactUrl = null, tickets = [], more = 0, note = "-" } = {}) =>
  ({ status: rec.status, amount: rec.amount, email, reason: reasonLabel(rec.reason), verdict: verdict(rec), reasons,
    url: link.dispute(rec.id), plan, contactUrl, tickets, more, note });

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
const headRow = (names) => names.map((h) => rich({ type: "text", text: h, style: { bold: true } }));
const linkEl = (url, text) => ({ type: "link", url, text });
const richEls = (els) => ({ type: "rich_text", elements: [{ type: "rich_text_section", elements: els }] });
const customerCell = (r) => (r.contactUrl ? richEls([linkEl(r.contactUrl, r.email)]) : raw(r.email));
function ticketsCell(r) {
  if (!r.tickets.length) return raw(r.note || "-");
  const els = [];
  r.tickets.forEach((t, i) => { if (i) els.push({ type: "text", text: "\n" }); els.push(linkEl(t.url, t.label)); });
  if (r.more) els.push({ type: "text", text: `\n+${r.more} more` });
  return richEls(els);
}
// Win: Customer · Amount · Plan · Reason · Verdict · Tickets · Link. Loss adds "Possible reasons" before Tickets.
function table(rs, { reasons = false } = {}) {
  const names = ["Customer", "Amount", "Plan", "Reason", "Verdict", ...(reasons ? ["Possible reasons"] : []), "Tickets", "Link"];
  const wrap = { is_wrapped: true };
  return { type: "table",
    column_settings: [wrap, { align: "right" }, wrap, {}, {}, ...(reasons ? [wrap] : []), wrap, {}],
    rows: [headRow(names), ...rs.map((r) => [customerCell(r), raw(money(r.amount)), raw(r.plan), raw(r.reason), raw(r.verdict),
      ...(reasons ? [raw(r.reasons.join(" ") || "-")] : []), ticketsCell(r), richEls([linkEl(r.url, "View in Stripe")])])] };
}
const SECTION_MAX = 2900; // Slack caps a section's text at 3,000 characters
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const mdLink = (url, text) => `<${url}|${esc(text).replace(/\|/g, "/")}>`;
// Fallback when Slack refuses tables: one line per dispute with the same details, links still clickable. Split
// across several sections so a long month stays under Slack's per-section limit.
function lines(rs) {
  const out = [];
  let text = "";
  for (const r of rs) {
    const tickets = r.tickets.length ? `${r.tickets.map((t) => mdLink(t.url, t.label)).join(", ")}${r.more ? ` +${r.more} more` : ""}` : esc(r.note || "-");
    const line = [`• ${r.contactUrl ? mdLink(r.contactUrl, r.email) : esc(r.email)}`, money(r.amount), esc(r.plan), r.reason, r.verdict,
      ...(r.reasons.length ? [r.reasons.join(" ")] : []), tickets, mdLink(r.url, "View in Stripe")].join(" · ");
    if (text && text.length + 1 + line.length > SECTION_MAX) { out.push(section(text)); text = ""; }
    text = text ? `${text}\n${line}` : line;
  }
  if (text) out.push(section(text));
  return out;
}
const REASONS_NOTE = "_Possible reasons come from the evidence we sent; Stripe doesn't share the bank's reasoning._";
const section = (md) => ({ type: "section", text: { type: "mrkdwn", text: md } });

function message({ label, pending, rows }, { tables = true } = {}) {
  const s = summary(rows);
  const none = (what) => ({ type: "context", elements: [{ type: "mrkdwn", text: `_No disputes ${what} in this period._` }] });
  const part = (rs, what, opts) => (rs.length ? (tables ? [table(rs, opts)] : lines(rs)) : [none(what)]);
  const title = `Stripe Disputes - ${label}`;
  return {
    text: `${title}: ${s.won.length} won, ${s.lost.length} lost, ${pending} pending`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: title } },
      section(`Currently Opened/Pending: ${pending}`),
      section(`*${s.winLine}*`), ...part(s.won, "won"),
      section(`*${s.lossLine}*`), ...part(s.lost, "lost", { reasons: true }),
      ...(s.lost.length ? [{ type: "context", elements: [{ type: "mrkdwn", text: REASONS_NOTE }] }] : []),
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
// The disputed charge: who paid, when, whether Chargebee billed it and, for a direct Stripe sale, what it was for.
// A Chargebee charge's description is "ChargeBee customer: … (email)", so its plan comes from Chargebee (planFor).
async function chargeFacts(get, chargeId) {
  const ch = await get(`charges/${chargeId}`, [["expand[]", "customer"]]);
  const cust = ch.customer && typeof ch.customer === "object" ? ch.customer : {};
  const chargebee = isChargebee(ch);
  const desc = ch.description && !/^Subscription (creation|update|cycle)$/i.test(ch.description) ? ch.description : null;
  return {
    email: (ch.billing_details && ch.billing_details.email) || cust.email || ch.receipt_email || "unknown",
    chargebee,
    product: chargebee ? null : desc || metaName(ch.metadata) || null,
    paymentIntent: typeof ch.payment_intent === "string" ? ch.payment_intent : null,
    createdMs: (ch.created || 0) * 1000,
  };
}
// Chargebee through the key vault: GET only (the vault refuses anything else).
function chargebeeGet(fetchImpl = fetch) {
  return async (p, params = {}) => {
    const vault = require("../billingVault");
    if (!vault.on()) throw new Error("the billing vault isn't configured (BILLING_VAULT_URL)");
    const q = new URLSearchParams(params).toString();
    const r = await fetchImpl(`${vault.chargebeeBase()}/${p}${q ? `?${q}` : ""}`, { signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`chargebee ${r.status} on ${p}`);
    return j;
  };
}
// A Chargebee-billed charge → its Chargebee invoice → the plan line ("Grow Offer Plan"), else the first line.
async function chargebeePlan(cbGet, chargeId) {
  const row = ((await cbGet("transactions", { "id_at_gateway[is]": chargeId, limit: "1" })).list || [])[0];
  const invoiceId = row && row.transaction && ((row.transaction.linked_invoices || [])[0] || {}).invoice_id;
  if (!invoiceId) return null;
  const items = ((await cbGet(`invoices/${encodeURIComponent(invoiceId)}`)).invoice || {}).line_items || [];
  const line = items.find((l) => /^plan(_item_price)?$/.test(l.entity_type || "")) || items.find((l) => /plan/.test(l.entity_type || "")) || items[0];
  return (line && line.description) || null;
}
// What the disputed charge was for. Best effort: a failed read says so in the cell instead of holding back the digest.
async function planFor({ get, cbGet, warn = () => {} }, facts, chargeId) {
  try {
    if (facts.chargebee) return (cbGet && (await chargebeePlan(cbGet, chargeId))) || NO_PLAN;
    if (facts.product) return facts.product;
    if (!facts.paymentIntent) return NO_PLAN;
    const s = await get("checkout/sessions", [["payment_intent", facts.paymentIntent], ["expand[]", "data.line_items"]]);
    const line = s && s.data && s.data[0] && s.data[0].line_items && s.data[0].line_items.data && s.data[0].line_items.data[0];
    return (line && line.description) || NO_PLAN;
  } catch (e) {
    warn(`dispute digest: plan for ${chargeId}: ${e.message}`);
    return "Couldn't read the plan";
  }
}

// ---- HubSpot (read-only: a contact search and the contact's tickets) -------------------------------------------
const HUBSPOT_PORTAL = "23365482";
const hubspotUrl = (type, id) => `https://app.hubspot.com/contacts/${HUBSPOT_PORTAL}/record/${type}/${id}`; // 0-1 contact, 0-5 ticket
const TICKET_DAYS_BEFORE = 60; // tickets from this long before the charge onward
const MAX_TICKETS = 2;
const SUBJECT_MAX = 40;
const MAX_ASSOCIATED = 1000; // a contact's ticket ids read at most (associations page 100 at a time)
function hubspotReader({ token = process.env.HUBSPOT_TOKEN, fetchImpl = fetch } = {}) {
  async function call(url, body) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const r = await fetchImpl(url, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`hubspot ${r.status}`);
    return j;
  }
  return {
    async contactId(email) {
      const j = await call("https://api.hubapi.com/crm/v3/objects/contacts/search",
        { filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: String(email).toLowerCase() }] }], properties: ["email"], limit: 1 });
      return j.results && j.results[0] ? String(j.results[0].id) : null;
    },
    async tickets(contactId) {
      // Associations come 100 per page (follow paging.next.after); batch read takes 100 ids per call.
      const base = `https://api.hubapi.com/crm/v4/objects/contacts/${contactId}/associations/tickets?limit=100`;
      const ids = [];
      for (let after = null; ids.length < MAX_ASSOCIATED; ) {
        const a = await call(after ? `${base}&after=${encodeURIComponent(after)}` : base);
        const page = (a.results || []).map((x) => String(x.toObjectId));
        ids.push(...page);
        after = a.paging && a.paging.next && a.paging.next.after;
        if (!after || !page.length) break;
      }
      const out = [];
      for (let i = 0; i < Math.min(ids.length, MAX_ASSOCIATED); i += 100) {
        const b = await call("https://api.hubapi.com/crm/v3/objects/tickets/batch/read",
          { properties: ["subject", "createdate"], inputs: ids.slice(i, Math.min(i + 100, MAX_ASSOCIATED)).map((id) => ({ id })) });
        out.push(...(b.results || []).map((t) => ({ id: String(t.id),
          subject: ((t.properties && t.properties.subject) || "(no subject)").replace(/\s+/g, " ").trim(),
          createdMs: Date.parse((t.properties || {}).createdate) || 0 })));
      }
      return out;
    },
  };
}
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const longDay = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: TZ });
// The customer's HubSpot contact and the tickets from 60 days before the charge on (newest first, 2 shown).
// Best effort: a failed read says so in the cell instead of holding back the digest.
async function hubspotFor(hub, email, chargeMs, warn = () => {}) {
  const empty = { contactUrl: null, tickets: [], more: 0 };
  if (!hub) return { ...empty, note: "-" };
  try {
    const id = email && email !== "unknown" ? await hub.contactId(email) : null;
    if (!id) return { ...empty, note: "No HubSpot contact" };
    const from = chargeMs - TICKET_DAYS_BEFORE * 86400e3;
    const near = (await hub.tickets(id)).filter((t) => t.createdMs >= from).sort((a, b) => b.createdMs - a.createdMs);
    return {
      contactUrl: hubspotUrl("0-1", id),
      tickets: near.slice(0, MAX_TICKETS).map((t) => ({ label: `${longDay(t.createdMs)}: ${clip(t.subject, SUBJECT_MAX)}`, url: hubspotUrl("0-5", t.id) })),
      more: Math.max(0, near.length - MAX_TICKETS),
      note: near.length ? null : "None near the charge",
    };
  } catch (e) {
    warn(`dispute digest: hubspot: ${e.message}`);
    return { ...empty, note: "Couldn't read HubSpot" };
  }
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
// warn: best-effort read failures (status only, never an email), to stderr so --dry's JSON on stdout stays clean.
async function run({ args = [], nowMs = Date.now(), get, cbGet = null, hubspot = null, sendWebhook, sendDm, statePath = STATE_PATH,
  log = console.log, warn = console.error }) {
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
    for (const rec of decidedIn(state, win)) {
      const facts = await chargeFacts(get, rec.charge);
      const [reasons, plan, hub] = await Promise.all([reasonsFor(get, rec, warn), planFor({ get, cbGet, warn }, facts, rec.charge),
        hubspotFor(hubspot, facts.email, facts.createdMs, warn)]);
      rows.push(toRow(rec, facts.email, reasons, { plan, ...hub }));
    }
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
  const res = await run({ args, get: stripeGet(), cbGet: chargebeeGet(), hubspot: hubspotReader(), sendWebhook, sendDm, log,
    warn: (m) => console.error(`${new Date().toISOString()} ${m}`) });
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
  stripeGet, chargeFacts, loadState, saveState, run, lossReasons, planFor, chargebeeGet, hubspotFor, hubspotReader };
