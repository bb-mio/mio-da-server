#!/usr/bin/env node
// dispute — the evidence for a Stripe dispute, one PDF per evidence type (Brandon, 2026-10-28:
// "Disputes", built from the team's SOP "HOW TO FIGHT A DISPUTE").
//
// The DA can't see Stripe. A person gives the dispute's Stripe charge id (ch_…) or its customer
// email, amount and date, and the reason; this finds that charge in Chargebee and gathers what the
// SOP asks for from what the DA CAN read:
//   receipt ............ the invoice PDF from the client's own Profile > Billing page (owner-read.mjs)
//   customer details ... Chargebee customer, billing address, card
//   product details .... the plan, its price, the billing period, what the plan includes
//   communication ...... HubSpot emails on every thread + the Chargebee subscription history
//   policy ............. the published Refund Policy (it carries the cancellation terms)
//   IP address ......... Chargebee: the card's ip_address, the subscription/customer created_from_ip
//   others ............. account activity: account age, content, the audience's use in the period
//
// Each evidence type is its OWN PDF in the run's files folder, so the worker posts each to the thread
// as a separate file. Stripe takes one file per evidence type, and one combined file loses the
// dispute (Brandon). The answers for Stripe's text fields, the facts for and against, and the gaps
// go to stdout. Each run is logged to data/disputes.jsonl, so what was prepared can be found later.
//
// READ-ONLY: Chargebee GETs, HubSpot reads, Nova through nova-ro (GET only), one owner-read
// impersonation (GET only, allowlisted). It decides nothing: fight or accept is a person's call.
//
//   node src/dispute.js --charge ch_… --reason subscription_canceled
//   node src/dispute.js --email a@b.com --amount 70.04 --date 2026-10-23 --reason fraudulent [--currency AUD]
//        [--customer <chargebee id>] [--claimed-cancel 2026-09-01] [--out DIR] [--no-owner-read]
require("./env");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const CB_SITE = process.env.CHARGEBEE_SITE || "searchie.chargebee.com";
const OWNER_READ = process.env.OWNER_READ || "/Users/brandon/nova-tools/owner-read.mjs";
const POLICY_URL = "https://resources.membership.io/refund";
const TERMS_URL = "https://resources.membership.io/terms-of-service";
const LOG = path.join(__dirname, "..", "data", "disputes.jsonl");
const DAY = 86400;
// Stripe: all evidence files together under 4.5 MB; Mastercard 19 pages in total
// (docs.stripe.com/disputes/best-practices, checked 2026-10-28).
const MAX_BYTES = 4.5e6, MAX_PAGES_MC = 19;

// ---------- pure parts (dispute.test.js) ----------

// Stripe's reason codes, and the words people use for them on the dispute screen.
const REASON_WORDS = [
  ["subscription_canceled", /subscri.*cancel|cancel+ed/i],
  ["product_not_received", /not.?received|never.?received|didn.?t.?receive/i],
  ["product_unacceptable", /unacceptable|not.?as.?described|defective/i],
  ["credit_not_processed", /credit.?not|refund.?not|not.?refunded/i],
  ["duplicate", /duplicate|charged.?twice|double/i],
  ["unrecognized", /unrecogni[sz]ed/i],
  ["fraudulent", /fraud|debit.?not.?authori[sz]ed|unauthori[sz]ed|stolen/i],
  ["general", /general|customer.?initiated|other/i],
];
function normalizeReason(s) {
  const t = String(s || "").trim();
  if (!t) return null;
  const code = t.toLowerCase().replace(/[\s-]+/g, "_");
  if (PLAN[code]) return code;
  if (code === "debit_not_authorized") return "fraudulent";
  for (const [r, re] of REASON_WORDS) if (re.test(t)) return r;
  return null;
}

// Stripe's evidence slots as the dashboard names them.
const SLOT = {
  receipt: "Receipt",
  communication: "Customer communication",
  cancellation_policy: "Cancellation policy",
  refund_policy: "Refund policy",
  service: "Service documentation",
  duplicate: "Duplicate charge documentation",
  activity: "Other",
};
// Which files and text answers each reason needs (Stripe's per-reason checklist, mapped onto the SOP).
const PLAN = {
  subscription_canceled: { files: ["receipt", "communication", "cancellation_policy", "activity"], text: ["cancellation_policy_disclosure", "cancellation_rebuttal", "access_activity_log"] },
  fraudulent: { files: ["receipt", "communication", "service", "activity"], text: ["customer_purchase_ip", "prior_payments", "access_activity_log"] },
  unrecognized: { files: ["receipt", "communication", "service", "activity"], text: ["customer_purchase_ip", "prior_payments", "access_activity_log"] },
  product_not_received: { files: ["receipt", "service", "activity", "communication"], text: ["access_activity_log"] },
  // Stripe, for a digital service under these reasons: "focus on evidence of usage, login, or download"
  // (docs.stripe.com/disputes/categories). Catherine Hands's lost dispute, 2026-10-28, had none.
  product_unacceptable: { files: ["receipt", "service", "refund_policy", "communication", "activity"], text: ["refund_policy_disclosure", "refund_refusal_explanation", "access_activity_log"] },
  credit_not_processed: { files: ["receipt", "refund_policy", "communication", "activity"], text: ["refund_policy_disclosure", "refund_refusal_explanation", "access_activity_log"] },
  duplicate: { files: ["receipt", "duplicate", "communication"], text: ["duplicate_charge_explanation"] },
  general: { files: ["receipt", "service", "refund_policy", "communication", "activity"], text: ["refund_policy_disclosure", "access_activity_log"] },
};

const toCents = (a) => Math.round(Number(String(a).replace(/[^0-9.]/g, "")) * 100);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const tidy = (s) => String(s || "").replace(/[​-‏‪-‮⁠﻿]/g, "").trim();
const ymd = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : "?");
const money = (cents, cur) => `${(Number(cents || 0) / 100).toFixed(2)} ${String(cur || "").toUpperCase()}`.trim();

// The disputed charge among a customer's transactions: a successful payment of exactly that amount
// (and currency, when given) within `days` of the date, nearest first.
function matchCharge(txs, { cents, currency, at, days = 3 }) {
  return (txs || [])
    .filter((t) => t.type === "payment" && t.status === "success" && t.amount === cents)
    .filter((t) => !currency || String(t.currency_code).toUpperCase() === String(currency).toUpperCase())
    .filter((t) => !at || Math.abs(t.date - at) <= days * DAY)
    .sort((a, b) => Math.abs(a.date - at) - Math.abs(b.date - at));
}

// Emails that talk about cancelling or getting money back. Read them: a match is a lead, not a verdict.
const CANCEL_WORDS = /\b(cancel\w*|refund\w*|unsubscribe|stop (?:charging|billing|my)|remove me|close (?:my|the) account|delete (?:my|the) account|chargeback|dispute\w*|don['\u2019]?t want|no longer (?:want|need|use))\b/i;
const cancelMentions = (emails) => (emails || []).filter((e) => CANCEL_WORDS.test(`${e.subject}\n${e.text}`));
// Asking to cancel, as opposed to talking about a refund: Lisa Olinger's sign-up-day email asked for a $49
// refund we then gave, and isn't a cancellation request (2026-10-28).
const CANCEL_ASK = /\b(cancel\w*|unsubscribe|stop (?:charging|billing|my)|remove me|close (?:my|the) account|delete (?:my|the) account|don['\u2019]?t want|no longer (?:want|need|use))\b/i;

// Refunds on this charge. Chargebee links a refund to its charge by `refunded_txn_id`. A refund refused
// with `charge_disputed` is Stripe saying the charge was already disputed: the one dispute fact Chargebee
// holds. Lisa Olinger, 2026-10-09: refused twice at 13:27 UTC, and at 13:31 our email said it was issued.
const REFUND_PROMISE = /\brefund\b[^\n]{0,60}?\b(?:has been|was|is now)\s+(?:issued|processed|sent|completed)\b|\b(?:issued|processed)\s+(?:a|the|your)\s+(?:full\s+)?refund\b/i;
// An offer to refund, as opposed to saying it's done: Kimberly Bajorek was offered "a full refund" three
// times while the dispute stood (2026-07-23 to 07-29); Lisa Olinger was told "we'll refund the full $490".
const REFUND_OFFER = /\b(?:happy|glad|able)\s+to\s+(?:process|issue|give)\s+(?:you\s+)?(?:a|the|your)?\s*(?:full\s+)?refund\b|\bwe(?:['\u2019]ll| will)\s+(?:process\s+(?:a|the|your)\s+(?:full\s+)?refund|refund\b)/i;
function refundFacts({ txs = [], chargeTxnId, chargeAt, ourEmails = [] }) {
  const mine = txs.filter((t) => t.type === "refund" && t.refunded_txn_id === chargeTxnId);
  const after = ourEmails.filter((m) => m.ts / 1000 >= chargeAt);
  return {
    done: mine.filter((t) => t.status === "success"),
    refused: mine.filter((t) => t.status === "failure" && t.error_code === "charge_disputed").sort((a, b) => a.date - b.date),
    failed: mine.filter((t) => t.status === "failure" && t.error_code !== "charge_disputed"),
    promised: after.filter((m) => REFUND_PROMISE.test(m.text || "")),
    offered: after.filter((m) => !REFUND_PROMISE.test(m.text || "") && REFUND_OFFER.test(m.text || "")),
  };
}
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const OFFER_LINE = (rf) => `OUR EMAIL OFFERED A REFUND (${[...new Set(rf.offered.map((m) => dayOf(m.ts)))].join(", ")}). Once a charge is disputed it can't be refunded, so accepting the dispute is how that refund reaches them; fighting it contradicts what we offered.`;
// An email without the earlier messages quoted under it: each one is already in the file once, and
// repeating them doubled Catherine Hands's communication file (2026-10-28).
const unquote = (t) => String(t || "").split(/\n[ \t]*On [^\n]{5,300}wrote:[ \t]*(?:\n|$)/)[0]
  .split("\n").filter((l) => !/^\s*>/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();

// The subscription's history from its own records: the subscription, its invoices, payments and
// credit notes. NOT Chargebee events: the events list ignores customer_id (checked 2026-10-28, 50 of
// 50 events were other customers') and only keeps about three months.
function billingHistory({ sub = null, invoices = [], txs = [], credits = [], subscriptionId = null }) {
  const rows = [];
  if (sub) rows.push({ at: sub.created_at, what: "Subscribed" });
  if (sub && sub.trial_start) rows.push({ at: sub.trial_start, what: `Free trial (a Chargebee trial) until ${ymd(sub.trial_end)}` });
  const mine = invoices.filter((i) => !subscriptionId || i.subscription_id === subscriptionId);
  const paidBy = new Map();
  for (const t of txs) if (t.type === "payment" && t.status === "success") for (const l of t.linked_invoices || []) paidBy.set(l.invoice_id, t);
  for (const i of mine) {
    const coupons = [...new Set((i.discounts || []).map((d) => d.description || d.entity_id).filter(Boolean))];
    const t = paidBy.get(i.id);
    const paid = t ? `, paid${t.masked_card_number ? ` by card ending ${t.masked_card_number.slice(-4)}` : ""}` : i.total ? `, ${i.status}` : "";
    rows.push({ at: i.date, what: `Invoice ${i.id}: ${money(i.total, i.currency_code)}${coupons.length ? ` (coupon: ${coupons.join(", ")})` : ""}${paid}` });
  }
  const ids = new Set(mine.map((i) => i.id));
  for (const c of credits) if (!subscriptionId || ids.has(c.reference_invoice_id)) rows.push({ at: c.date, what: `Credit note ${c.id}: ${money(c.total, c.currency_code)}${c.amount_refunded ? `, ${money(c.amount_refunded, c.currency_code)} refunded` : ""}` });
  if (sub && sub.cancel_schedule_created_at) rows.push({ at: sub.cancel_schedule_created_at, what: "Cancellation requested" });
  if (sub && sub.cancelled_at) rows.push({ at: sub.cancelled_at, what: "Subscription ended" });
  return rows.filter((r) => r.at).sort((a, b) => a.at - b.at);
}

// A free period given by a coupon (a $0 invoice with a discount), not a Chargebee trial: then no
// trial-ending reminder ever went out (Catherine Hands, "Lloyd - 60 Days Free", 2026-10-28).
function couponFreePeriod(invoices = [], subscriptionId = null) {
  const free = invoices.filter((i) => (!subscriptionId || i.subscription_id === subscriptionId) && !i.total && (i.discounts || []).length).sort((a, b) => a.date - b.date);
  if (!free.length) return null;
  const names = [...new Set(free.flatMap((i) => i.discounts.map((d) => d.description || d.entity_id)))];
  const firstPaid = invoices.filter((i) => (!subscriptionId || i.subscription_id === subscriptionId) && i.total > 0 && i.date > free[0].date).sort((a, b) => a.date - b.date)[0];
  return { count: free.length, coupons: names, from: free[0].date, firstPaid: firstPaid ? firstPaid.date : null, firstAmount: firstPaid ? money(firstPaid.total, firstPaid.currency_code) : null };
}

// What the subscription record itself says about cancelling, against the charge date.
function subCancelFacts(sub, chargeAt) {
  if (!sub) return { helps: [], hurts: [] };
  const asked = sub.cancel_schedule_created_at || null, ended = sub.cancelled_at || null;
  const helps = [], hurts = [];
  if (asked && asked <= chargeAt) hurts.push(`The subscription record shows a cancellation was requested on ${ymd(asked)}, before this charge${ended ? ` (it ended ${ymd(ended)})` : ""}.`);
  else if (!asked && ended && ended <= chargeAt) hurts.push(`The subscription record shows it was cancelled on ${ymd(ended)}, before this charge. Check why it was still charged.`);
  else if (asked || ended) helps.push(`The subscription record shows the cancellation ${asked ? `was requested on ${ymd(asked)}` : `on ${ymd(ended)}`}, after this charge on ${ymd(chargeAt)}.`);
  else if (/^(active|non_renewing|in_trial|future)$/.test(sub.status)) helps.push(`The subscription is still ${sub.status.replace("_", "-")} and its record shows no cancellation.`);
  return { helps, hurts };
}

// A fraud claim asks "was it the cardholder?", not "did they use it?". What answers it from our records:
// the card added from the sign-up IP, and a run of earlier payments on that card. Stripe checks Visa
// Compelling Evidence 3.0 itself (earlier undisputed payments 120 to 365 days back); we only point at it.
// Won case 2026-10-28: peter liz, 11 months on one Visa from the sign-up IP, 0 plays, won.
function fraudFacts({ card = null, signupIp = null, prior = [], chargeAt }) {
  const helps = [];
  if (card && card.ip_address && signupIp && card.ip_address === signupIp) helps.push(`The card was added from the same IP as the sign-up (${card.ip_address}, ${ymd(card.created_at)}).`);
  const ce3 = prior.filter((t) => t.date <= chargeAt - 120 * DAY && t.date >= chargeAt - 365 * DAY);
  if (card && card.card && /visa/i.test(card.card.brand || "") && ce3.length >= 2) helps.push(`Possibly eligible for Visa Compelling Evidence 3.0: ${plural(ce3.length, "earlier payment")} on this card 120 to 365 days before the charge. Stripe decides and pre-fills those fields (look for the "Required for CE 3.0" badge); don't edit pre-filled ones.`);
  return helps;
}

// Stripe's first question on the response form, "Why should you win this dispute?", with its options as
// the form shows them (2026-10-28): The cardholder withdrew the dispute · The cardholder was refunded · The
// transaction was non-refundable · The refund or cancellation request was made after the date allowed by
// your terms · The cardholder received a credit or voucher · …government order (COVID-19) · The cardholder
// received the product or service · The purchase was made by the rightful cardholder · The purchase is
// unique · Other. A suggestion from the facts; the person picks what their evidence supports.
function winReason({ reason, refunded = false, cancelledAfter = false, noRefundTerms = false }) {
  if (refunded) return { option: "The cardholder was refunded", why: "a refund on this charge is on record" };
  if (reason === "fraudulent" || reason === "unrecognized") return { option: "The purchase was made by the rightful cardholder", why: "a fraud claim turns on who paid" };
  if (reason === "subscription_canceled") return cancelledAfter
    ? { option: "The refund or cancellation request was made after the date allowed by your terms", why: "the cancellation came after this charge" }
    : { option: "The transaction was non-refundable", why: "no cancellation is on record before this charge, and the terms say no refunds" };
  if (reason === "product_not_received") return { option: "The cardholder received the product or service", why: "show the access and the use" };
  if (reason === "credit_not_processed" || reason === "product_unacceptable") return noRefundTerms
    ? { option: "The transaction was non-refundable", why: "the terms shown before paying say no refunds" }
    : { option: "The cardholder received the product or service", why: "the terms don't rule out a refund, so argue delivery" };
  if (reason === "duplicate") return { option: "Other", why: "explain the two charges are for different periods (Stripe may ask a duplicate-specific question instead)" };
  return { option: "The cardholder received the product or service", why: "show what they paid for and that it was delivered" };
}

// Days until the respond-by date (negative = passed). Stripe takes one response, and none after it.
// Calendar days, so tomorrow is 1 and today is 0.
const daysLeft = (deadline, now = Date.now()) => Math.round((Date.parse(`${deadline}T00:00:00Z`) - Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`)) / 864e5);
const deadlineLine = (deadline, now) => {
  if (!deadline) return null;
  const d = daysLeft(deadline, now);
  return d < 0 ? `RESPOND-BY DATE ${deadline} HAS PASSED: Stripe no longer takes a response` : `RESPOND BY ${deadline}: ${d === 0 ? "TODAY" : `${plural(d, "day")} left`}${d <= 2 ? " ⚠️ urgent" : ""}`;
};

// Every IP Chargebee holds for this purchase, with where it came from: the customer's own records only.
function ipFacts({ customer = {}, subscription = {}, paymentSources = [], tx = {} }) {
  const out = [], seen = new Set();
  const add = (ip, where, at) => { if (!ip || seen.has(`${ip}|${where}`)) return; seen.add(`${ip}|${where}`); out.push({ ip, where, at: at || null }); };
  const used = paymentSources.find((p) => p.id === tx.payment_source_id);
  if (used) add(used.ip_address, "card used for this charge, when it was added", used.created_at);
  add(subscription.created_from_ip, "subscription sign-up", subscription.created_at);
  add(customer.created_from_ip, "account sign-up", customer.created_at);
  for (const p of paymentSources) if (p !== used) add(p.ip_address, "another card on file, when added", p.created_at);
  return out;
}

// Pages in a PDF: count page objects (good enough for Chromium and Chargebee PDFs).
const pdfPages = (buf) => (String(Buffer.isBuffer(buf) ? buf.toString("latin1") : buf).match(/\/Type\s*\/Page(?!s)/g) || []).length;

function checkLimits(files) {
  const bytes = files.reduce((n, f) => n + f.bytes, 0), pages = files.reduce((n, f) => n + f.pages, 0);
  const w = [];
  if (bytes > MAX_BYTES) w.push(`all files together are ${(bytes / 1e6).toFixed(2)} MB; Stripe takes at most 4.5 MB in total, so leave out the least important file`);
  if (pages > MAX_PAGES_MC) w.push(`all files together are ${pages} pages; a Mastercard dispute takes at most ${MAX_PAGES_MC}, so trim the communication file if this card is Mastercard`);
  return { bytes, pages, warnings: w };
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function page({ title, intro, sections }) {
  const body = sections.filter(Boolean).map((s) => `${s.h ? `<h2>${esc(s.h)}</h2>` : ""}${s.html}`).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:11pt/1.45 -apple-system,Helvetica,Arial,sans-serif;color:#111;margin:0}
h1{font-size:16pt;margin:0 0 4pt} h2{font-size:12pt;margin:16pt 0 6pt;border-bottom:1px solid #ccc;padding-bottom:2pt}
h3{font-size:11pt;margin:12pt 0 4pt} p{margin:0 0 6pt}
.intro{color:#444;margin-bottom:10pt} table{border-collapse:collapse;width:100%;font-size:9.5pt}
td,th{border:1px solid #ccc;padding:4pt 6pt;vertical-align:top;text-align:left} th{background:#f3f3f3}
.mail{border:1px solid #ccc;padding:6pt 8pt;margin:0 0 8pt}
.meta{color:#555;font-size:9pt;margin-bottom:3pt} .mail pre{white-space:pre-wrap;font:inherit;margin:0}
.flag{background:#fff3cd}
</style></head><body><h1>${esc(title)}</h1><div class="intro">${intro}</div>${body}</body></html>`;
}
const table = (head, rows) => `<table>${head.some(Boolean) ? `<tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr>` : ""}${rows.filter(Boolean).map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</table>`;

// ---------- reads ----------

function cbGet(p, params) {
  const axios = require("axios");
  const vault = require("./billingVault");
  return axios.get(vault.on() ? `${vault.chargebeeBase()}/${p}` : `https://${CB_SITE}/api/v2/${p}`, { ...(vault.on() ? {} : { auth: { username: process.env.CHARGEBEE_API_KEY, password: "" } }), params, timeout: 30000 }).then((r) => r.data);
}
// Every page up to `cap` rows; `.more` says rows were left behind.
async function cbAll(p, params, key, cap = 300) {
  let offset, out = [];
  do {
    const d = await cbGet(p, { ...params, limit: 100, offset });
    out = out.concat((d.list || []).map((x) => x[key]));
    offset = d.next_offset;
  } while (offset && out.length < cap);
  out.more = !!offset;
  return out;
}
// An invoice the client's Billing page doesn't list (it only lists the team's current
// subscription's invoices, so a charge on an earlier subscription is missing there). Chargebee's
// "retrieve an invoice PDF" is a POST that only returns a signed download link; the read-only key
// is accepted for it (checked 2026-10-28). Nothing is written.
async function chargebeePdfLink(id) {
  const axios = require("axios");
  const vault = require("./billingVault");
  const r = await axios.post(vault.on() ? `${vault.chargebeeBase()}/invoices/${encodeURIComponent(id)}/pdf` : `https://${CB_SITE}/api/v2/invoices/${encodeURIComponent(id)}/pdf`, null, { ...(vault.on() ? {} : { auth: { username: process.env.CHARGEBEE_API_KEY, password: "" } }), timeout: 30000 });
  return r.data && r.data.download && r.data.download.download_url;
}
const soft = (p) => p.catch((e) => ({ error: (e.response && e.response.data && (e.response.data.message || e.response.data.api_error_code)) || e.message }));
const ok = (x) => x && !x.error;

function run(cmd, args, { timeout = 240000 } = {}) {
  return new Promise((resolve) => execFile(cmd, args, { maxBuffer: 1 << 26, timeout }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") })));
}
async function nova(p) {
  const r = await run(process.execPath, ["--network-family-autoselection-attempt-timeout=5000", process.env.NOVA_RO || "/Users/brandon/nova-tools/nova-ro.mjs", p], { timeout: 90000 });
  return JSON.parse(r.stdout);
}
const novaRows = (j) => (j && j.resources ? j.resources : []).map((r) => {
  const f = {};
  for (const x of r.fields || []) f[x.attribute === "ComputedField" ? x.name : x.attribute] = x.belongsToId ? { label: x.value, id: x.belongsToId } : x.value;
  return { id: r.id && r.id.value != null ? r.id.value : r.id, f };
});
const novaRecord = (j) => novaRows({ resources: [j.resource || {}] })[0].f;
const via = (target, parent, id, rel, type) => `/nova-api/${target}?viaResource=${parent}&viaResourceId=${id}&viaRelationship=${rel}&relationshipType=${type}&perPage=50`;

// The client's own team for this Chargebee customer: their user (by either email) → their teams →
// the one whose "Chargebee Customer ID" is this customer → its record and hubs.
async function teamFor(emails, cbCustomerId) {
  for (const email of [...new Set(emails.filter(Boolean).map((e) => e.toLowerCase()))]) {
    const users = novaRows(await nova(`/nova-api/users?search=${encodeURIComponent(email)}&perPage=25`)).filter((u) => String(u.f.email || "").toLowerCase() === email);
    for (const u of users) {
      for (const t of novaRows(await nova(via("teams", "users", u.id, "teams", "belongsToMany")))) {
        const rec = novaRecord(await nova(`/nova-api/teams/${t.id}`));
        if (rec["Chargebee Customer ID"] !== cbCustomerId) continue;
        const hubs = novaRows(await nova(via("hubs", "teams", t.id, "hubs", "hasMany"))).map((h) => ({ id: h.id, title: h.f.title || "?", domain: h.f.domain && h.f.domain !== "None" ? h.f.domain : null }));
        return { userId: u.id, teamId: t.id, name: rec.name, rec, hubs };
      }
    }
  }
  return null;
}

// One owner-read run on any hub of the team: their Billing page's invoices, the PDF links, and the
// whole team's audience activity over the billed period.
async function ownerReads(hubId, gets) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispute-"));
  try {
    const args = ["--network-family-autoselection-attempt-timeout=5000", OWNER_READ, "--hub", String(hubId), ...gets.flatMap((g) => ["--get", g]), "--out", dir, "--i-am-authorized"];
    const r = await run(process.execPath, args);
    const last = r.stdout.trim().split("\n").pop() || "{}";
    let j; try { j = JSON.parse(last); } catch { return { error: `owner-read gave no result${r.stderr ? `: ${r.stderr.trim().split("\n").pop()}` : ""}` }; }
    if (!j.ok) return { error: j.error || "owner-read failed" };
    const out = {};
    for (const x of j.reads || []) out[x.path] = x.error ? { error: x.error } : JSON.parse(fs.readFileSync(x.file, "utf8")).data;
    return { reads: out };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
async function download(url) {
  const axios = require("axios");
  const r = await axios.get(url, { responseType: "arraybuffer", timeout: 60000 });
  const buf = Buffer.from(r.data);
  if (buf.slice(0, 4).toString() !== "%PDF") throw new Error("the download wasn't a PDF");
  return buf;
}

// ---------- PDFs ----------
let browserP = null;
const browser = () => (browserP = browserP || require("playwright-core").chromium.launch({ headless: true }));
async function htmlToPdf(html, out) {
  const b = await browser();
  const p = await b.newPage();
  try {
    await p.setContent(html, { waitUntil: "load" });
    await p.pdf({ path: out, format: "Letter", printBackground: true, margin: { top: "0.6in", bottom: "0.6in", left: "0.6in", right: "0.6in" } });
  } finally { await p.close(); }
}
// The published policy, word for word, in the same plain layout as the other files (printing the
// site itself adds a blank page: its sections keep a full-screen height). Headings, paragraphs and
// lists are kept; the site's navigation, styling and images aren't.
async function policyPdf(out) {
  const b = await browser();
  const p = await b.newPage();
  let got;
  try {
    await p.goto(POLICY_URL, { waitUntil: "networkidle", timeout: 45000 });
    got = await p.evaluate(() => {
      const h = [...document.querySelectorAll("h1,h2,h3")].find((x) => /refund policy/i.test(x.textContent));
      let box = h;
      while (box && box.parentElement && !/contact us/i.test(box.innerText)) box = box.parentElement;
      const m = /Updated:\s*([A-Z][a-z]+ \d{1,2}(?:st|nd|rd|th)?,? \d{4})/.exec(document.body.innerText);
      const blocks = box ? [...box.querySelectorAll("h1,h2,h3,h4,p,li")].filter((el) => !el.closest("li") || el.tagName === "LI")
        .map((el) => ({ tag: el.tagName.toLowerCase(), text: el.innerText.trim() })).filter((x) => x.text) : [];
      return { updated: m ? m[1] : null, blocks };
    });
  } finally { await p.close(); }
  if (!got.blocks.length) throw new Error(`couldn't find the policy text on ${POLICY_URL}`);
  const tag = (t) => (/^h[1-4]$/.test(t) ? "h3" : t === "li" ? "li" : "p");
  // The site puts several sections in one block with line breaks: keep them as lines and paragraphs.
  const lines = (s) => esc(s).replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br>");
  const html = got.blocks.filter((x) => !/^refund policy$/i.test(x.text)).map((x) => `<${tag(x.tag)}>${lines(x.text)}</${tag(x.tag)}>`).join("\n").replace(/(<li>[\s\S]*?<\/li>\n?)+/g, (m) => `<ul>${m}</ul>`);
  await htmlToPdf(page({
    title: "Membership.io Refund Policy",
    intro: `As published at ${esc(POLICY_URL)} (copied ${new Date().toISOString().slice(0, 10)}). Terms of Service: ${esc(TERMS_URL)}`,
    sections: [{ h: "", html }],
  }), out);
  return { updated: got.updated };
}

// The disputed charges Chargebee can show without Stripe: the ones somebody tried to refund after the
// dispute was filed (Stripe refuses with charge_disputed). A partial list, never all disputes; 5 charges
// back to 2024 when first run (2026-10-28).
async function knownDisputes() {
  if (!require("./billingVault").hasChargebee()) return fail("CHARGEBEE_API_KEY isn't set");
  const refused = (await cbAll("transactions", { "type[is]": "refund", "status[is]": "failure", "sort_by[desc]": "date" }, "transaction", 1000)).filter((t) => t.error_code === "charge_disputed");
  const first = new Map();
  for (const t of [...refused].sort((a, b) => a.date - b.date)) if (!first.has(t.refunded_txn_id)) first.set(t.refunded_txn_id, t);
  const L = [`KNOWN DISPUTED CHARGES (from refunds Stripe refused because the charge was already disputed): ${first.size}`,
    "Only disputes someone tried to refund after they were filed. Stripe has the full list."];
  for (const t of [...first.values()].sort((a, b) => b.date - a.date)) {
    const c = await soft(cbGet(`customers/${encodeURIComponent(t.customer_id)}`).then((d) => d.customer));
    L.push(`  ${ymd(t.date)} refund of ${money(t.amount, t.currency_code)} refused · ${(String(t.error_text).match(/ch_\w+/) || ["?"])[0]} · ${ok(c) && c ? c.email : t.customer_id}`);
  }
  return done(L, 0);
}

// A receipt someone posted (a Stripe receipt screenshot, the "Receipt from Searchie" email, or its PDF)
// as the Receipt file: a PDF is used as it is, an image goes on a page of its own.
async function receiptFromFile(src, out, header) {
  if (/\.pdf$/i.test(src)) { fs.copyFileSync(src, out); return; }
  const b = fs.readFileSync(src);
  const type = /\.png$/i.test(src) ? "png" : /\.webp$/i.test(src) ? "webp" : "jpeg";
  await htmlToPdf(page({ title: "Receipt", intro: header, sections: [{ h: "", html: `<p><img style="max-width:100%;border:1px solid #ccc" src="data:image/${type};base64,${b.toString("base64")}"></p>` }] }), out);
}

// The first lines of the form section: Stripe's opening questions, answered.
const formHead = (w, desc) => [
  `  Why should you win this dispute? → "${w.option}" (suggested: ${w.why}; pick what your evidence supports)`,
  "  What type of product or service is this? → Digital product or service",
  `  Product description → ${desc}`,
];

// ---------- workshops and other products sold straight through Stripe (not in Chargebee) ----------
// Built 2026-10-28 from Kimberly Bajorek's $47 Content Multiplier dispute. The payment itself can't be
// read here (Stripe), so no receipt and no purchase IP. What can: the Creator Lab account (when and how it
// was made, verified or not, its workshop tags, its hub logins), the HubSpot contact's email clicks, site
// visits and location, and every email, including any refund we offered or said we'd made.
const THEIR_CLAIM = /never (?:went through|completed|finished|received|got|authori[sz]ed)|didn['\u2019]?t (?:finish|complete|receive|get|authori[sz]e|sign up|buy|purchase)|did not (?:finish|complete|receive|get|authori[sz]e)|changed my mind|unauthori[sz]ed|fraud\w*|don['\u2019]?t recogni[sz]e|not listed as|scam|shady/i;

async function workshopPack({ email, cents, at, currency, reason, fraudish, product, charge, outDir, L, say, gaps, helps, hurts, deadline, claim, receipt }) {
  const day = at ? ymd(at) : null;
  say(`Not a membership.io subscription charge. Checking Creator Lab and HubSpot for ${email} (workshops and other products are paid in Stripe, which the DA can't read).`);
  const [clr, hsc, hist] = await Promise.all([
    soft(require("./creatorlab").createClient().commands.activity(email)),
    process.env.HUBSPOT_TOKEN ? soft(require("./hubspotClient").createHubspotClient().contactByEmail(email, ["firstname", "lastname", "createdate", "hs_analytics_first_url", "hs_analytics_num_page_views", "hs_analytics_last_visit_timestamp", "hs_email_last_open_date", "hs_email_last_click_date", "ip_city", "ip_state", "ip_country"])) : Promise.resolve(null),
    process.env.HUBSPOT_TOKEN ? soft(require("./hubspotClient").createHubspotClient().contactHistoryByEmail(email, { limit: 40, maxChars: 8000 })) : Promise.resolve(null),
  ]);
  const cls = ok(clr) && clr ? clr.contacts : [];
  if (!ok(clr)) gaps.push(`Creator Lab: ${clr.error}`);
  const hp = ok(hsc) && hsc ? hsc.properties : null;
  const mails = ok(hist) && hist && hist.found ? hist.emails : [];
  if (!cls.length && !hp) {
    say(`Nothing for ${email} in Creator Lab or HubSpot either. Ask for the email they bought with, and check the other paying levels (a hub's own Stripe = an audience member paying a client).`);
    return done(L, 3);
  }
  const theirs = (m) => String(m.from || "").toLowerCase() === email.toLowerCase() || (/INCOMING/i.test(m.direction) && !/@(membership\.io|membership\.site|searchie\.io)$/i.test(m.from || ""));
  const name = tidy((hp && [hp.firstname, hp.lastname].filter(Boolean).join(" ")) || (cls[0] && cls[0].name) || "");
  const c = cls[0] || null, a = (c && c.activity) || null;
  const tags = c ? c.tags.filter((t) => /^owns/i.test(t)) : [];
  const productName = product || (tags[0] ? tags[0].replace(/^owns\s+(the\s+)?/i, "").replace(/\s+workshop$/i, "") : "a Creator Lab workshop");

  // Refunds: only our emails can say (the payment is in Stripe).
  const rf = refundFacts({ chargeAt: at || 0, ourEmails: mails.filter((m) => !theirs(m)) });
  if (rf.promised.length) hurts.push(`OUR EMAIL SAID IT WAS REFUNDED (${[...new Set(rf.promised.map((m) => dayOf(m.ts)))].join(", ")}). Check Stripe: if a refund went through, submit it as the evidence or accept; if it didn't, tell them the real status first.`);
  else if (rf.offered.length) hurts.push(OFFER_LINE(rf));

  // Creator Lab: did an account exist, and was it used?
  if (!c) gaps.push(`no Creator Lab account with the exact email ${email}: run \`creatorlab.js dupes ${email} --name "${name || "First Last"}"\``);
  else {
    const created = String(c.created_at || "").slice(0, 10);
    if (day && created > day) hurts.push(`Their Creator Lab account was created on ${created}${c.source === "admin_added" ? " by our team (admin_added)" : ` (${c.source || "source unknown"})`}, after the ${day} purchase: there was no account to log in to before then${c.email_verified ? "" : ", and the email was never verified"}.`);
    else if (!c.email_verified) gaps.push(`their Creator Lab email was never verified (account created ${created}, ${c.source || "source unknown"})`);
    if (tags.length) helps.push(`Creator Lab shows the access tag${tags.length > 1 ? "s" : ""} ${tags.map((t) => `"${t}"`).join(", ")} (access granted; a tag isn't proof of payment).`);
    if (a && a.logins) helps.push(`Logged in to Creator Lab ${plural(a.logins, "time")}, last ${String(a.last_login_at).slice(0, 10)} (first seen ${String(a.first_seen_at || "?").slice(0, 10)}).`);
    else if (a) hurts.push(`No record they ever logged in to Creator Lab${fraudish ? " (for a fraud claim this matters less than who paid)" : ""}. A replay watched through a direct link may not count as a login, so this can't be shown as use.`);
  }

  // HubSpot: the purchase journey and where they are.
  if (hp) {
    const click = hp.hs_email_last_click_date ? new Date(hp.hs_email_last_click_date) : null;
    if (click && day && dayOf(click.getTime()) === day) helps.push(`HubSpot's last recorded email click was on the purchase day: ${click.toISOString().slice(0, 16).replace("T", " ")} UTC. Compare with the time on the Stripe receipt.`);
    if (hp.hs_analytics_last_visit_timestamp) helps.push(`Last visit to our site (HubSpot): ${String(hp.hs_analytics_last_visit_timestamp).slice(0, 10)}${hp.hs_analytics_num_page_views ? `, ${hp.hs_analytics_num_page_views} page views in all` : ""}.`);
    if (hp.ip_city || hp.ip_state) helps.push(`HubSpot places them in ${[hp.ip_city, hp.ip_state, hp.ip_country].filter(Boolean).join(", ")}: compare with the card's billing address in Stripe.`);
    if (hp.createdate && day && String(hp.createdate).slice(0, 10) < day) helps.push(`A HubSpot contact since ${String(hp.createdate).slice(0, 10)}, before the purchase.`);
  } else gaps.push(`no HubSpot contact for ${email}`);

  // The workshop's own terms, from its stored sales/checkout pages (workshopPages.js; tagged by product,
  // never guessed). A page that promises a refund, plus a customer who asked for one, is a hurt.
  const refs = require("./workshopPages").forPurchase(productName, day);
  const refTerms = refs.flatMap((r) => [...(r.meta.keyLines || []).filter((k) => k.kind === "terms").map((k) => k.text), ...(r.meta.faq || []).map((f) => `${f.q} ${f.a}`)].map((text) => ({ text, r })));
  const where = (r) => `${r.meta.url || r.slug}, captured ${r.date}${r.after ? ", AFTER the purchase" : ""}`;
  const promise = refTerms.find((k) => /we['’]ll refund|refund you|money[- ]back|guarantee/i.test(k.text));
  const noRefund = refTerms.find((k) => /no refunds/i.test(k.text) && !/\?$/.test(k.text));
  const authorize = refTerms.find((k) => /authori[sz]e .{0,40}charge/i.test(k.text));
  if (promise && mails.some((m) => theirs(m) && /refund/i.test(unquote(m.text)))) hurts.push(`The workshop's own page promises a refund: "${promise.text.slice(0, 220)}" (${where(promise.r)}), and they asked for one. A bank will read our own terms as supporting them.`);
  if (noRefund) helps.push(`The page says: "${noRefund.text.slice(0, 220)}" (${where(noRefund.r)}).`);
  if (authorize) helps.push(`At checkout: "${authorize.text}" (${where(authorize.r)}).`);
  if (!refs.length) gaps.push(`no stored sales page for "${productName}": capture it with \`node ~/mio-da-server/src/workshopPages.js capture <url> --product "${productName}"\`, or add screenshots someone has`);
  else if (refs.some((r) => r.after)) gaps.push(`the stored page for "${productName}" was captured after the ${day} purchase (${[...new Set(refs.map((r) => r.date))].join(", ")}): it may have said something else then; an older screenshot, if anyone has one, is better (workshopPages.js add)`);

  // What they actually claim, in their own words: the evidence has to answer this.
  const claimMails = mails.filter((m) => theirs(m) && (!at || m.ts / 1000 >= at - DAY) && THEIR_CLAIM.test(unquote(m.text))).sort((x, y) => x.ts - y.ts);
  const claimLines = claimMails.slice(0, 2).map((m) => { const t = unquote(m.text).replace(/\s+/g, " "); const i = Math.max(0, t.search(THEIR_CLAIM) - 120); return `${dayOf(m.ts)}: "…${t.slice(i, i + 320).trim()}…"`; });

  // ---------- files ----------
  fs.mkdirSync(outDir, { recursive: true });
  const header = `${esc(name || email)} &lt;${esc(email)}&gt; · disputed charge ${cents ? esc(money(cents, currency || "USD")) : "?"}${day ? ` on ${esc(day)}` : ""}${charge ? ` (Stripe ${esc(charge)})` : ""} · ${esc(productName)} · prepared ${new Date().toISOString().slice(0, 10)} by Membership.io`;
  const plan = PLAN[reason], files = [];
  const fileFor = (n, slot, extra = "") => path.join(outDir, `${n}-${SLOT[slot].toLowerCase().replace(/[^a-z0-9]+/g, "-")}${extra ? `-${extra}` : ""}.pdf`);
  let n = 0;
  for (const slot of plan.files) {
    try {
      if (slot === "receipt" && receipt) {
        n++;
        const out = fileFor(n, slot);
        await receiptFromFile(receipt, out, header);
        files.push({ slot, path: out, caption: `${SLOT[slot]}: the receipt the agent provided (${path.basename(receipt)})` });
        continue;
      }
      if (slot === "receipt") { gaps.push("Receipt: the one file to fetch by hand. Download it from the payment in Stripe, or use the \"Receipt from Searchie\" email (workshop payments are in Stripe, not Chargebee); post it in the thread and the DA adds it"); continue; }
      if ((slot === "cancellation_policy" || slot === "refund_policy") && !refs.length) { gaps.push(`${SLOT[slot]}: the workshop's own refund terms, as shown on its sales or checkout page (not the membership.io subscription policy)`); continue; }
      if (slot === "duplicate") { gaps.push("Duplicate charge documentation: the other charge's Stripe receipt"); continue; }
      n++;
      if (slot === "cancellation_policy" || slot === "refund_policy") {
        // The stored pages as the buyer saw them: the terms and money FAQs as text, the close-ups of that
        // wording, and the whole page when it's short (a checkout page). Long sales pages stay as close-ups
        // (Mastercard counts pages).
        const out = fileFor(n, slot);
        // Height from the PNG header (bytes 20-23); other formats (supplied JPG/WebP) count as short.
        const img = (f) => { const b = fs.readFileSync(f); const png = /\.png$/i.test(f); return { b64: b.toString("base64"), h: png && b.length > 24 ? b.readUInt32BE(20) : 0, type: png ? "png" : /\.webp$/i.test(f) ? "webp" : "jpeg" }; };
        const sections = refs.map((r) => {
          const shots = r.files.filter((f) => /^terms-|^supplied-/.test(f) || (f.startsWith("page.") && img(path.join(r.dir, f)).h <= 2200));
          // The FAQ answers, then any other terms line that isn't a bare question, a link label, or
          // already inside an answer.
          const faq = (r.meta.faq || []).map((f) => `${f.q} ${f.a}`);
          const lines = [...faq, ...(r.meta.keyLines || []).filter((k) => k.kind === "terms" && !/\?$/.test(k.text) && k.text.length > 25 && !faq.some((x) => x.includes(k.text))).map((k) => k.text)];
          return { h: `${r.meta.title || r.slug}: ${r.meta.url || ""}`, html: `<p class="meta">Captured ${esc(r.date)}${r.after ? ` (after the purchase on ${esc(day)}; the page may have differed then)` : ""}.</p>${lines.length ? `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}${shots.map((f) => { const i = img(path.join(r.dir, f)); return `<p><img style="max-width:100%;border:1px solid #ccc" src="data:image/${i.type};base64,${i.b64}"></p>`; }).join("")}` };
        });
        await htmlToPdf(page({ title: `${productName}: terms as shown to buyers`, intro: header, sections }), out);
        files.push({ slot, path: out, caption: `${SLOT[slot]}: the workshop's own terms from its sales and checkout pages (${refs.map((r) => `${r.slug} ${r.date}`).join(", ")})` });
      } else if (slot === "communication") {
        const out = fileFor(n, slot);
        const html = mails.length ? mails.map((m) => `<div class="mail${CANCEL_WORDS.test(`${m.subject}\n${m.text}`) || THEIR_CLAIM.test(m.text) ? " flag" : ""}"><div class="meta">${esc(new Date(m.ts).toISOString().replace("T", " ").slice(0, 16))} UTC · ${theirs(m) ? `from the customer (${esc(m.from)})` : `from Membership.io (${esc(m.from)})`}</div><b>${esc(m.subject)}</b><pre>${esc(unquote(m.text))}</pre></div>`).join("") : "<p>No emails on file.</p>";
        await htmlToPdf(page({ title: "Customer communication", intro: header, sections: [{ h: `Emails between the customer and Membership.io (${mails.length}, all threads, oldest first)`, html }] }), out);
        files.push({ slot, path: out, caption: `${SLOT[slot]}: ${plural(mails.length, "email")} across all threads` });
      } else if (slot === "service") {
        const out = fileFor(n, slot);
        await htmlToPdf(page({ title: "Service documentation: what the customer paid for", intro: header, sections: [
          { h: "The purchase", html: table(["", ""], [["Product", productName], ["Delivered as", "An online workshop, with access in Creator Lab (app.thecreatorlab.io)"], ["Access granted", tags.length ? `Creator Lab tag ${tags.map((t) => `"${t}"`).join(", ")}` : "no workshop tag on record"], ["Amount", cents ? money(cents, currency || "USD") : "?"], ["Date", day || "?"]]) },
        ] }), out);
        files.push({ slot, path: out, caption: `${SLOT[slot]}: the workshop and how access was granted` });
      } else if (slot === "activity") {
        const out = fileFor(n, slot, "account-activity");
        const clRows = c ? [["Creator Lab account created", `${String(c.created_at || "?").slice(0, 10)} (${c.source || "?"})`], ["Email verified", c.email_verified ? "yes" : "no"], ["Workshop access", tags.join(", ") || "none"], ["Logins to the Creator Lab hub", a ? (a.logins ? `${a.logins}, last ${String(a.last_login_at).slice(0, 10)}` : "none on record") : "?"]] : [];
        const hsRows = hp ? [["Contact since", String(hp.createdate || "?").slice(0, 10)], ["First page they came from", hp.hs_analytics_first_url ? String(hp.hs_analytics_first_url).split("?")[0] : "?"], ["Last email click", hp.hs_email_last_click_date ? new Date(hp.hs_email_last_click_date).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "none"], ["Last visit to our site", String(hp.hs_analytics_last_visit_timestamp || "?").slice(0, 10)], ["Page views", hp.hs_analytics_num_page_views || "?"], ["Location", [hp.ip_city, hp.ip_state, hp.ip_country].filter(Boolean).join(", ") || "?"]] : [];
        await htmlToPdf(page({ title: "Account activity", intro: header, sections: [
          clRows.length ? { h: "Creator Lab (where the workshop is delivered)", html: table(["", ""], clRows) } : null,
          hsRows.length ? { h: "Email and website engagement (HubSpot)", html: table(["", ""], hsRows) } : null,
        ] }), out);
        files.push({ slot, path: out, caption: `${SLOT[slot]}: Creator Lab account and logins, email clicks and site visits` });
      }
    } catch (e) { gaps.push(`${SLOT[slot]} file: ${e.message}`); }
  }
  if (browserP) await (await browserP).close().catch(() => {});
  for (const f of files) { const buf = fs.readFileSync(f.path); f.bytes = buf.length; f.pages = pdfPages(buf); }
  const lim = checkLimits(files);

  const textFields = {
    // Stripe pre-fills customer details on the dispute form from the payment (Kimberly Bajorek's form
    // already had her billing address), so these are "check it's there", not "go and find it".
    customer_name: name || "?", customer_email_address: email, billing_address: "Stripe fills this in from the payment: check it's there on the form",
    product_description: `${productName}: an online workshop from Membership.io, delivered with access in Creator Lab.`,
    service_date: day || "?",
    customer_purchase_ip: "Stripe fills this in when the checkout captured it: check it's there (HubSpot only has a city, not the purchase IP)",
    access_activity_log: [c ? `Creator Lab account created ${String(c.created_at || "?").slice(0, 10)} (${c.source || "?"}); ${a && a.logins ? `${plural(a.logins, "login")}, last ${String(a.last_login_at).slice(0, 10)}` : "no hub logins on record"}.` : "", hp && hp.hs_email_last_click_date ? `Last email click ${new Date(hp.hs_email_last_click_date).toISOString().slice(0, 16).replace("T", " ")} UTC.` : ""].filter(Boolean).join(" ") || "none found",
    prior_payments: "Stripe shows the customer's other payments; Visa fraud claims are checked for Compelling Evidence 3.0 there automatically",
    refund_policy_disclosure: refs.length
      ? `Shown before paying on ${[...new Set(refs.map((r) => r.meta.url || r.slug))].join(" and ")}${(promise || noRefund) ? `: "${(promise || noRefund).text.slice(0, 200)}"` : ""}${authorize ? `; at checkout: "${authorize.text}"` : ""} (captured ${[...new Set(refs.map((r) => r.date))].join(", ")}${refs.some((r) => r.after) ? ", after the purchase: confirm it said the same then" : ""}).`
      : "The workshop's own refund terms and where they were shown before paying: a person must fill this in from the sales page.",
    refund_refusal_explanation: "A person must write this against the workshop's terms.",
    cancellation_policy_disclosure: "Not a subscription: n/a unless the workshop page had cancellation terms.",
    cancellation_rebuttal: "n/a for a one-time workshop purchase.",
    duplicate_charge_explanation: "Compare the two Stripe receipts.",
  };
  say(`DISPUTE PACK (workshop) · ${name || email} <${email}> · ${cents ? money(cents, currency || "USD") : "?"}${day ? ` on ${day}` : ""} · ${productName} · reason ${reason}`);
  if (deadline) say(deadlineLine(deadline));
  if (claim) say(`THE BANK'S CLAIM: "${claim}"`);
  if (claimLines.length) { say(""); say("THEIR CLAIM (their own words; the evidence has to answer this):"); for (const l of claimLines) say(`  ${l}`); }
  say(""); say("STRIPE FORM, in the order Stripe asks (check each before pasting; nothing here is submitted):");
  for (const l of formHead(winReason({ reason, noRefundTerms: !!noRefund && !promise }), textFields.product_description)) say(l);
  for (const k of ["customer_name", "customer_email_address", "billing_address", "service_date", ...plan.text]) say(`  ${k}: ${textFields[k]}`);
  say(""); say("FILES, one per evidence type (upload each to its own slot; never combine them into one file):");
  for (const f of files) say(`FILE: ${f.path} | ${f.caption}`);
  say(`  total ${(lim.bytes / 1e6).toFixed(2)} MB, ${lim.pages} pages${lim.warnings.length ? ` · ⚠️ ${lim.warnings.join(" · ⚠️ ")}` : ""} (the Stripe receipt still to add)`);
  say(""); say("FACTS THAT HELP:"); for (const h of helps) say(`  + ${h}`); if (!helps.length) say("  (none found)");
  say("FACTS THAT HURT (read before deciding to fight):"); for (const h of hurts) say(`  - ${h}`); if (!hurts.length) say("  (none found)");
  say("GAPS / FOR A PERSON:"); for (const g of [...gaps, "Add a note on the dispute in Stripe so the team knows it's being worked on (SOP step 0).", "Submitting is final: check every file and field first (SOP step 4)."]) say(`  · ${g}`);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), kind: "workshop", email, charge: charge || null, amount: cents, currency: currency || null, reason, product: productName, files: files.map((f) => ({ slot: SLOT[f.slot], name: path.basename(f.path), bytes: f.bytes, pages: f.pages })), helps, hurts, gaps }) + "\n", { mode: 0o600 });
  } catch {}
  return done(L, 0);
}

// ---------- dispute mode: intake ----------
// Brandon, 2026-10-28: in dispute mode the DA asks the agent handling the dispute for what's missing, as
// if waiting on next steps, and builds the pack only when it has what it needs. This works out, from
// whatever it was given, what it HAS, what it FOUND itself, what it still NEEDS (required) and what would
// HELP, and when it's ready, the exact command to build. Reads only.
async function intake({ charge, email, cents, at, currency, reason, product, deadline, receipt, claim }) {
  const have = [], need = [], helpful = [], found = [];
  let tx = null, kind = null, who = email || null;
  if (reason) have.push(`Reason: ${reason}`);
  else need.push(`The dispute reason, exactly as Stripe shows it at the top of the dispute (e.g. "Subscription canceled", "Fraudulent", "Product not received")`);

  if (charge && /^ch_/.test(charge)) {
    tx = (await cbAll("transactions", { "id_at_gateway[is]": charge }, "transaction", 5))[0] || null;
    if (tx) { kind = "subscription"; const c = await soft(cbGet(`customers/${encodeURIComponent(tx.customer_id)}`).then((d) => d.customer)); who = who || (ok(c) && c ? c.email : null); }
    else kind = "workshop";
  } else if (charge) need.push(`A Stripe charge id starts with ch_ ("${charge}" isn't one): it's on the dispute page under the payment`);
  if (!tx && email) {
    const customers = await cbAll("customers", { "email[is]": email }, "customer", 10);
    if (!customers.length) kind = "workshop";
    else {
      let pays = [];
      for (const c of customers) pays = pays.concat(await cbAll("transactions", { "customer_id[is]": c.id, "type[is]": "payment", "status[is]": "success", "sort_by[desc]": "date" }, "transaction", 24));
      pays.sort((a, b) => b.date - a.date);
      const hits = cents && at ? matchCharge(pays, { cents, currency, at }) : cents ? pays.filter((t) => t.amount === cents) : [];
      if (hits.length === 1 || (cents && at && hits.length)) { tx = hits[0]; kind = "subscription"; }
      else if (pays.length === 1 && !cents) { tx = pays[0]; kind = "subscription"; found.push("Their only membership.io payment, so that's the charge (confirm against the dispute's amount and date)"); }
      else if (pays.length) need.push(`Which charge: ${email} has ${plural(pays.length, "membership.io payment")}${hits.length > 1 ? `, ${hits.length} of them for ${money(cents, currency)}` : ""}. Most recent: ${pays.slice(0, 6).map((t) => `${ymd(t.date)} ${money(t.amount, t.currency_code)}`).join(", ")}. Send the ch_… id from the dispute, or the amount and date`);
      else kind = "workshop";
    }
  }
  if (!charge && !email) need.push("The Stripe charge id (ch_…, on the dispute page under the payment) or the customer's email");
  if (tx) { have.push(`Charge: ${money(tx.amount, tx.currency_code)} on ${ymd(tx.date)} (Stripe ${tx.id_at_gateway || "?"}), a membership.io subscription charge${who ? `, ${who}` : ""}`); found.push("The DA finds the invoice, plan, payment history, emails, usage, IP and cancellation record itself"); }

  if (kind === "workshop") {
    found.push("Not a membership.io subscription charge: a workshop or other product paid straight through Stripe. The DA uses Creator Lab and HubSpot");
    if (!email) need.push("The customer's email (the person is found by email for workshop purchases)");
    if (!product) need.push(`Which workshop or product it was, as on the receipt (e.g. "Workshop 2: Content Multiplier")`);
    else {
      const pages = require("./workshopPages").forPurchase(product, at ? ymd(at) : null);
      if (pages.length) found.push(`Sales page on file for "${product}": ${pages.map((p) => `${p.meta.url || p.slug} (captured ${p.date}${p.after ? ", after the purchase" : ""})`).join(", ")}`);
      else helpful.push(`The sales page URL for "${product}", or screenshots of it, so its refund terms can go in as evidence`);
    }
    if (!cents || !at) need.push("The amount and date of the charge (on the dispute page)");
    if (!receipt) helpful.push(`The receipt: a screenshot of the Stripe receipt or of the "Receipt from Searchie" email (workshop payments are in Stripe, which the DA can't reach)`);
    else have.push("Receipt: provided");
  }
  if (deadline) { const d = daysLeft(deadline); have.push(deadlineLine(deadline)); if (d < 0) need.push("The respond-by date has passed: Stripe won't take a response. Confirm the date"); }
  else helpful.push("The respond-by date (on the dispute page): one submission only, and the dispute is lost if it passes");
  if (claim) have.push(`The bank's claim: "${String(claim).slice(0, 200)}"`);
  else helpful.push(`The cardholder's claim as the bank recorded it (Stripe: "Review the claim details"): the evidence has to answer it`);

  const ready = !need.length;
  const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
  const cmd = ["node ~/mio-da-server/src/dispute.js",
    tx && tx.id_at_gateway ? `--charge ${tx.id_at_gateway}` : charge ? `--charge ${charge}` : "",
    who ? `--email ${who}` : "", !tx && cents ? `--amount ${(cents / 100).toFixed(2)}` : "", !tx && at ? `--date ${ymd(at)}` : "", !tx && currency ? `--currency ${currency}` : "",
    reason ? `--reason ${reason}` : "", product ? `--product ${q(product)}` : "", deadline ? `--deadline ${deadline}` : "",
    claim ? `--claim ${q(claim)}` : "", receipt ? `--receipt ${q(receipt)}` : ""].filter(Boolean).join(" ");
  const L = ["DISPUTE INTAKE"];
  if (have.length) { L.push("HAVE:"); for (const h of have) L.push(`  ✓ ${h}`); }
  if (found.length) { L.push("FOUND / WILL FIND MYSELF:"); for (const f of found) L.push(`  · ${f}`); }
  if (need.length) { L.push("STILL NEED (required before building):"); need.forEach((n, i) => L.push(`  ${i + 1}. ${n}`)); }
  if (helpful.length) { L.push(ready ? "WOULD STILL HELP (ask once; build without them if they don't come):" : "WOULD ALSO HELP:"); for (const h of helpful) L.push(`  - ${h}`); }
  L.push(ready ? `READY: build with\n  ${cmd}` : "NOT READY: ask for the STILL NEED items. One screenshot of the Stripe dispute page covers the charge, amount, date, reason and respond-by date.");
  return done(L, ready ? 0 : 4);
}

// ---------- CLI ----------
async function main(argv) {
  const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const reason = normalizeReason(opt("reason"));
  const fraudish = reason === "fraudulent" || reason === "unrecognized";
  const charge = opt("charge"), emailArg = (opt("email") || "").trim();
  const cents = opt("amount") != null ? toCents(opt("amount")) : null;
  const at = opt("date") ? Math.floor(Date.parse(`${opt("date")}T12:00:00Z`) / 1000) : null;
  const currency = opt("currency"), claimed = opt("claimed-cancel");
  const deadline = opt("deadline"), claim = opt("claim"), receipt = opt("receipt"), product = opt("product");
  if (receipt && !fs.existsSync(receipt)) return fail(`--receipt ${receipt}: no such file`);
  const outDir = opt("out") || process.env.MIODA_FILES_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "dispute-files-"));
  const L = [], gaps = [], helps = [], hurts = [];
  const say = (s = "") => L.push(s);

  if (argv.includes("--known")) return knownDisputes();
  if (argv.includes("--intake")) {
    if (!require("./billingVault").hasChargebee()) return fail("CHARGEBEE_API_KEY isn't set");
    return intake({ charge, email: emailArg, cents, at, currency, reason, product, deadline, receipt, claim });
  }
  if (!reason) return fail(`--reason is needed: one of ${Object.keys(PLAN).join(", ")} (or the words on the Stripe screen, e.g. "Subscription canceled")`);
  if (!charge && !(emailArg && cents && at)) return fail("give --charge ch_… (the payment id on the Stripe dispute), or --email, --amount and --date");
  if (!require("./billingVault").hasChargebee()) return fail("CHARGEBEE_API_KEY isn't set");

  // 1. The charge.
  let tx = null, why = "";
  if (charge && /^ch_/.test(charge)) {
    tx = (await cbAll("transactions", { "id_at_gateway[is]": charge }, "transaction", 5))[0] || null;
    why = tx ? `by its Stripe charge id ${charge}` : "";
  } else if (charge) gaps.push(`${charge} isn't a charge id (ch_…): Chargebee only keeps the charge id, so it was matched by email, amount and date instead`);
  if (!tx && emailArg && cents && at) {
    const customers = opt("customer") ? [{ id: opt("customer") }] : await cbAll("customers", { "email[is]": emailArg }, "customer", 20);
    const near = [];
    for (const c of customers) {
      const txs = await cbAll("transactions", { "customer_id[is]": c.id, "date[between]": `[${at - 5 * DAY},${at + 5 * DAY}]` }, "transaction", 100);
      near.push(...txs);
      const hit = matchCharge(txs, { cents, currency, at })[0];
      if (hit) { tx = hit; why = `by email, amount and date (${customers.length} Chargebee customer${customers.length === 1 ? "" : "s"} with this email)`; break; }
    }
    if (!tx) {
      say(`NOT IN CHARGEBEE: no ${money(cents, currency)} charge around ${opt("date")} for ${emailArg} (${customers.length} Chargebee customer${customers.length === 1 ? "" : "s"} with this email).`);
      if (near.length) say(`Charges near that date: ${near.map((t) => `${ymd(t.date)} ${money(t.amount, t.currency_code)} ${t.type}/${t.status} ${t.id_at_gateway || ""}`).join(" · ")}`);
    }
  }
  // Not a membership.io subscription charge: a workshop or other product sold straight through Stripe.
  if (!tx && emailArg) return workshopPack({ email: emailArg, cents, at, currency, reason, fraudish, product, charge, outDir, L, say, gaps, helps, hurts, deadline, claim, receipt });
  if (!tx) { say(`NO MATCHING CHARGE IN CHARGEBEE for ${charge}. Give --email (and --amount, --date): workshops and other products are sold straight through Stripe, and the person is found by email.`); return done(L, 3); }

  // 2. Everything about it, at once.
  const cid = tx.customer_id;
  const invId = (tx.linked_invoices && tx.linked_invoices[0] && tx.linked_invoices[0].invoice_id) || null;
  const [customer, subWrap, invoice, txs, credits, sources, invs] = await Promise.all([
    soft(cbGet(`customers/${encodeURIComponent(cid)}`).then((d) => d.customer)),
    tx.subscription_id ? soft(cbGet(`subscriptions/${encodeURIComponent(tx.subscription_id)}`)) : Promise.resolve(null),
    invId ? soft(cbGet(`invoices/${encodeURIComponent(invId)}`).then((d) => d.invoice)) : Promise.resolve(null),
    soft(cbAll("transactions", { "customer_id[is]": cid, "sort_by[desc]": "date" }, "transaction", 300)),
    soft(cbAll("credit_notes", { "customer_id[is]": cid }, "credit_note", 100)),
    soft(cbAll("payment_sources", { "customer_id[is]": cid }, "payment_source", 20)),
    soft(cbAll("invoices", { "customer_id[is]": cid, "sort_by[asc]": "date" }, "invoice", 300)),
  ]);
  const sub = ok(subWrap) && subWrap ? subWrap.subscription : null;
  const cust = ok(customer) ? customer : {};
  const email = emailArg || cust.email || "";
  // What THIS charge paid for comes from its invoice's lines: the subscription's plan today may be
  // a different one (a prorated Creator charge on what is now a Scale subscription, 2026-10-28 test).
  const lines = ok(invoice) && invoice ? invoice.line_items || [] : [];
  const planLine = lines.find((l) => /plan/.test(l.entity_type || "")) || lines[0] || null;
  const planItem = sub && (sub.subscription_items || []).find((i) => i.item_type === "plan");
  const priceId = (planLine && /item_price/.test(planLine.entity_type || "") && planLine.entity_id) || (planItem && planItem.item_price_id) || null;
  const itemPrice = priceId ? await soft(cbGet(`item_prices/${encodeURIComponent(priceId)}`).then((d) => d.item_price)) : null;
  const itemId = ok(itemPrice) && itemPrice ? itemPrice.item_id : null;
  const [item, ents] = itemId ? await Promise.all([
    soft(cbGet(`items/${encodeURIComponent(itemId)}`).then((d) => d.item)),
    soft(cbGet("entitlements", { "entity_id[is]": itemId, limit: 100 }).then((d) => (d.list || []).map((x) => x.entitlement))),
  ]) : [null, null];
  const allTx = ok(txs) ? txs : [];
  const allInv = ok(invs) ? invs : [];
  if (!ok(invs)) gaps.push(`Chargebee invoices: ${invs.error}`);
  const hist = billingHistory({ sub, invoices: allInv, txs: allTx, credits: ok(credits) ? credits : [], subscriptionId: tx.subscription_id });
  const freeBy = couponFreePeriod(allInv, tx.subscription_id);
  const record = subCancelFacts(sub, tx.date);
  const card = (ok(sources) ? sources : []).find((p) => p.id === tx.payment_source_id);
  const cardText = card && card.card ? `${card.card.brand || "card"} ending ${card.card.last4}` : tx.masked_card_number || "card on file";
  const name = tidy([cust.first_name, cust.last_name].filter(Boolean).join(" ") || (cust.billing_address && [cust.billing_address.first_name, cust.billing_address.last_name].filter(Boolean).join(" ")) || "");
  const ba = cust.billing_address || (card && card.card) || {};
  const addr = [ba.line1 || ba.billing_addr1, ba.line2 || ba.billing_addr2, ba.city || ba.billing_city, ba.state || ba.billing_state, ba.zip || ba.billing_zip, ba.country || ba.billing_country].filter(Boolean).join(", ");
  const planName = (ok(itemPrice) && itemPrice && (itemPrice.external_name || itemPrice.name)) || (planLine && planLine.description) || priceId || "?";
  const period = planLine && planLine.date_from ? [planLine.date_from, planLine.date_to] : sub ? [sub.current_term_start, sub.current_term_end] : [null, null];
  // Who wrote each email: the customer's own address (or an outside sender writing in) vs us.
  const theirs = new Set([emailArg, cust.email].filter(Boolean).map((x) => x.toLowerCase()));
  const fromCustomer = (m) => theirs.has(String(m.from || "").toLowerCase()) || (/INCOMING/i.test(m.direction) && !/@(membership\.io|searchie\.io)$/i.test(m.from || ""));

  say(`DISPUTE PACK · ${name || email} <${email}> · ${money(tx.amount, tx.currency_code)} charged ${ymd(tx.date)} · reason ${reason}`);
  say(`Charge found ${why}: Stripe ${tx.id_at_gateway || "?"} · Chargebee transaction ${tx.id} · ${cardText} · invoice ${invId || "none"}${invoice && ok(invoice) ? ` (${invoice.status})` : ""} · subscription ${tx.subscription_id || "none"} ${sub ? `(${sub.status}, ${planName})` : ""}`);
  say(`Chargebee: https://${CB_SITE}/d/customers/${cid}${invId ? ` · invoice https://${CB_SITE}/d/invoices/${invId}` : ""}`);
  if (deadline) say(deadlineLine(deadline));
  if (claim) say(`THE BANK'S CLAIM: "${claim}"`);

  // 4. Cancellation (the subscription record) and how the paid period began.
  hurts.push(...record.hurts);
  if (!record.hurts.length) helps.push(...record.helps);
  if (freeBy) hurts.push(`The free period was a coupon, not a trial: ${plural(freeBy.count, "$0 invoice")} under "${freeBy.coupons.join(", ")}" from ${ymd(freeBy.from)}${freeBy.firstPaid ? `, first charge ${freeBy.firstAmount} on ${ymd(freeBy.firstPaid)}` : ""}. Chargebee sends no trial-ending reminder for a coupon. If they say they weren't told it would start charging, the case rests on what the sign-up page and any welcome email said.`);

  let mails = [], hs = null;
  if (process.env.HUBSPOT_TOKEN && email) {
    hs = await soft(require("./hubspotClient").createHubspotClient().contactHistoryByEmail(email, { limit: 40, maxChars: 8000 }));
    if (ok(hs) && hs.found) mails = hs.emails;
    else gaps.push(ok(hs) ? `no HubSpot contact for ${email}, so no email history (check other emails they used)` : `HubSpot: ${hs.error}`);
  } else gaps.push("HubSpot not configured or no email: no email history");
  const asks = cancelMentions(mails);
  const asksBefore = mails.filter((m) => m.ts / 1000 <= tx.date && fromCustomer(m) && CANCEL_ASK.test(`${m.subject}\n${m.text}`));
  if (asksBefore.length) hurts.push(`The customer wrote about cancelling BEFORE the charge: ${asksBefore.map((m) => `${new Date(m.ts).toISOString().slice(0, 10)} "${m.subject}"`).join(" · ")}. If that was a cancellation request we didn't act on, the dispute is likely theirs.`);
  else if (mails.length) {
    const inBefore = mails.filter((m) => fromCustomer(m) && m.ts / 1000 <= tx.date).length;
    if (inBefore) helps.push(`None of the customer's ${plural(inBefore, "email")} to us before ${ymd(tx.date)} (all threads, HubSpot) asks to cancel.`);
    else gaps.push(`the customer never emailed us before the charge (HubSpot, all threads), so there's no email to show either way`);
  }
  if (claimed) {
    const after = mails.filter((m) => fromCustomer(m) && m.ts >= Date.parse(`${claimed}T00:00:00Z`));
    if (after.length) helps.push(`They emailed us ${plural(after.length, "time")} after the date they say they cancelled (${claimed}): ${after.map((m) => new Date(m.ts).toISOString().slice(0, 10)).join(", ")}.`);
  }

  // Refunds on this charge: made, refused because it was already disputed, and what our emails said.
  // These go to the top of FACTS THAT HURT: they decide whether there's anything to fight.
  const rf = refundFacts({ txs: allTx, chargeTxnId: tx.id, chargeAt: tx.date, ourEmails: mails.filter((m) => !fromCustomer(m)) });
  const cnotes = (ok(credits) ? credits : []).filter((c) => invId && c.reference_invoice_id === invId && c.amount_refunded);
  const top = [];
  if (rf.done.length || cnotes.length) {
    const what = [...rf.done.map((r) => `${money(r.amount, r.currency_code)} refunded ${ymd(r.date)}`), ...cnotes.map((c) => `credit note ${c.id}: ${money(c.amount_refunded, c.currency_code)} refunded ${ymd(c.date)}`)];
    top.push(`ALREADY REFUNDED: ${[...new Set(what)].join(" · ")}. A refunded charge that is still disputed: submit the refund as the evidence (reason "credit not processed" / refund issued), or accept, so the customer isn't paid twice.`);
  }
  if (rf.refused.length) top.push(`DISPUTE ALREADY OPEN by ${ymd(rf.refused[0].date)}: Chargebee tried to refund ${money(rf.refused[0].amount, rf.refused[0].currency_code)} (${plural(rf.refused.length, "attempt")}) and Stripe refused: "${String(rf.refused[0].error_text || "charge_disputed").replace(/\.$/, "")}". No refund went through. The money only reaches them through the dispute: they keep it if we accept or lose; if we fight and win, they get nothing.`);
  if (rf.promised.length && !rf.done.length && !cnotes.length) top.push(`OUR EMAIL SAID IT WAS REFUNDED (${rf.promised.map((m) => new Date(m.ts).toISOString().slice(0, 10)).join(", ")}), but no refund went through on this charge${rf.refused.length ? " (Stripe refused it: already disputed)" : ""}. Fighting this would contradict what we told them; tell them the real status first.`);
  else if (rf.offered.length && !rf.done.length && !cnotes.length) top.push(OFFER_LINE(rf));
  if (rf.failed.length) gaps.push(`a refund on this charge failed for another reason: ${rf.failed.map((t) => `${ymd(t.date)} ${t.error_code || ""} ${t.error_text || ""}`.trim()).join("; ")}`);
  hurts.unshift(...top);

  // 5. Prior payments on the same card, and a possible duplicate.
  const prior = allTx.filter((t) => t.id !== tx.id && t.type === "payment" && t.status === "success" && t.date < tx.date && (!tx.payment_source_id || t.payment_source_id === tx.payment_source_id)).sort((a, b) => b.date - a.date);
  // (Not "none disputed": Chargebee never records disputes, so it can't say that. Stripe can.)
  if (prior.length) helps.push(`${plural(prior.length, "earlier successful payment")} on the same card: ${prior.slice(0, 6).map((t) => `${ymd(t.date)} ${money(t.amount, t.currency_code)} (${t.id_at_gateway || t.id})`).join(" · ")}${prior.length > 6 ? " …" : ""}.`);
  if (fraudish) helps.push(...fraudFacts({ card, signupIp: (sub && sub.created_from_ip) || cust.created_from_ip, prior, chargeAt: tx.date }));
  const other = reason === "duplicate" ? allTx.filter((t) => t.id !== tx.id && t.type === "payment" && t.status === "success" && t.amount === tx.amount && Math.abs(t.date - tx.date) <= 45 * DAY).sort((a, b) => Math.abs(a.date - tx.date) - Math.abs(b.date - tx.date))[0] : null;
  const otherInv = other && other.linked_invoices && other.linked_invoices[0] ? other.linked_invoices[0].invoice_id : null;

  // 6. The client's team, hubs, and one owner-read: their Billing page and the team's activity.
  const ips = ipFacts({ customer: cust, subscription: sub || {}, paymentSources: ok(sources) ? sources : [], tx });
  let team = null, owner = null;
  try { team = await teamFor([email, cust.email], cid); } catch (e) { gaps.push(`Nova: ${e.message}`); }
  if (!team) gaps.push("couldn't find the membership.io team for this Chargebee customer in Nova, so no invoice download from their Billing page and no account activity");
  const start = period[0] || (tx.date - 30 * DAY), end = Math.min(period[1] || tx.date + 30 * DAY, Math.floor(Date.now() / 1000));
  if (team && !team.hubs.length) gaps.push(`team "${team.name}" has no hubs, and owner-read reads through a hub: no invoice download (open it in Chargebee) and no audience activity`);
  const SNAP = `analytics/snapshots?start_date=${ymd(start)}&end_date=${ymd(end)}`;
  if (team && team.hubs.length && !argv.includes("--no-owner-read")) {
    const gets = [];
    if (invId) gets.push(`chargebee/team/invoices/${invId}/pdf-link`);
    if (otherInv) gets.push(`chargebee/team/invoices/${otherInv}/pdf-link`);
    gets.push(SNAP);
    owner = await ownerReads(team.hubs[0].id, gets);
    if (owner.error) gaps.push(`owner-read (their Billing page): ${owner.error}. Get the invoice from Chargebee instead: https://${CB_SITE}/d/invoices/${invId}`);
  }
  const R = (owner && owner.reads) || {};
  const snap = R[SNAP];
  const snapOk = snap && !snap.error && typeof snap === "object" ? snap : null;

  const vm = team && /Total Video\(s\) Uploaded : <\/b>(\d+)/.exec(String(team.rec["Uploaded Video(s)"] || ""));
  const videos = vm ? Number(vm[1]) : null;
  // Little use on record weakens every reason but a duplicate charge (Catherine Hands: one video in a
  // year, and her claim was "I never used it").
  // Not for fraud reasons: a fraud claim turns on who paid, not on use (peter liz: 0 plays, still won).
  if (reason !== "duplicate" && !fraudish && videos != null && videos <= 2 && !(snapOk && Number(snapOk.plays) > 0)) {
    hurts.push(`Very little use on record: ${plural(videos, "video")} uploaded in all${snapOk ? ` and ${plural(Number(snapOk.plays) || 0, "play")} on their hubs in the billed period` : ""}. If they say they never used it, usage won't answer that; the case then rests on proof of what they agreed to at sign-up (the offer's price after any trial, and the terms).`);
  }

  // ---------- the files, one per evidence type ----------
  fs.mkdirSync(outDir, { recursive: true });
  const plan = PLAN[reason];
  const files = [];
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const fileFor = (n, slot, extra = "") => path.join(outDir, `${n}-${slug(SLOT[slot])}${extra ? `-${extra}` : ""}.pdf`);
  const header = `${esc(name || email)} &lt;${esc(email)}&gt; · disputed charge ${esc(money(tx.amount, tx.currency_code))} on ${esc(ymd(tx.date))} (Stripe ${esc(tx.id_at_gateway || "")}) · prepared ${new Date().toISOString().slice(0, 10)} by Membership.io`;
  let policyUpdated = null;

  for (const [i, slot] of plan.files.entries()) {
    const n = i + 1;
    try {
      if (slot === "receipt" || slot === "duplicate") {
        const id = slot === "receipt" ? invId : otherInv;
        if (!id) { gaps.push(slot === "receipt" ? "no invoice is linked to this charge in Chargebee" : "no other charge of the same amount within 45 days, so nothing for the duplicate slot (explain it in the text instead)"); continue; }
        // Their own Profile > Billing page first (what the customer sees); Chargebee when it isn't there.
        const link = R[`chargebee/team/invoices/${id}/pdf-link`];
        let url = link && !link.error && link.download_url, from = "downloaded from their Profile > Billing page";
        if (!url) {
          url = await chargebeePdfLink(id).catch(() => null);
          from = owner && !owner.error ? "from Chargebee: it isn't on their Billing page, which only lists the current subscription's invoices" : "from Chargebee (their Billing page couldn't be read)";
        }
        if (!url && slot === "receipt" && receipt) {
          const out = fileFor(n, slot, "provided");
          await receiptFromFile(receipt, out, header);
          files.push({ slot, path: out, caption: `${SLOT[slot]}: the receipt the agent provided (${path.basename(receipt)}); invoice ${id} wasn't downloadable` });
          continue;
        }
        if (!url) { gaps.push(`invoice ${id}: no PDF from their Billing page or Chargebee; download it from https://${CB_SITE}/d/invoices/${id}`); continue; }
        const out = fileFor(n, slot, `invoice-${id}`);
        fs.writeFileSync(out, await download(url));
        files.push({ slot, path: out, caption: `${SLOT[slot]}: invoice ${id}, ${from}` });
      } else if (slot === "cancellation_policy" || slot === "refund_policy") {
        const out = fileFor(n, slot);
        policyUpdated = (await policyPdf(out)).updated;
        files.push({ slot, path: out, caption: `${SLOT[slot]}: the published Refund Policy (it includes the cancellation terms), ${POLICY_URL}` });
      } else if (slot === "communication") {
        const out = fileFor(n, slot);
        const mailHtml = mails.length ? mails.map((m) => `<div class="mail${CANCEL_WORDS.test(`${m.subject}\n${m.text}`) ? " flag" : ""}"><div class="meta">${esc(new Date(m.ts).toISOString().replace("T", " ").slice(0, 16))} UTC · ${fromCustomer(m) ? `from the customer (${esc(m.from)})` : `from Membership.io (${esc(m.from)})`}</div><b>${esc(m.subject)}</b><pre>${esc(unquote(m.text))}</pre></div>`).join("") : "<p>No emails on file.</p>";
        await htmlToPdf(page({
          title: "Customer communication",
          intro: header,
          sections: [
            hist.length ? { h: "Subscription and billing history (billing system)", html: table(["Date", "What"], hist.map((h) => [ymd(h.at), h.what])) } : null,
            { h: `Emails between the customer and Membership.io (${mails.length}, all threads, oldest first)`, html: mailHtml },
          ],
        }), out);
        files.push({ slot, path: out, caption: `${SLOT[slot]}: ${plural(mails.length, "email")} across all threads + the subscription's history${asks.length ? ` (${asks.length} highlighted: they mention cancelling or refunds, read them)` : ""}` });
      } else if (slot === "service") {
        const out = fileFor(n, slot);
        const feats = ok(ents) && ents ? ents.filter((e) => e.value && e.value !== "false").map((e) => `${String(e.feature_name || e.feature_id).replace(/searchie/gi, "Membership.io")}${e.value && e.value !== "true" ? `: ${e.value}` : ""}`) : [];
        await htmlToPdf(page({
          title: "Service documentation: what the customer paid for",
          intro: header,
          sections: [
            { h: "The service", html: `<p>Membership.io is an online software service (SaaS) for hosting video and audio content and running membership hubs. The customer subscribed to the plan below for their own account; access to the service is online at app.membership.io for as long as the subscription is active.</p>` },
            { h: "The purchase", html: table(["", ""], [
              ["Plan", planName], ["Price", ok(itemPrice) && itemPrice ? `${money(itemPrice.price, itemPrice.currency_code)} per ${itemPrice.period > 1 ? `${itemPrice.period} ` : ""}${itemPrice.period_unit}` : "?"],
              ["This charge", `${money(tx.amount, tx.currency_code)} on ${ymd(tx.date)}, ${cardText}`],
              lines.length ? ["On the invoice", lines.map((l) => `${l.description} ${money(l.amount, invoice.currency_code)}`).join("; ")] : null,
              ["Billing period it paid for", `${ymd(period[0])} to ${ymd(period[1])}`],
              ["Invoice", invId || "?"], ["Subscription", `${tx.subscription_id || "?"}, started ${ymd(sub && (sub.started_at || sub.created_at))}, status today: ${sub ? sub.status : "?"}`],
              ["Account", `${team ? team.name : "?"}${team ? `, opened ${String(team.rec.created_at || "").slice(0, 10)}` : ""}`],
            ]) },
            item && ok(item) && item.description ? { h: "Plan description", html: `<p>${esc(item.description)}</p>` } : null,
            feats.length ? { h: "Included in the plan (as the plan is set up today)", html: `<ul>${feats.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` } : null,
          ],
        }), out);
        files.push({ slot, path: out, caption: `${SLOT[slot]}: the plan, price, billing period and what it includes` });
      } else if (slot === "activity") {
        const out = fileFor(n, slot, "account-activity");
        // Not the team's updated_at: our own impersonation moves it (Catherine Hands's read 2026-10-28
        // set it to that day), so it isn't evidence of anything the customer did.
        const rows = team ? [
          ["Account opened", String(team.rec.created_at || "?").slice(0, 10)],
          team.rec.quota_used != null ? ["Media processed on the account", `${(Number(team.rec.quota_used) / 3600).toFixed(1)} hours`] : null,
          videos != null ? ["Videos uploaded (all time)", String(videos)] : null,
          // Nova's hub titles are often "default", so the count and any custom domains say more.
          ["Hubs on the account", `${team.hubs.length}${team.hubs.some((h) => h.domain) ? ` (on ${team.hubs.filter((h) => h.domain).map((h) => h.domain).join(", ")})` : ""}`],
        ].filter(Boolean) : [];
        const use = snapOk ? [["Hub visits", snapOk.visits], ["Plays", snapOk.plays], ["Completions", snapOk.completions], ["Searches", snapOk.searches], Number(snapOk.total_audience) > 0 ? ["Audience members", snapOk.total_audience] : null].filter(Boolean) : [];
        const inbound = mails.filter((m) => fromCustomer(m) && m.ts / 1000 >= start);
        await htmlToPdf(page({
          title: "Account activity",
          intro: header,
          sections: [
            rows.length ? { h: "The account", html: table(["", ""], rows) } : null,
            use.length ? { h: `Activity on the customer's hubs, ${ymd(start)} to ${ymd(end)} (the period this charge paid for)`, html: table(["", ""], use.map(([k, v]) => [k, v == null ? "?" : String(v)])) } : null,
            inbound.length ? { h: "The customer contacting us during or after the billed period", html: table(["Date", "Subject"], inbound.map((m) => [new Date(m.ts).toISOString().slice(0, 10), m.subject])) } : null,
            ips.length ? { h: "Where the purchase was made from (billing system)", html: table(["IP address", "Recorded at", "Date"], ips.map((x) => [x.ip, x.where, ymd(x.at)])) } : null,
          ],
        }), out);
        files.push({ slot, path: out, caption: `${SLOT[slot]}: account activity, activity on their hubs in the billed period${ips.length ? ", purchase IPs" : ""}` });
      }
    } catch (e) { gaps.push(`${SLOT[slot]} file: ${e.message}`); }
  }
  if (browserP) await (await browserP).close().catch(() => {});

  for (const f of files) { const buf = fs.readFileSync(f.path); f.bytes = buf.length; f.pages = pdfPages(buf); }
  const lim = checkLimits(files);
  if (policyUpdated && sub && Date.parse(policyUpdated.replace(/(\d)(st|nd|rd|th)/, "$1")) / 1000 > (sub.started_at || sub.created_at)) gaps.push(`the published policy is dated ${policyUpdated}, after they subscribed (${ymd(sub.started_at || sub.created_at)}): the version in force at sign-up may differ, so say so or find that version`);

  // ---------- the brief ----------
  const textFields = {
    customer_name: name || "?", customer_email_address: email, billing_address: addr || "none on file",
    customer_purchase_ip: ips.length ? `${ips[0].ip} (${ips[0].where}, ${ymd(ips[0].at)})${ips.length > 1 ? `; also ${ips.slice(1).map((x) => `${x.ip} (${x.where})`).join("; ")}` : ""}` : "none in Chargebee",
    product_description: `Membership.io ${planName} subscription, an online software service (video hosting and membership hubs). This charge paid for ${ymd(period[0])} to ${ymd(period[1])}.`,
    service_date: `${ymd(period[0])} to ${ymd(period[1])}`,
    cancellation_policy_disclosure: `Published at ${POLICY_URL}${policyUpdated ? ` (updated ${policyUpdated})` : ""}, with the Terms of Service at ${TERMS_URL}. HOW AND WHEN THE CUSTOMER SAW IT BEFORE PAYING: a person must fill this in; the DA can't see the checkout as it was.`,
    cancellation_rebuttal: helps.filter((h) => /cancel|emailed us/i.test(h)).join(" ") || "See the facts below.",
    refund_policy_disclosure: `Published at ${POLICY_URL}${policyUpdated ? ` (updated ${policyUpdated})` : ""}: all sales are final, a subscription can be cancelled at any time and stays active to the end of the paid period, no refunds on cancellation or for lack of use. HOW AND WHEN THE CUSTOMER SAW IT BEFORE PAYING (and, for a trial or offer, the price after it): a person must fill this in with proof, e.g. a screenshot of the sign-up page they used; the DA can't see the checkout as it was.`,
    refund_refusal_explanation: `Under the published Refund Policy (${POLICY_URL}) subscriptions are non-refundable once a billing period starts; the service was available for the whole period paid for.`,
    access_activity_log: [team ? `Account opened ${String(team.rec.created_at || "").slice(0, 10)}${videos != null ? `; ${plural(videos, "video")} uploaded in all` : ""}.` : "", snapOk ? `In the billed period (${ymd(start)} to ${ymd(end)}) the account's hubs recorded ${plural(Number(snapOk.visits) || 0, "visit")} and ${plural(Number(snapOk.plays) || 0, "play")}${Number(snapOk.total_audience) > 0 ? ` with ${plural(Number(snapOk.total_audience), "audience member")}` : ""}.` : ""].filter(Boolean).join(" ") || "none found",
    prior_payments: prior.length ? prior.slice(0, 6).map((t) => `${ymd(t.date)} ${money(t.amount, t.currency_code)} ${t.id_at_gateway || ""}`).join("; ") : "none",
    duplicate_charge_explanation: other ? `Two separate charges: ${ymd(other.date)} ${money(other.amount, other.currency_code)} (${other.id_at_gateway || other.id}, invoice ${otherInv || "?"}) and ${ymd(tx.date)} ${money(tx.amount, tx.currency_code)} (invoice ${invId}). Check each invoice's billing period before calling them distinct.` : "No other charge of the same amount within 45 days.",
  };
  say("");
  say("STRIPE FORM, in the order Stripe asks (check each before pasting; nothing here is submitted):");
  // membership.io's own policy is "all sales are final", so non-refundable applies to subscriptions.
  const w = winReason({ reason, refunded: !!(rf.done.length || cnotes.length), cancelledAfter: record.helps.some((h) => /after this charge/.test(h)), noRefundTerms: true });
  for (const l of formHead(w, textFields.product_description)) say(l);
  for (const k of ["customer_name", "customer_email_address", "billing_address", "service_date", ...plan.text]) say(`  ${k}: ${textFields[k]}`);
  say("");
  say("FILES, one per evidence type (upload each to its own slot; never combine them into one file):");
  for (const f of files) say(`FILE: ${f.path} | ${f.caption}`);
  say(`  total ${(lim.bytes / 1e6).toFixed(2)} MB, ${lim.pages} pages${lim.warnings.length ? ` · ⚠️ ${lim.warnings.join(" · ⚠️ ")}` : " (inside Stripe's 4.5 MB and Mastercard's 19 pages)"}`);
  say("");
  say("FACTS THAT HELP:"); for (const h of helps) say(`  + ${h}`); if (!helps.length) say("  (none found)");
  say("FACTS THAT HURT (read before deciding to fight):"); for (const h of hurts) say(`  - ${h}`); if (!hurts.length) say("  (none found)");
  if (asks.length) say(`  · ${asks.length} email(s) mention cancelling, refunds or disputes; they're highlighted in the communication file.`);
  say("GAPS / FOR A PERSON:"); for (const g of [...gaps, "Add a note on the dispute in Stripe so the team knows it's being worked on (SOP step 0).", "Submitting is final: check every file and field first (SOP step 4)."]) say(`  · ${g}`);

  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), email, charge: tx.id_at_gateway, transaction: tx.id, invoice: invId, amount: tx.amount, currency: tx.currency_code, reason, files: files.map((f) => ({ slot: SLOT[f.slot], name: path.basename(f.path), bytes: f.bytes, pages: f.pages })), text: Object.fromEntries(["customer_name", "customer_email_address", "billing_address", "product_description", "service_date", ...plan.text].map((k) => [k, textFields[k]])), helps, hurts, gaps }) + "\n", { mode: 0o600 });
  } catch {}
  return done(L, 0);
}
function done(L, code) { console.log(L.join("\n")); return code; }
function fail(msg) { console.log(`dispute: ${msg}`); return 2; }

module.exports = { winReason, daysLeft, deadlineLine, normalizeReason, matchCharge, cancelMentions, CANCEL_ASK, THEIR_CLAIM, refundFacts, unquote, billingHistory, couponFreePeriod, subCancelFacts, fraudFacts, ipFacts, pdfPages, checkLimits, PLAN, SLOT };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.log(`dispute: ${e.stack || e.message}`); process.exit(1); });
}
