"use strict";
// successDraft: the words and the Slack views of a Success escalation (PRD "Digital Assistant |
// Success Escalation Workflow" v1.0, sections 6-8).
// - narrate(): the model writes ONLY the narrative fields (issue, customer request, reason, review
//   requested) from the correspondence; every figure comes from successFacts.
// - templateParts(): the narrative and notes; summaryBlocks(): the facts as a card (fields + payments table).
// - previewView / postMessage (a status-colored card) / decision modals / noteHtml: what people see.
const { STATUS } = require("./successStore");
const { amt, fmtDate, fmtMs, stripePaymentLink, chargebeeInvoiceLink, ticketLink, STRIPE_ACCOUNTS, MIO_LABEL } = require("./successFacts");

const clip = (s, n) => { const t = String(s || "").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const noDash = (s) => String(s || "").replace(/\s*[—–]\s*/g, ", ");
const bullets = (lines) => lines.filter(Boolean).map((l) => `• ${l}`).join("\n");
const section = (text) => ({ type: "section", text: { type: "mrkdwn", text: clip(text, 2990) } });
const context = (text) => ({ type: "context", elements: [{ type: "mrkdwn", text: clip(text, 2990) }] });
const etTime = (ms) => new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

// ---- the billing summary (shared by the post, the preview and the model's facts) ----
// Brandon, 2026-11-25: "Text overload. To a casual user this would look like a bunch of letters and numbers.
// hard to see the actual values." So: values first, short lines, no ids in the text; each payment links to the
// page it's read or refunded on, and appears once.
function cbMissing(cb) {
  if (!cb) return "_Unknown (no customer email to check)_";
  if (!cb.ok) return `_Unknown (Chargebee unavailable${cb.error ? `: ${cb.error}` : ""})_`;
  if (cb.notFound) return "None (not in Chargebee)";
  return null;
}
// Every payment we know of, newest first: membership.io plan invoices (Chargebee), Creator Lab and other
// Membership.io Stripe sales, TME and North Results.
// The product's name, with its line when the name doesn't already say it: "Creator Lab - The AI Hook Lab",
// "V3 - Grow v1", "TME - TME+ annual".
const LINE = { creator_lab: "Creator Lab", v3: "V3" };
function productName(what, line) {
  if (!what) return line ? `${line} purchase` : "purchase";
  return line && !what.toLowerCase().includes(line.toLowerCase()) ? `${line} - ${what}` : what;
}
function paymentRows(f) {
  const rows = [];
  const cb = f.chargebee;
  if (cb && cb.ok && !cb.notFound) for (const i of cb.invoices || []) rows.push({ date: i.date, amount: i.amount, currency: i.currency, what: i.what || "membership.io plan", refunded: i.refunded || 0, link: i.link || null });
  if (f.mio && f.mio.ok) for (const p of f.mio.payments) rows.push({ date: p.date, amount: p.amount, currency: p.currency, what: productName(p.what, LINE[p.category]), refunded: p.refunded || 0, disputed: p.disputed, link: p.link });
  if (f.stripe && f.stripe.ok) for (const a of f.stripe.accounts) for (const p of a.payments || []) rows.push({ date: p.date, amount: p.amount, currency: p.currency, what: productName(p.what, a.label), refunded: p.refunded || 0, link: p.link });
  return rows.sort((a, b) => (b.date || 0) - (a.date || 0));
}
const refundNote = (r) => (!r.refunded ? "" : r.refunded >= r.amount ? "refunded" : `${amt(r.refunded, r.currency)} refunded`);
// The same product, amount and day charged more than once: a likely duplicate. Computed here, because the model
// once read two identical $297 lines as one charge (2026-11-26).
function duplicates(rows) {
  const g = new Map();
  for (const r of rows) {
    const k = `${r.what}|${r.amount}|${r.currency}|${fmtDate(r.date)}`;
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(r);
  }
  return [...g.values()].filter((x) => x.length > 1).map((x) => {
    const r = x[0], back = x.filter((y) => y.refunded && y.refunded >= y.amount).length;
    return `${x.length} × ${amt(r.amount, r.currency)} ${r.what} on ${fmtDate(r.date)}${back ? ` (${back} refunded)` : ""}`;
  });
}
const TME_STATUS = { "Verified active": "Active", Historical: "Former member", "Not found": "No", Unverified: "Unknown (lookup incomplete)" };

function billingParts(f) {
  const cb = f.chargebee, st = f.stripe, mio = f.mio, miss = cbMissing(cb);
  let plan = miss;
  if (!miss) {
    const p = cb.plan;
    const per = p && (p.every > 1 ? `every ${p.every} ${p.unit}s` : p.unit);
    plan = !p ? "None" : `${p.name}${p.regularPrice != null ? `, ${amt(p.regularPrice, p.currency)}${per ? `/${per}` : ""}` : ""}${cb.renewalShort ? `, ${cb.renewalShort}` : ""}`;
  }
  // Total paid after refunds, with its parts; a source that couldn't be fully read is named, never filled in.
  const parts = [], gaps = [];
  if (!cb || !cb.ok) gaps.push("membership.io");
  else if (!cb.notFound) for (const [c, n] of Object.entries(cb.net)) if (n) parts.push({ label: "membership.io", n, c });
  if (mio) {
    if (!mio.ok || mio.partial || mio.errors.length) gaps.push("Creator Lab");
    if (mio.ok) for (const [k, n] of Object.entries(mio.byCategory)) if (n) parts.push({ label: MIO_LABEL[k] || k, n, c: "USD" });
  }
  if (!st || !st.ok || st.partial.length || st.errors.length) gaps.push("TME");
  if (st && st.ok) for (const a of st.accounts) if (a.net) parts.push({ label: a.label, n: a.net, c: "USD" });
  const isUsd = (p) => String(p.c).toUpperCase() === "USD";
  const usd = Math.round(parts.filter(isUsd).reduce((s, p) => s + p.n, 0) * 100) / 100;
  const nonUsd = parts.filter((p) => !isUsd(p)).map((p) => amt(p.n, p.c));
  const totalValue = `${amt(usd)}${nonUsd.length ? ` + ${nonUsd.join(" + ")}` : ""}`;
  const totalParts = parts.length === 1 ? parts[0].label : parts.map((p) => `${p.label} ${amt(p.n, p.c)}`).join(" · ");
  const totalGaps = gaps.length ? `_incomplete: couldn't fully check ${[...new Set(gaps)].join(", ")}_` : "";
  const total = `*${totalValue}*${totalParts ? ` (${totalParts.replace(/ · /g, ", ")})` : ""}${totalGaps ? ` · ${totalGaps}` : ""}`;
  const creatorLab = !mio ? null : !mio.ok ? "_Unknown (Stripe lookup unavailable)_" : !mio.creatorLab ? "No" : mio.creatorLab.link ? `<${mio.creatorLab.link}|${mio.creatorLab.short}>` : mio.creatorLab.short;
  const tme = !st ? "_Unknown_" : !st.ok ? "_Unknown (lookup unavailable)_" : TME_STATUS[st.tme.status] || st.tme.status;
  const couponText = (c) => `${c.short || c.line}${c.status === "Active" ? `; active${c.until ? ` until ${fmtDate(c.until)}` : ""}` : c.status === "Expired" ? `; expired${c.until ? ` ${fmtDate(c.until)}` : ""}` : ""}`;
  const coupons = miss ? [] : cb.coupons.map(couponText);
  const couponRows = miss ? [] : cb.coupons;
  const failed = mio && mio.ok ? mio.failed.map((x) => `${fmtDate(x.date)} · ${amt(x.amount, x.currency)} · ${x.link ? `<${x.link}|${x.what}>` : x.what} · ${x.reason}`) : [];
  let disputes = mio && mio.ok ? mio.disputes.map((x) => `${amt(x.amount, x.currency)} · <${x.link}|${x.reason}> · ${x.status}${x.dueBy ? ` · evidence due ${fmtDate(x.dueBy)}` : ""}`) : [];
  if (!disputes.length && mio && mio.ok && mio.disputedCharges) disputes = [`${mio.disputedCharges} disputed payment${mio.disputedCharges === 1 ? "" : "s"}, see the payment in Stripe`];
  const rows = paymentRows(f);
  return { plan, total, totalValue, totalParts, totalGaps, creatorLab, tme, coupons, couponRows, failed, disputes, rows, dups: duplicates(rows), products: st && st.ok ? st.products : [], addons: cb && cb.addons ? cb.addons : [], dues: cb && cb.dues ? cb.dues : null };
}
// Plain text for the model: no Slack links, bold or italics. An underscore inside a word stays; only italic
// markers at a word's edge go.
const noLinks = (l) => l.replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2").replace(/\*/g, "").replace(/(?<!\w)_|_(?!\w)/g, "");
const plainLines = (f) => {
  const b = billingParts(f);
  return [
    `Total paid (after refunds): ${b.total}`,
    `Membership.io plan: ${b.plan}`,
    ...(b.creatorLab != null ? [`Creator Lab: ${b.creatorLab}`] : []),
    `TME+: ${b.tme}`,
    ...(() => { const r = subscriptionRows(f); return r.length ? ["Subscriptions:", ...r.map((x) => `  ${x.name.replace(/^➕ /, "")}: ${[x.price, x.status.replace(/^(🟢|⚠️) /, ""), x.when].filter(Boolean).join(", ")}`)] : []; })(),
    ...(b.coupons.length ? [`Coupons: ${b.coupons.join("; ")}`] : []),
    ...(b.dups.length ? [`Possible duplicate charges (same product, amount and day, each a separate charge): ${b.dups.join("; ")}`] : []),
    "Payments (newest first, one charge per line):",
    ...(b.rows.length ? b.rows.slice(0, 10).map((r) => `  ${fmtDate(r.date)}: ${amt(r.amount, r.currency)} ${r.what}${r.refunded ? `, ${refundNote(r)}` : ""}${r.disputed ? ", disputed" : ""}`) : ["  none found"]),
    ...(b.failed.length ? [`Failed payments: ${b.failed.join("; ")}`] : []),
    ...(b.disputes.length ? [`Disputes: ${b.disputes.join("; ")}`] : []),
    ...usagePlain(f),
    ...featurePlain(f),
  ].map(noLinks);
};

// ---- the narrative (model) ----
function narrativePrompt({ facts, dossier = "", note = "" }) {
  const conv = facts.correspondence.slice(-10).map((m) => `[${m.who === "customer" ? "CUSTOMER" : "OUR TEAM"}, ${m.at ? new Date(m.at).toISOString().slice(0, 10) : "date unknown"}, ${m.from}]\n${m.text.slice(0, 1800)}`).join("\n\n");
  return [
    "You write the narrative parts of a Success team escalation for membership.io support. Reply with ONLY one JSON object, no other text:",
    '{"issue": "", "request": "", "reason_parts": [{"fact": ""}, {"quote": ""}, {"fact": ""}], "review_requested": "", "refund_charges": [{"amount": 0, "date": ""}], "request_type": "refund|cancellation|downgrade|upgrade|billing_adjustment|app_entitlement|other", "downgrade_to": "", "customer_asked_for_refund": false}',
    "",
    "- issue: a short noun phrase (max 8 words) that completes \"Escalating <name>'s ___ for review\", e.g. \"refund request after the annual renewal\".",
    "- request: one or two short sentences: what the CUSTOMER actually asked for, and any relevant reply from our team. Only from the correspondence. Say who said what (\"The customer says...\", \"Our team replied...\").",
    "- reason_parts: why this needs Success judgment, as 2 to 5 short items that alternate facts and the customer's own words: {\"fact\": \"one short sentence\"} and {\"quote\": \"words copied EXACTLY, character for character, from a CUSTOMER message, at most 25 words\"}. Use 1 or 2 quotes when the customer wrote something relevant, each placed next to the fact it supports. Never paraphrase inside a quote, never quote OUR TEAM or INTERNAL ANALYSIS, never put a quote's words in a fact. At most one fact may start \"Open question:\".",
    "- review_requested: one sentence: the decision Success needs to make. For a refund, name the charge by amount, date and what it was for, as BILLING FACTS gives it.",
    "- request_type downgrade: the customer asks to move to a lower membership.io plan, or asks what moving to one would mean for them. downgrade_to: the plan they ask to move to, as they name it (e.g. \"Start\"), else \"\". A downgrade is a refund request only if they also ask for money back.",
    "- refund_charges: the charge or charges a refund would cover, each {\"amount\": the number as BILLING FACTS lists it, \"date\": the date exactly as BILLING FACTS writes it, e.g. \"Nov 4, 2026\"}; several for \"the last 3 months\"; [] when no refund is in question or it isn't clear which charge.",
    "Rules: never attribute a refund request the customer didn't make; customer_asked_for_refund is true only if they asked for money back. Use only numbers, dates, coupon and plan names, and billing periods (monthly or yearly) that appear in BILLING FACTS or the correspondence; never invent or calculate one, and never call a monthly plan annual. Never write ids or reference numbers (payment, invoice, subscription, customer). If Usage has an Account role line saying the person writing in is a team member, say so, and never call them the account owner or say they paid unless it says they pay for it. For how much they used the product, use only the Usage and Features lines; never say they didn't use it unless Usage shows 0 hours, 0 videos and no members. Don't say a discount applies to future renewals unless BILLING FACTS says so. A one-time or expired coupon followed by a full-price charge is not a pricing error by itself. INTERNAL ANALYSIS is our team's conclusions, not the customer's words. Plain, short sentences a busy person can scan, no markdown, no em dashes. Each field under 300 characters.",
    "",
    `TICKET: ${facts.ticket.subject || "(no subject)"} (stage: ${facts.ticket.stage || "unknown"})`,
    `CUSTOMER: ${facts.name || "name unknown"} <${facts.email || "email unknown"}>`,
    ...(facts.payer && facts.payer.email ? [`PAYING ACCOUNT: ${facts.payer.email}. BILLING FACTS and Usage are this account's (${facts.payer.how || "found from the ticket"}); the address writing in has no live plan of its own and may be an assistant, VA or colleague writing for it. Never say the customer has no plan or is a former customer because of that.`] : []),
    "",
    "CORRESPONDENCE (oldest first):",
    conv || "(none retrieved)",
    "",
    "BILLING FACTS:",
    ...plainLines(facts),
    ...(facts.warnings.length ? ["", "DATA WARNINGS:", ...facts.warnings] : []),
    ...(dossier ? ["", "INTERNAL ANALYSIS (our Digital Assistant's notes, not customer statements):", clip(dossier, 4000)] : []),
    ...(note ? ["", `AGENT NOTE: ${note}`] : []),
  ].join("\n");
}

// The model's refund_charges, kept only as amount + date pairs (never ids): matched against the real charges later.
const chargePicks = (v) => (Array.isArray(v) ? v : []).map((x) => ({ amount: Number(x && x.amount), date: String((x && x.date) || "").trim().slice(0, 30) })).filter((x) => x.amount > 0 && x.date).slice(0, 12);
function parseNarrative(out) {
  const s = String(out || "");
  const a = s.indexOf("{"), z = s.lastIndexOf("}");
  if (a < 0 || z <= a) return null;
  let j;
  try { j = JSON.parse(s.slice(a, z + 1)); } catch { return null; }
  const str = (k, n) => clip(noDash(typeof j[k] === "string" ? j[k] : ""), n);
  const r = { issue: str("issue", 80), request: str("request", 2800), reason: str("reason", 2800), reason_parts: Array.isArray(j.reason_parts) ? j.reason_parts : null, review_requested: str("review_requested", 2800), refund_charges: chargePicks(j.refund_charges), request_type: String(j.request_type || "other"), downgrade_to: str("downgrade_to", 40), customer_asked_for_refund: j.customer_asked_for_refund === true };
  return r.issue && r.request ? r : null;
}

// The Reason: facts with the customer's own words between them, as Slack quote lines (Brandon, 2026-11-26:
// "Use quotes from the client's email in the Reason in quoteblocks in between fact messages"). A quote is kept
// ONLY if those words are in one of the customer's messages (case, spacing and curly quotes aside); anything
// else is dropped, so an invented or paraphrased quote never reaches the post.
const normQ = (s) => String(s || "").toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
// A reply's own words: the quoted earlier thread ("On ... wrote:", "-----Original Message-----", "From: ..." and
// "> " lines) is cut, so our words quoted back in a customer's reply never pass as theirs.
function ownWords(text) {
  const t = String(text || "");
  const cut = t.search(/^(On [\s\S]{4,200}?wrote:|-{2,} ?Original Message ?-{2,}|From: .+\n(Sent|Date): )/m);
  return (cut >= 0 ? t.slice(0, cut) : t).split("\n").filter((l) => !/^\s*>/.test(l)).join("\n");
}
function composeReason(parts, facts, log = () => {}) {
  const said = normQ((facts.correspondence || []).filter((m) => m.who === "customer").map((m) => ownWords(m.text)).join("\n"));
  const lines = [];
  let dropped = 0;
  for (const p of (parts || []).slice(0, 6)) {
    if (p && typeof p.fact === "string" && p.fact.trim()) lines.push(clip(noDash(p.fact.trim()), 400));
    else if (p && typeof p.quote === "string") {
      const q = p.quote.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
      if (q.length >= 4 && q.length <= 300 && said.includes(normQ(q))) lines.push(`> "${q.replace(/\s+/g, " ")}"`);
      else dropped++;
    }
  }
  if (dropped) log(`success draft: dropped ${dropped} quote(s) not found in the customer's messages`);
  return clip(lines.join("\n\n"), 2800);
}

function defaultRun(prompt) {
  const path = require("path"), fs = require("fs");
  const { runMioVaRaw } = require("./mioVaRunner");
  const { V3_ENV_ALLOW } = require("./v3Prompt");
  const cwd = path.join(__dirname, "..", "data", "success-draft-cwd");
  fs.mkdirSync(cwd, { recursive: true });
  return runMioVaRaw(prompt, {
    cwd, model: process.env.SUCCESS_DRAFT_MODEL || "sonnet", thinkTokens: 0,
    extraArgs: ["--tools", '""', "--strict-mcp-config"], envAllow: V3_ENV_ALLOW,
    noFallback: true, llmFallback: false, timeoutMs: Number(process.env.SUCCESS_DRAFT_TIMEOUT_MS || 120000), fallbackText: "success escalation draft",
  });
}

// The title is ours, not the customer's words: it must not contradict the plan's billing period (the
// model called a monthly plan's renewal "annual" on 2026-11-23, prompt rule notwithstanding).
function fixPeriod(issue, facts) {
  const per = facts && facts.chargebee && facts.chargebee.plan && facts.chargebee.plan.period;
  if (per === "Monthly") return issue.replace(/\b(annual|yearly)\s+/gi, "");
  if (per === "Yearly") return issue.replace(/\bmonthly\s+/gi, "");
  return issue;
}

// The model's fields, or a plain fallback the agent must complete (marked).
async function narrate({ facts, dossier = "", note = "" }, { run = defaultRun, log = () => {} } = {}) {
  try {
    const r = parseNarrative(await run(narrativePrompt({ facts, dossier, note })));
    if (r) {
      const { reason_parts: parts, ...rest } = r;
      return { ...rest, reason: parts ? composeReason(parts, facts, log) || r.reason : r.reason, issue: fixPeriod(r.issue, facts) };
    }
    log("success draft: the model's reply wasn't usable JSON");
  } catch (e) { log(`success draft: model failed: ${e.message}`); }
  const lastCustomer = [...facts.correspondence].reverse().find((m) => m.who === "customer");
  return {
    issue: clip(facts.ticket.subject || "support request", 80),
    request: lastCustomer ? clip(`The customer wrote: "${lastCustomer.text.replace(/\s+/g, " ")}"`, 1200) : "",
    reason: "", review_requested: "", request_type: "other", customer_asked_for_refund: false, aiFailed: true,
  };
}

// ---- the template (PRD 7): the narrative and notes; the facts are a card (below) ----
function templateParts(esc) {
  const f = esc.facts, d = esc.draft || {};
  const notes = [...f.warnings.map((w) => `⚠️ ${w}`), ...f.verification];
  return { name: f.name || "Unknown name", issue: d.issue || "request", request: d.request, reason: d.reason, review: d.review_requested, checked: "Checked HubSpot, Chargebee and Stripe", notes };
}

// ---- the card (Brandon, 2026-11-25: "make it look more like a formatted card"): a status-colored bar, a title,
// the facts as two-column label / value fields, then the payments as a two-column table. ----
const SHOWN_PAYMENTS = 6;
const STATUS_COLOR = { pending_review: "#EAB308", refund_approved: "#16A34A", refund_denied: "#DC2626", more_info: "#F97316", alternative: "#2563EB", downgrade_approved: "#16A34A", downgrade_denied: "#DC2626" };
// Brandon, 2026-12-21: "if karleigh reacts with a check mark because of other reasons just mark the request with a Blue
// quote block". Only while it's still open: a decided escalation keeps its decision's color (she ticks those too).
const CHECKED_COLOR = "#2563EB";
const OPEN = ["pending_review", "more_info"];
const barColor = (esc) => (esc.checked_by && OPEN.includes(esc.status) ? CHECKED_COLOR : STATUS_COLOR[esc.status] || "#9CA3AF");
const field = (label, value) => ({ type: "mrkdwn", text: clip(`*${label}*\n${value}`, 1990) });
const cap = (s) => String(s || "").replace(/^\w/, (c) => c.toUpperCase());
const amountCell = (r) => {
  const a = amt(r.amount, r.currency);
  if (r.refunded && r.refunded >= r.amount) return `~${a}~ refunded`;
  return `*${a}*${r.refunded ? ` · ${amt(r.refunded, r.currency)} refunded` : ""}${r.disputed ? " · ⚠️ disputed" : ""}`;
};
// Two columns: what and when | amount. Slack allows 10 fields per section, so a header row plus 4 rows, then 5.
function paymentSections(rows, total) {
  const shown = rows.slice(0, SHOWN_PAYMENTS);
  if (!shown.length) return [context("No payments found in Chargebee or Stripe.")];
  const cells = [{ type: "mrkdwn", text: "*Payments*" }, { type: "mrkdwn", text: "*Amount*" },
    ...shown.flatMap((r) => [{ type: "mrkdwn", text: clip(`${r.link ? `<${r.link}|${r.what}>` : r.what} · ${fmtDate(r.date)}`, 1990) }, { type: "mrkdwn", text: amountCell(r) }]),
    { type: "mrkdwn", text: "*Total*" }, { type: "mrkdwn", text: `*${total.value}* ${totalNote(total)}` }];
  const out = [];
  for (let i = 0; i < cells.length; i += 10) out.push({ type: "section", fields: cells.slice(i, i + 10) });
  if (rows.length > shown.length) out.push(context(olderNote(rows.length - shown.length)));
  return out;
}
// The purchase history as a Slack table (Brandon, 2026-11-26: "a Table (non-monospace, use Slack tables) listing
// purchase/subscription history ... Product, Spend, Purchased ... Use strikeout for refunds across the row").
// Slack sizes the columns itself (no width setting) and keeps them side by side at any width, unlike section
// fields, which stack in a narrow thread view. Tables work in messages only, not modals (the preview keeps
// paymentSections).
let SHOWN_ROWS = 12;
function cell(text, { link = null, bold = false, strike = false } = {}) {
  // Slack refuses an empty cell ("must be more than 0 characters"): a blank one is a single space.
  const t = String(text == null ? "" : text).trim() ? String(text) : " ";
  const el = link ? { type: "link", text: t, url: link } : { type: "text", text: t };
  if (bold || strike) el.style = { ...(bold ? { bold: true } : {}), ...(strike ? { strike: true } : {}) };
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements: [el] }] };
}
// The last row is the total spend after refunds (Brandon, 2026-11-26: 'Add a "Total" row at the end of the payments
// table'): the same figure as Total spend, so it also counts purchases beyond the rows shown.
const totalNote = (total) => `after refunds${total.gaps ? ", incomplete" : ""}`;
const olderNote = (n) => `and ${n} older purchase${n === 1 ? "" : "s"}, included in the total`;
function historyTable(rows, total) {
  const shown = rows.slice(0, SHOWN_ROWS);
  if (!shown.length) return [context("No purchases found in Chargebee or Stripe.")];
  const body = shown.map((r) => {
    const gone = Boolean(r.refunded) && r.refunded >= r.amount;
    const spend = `${amt(r.amount, r.currency)}${!gone && r.refunded ? ` (${amt(r.refunded, r.currency)} refunded)` : ""}${r.disputed ? " ⚠️ disputed" : ""}`;
    return [cell(r.what, { link: r.link, strike: gone }), cell(spend, { strike: gone }), cell(fmtDate(r.date) || "", { strike: gone })];
  });
  const totalRow = [cell("Total", { bold: true }), cell(total.value, { bold: true }), cell(totalNote(total))];
  const out = [{ type: "table", column_settings: [{ is_wrapped: true }, { align: "right" }, { align: "left" }], rows: [["Product", "Spend", "Purchased"].map((h) => cell(h, { bold: true })), ...body, totalRow] }];
  if (rows.length > shown.length) out.push(context(olderNote(rows.length - shown.length)));
  return out;
}

// ---- 📊 Usage (successUsage.js; Brandon, 2026-11-26: "we did not add any usage history for the client"): what the
// Success team cites when deciding a refund: members, content uploaded, hubs, tenure, app activity, earlier tickets. ----
const fmtDay = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }) : null);
const monthName = (k) => new Date(`${k}-15T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short" });
// Who is writing in (Brandon, 2026-11-26: "if the escalated account is a team member or associated with a different
// account"; successFacts.accountCheck): on the Customer field, and as the first Usage rows.
// The paying account when the sender's own has no live plan: an assistant, a VA, another address at the company
// (successAccount.js; Babyem, 2026-12-08).
function payerLine(f) {
  const p = f.payer;
  return p && p.email ? `💳 Billing shown is ${p.email}${p.name ? `, ${p.name}` : ""}: ${p.how || "found from the ticket"}; the sender's own account has no live plan` : null;
}
function roleLine(f) {
  const a = f.account;
  return a && a.role && a.role !== "owner" ? `👥 Team ${a.role} on ${a.team || "a team"}, owner ${a.owner || "unknown"}` : null;
}
const BILLING_NOTE = { owner: "billing shown is the owner's", "their own": "billing shown is their own Chargebee account, not the team's", theirs: "they pay for it", "another account": "this team is billed to another Chargebee customer than the one on their email" };
function accountRows(f) {
  const a = f.account;
  if (!a) return [];
  const out = [];
  const note = a.billing ? BILLING_NOTE[a.billing] : null;
  if (a.role && a.role !== "owner") out.push({ label: "Account role", value: `Team ${a.role} on ${a.team || "a team"}, not the owner · owner ${a.owner || "unknown"}${note ? ` · ${note}` : ""}` });
  else if (note) out.push({ label: "Account role", value: `Owner · ${note}` });
  if ((a.others || []).length) out.push({ label: "Also on", value: a.others.map((o) => (o.role === "owner" ? `${o.name} (owner)` : `${o.name} (${o.role}, owner ${o.owner || "unknown"})`)).join("; ") });
  return out;
}
function usageRows(f) {
  const u = f.usage;
  if (!u) return null;
  if (!u.ok) return { rows: [{ label: "Usage", value: "Unknown (the lookup failed)" }], hubs: [] };
  const rows = [...accountRows(f)], hubs = [];
  const many = u.teams.length > 1;
  if (!u.teams.length) {
    const member = (u.memberOf || []).length ? ` · member of ${u.memberOf.length} hub${u.memberOf.length === 1 ? "" : "s"}: ${u.memberOf.slice(0, 3).join(", ")}` : "";
    rows.push({ label: "Account", value: u.errors.some((e) => /account \(Nova\)/.test(e)) ? "Unknown (Nova unavailable)" : `No creator account for this email${member}` });
  }
  for (const t of u.teams) {
    const tag = many ? ` (${t.name || `team ${t.id}`})` : "";
    const src = t.videoSources.map((x) => `${x.count} from ${x.source}`).join(", ");
    const hrs = t.hoursUsed != null ? `${t.hoursUsed}${t.hoursPlan ? ` of ${t.hoursPlan}` : ""} hrs used` : "hours unknown";
    const live = t.hubs.filter((h) => !h.trashed).length, trashed = t.hubs.length - live;
    rows.push({ label: `Members${tag}`, value: t.members != null ? t.members.toLocaleString("en-US") : "Unknown" });
    rows.push({ label: `Content${tag}`, value: `${hrs}${t.videos != null ? ` · ${t.videos} video${t.videos === 1 ? "" : "s"}${src ? ` (${src})` : ""}` : ""}` });
    rows.push({ label: `Hubs${tag}`, value: t.hubs.length ? `${live} live${trashed ? `, ${trashed} trashed` : ""}${t.moreHubs ? ` (+${t.moreHubs} more not shown)` : ""}` : "None" });
    if (t.since) rows.push({ label: `Customer since${tag}`, value: fmtDate(Math.floor(t.since / 1000)) });
    hubs.push(...t.hubs);
  }
  if (u.app) rows.push({ label: "App activity (days active)", value: `${u.app.months.map((m) => `${monthName(m.month)} ${m.days}`).join(" · ")}${u.app.lastBeforeTicket ? ` · last active before this ticket: ${fmtDay(u.app.lastBeforeTicket)}` : u.app.yearDays ? " · not active before this ticket" : " · none in the last 6 months"}` });
  if (u.tickets) {
    const l = u.tickets.latest[0];
    rows.push({ label: "Earlier tickets", value: u.tickets.count ? `${u.tickets.count}${l ? ` · latest ${fmtDate(Math.floor(l.at / 1000)) || "?"}: ${l.subject}` : ""}` : "None", link: l ? ticketLink(l.id) : null });
  }
  return { rows, hubs };
}
function usageTables(f) {
  const u = usageRows(f);
  if (!u) return [];
  const out = [section("*📊 Usage*"), { type: "table", column_settings: [{ is_wrapped: true }, { is_wrapped: true }], rows: u.rows.map((r) => [cell(r.label, { bold: true }), cell(r.value, { link: r.link || null })]) }];
  if (u.hubs.length) {
    const rows = u.hubs.map((h) => [cell(h.title, { strike: h.trashed }), cell(h.contentHours != null ? `${h.contentHours} hrs` : "", { strike: h.trashed }), cell(h.domain ? "Yes" : "No", { strike: h.trashed }), cell(h.payments ? "Yes" : "No", { strike: h.trashed }), cell(h.edited ? fmtDate(Math.floor(h.edited / 1000)) : "", { strike: h.trashed })]);
    out.push({ type: "table", column_settings: [{ is_wrapped: true }, { align: "right" }], rows: [["Hub", "Content", "Custom domain", "Payments", "Last edited"].map((x) => cell(x, { bold: true })), ...rows] });
  }
  return out;
}
const usagePlain = (f) => {
  const u = usageRows(f);
  if (!u) return [];
  return ["Usage:", ...u.rows.map((r) => `  ${r.label}: ${r.value}`), ...u.hubs.map((h) => `  Hub "${h.title}"${h.trashed ? " (trashed)" : ""}: ${h.contentHours != null ? `${h.contentHours} hrs content` : "content unknown"}, custom domain ${h.domain ? "yes" : "no"}, payments ${h.payments ? "set up" : "not set up"}, last edited ${h.edited ? fmtDate(Math.floor(h.edited / 1000)) : "unknown"}`)];
};

// ---- 🧩 Features (successFeatures.js; Brandon, 2026-11-26: "if they have used any automations, zapier, webhooks,
// segmentation, or other features available to their plan - we want to know the extents of their usage"): one row per
// feature they set up (what, how much, when they last changed it) with whether the plan includes it, then one row
// naming what the plan includes that they never set up. ----
// The Chargebee entitlement names (lowercase) behind each row; [] = not a plan feature.
const PLAN_KEYS = {
  segments: ["segmenting"], automations: ["playlist scheduling", "playlist automation"], zapier: [], webhooks: ["webhooks"], locked: ["segmenting"],
  attributes: ["audience attributes"], questions: ["custom hub onboarding"], achievements: ["achievements"], spaces: ["discussions"],
  emailHost: ["custom email host"], emails: ["send email"], imports: [], seats: ["team accounts"], sources: [], widgets: ["widgets"], switcher: ["hub switcher"], mobile: [],
};
function planCell(plan, keys) {
  if (!keys.length) return "";
  if (!plan) return "?";
  const v = keys.map((k) => plan[k]).find((x) => x != null);
  if (v == null) return "✗ Not in plan";
  return /^true$/i.test(v) ? "✓" : v;
}
const nOf = (n, one, many = `${one}s`) => `${Number(n || 0).toLocaleString("en-US")} ${Number(n) === 1 ? one : many}`;
function featureRows(f) {
  const x = f.features;
  if (!x) return null;
  if (!x.ok) return { rows: [], unused: [], note: x.off ? null : `🧩 Features: couldn't read their setup (${x.reason || "the lookup failed"}).` };
  const day = (t) => (t ? fmtDate(Math.floor(t / 1000)) : null);
  const used = [], unused = [];
  const add = (key, label, isUsed, value) => {
    const plan = planCell(x.plan, PLAN_KEYS[key]);
    if (isUsed) used.push({ key, label, value, plan });
    else if (plan && !/^✗/.test(plan)) unused.push(label); // in the plan (or plan unknown) and not set up
  };
  const sg = x.segments, pl = x.playlists, sp = x.spaces, wh = x.webhooks, z = x.zapier;
  if (sg) add("segments", "Segments", sg.count > 0, [`${nOf(sg.count, "segment")}${sg.more ? "+" : ""}, ${sg.withMembers} with members`, sg.rules.length ? `rules on ${sg.rules.join(", ")}` : null, sg.last ? `last change ${day(sg.last)}` : null].filter(Boolean).join(" · "));
  if (sg || pl || x.kit != null) {
    const parts = [sg && sg.drip ? `${nOf(sg.drip, "drip segment")} (by signup date)` : null, pl && pl.scheduled ? `${nOf(pl.scheduled, "scheduled playlist")}` : null, x.kit ? "Kit connected" : null].filter(Boolean);
    add("automations", "Automations", parts.length > 0, parts.join(" · "));
  }
  if (z) add("zapier", "Zapier", z.count > 0 || x.zapierApp, z.count ? `${nOf(z.count, "zap")} (${z.on} on)${z.last ? ` · last added ${day(z.last)}` : ""}` : "Zapier app connected, no zaps");
  if (wh) {
    const to = Object.entries(wh.to || {}).filter(([k]) => k !== "other").map(([k, n]) => `${n} to ${k === "make" ? "Make" : k === "n8n" ? "n8n" : k[0].toUpperCase() + k.slice(1)}`);
    add("webhooks", "Webhooks", wh.count > 0, [`${nOf(wh.count, "webhook")} (${wh.on} on)${to.length ? `, ${to.join(", ")}` : ""}`, wh.events.length ? `on ${wh.events.slice(0, 3).join(", ")}` : null, wh.last ? `last added ${day(wh.last)}` : null].filter(Boolean).join(" · "));
  }
  if (pl || sp) { const l = (pl && pl.locked) || 0, s = (sp && sp.locked) || 0; add("locked", "Segment-locked content", l + s > 0, [l ? `${nOf(l, "playlist")}${pl.read < pl.count ? "+" : ""}` : null, s ? nOf(s, "space") : null].filter(Boolean).join(", ")); }
  if (x.attributes) add("attributes", "Audience attributes", x.attributes.count > 0, `${nOf(x.attributes.count, "attribute")}${x.attributes.last ? ` · last added ${day(x.attributes.last)}` : ""}`);
  if (x.questions) add("questions", "Onboarding questions", x.questions.count > 0, `${nOf(x.questions.count, "question")} on ${nOf(x.questions.hubs, "hub")}`);
  if (x.achievements) add("achievements", "Achievements", x.achievements.count > 0, x.achievements.on ? `${x.achievements.on} on, of ${x.achievements.count}` : `${x.achievements.count} made, none on`);
  if (sp) add("spaces", "Community spaces", sp.made > 0, `${nOf(sp.made, "space")} made${sp.secret ? ` (${sp.secret} secret)` : ""}`);
  if (x.emailHost) {
    const set = x.emailHost.filter((h) => h.set);
    add("emailHost", "Custom email host", set.length > 0, set.map((h) => `${h.failingSince ? `⚠️ failing since ${day(h.failingSince)}` : h.enabled ? "on, working" : "set up, off"}${x.hubs > 1 && h.hub ? ` (${h.hub})` : ""}`).join("; "));
  }
  if (x.emails) add("emails", "Hub emails", x.emails.count > 0, `${nOf(x.emails.count, "custom email")}`);
  if (x.imports) add("imports", "Member imports", x.imports.count > 0, `${nOf(x.imports.count, "import")}${x.imports.failed ? ` (${x.imports.failed} failed)` : ""}${x.imports.last ? ` · last ${day(x.imports.last)}` : ""}`);
  if (x.seats) add("seats", "Team seats", x.seats.count > 1 || x.seats.pending > 0, `${nOf(x.seats.count, "person", "people")}${x.seats.pending ? `, ${x.seats.pending} invite pending` : ""} · ${x.seats.active30} active in the last 30 days`);
  if (x.sources) add("sources", "Import sources", x.sources.length > 0, x.sources.join(", "));
  if (x.widgets) add("widgets", "Widgets", x.widgets.count > 0, nOf(x.widgets.count, "widget"));
  if (x.switcher != null) add("switcher", "Hub switcher", x.switcher > 0, `on ${nOf(x.switcher, "hub")}`);
  if (x.mobileApp != null) add("mobile", "Mobile app", x.mobileApp > 0, `on ${nOf(x.mobileApp, "hub")}`);
  const gaps = [x.skippedHubs ? `${nOf(x.skippedHubs, "hub")} on another team not read` : null, x.errors && x.errors.length ? `couldn't read ${x.errors.join(", ")}` : null].filter(Boolean);
  return { rows: used, unused, note: gaps.length ? `🧩 ${gaps.join(" · ")}` : null };
}
// ---- downgrades (Brandon, 2026-12-21: support uses Escalate to Success for downgrade requests too; Karleigh's form
// takes the new plan and when; the card shows what they'd lose) ----
const PLAN_IDS = ["creator", "start", "grow", "scale"];
const PLAN_NAME = { creator: "Creator (free)", start: "Start", grow: "Grow", scale: "Scale" };
const isDowngrade = (esc) => !!(esc && esc.draft && esc.draft.request_type === "downgrade");
const planIdOf = (s) => { const n = String(s || "").toLowerCase(); return PLAN_IDS.find((id) => new RegExp(`\\b${id}\\b`).test(n)) || (/\bfree\b/.test(n) ? "creator" : null); };
const limitOf = (plan, name) => { const v = plan && plan[name]; return v != null && /^\d+$/.test(String(v)) ? Number(v) : null; };
const hasFeature = (plan, keys) => keys.some((k) => plan && plan[k] != null && !/^(false|0)$/i.test(String(plan[k])));
const renewalDate = (f) => { const r = f.chargebee && f.chargebee.ok && f.chargebee.renewalShort; const m = String(r || "").match(/^(?:renews|cancels) (.+)$/); return m ? m[1] : null; };
// The plans below their current one (by included upload hours); every plan when the current one is unknown.
function targetPlans(f) {
  const plans = f.plans || {};
  const cur = limitOf(f.features && f.features.plan, "hours");
  const known = PLAN_IDS.filter((id) => plans[id]);
  if (!known.length) return PLAN_IDS;
  const lower = known.filter((id) => cur == null || (limitOf(plans[id], "hours") ?? -1) < cur);
  return lower.length ? lower : known;
}
// What moving to a plan would take away: features they use today that it doesn't include, and limits they're over.
function lossFor(f, id) {
  const target = (f.plans || {})[id];
  if (!target) return null;
  const r = featureRows(f);
  const cur = f.features && f.features.ok ? f.features.plan : null;
  const features = ((r && r.rows) || []).filter((x) => (PLAN_KEYS[x.key] || []).length && !hasFeature(target, PLAN_KEYS[x.key]) && (!cur || hasFeature(cur, PLAN_KEYS[x.key]))).map((x) => ({ label: x.label, value: x.value }));
  const limits = [];
  const team = f.usage && f.usage.teams && (f.usage.teams.find((t) => t.billed) || f.usage.teams[0]);
  const name = PLAN_NAME[id];
  if (team) {
    const hubs = (team.hubs || []).length + (team.moreHubs || 0), maxHubs = limitOf(target, "hubs");
    if (maxHubs != null && hubs > maxHubs) limits.push(`Hubs: ${hubs} now, ${name} allows ${maxHubs}`);
    const hours = limitOf(target, "hours");
    if (hours != null && team.hoursUsed != null && team.hoursUsed > hours) limits.push(`Upload hours: ${team.hoursUsed} used, ${name} includes ${hours}`);
  }
  const seats = f.features && f.features.ok && f.features.seats, maxSeats = limitOf(target, "team accounts");
  if (seats && maxSeats != null && seats.count > maxSeats) limits.push(`Team seats: ${seats.count} people, ${name} allows ${maxSeats}`);
  return { id, name, features, limits, unread: !(f.features && f.features.ok) };
}
function downgradeBlocks(esc) {
  if (!isDowngrade(esc) || !esc.facts.plans) return [];
  const f = esc.facts;
  const want = planIdOf(esc.draft.downgrade_to);
  const ids = want && f.plans[want] ? [want] : targetPlans(f);
  const losses = ids.map((id) => lossFor(f, id)).filter(Boolean);
  if (!losses.length) return [];
  const unread = losses[0].unread ? "\n_Their setup couldn't be read, so only hubs, hours and seats are checked._" : "";
  if (losses.length === 1) {
    const l = losses[0];
    const lines = [...l.features.map((x) => `• ${x.label} (${x.value})`), ...l.limits.map((x) => `• ${x}`)];
    return [section(`*⬇️ On ${l.name}, they'd lose*\n${lines.length ? lines.join("\n") : `Nothing they use today is outside ${l.name}.`}${unread}`)];
  }
  const lines = losses.map((l) => `• *${l.name}:* ${[...l.features.map((x) => x.label), ...l.limits].join("; ") || "nothing they use today"}`);
  return [section(`*⬇️ What a lower plan would take away*\n${lines.join("\n")}${unread}`)];
}
function featureTables(f) {
  const r = featureRows(f);
  if (!r) return [];
  if (!r.rows.length && !r.unused.length) return r.note ? [context(r.note)] : [];
  const body = r.rows.map((x) => [cell(x.label, { bold: true }), cell(x.value), cell(x.plan)]);
  if (r.unused.length) body.push([cell("Not set up", { bold: true }), cell(r.unused.join(", ")), cell(f.features.plan ? "✓ in plan" : "")]);
  return [section("*🧩 Features used*"), { type: "table", column_settings: [{ is_wrapped: true }, { is_wrapped: true }, { align: "left" }], rows: [["Feature", "Their setup", "Plan"].map((h) => cell(h, { bold: true })), ...body] }, ...(r.note ? [context(r.note)] : [])];
}
const featurePlain = (f) => {
  const r = featureRows(f);
  if (!r) return [];
  return [
    ...(r.rows.length ? ["Features they set up (read from their account):", ...r.rows.map((x) => `  ${x.label}: ${x.value}${x.plan && x.plan !== "?" ? ` [plan: ${x.plan === "✓" ? "included" : x.plan}]` : ""}`)] : []),
    ...(r.unused.length ? [`In their plan but never set up: ${r.unused.join(", ")}`] : []),
    ...(r.note ? [r.note.replace(/^🧩 /, "Features: ")] : []),
  ];
};

// Everything recurring, as one table (Brandon, 2026-11-26: "Other TME ... Add-ons ... need to be made more
// prominent, recurring addons need to be in a table"): the membership.io plan and its add-ons (Chargebee), other
// live Chargebee subscriptions, Membership.io Stripe subscriptions (live, or a former Creator Lab / V3 one), and
// TME / North Results subscriptions (Stripe's TME lookup has no price, so that cell stays empty, never guessed).
const STATUS_WORD = { active: "🟢 Active", in_trial: "In trial", trialing: "In trial", non_renewing: "Cancelling", cancelled: "Cancelled", canceled: "Cancelled", paused: "Paused", future: "Starts later", past_due: "⚠️ Past due", unpaid: "⚠️ Unpaid", incomplete: "Incomplete", incomplete_expired: "Expired" };
const statusWord = (st) => STATUS_WORD[st] || cap(String(st || "").replace(/_/g, " "));
const perText = (every, unit) => (!unit ? "" : Number(every) > 1 ? `/${every} ${unit}s` : `/${unit}`);
function subscriptionRows(f) {
  const rows = [];
  const cb = f.chargebee;
  if (cb && cb.ok && !cb.notFound && cb.plan) {
    const p = cb.plan;
    rows.push({ name: p.name, link: p.link || null, price: p.regularPrice != null ? `${amt(p.regularPrice, p.currency)}${perText(p.every, p.unit)}` : "", status: statusWord(p.status), when: cb.renewalShort || "" });
    for (const a of cb.addonList || []) rows.push({ name: `➕ ${a.name}${a.quantity > 1 ? ` ×${a.quantity}` : ""} (add-on)`, price: a.total != null ? `${amt(a.total, a.currency)}${perText(a.every, a.unit)}` : "", status: statusWord(p.status), when: cb.renewalShort || "" });
    for (const o of cb.otherLive || []) rows.push({ name: o.name, link: o.link, price: o.price != null ? `${amt(o.price, o.currency)}${perText(o.every, o.unit)}` : "", status: statusWord(o.status), when: o.when });
  }
  if (f.mio && f.mio.ok) {
    for (const x of f.mio.subs || []) {
      const when = x.live ? (x.cancelAtPeriodEnd ? `cancels ${fmtDate(x.periodEnd)}` : x.periodEnd ? `renews ${fmtDate(x.periodEnd)}` : "") : x.ended ? `ended ${fmtDate(x.ended)}` : "";
      rows.push({ name: productName(x.name, LINE[x.category]), link: x.link, price: x.amount != null && x.interval ? `${amt(x.amount, x.currency)}/${x.interval}` : "", status: statusWord(x.status), when });
    }
  }
  if (f.stripe && f.stripe.ok) {
    const latest = new Map();
    for (const x of f.stripe.subscriptions || []) { const k = `${x.account}|${x.product}`; if (!latest.has(k) || (x.since || 0) > (latest.get(k).since || 0)) latest.set(k, x); }
    for (const x of latest.values()) rows.push({ name: productName(x.product, x.account), price: "", status: statusWord(x.status), when: x.endedAt ? `ended ${fmtMs(x.endedAt)}` : x.since ? `since ${fmtMs(x.since)}` : "" });
  }
  return rows;
}
function subscriptionTable(rows) {
  if (!rows.length) return [];
  const body = rows.slice(0, 12).map((r) => [cell(r.name, { link: r.link || null }), cell(r.price || ""), cell(r.status), cell(r.when || "")]);
  return [section("*🔁 Subscriptions*"), { type: "table", column_settings: [{ is_wrapped: true }, { align: "right" }], rows: [["Subscription", "Price", "Status", "Renews / ends"].map((h) => cell(h, { bold: true })), ...body] }];
}

// The coupons applied, as their own table under the purchase history: Coupon | Discount | Status | Ends / ended.
function couponTable(list) {
  if (!list.length) return [];
  const rows = list.map((c) => [cell(c.name), cell(`${c.off}, ${c.term}`), cell(c.status === "Active" ? "🟢 Active" : c.status), cell(c.until ? fmtDate(c.until) : c.status === "Active" ? "while subscribed" : "")]);
  return [section("*🏷️ Coupons applied*"), { type: "table", column_settings: [{ is_wrapped: true }, { is_wrapped: true }], rows: [["Coupon", "Discount", "Status", "Ends / ended"].map((h) => cell(h, { bold: true })), ...rows] }];
}

// The facts part of the card: the post shows the history as a table (with Open in HubSpot as a button); the
// preview modal, where tables aren't allowed, shows it as two-column fields and links the ticket.
// Brandon, 2026-11-26: "A bit text heavy for the customer information. Add a CTA to click 'Show More' ... Add
// more spacing and emojis." Four fields up top; the spend breakdown, coupons and warnings in one small grey line;
// then a pointer to Slack's fold, which hides the rest of a long card.
const SHOW_MORE = "👇 Click *Show more* below for the purchase history, the customer's own words and the Approve / Deny buttons.";
// Brandon, 2026-11-26 (screenshot notes): the fields were "too tight" with "no gap" between rows, so each row is its
// own section (Slack spaces blocks apart); ":white-tme-logo:" for TME+ and ":mio:" for the membership.io plan
// (workspace emoji); the spend breakdown and the duplicate note were "not needed" on the card (the duplicate still
// goes to the model). A word joiner keeps Slack from turning "Membership.io" into a link.
const MIO_EMOJI = ":mio:", TME_EMOJI = ":white-tme-logo:", NOLINK_MIO = "Membership⁠.io";
function summaryBlocks(esc, { table = false } = {}) {
  const f = esc.facts, d = esc.draft || {}, b = billingParts(f);
  const rows = [
    [field("👤 Customer", [f.name || "_name not found_", f.email || "_email not found_", payerLine(f), roleLine(f)].filter(Boolean).join("\n")), field("💰 Total spend", [`*${b.totalValue}*`, b.totalGaps, f.account && f.account.billing === "owner" ? "_the team owner's account_" : null].filter(Boolean).join("\n"))],
    [field(`${MIO_EMOJI} ${NOLINK_MIO} plan`, b.plan), field(`${TME_EMOJI} TME+`, b.tme)],
    ...(table ? [] : [[field("🎫 Ticket", `<${f.ticket.url}|Open in HubSpot>${f.ticket.stage ? `\n${f.ticket.stage}` : ""}`)]]),
  ];
  const small = [
    ...(table ? [] : b.coupons.map((c) => `🏷️ ${c}`)),
    ...b.failed.map((x) => `⚠️ Failed payment: ${x}`),
    ...b.disputes.map((x) => `⚠️ Dispute: ${x}`),
    b.dues ? `⚠️ Outstanding: ${b.dues}` : null,
    ...(table ? [] : [b.products.length ? `🎟️ Other TME: ${b.products.join(", ")}` : null, b.addons.length ? `➕ Add-ons: ${b.addons.join(", ")}` : null]),
  ].filter(Boolean);
  return [
    { type: "header", text: { type: "plain_text", text: clip(`🚨 Success Escalation | ${f.name || "Customer"}`, 150), emoji: true } },
    context(cap(d.issue || "request")),
    ...rows.map((r) => ({ type: "section", fields: r })),
    // Coupons, failed payments, disputes and the like sit under the purchase history, below Slack's fold: above it
    // they pushed the Show more prompt out of sight (Brandon, 2026-11-26).
    ...(table ? [context(SHOW_MORE), { type: "divider" }, ...usageTables(f), ...featureTables(f), ...downgradeBlocks(esc), ...subscriptionTable(subscriptionRows(f)), section("*🧾 Purchase history*"), ...historyTable(b.rows, { value: b.totalValue, gaps: b.totalGaps }), ...couponTable(b.couponRows)] : [{ type: "divider" }, ...paymentSections(b.rows, { value: b.totalValue, gaps: b.totalGaps })]),
    ...(small.length ? [context(small.join("\n"))] : []),
    ...(!table && usageRows(f) ? [section(`*📊 Usage*\n${usageRows(f).rows.map((r) => `${r.label}: ${r.value}`).join("\n")}`)] : []),
    ...(!table && featureRows(f) && (featureRows(f).rows.length || featureRows(f).unused.length) ? [section(`*🧩 Features used*\n${[...featureRows(f).rows.map((r) => `${r.label}: ${r.value}`), ...(featureRows(f).unused.length ? [`Not set up: ${featureRows(f).unused.join(", ")}`] : [])].join("\n")}`)] : []),
  ];
}
// Narrative text into Slack: &, < and > escaped (a customer's "<!channel>" or "<@U…>" can't ping anyone); a line
// that starts with ">" stays a quote.
const mrkdwnSafe = (s) => String(s || "").split("\n").map((l) => { const m = l.match(/^\s*>\s?(.*)$/); return m ? `> ${esc_(m[1])}` : esc_(l); }).join("\n");

// ---- the preview modal (PRD 6) ----
function loadingView(text, title = "Success escalation") {
  return { type: "modal", title: { type: "plain_text", text: title }, close: { type: "plain_text", text: "Close" }, blocks: [section(`⏳ ${text}`)] };
}
function messageView(text, title = "Success escalation") {
  return { type: "modal", title: { type: "plain_text", text: title }, close: { type: "plain_text", text: "Close" }, blocks: [section(text)] };
}

function previewView({ draftId, esc, where, mode = "new" }) {
  const p = templateParts(esc);
  const input = (block_id, label, initial, { multiline = true, max = 2900, optional = false, hint } = {}) => ({
    type: "input", block_id, optional, label: { type: "plain_text", text: label },
    ...(hint ? { hint: { type: "plain_text", text: hint } } : {}),
    element: { type: "plain_text_input", action_id: "v", multiline, max_length: max, ...(initial ? { initial_value: clip(initial, max) } : {}) },
  });
  const blocks = [
    context(`*Preview.* Nothing is posted until you click *${mode === "update" ? "Update escalation" : "Post escalation"}*. It will ${mode === "update" ? "update the existing escalation in" : "post to"} ${where}.${esc.test ? " 🧪 Test: nothing is written to HubSpot." : ""}`),
  ];
  const warn = [...esc.facts.warnings, ...(esc.draft.aiFailed ? ["The AI summary failed: write the request, reason and review requested yourself."] : [])];
  if (warn.length) blocks.push(section(`⚠️ *Check before posting*\n${bullets(warn)}`));
  blocks.push(...summaryBlocks(esc));
  blocks.push({ type: "divider" });
  blocks.push(input("f_issue", "Issue / request (completes \"Escalating <name>'s ___ for review\")", p.issue, { multiline: false, max: 120 }));
  blocks.push(input("f_request", "Customer Request", p.request));
  blocks.push(input("f_reason", "Reason for Escalation", p.reason, { hint: "A line starting with > shows as a quote of the customer's own words." }));
  blocks.push(input("f_review", "Success Team Review Requested", p.review, { hint: "For a refund, name the charge: amount, date and what it was for." }));
  if (esc.facts.needsConfirm) {
    blocks.push({ type: "input", block_id: "f_confirm", label: { type: "plain_text", text: "Account match" },
      element: { type: "checkboxes", action_id: "v", options: [{ text: { type: "mrkdwn", text: "I checked the matched accounts (see the notes below) belong to this customer" }, value: "yes" }] } });
  }
  if (mode === "update") blocks.push(input("f_update_reason", "What changed? (posted in the escalation thread)", "", { max: 1000 }));
  blocks.push(context(`${p.checked}${p.notes.length ? `\n${bullets(p.notes)}` : ""}`));
  return {
    type: "modal", callback_id: "success_post", private_metadata: JSON.stringify({ draftId }),
    title: { type: "plain_text", text: "Success escalation" },
    submit: { type: "plain_text", text: mode === "update" ? "Update escalation" : "Post escalation" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: blocks.slice(0, 100),
  };
}

// Already escalated (PRD 6): update the existing one, or create a new one with a reason.
function duplicateView({ existing, ticketId, test, card, source, at = null, choice = "update" }) {
  const s = STATUS[existing.status] || { label: existing.status, emoji: "" };
  const opt = (text, value) => ({ text: { type: "plain_text", text }, value });
  const options = [opt("Update the existing escalation", "update"), opt("Create a new escalation", "new")];
  return {
    type: "modal", callback_id: "success_dup", private_metadata: JSON.stringify({ ticketId, test: !!test, existingId: existing.id, card, source, at }),
    title: { type: "plain_text", text: "Already escalated" },
    submit: { type: "plain_text", text: "Continue" }, close: { type: "plain_text", text: "Cancel" },
    blocks: [
      section(`This ticket was escalated to Success ${fmtMs(existing.created_at)} by <@${existing.initiator}>: ${s.emoji} *${s.label}*${existing.permalink ? ` · <${existing.permalink}|View escalation>` : ""}.`),
      { type: "input", block_id: "f_choice", label: { type: "plain_text", text: "What do you want to do?" },
        element: { type: "radio_buttons", action_id: "v", initial_option: options.find((o) => o.value === choice) || options[0], options } },
      { type: "input", block_id: "f_new_reason", optional: true, label: { type: "plain_text", text: "Reason for a new escalation (required for a new one)" },
        element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 1000 } },
    ],
  };
}

// ---- the preview as a reply in the ticket card's thread (Brandon, 2026-11-26: "When I click Escalate to Success, can
// you move it to a reply in the message so that the Support agent is not interrupted by a Slack popup?") ----
// On top: who it's for, what to check, and the buttons (Post / Edit first / Cancel); below, the card exactly as it will
// post, without its Approve / Deny buttons or status line. "Edit first" opens the old form, the only popup, and only on
// request. An account match that needs checking (PRD 6) asks once, in Slack's small confirm box, when Post is clicked.
const plain = (text) => ({ type: "plain_text", text, emoji: true });
const button = (text, action_id, value, extra = {}) => ({ type: "button", text: plain(text), action_id, value, ...extra });
function previewReply({ draftId, esc, where, mode = "new" }) {
  const verb = mode === "update" ? "Update escalation" : "Post escalation";
  const head = `🚨 <@${esc.initiator}>, the Success escalation is ready. Nothing is posted until you click *${verb}*: it will ${mode === "update" ? "update the existing escalation in" : "post to"} ${where}.${esc.test ? " 🧪 Test: nothing is written to HubSpot." : ""}`;
  const warn = [...esc.facts.warnings, ...(esc.draft.aiFailed ? ["The AI summary failed: click Edit first and write the request, reason and review requested yourself."] : [])];
  const check = esc.facts.needsConfirm ? (esc.facts.verification || []).filter((v) => /needs verification|confirm/i.test(v)).map((v) => v.replace(/\s*\([^)]*\)/g, "")).slice(0, 2) : []; // no ids on the card
  const confirm = esc.facts.needsConfirm ? { confirm: {
    title: plain("Check the account match"),
    text: { type: "mrkdwn", text: `${clip(check[0] || "Some billing was matched on another email or several accounts.", 240)}\n\nPost only if that is right.` }, // Slack: 300 characters at most; the full list is just above the buttons
    confirm: plain("They match, post"), deny: plain("Go back"),
  } } : {};
  const card = postMessage(esc, []).attachments[0];
  return {
    text: `Success escalation preview for ${esc.facts.name || "the customer"}`,
    blocks: [
      section(head),
      ...(warn.length ? [section(`⚠️ *Check before posting*\n${bullets(warn)}`)] : []),
      ...(check.length ? [context(`🔎 *Account match to check before posting:*\n${bullets(check)}`)] : []),
      { type: "actions", block_id: "succ_preview", elements: [button(verb, "succ_preview_post", draftId, { style: "primary", ...confirm }), button("✏️ Edit first", "succ_preview_edit", draftId), button("Cancel", "succ_preview_cancel", draftId)] },
    ],
    attachments: [{ color: "#9CA3AF", fallback: card.fallback, blocks: card.blocks.filter((b) => b.block_id !== "succ_actions" && b.block_id !== "succ_meta") }],
  };
}
// Already escalated (PRD 6), as a thread reply: refresh the existing one, start a new one (a reason is asked in a small
// form), or leave it. `value` carries the ticket, the existing escalation and where the card is.
function duplicateReply({ existing, value }) {
  const s = STATUS[existing.status] || { label: existing.status, emoji: "" };
  const text = `🚨 This ticket was already escalated to Success ${fmtMs(existing.created_at)} by <@${existing.initiator}>: ${s.emoji} *${s.label}*${existing.permalink ? ` · <${existing.permalink}|View escalation>` : ""}.`;
  return {
    text,
    blocks: [section(text), { type: "actions", block_id: "succ_dup", elements: [button("🔄 Update it with fresh data", "succ_dup_update", value, { style: "primary" }), button("🆕 New escalation…", "succ_dup_new", value), button("Leave it", "succ_dup_cancel", value)] }],
  };
}

// ---- the post in #8-mio-success-questions (PRD 7, 8) ----
const radio = (text, value) => ({ text: { type: "plain_text", text }, value });
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const CANCEL_SCOPE = "Cancel subscription";
// A dollar figure in what the approver typed: the whole text as a number ("357", "$357.00"), else the first "$"
// amount ("$357, the last 3 months"); "last 3 months worth" has none.
function moneyIn(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  const whole = s.match(/^\$?\s*([\d,]+(?:\.\d{1,2})?)$/);
  const dollar = whole || s.match(/\$\s*([\d,]+(?:\.\d{1,2})?)/);
  return dollar ? Number(dollar[1].replace(/,/g, "")) : null;
}
// "*$282.15* (full $297 minus 5% fee of $14.85)", "*$357* (the last 3 months)", or just the words.
const amountText = (d) => (d.amount != null ? `*${amt(d.amount, d.currency || "USD")}*${d.amount_note ? ` (${d.amount_note})` : ""}` : d.amount_note || "amount not given");
const scopeText = (s) => (s === CANCEL_SCOPE ? "Also cancel the subscription" : `Scope: ${s}`);
function decisionLine(d) {
  // A decision read from a thread reply says so, and its words are cut short on the card (the reply is right there).
  const who = `<@${d.actor}>${d.via === "thread" ? " in the thread" : ""}`;
  if (d.via === "thread" && d.comment) d = { ...d, comment: clip(d.comment, 160) };
  const over = d.override_reason ? ` (changed the earlier decision: ${d.override_reason})` : "";
  // The card's history is a summary (Brandon, 2026-11-26: "Dont need to list the links to the invoices in decision
  // history. Just show number of charges"); the links are in the thread reply and the HubSpot note.
  const n = (chargesOf(d) || [d.charge_ref].filter(Boolean)).length;
  if (d.status_to === "downgrade_approved") return `🟢 *Downgrade* to ${d.category} approved by ${who}: ${d.amount_note}${d.comment ? `. Note: ${d.comment}` : ""}${over}`;
  if (d.status_to === "downgrade_denied") return `🔴 ${who} denied the downgrade. Reason: ${d.comment}${over}`;
  if (d.action === "approve") return `🟢 *${d.scope === CANCEL_SCOPE ? "Refund and Cancel" : "Refund"}* approved by ${who}: ${amountText(d)}, ${n} charge${n === 1 ? "" : "s"}${d.scope && d.scope !== CANCEL_SCOPE ? `. ${scopeText(d.scope)}` : ""}${d.comment ? `. Note: ${d.comment}` : ""}${over}`;
  if (d.action === "deny") return `🔴 ${who} denied the refund. Reason: ${d.comment}${over}`;
  if (d.action === "other") return `${d.status_to === "more_info" ? "🟠" : "🔵"} ${who}${d.category ? ` (${d.category})` : ""}: ${d.comment}${over}`;
  if (d.action === "reopen") return `↩️ ${who} re-opened the review: ${d.comment}`;
  if (d.action === "update") return `🔄 ${who} updated the escalation: ${d.comment}`;
  return `${who}: ${d.action}${d.comment ? ` (${d.comment})` : ""}`;
}

// The thread reply when a refund is approved (Brandon, 2026-11-25): the agent who escalated is pinged with
// the page to refund on, Chargebee for a membership.io plan payment, Stripe for everything else.
// A decision as a title and a few labelled lines, shared by the thread reply and the HubSpot note (Brandon,
// 2026-11-26: "these messages are a mess. If the decision is to also cancel, then say 'Refund and Cancel' as
// the first thing. Space it out more."). An entry is { label, text, url?, user?, bold? }.
// The charges a decision covers when there are several (stored as JSON), else null.
function chargesOf(d) {
  const c = typeof d.charges === "string" ? (() => { try { return JSON.parse(d.charges); } catch { return null; } })() : d.charges;
  return Array.isArray(c) && c.length > 1 ? c : null;
}
function decisionEntries(d) {
  const by = (label) => ({ label, user: d.actor, ...(d.via === "thread" ? { after: " (reply in the thread)" } : {}) });
  const many = chargesOf(d);
  const over = d.override_reason ? [{ label: "Changed the earlier decision", text: d.override_reason }] : [];
  const note = d.comment ? [{ label: "Note", text: d.comment }] : [];
  if (d.status_to === "downgrade_approved") {
    return {
      emoji: "✅", title: "Downgrade approved",
      entries: [{ label: "Move to", text: d.category || "not given", bold: true }, { label: "When", text: d.amount_note || "not given" },
        { label: "Change it here", text: d.charge_ref || "the subscription in Chargebee", url: d.refund_link || null, after: d.refund_link ? "" : " (find it in Chargebee)" },
        by("Approved by"), ...note, ...over],
    };
  }
  if (d.status_to === "downgrade_denied") return { emoji: "🔴", title: "Downgrade denied", entries: [{ label: "Reason", text: d.comment }, by("Denied by"), ...over] };
  if (d.action === "approve") {
    const amount = d.amount != null ? { label: "Amount", text: amt(d.amount, d.currency || "USD"), bold: true, after: d.amount_note ? ` (${d.amount_note})` : many ? ` (${many.length} charges)` : "" } : { label: "Amount", text: d.amount_note || "not given" };
    const refund = many
      ? { label: "Refund here", items: many.map((c) => ({ text: c.ref, url: c.link || null, after: ` · ${amt(c.amount, c.currency || "USD")}` })) }
      : { label: "Refund here", text: d.charge_ref, url: d.refund_link || null, after: d.refund_link ? "" : " (no direct link, find it in Chargebee or Stripe)" };
    const cancels = d.scope !== CANCEL_SCOPE ? [] : many ? [...new Map(many.filter((c) => c.cancelLink).map((c) => [c.cancelLink, { text: c.cancelLabel || "the subscription", url: c.cancelLink }])).values()] : d.cancel_link ? [{ text: d.cancel_label || "the subscription", url: d.cancel_link }] : [];
    const cancel = d.scope !== CANCEL_SCOPE ? [] : cancels.length > 1 ? [{ label: "Cancel here", items: cancels }] : cancels.length ? [{ label: "Cancel here", ...cancels[0] }] : [{ label: "Cancel here", text: "the subscription", after: " (find it in Chargebee or Stripe)" }];
    return {
      emoji: "✅", title: d.scope === CANCEL_SCOPE ? "Refund and Cancel approved" : "Refund approved",
      entries: [refund, ...cancel, amount, ...(d.scope && d.scope !== CANCEL_SCOPE ? [{ label: "Scope", text: d.scope }] : []), by("Approved by"), ...note, ...over],
    };
  }
  if (d.action === "deny") return { emoji: "🔴", title: "Refund denied", entries: [{ label: "Reason", text: d.comment }, by("Denied by"), ...over] };
  if (d.action === "other") return { emoji: d.status_to === "more_info" ? "🟠" : "🔵", title: d.status_to === "more_info" ? "More information needed" : d.category || "Other response", entries: [{ label: "Response", text: d.comment }, by("From"), ...over] };
  if (d.action === "reopen") return { emoji: "↩️", title: "Review re-opened", entries: [{ label: "New information", text: d.comment }, by("From")] };
  return { emoji: "🔄", title: "Escalation updated", entries: [{ label: "What changed", text: d.comment }, by("By")] };
}
// One entry as Slack mrkdwn: text escaped (typed notes can't ping or link), a link on the text, a person mentioned.
function entrySlack(e, nameOf = null) {
  if (e.items) return `*${e.label}:*\n${e.items.map((i) => `• ${i.url ? `<${i.url}|${esc_(i.text)}>` : esc_(i.text)}${i.after ? esc_(i.after) : ""}`).join("\n")}`;
  const val = e.user ? (nameOf ? esc_(nameOf(e.user)) : `<@${e.user}>`) : e.url ? `<${e.url}|${esc_(e.text)}>` : esc_(e.text);
  return `*${e.label}:* ${e.bold ? `*${val}*` : val}${e.after ? esc_(e.after) : ""}`;
}
// The thread reply: the decision first, then one line per detail with space between (ping: who should see it).
// A decision read from a thread reply names the decider without pinging them (it's their own reply) and says how to
// correct it.
function decisionReply(d, ping = null, nameOf = null) {
  const { emoji, title, entries } = decisionEntries(d);
  const tail = d.via === "thread" ? ["_Marked from the reply above. If that's not right, change it with the buttons on the escalation._"] : [];
  return [`${emoji} *${title}*${ping ? ` · <@${ping}>` : ""}`, ...entries.map((e) => entrySlack(e, nameOf)), ...tail].join("\n\n");
}

// Slack refuses a message whose table cells total over 10,000 characters: count them (text and links).
function tableChars(blocks) {
  let n = 0;
  for (const b of blocks) if (b.type === "table") for (const r of b.rows) for (const c of r) for (const s of c.elements || []) for (const e of s.elements || []) n += String(e.text || "").length + String(e.url || "").length;
  return n;
}
// The post: a one-line greeting, then the card (a status-colored attachment holding the blocks). A very long history
// is shortened (purchases to 6 rows, hubs to 3) to stay under Slack's table limit; the Total row still covers everything.
function postMessage(esc, decisions = []) {
  const msg = buildPost(esc, decisions);
  if (tableChars(msg.attachments[0].blocks) <= 9000) return msg;
  const keep = SHOWN_ROWS;
  SHOWN_ROWS = 6;
  try {
    const hubs = (esc.facts.usage && esc.facts.usage.teams) || [];
    const short = { ...esc, facts: { ...esc.facts, usage: esc.facts.usage && { ...esc.facts.usage, teams: hubs.map((t) => ({ ...t, hubs: t.hubs.slice(0, 3), moreHubs: t.moreHubs + Math.max(0, t.hubs.length - 3) })) } } };
    return buildPost(short, decisions);
  } finally { SHOWN_ROWS = keep; }
}
function buildPost(esc, decisions = []) {
  const p = templateParts(esc);
  const s = STATUS[esc.status] || { label: esc.status, emoji: "⚪" };
  const blocks = [...summaryBlocks(esc, { table: true }), { type: "divider" },
    section(`*💬 Customer request*\n${p.request ? mrkdwnSafe(p.request) : "_Not provided_"}`),
    section(`*🔎 Reason*\n${p.reason ? mrkdwnSafe(p.reason) : "_Not provided_"}`),
    section(`*✅ Review requested*\n${p.review ? mrkdwnSafe(p.review) : "_Not provided_"}`)];
  if (p.notes.length) blocks.push(context(bullets(p.notes)));
  blocks.push({ type: "divider" });
  blocks.push({ ...context(`${s.emoji} *${s.label}* · escalated by <@${esc.initiator}> · ${esc.id} · data as of ${etTime(esc.snapshot_at || esc.created_at)} · ${p.checked}`), block_id: "succ_meta" });
  const shown = decisions.filter((d) => d.action !== "update").slice(-6);
  if (shown.length) blocks.push(context(`*Decision history*\n${shown.map((d) => `${etTime(d.at)}: ${decisionLine(d)}`).join("\n")}`));
  const btn = (text, action_id, style) => ({ type: "button", text: { type: "plain_text", text, emoji: true }, action_id, value: esc.id, ...(style ? { style } : {}) });
  const dg = isDowngrade(esc);
  const actions = [btn(dg ? "Approve Downgrade" : "Approve Refund", "succ_approve", "primary"), btn(dg ? "Deny Downgrade" : "Deny Refund", "succ_deny", "danger"), btn("Other", "succ_other")];
  if (esc.status === "more_info") actions.push(btn("↩️ Re-open review", "succ_reopen"));
  actions.push({ type: "button", text: { type: "plain_text", text: "Open in HubSpot" }, action_id: "succ_open_hubspot", url: esc.facts.ticket.url });
  blocks.push({ type: "actions", block_id: "succ_actions", elements: actions });
  const text = `${esc.test ? "🧪 *Test* (your DM only; nothing is written to HubSpot). " : ""}Hi Karleigh and Success Team, escalating ${p.name}'s ${p.issue} for review.`;
  return { text, attachments: [{ color: barColor(esc), fallback: `Success escalation | ${p.name} | ${p.issue}`, blocks }] };
}

// ---- decision modals (PRD 8) ----
// Every refundable charge, grouped by where it's refunded; a fully refunded one isn't offered. `text` is what the form
// shows, `value` what the decision keeps ("cb|<invoice>|<left>|<cur>", "st|<acct>|<payment>|<left>|<cur>").
function refundCandidates(esc) {
  const left = (x) => (x.refundable != null ? x.refundable : x.amount);
  const out = [];
  const add = (group, x, value) => out.push({ group, value, amount: Number(x.amount), left: Number(left(x)), day: fmtDate(x.date), date: Number(x.date) || 0,
    text: `${amt(left(x), x.currency)} · ${fmtDate(x.date)} · ${x.what || (value.startsWith("cb|") ? "membership.io plan" : "payment")}${x.refunded ? ` (${amt(x.refunded, x.currency)} refunded)` : ""}` });
  for (const i of ((esc.facts.chargebee && esc.facts.chargebee.invoices) || []).filter((i) => left(i) > 0)) add("Membership.io plan: refund in Chargebee", i, `cb|${i.id}|${left(i)}|${i.currency}`);
  const stripe = (acct, list, group) => { for (const p of (list || []).filter((p) => left(p) > 0).slice(0, 10)) add(group, p, `st|${acct}|${p.id}|${left(p)}|${p.currency}`); };
  stripe("mio", esc.facts.mio && esc.facts.mio.payments, "Creator Lab and other Membership.io Stripe: refund in Stripe");
  for (const a of (esc.facts.stripe && esc.facts.stripe.accounts) || []) stripe(a.key, a.payments, `${a.label} Stripe: refund in Stripe`);
  return out;
}
// The charge(s) the escalation is about, to pre-select (Karleigh, 2026-11-30: "can we have one highlighted so i know
// what one you guys are specifically looking for? incase i click the wrong one it would be nice to have a suggested one
// first but the option to change it as well"). In order: the amount and date written in Review requested (as edited);
// the charges the model named (amount + date); for a refund request, the latest charge; otherwise none. Only a charge
// in the list is ever picked.
const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
const dayKey = (s) => { const m = String(s || "").toLowerCase().match(new RegExp(`\\b(${MONTHS})[a-z]*\\.? (\\d{1,2}),? (\\d{4})\\b`)); return m ? `${m[1]} ${Number(m[2])} ${m[3]}` : null; };
const sameMoney = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
// An amount with a date: the charges with both. An amount alone: the newest charge with it ("the $199 monthly charge").
function matchCharges(pairs, cands) {
  const hit = [];
  for (const p of pairs) {
    const money = cands.filter((c) => sameMoney(c.amount, p.amount) || sameMoney(c.left, p.amount));
    const one = p.day ? money.filter((c) => dayKey(c.day) === p.day) : [...money].sort((a, b) => b.date - a.date).slice(0, 1);
    for (const c of one) if (!hit.includes(c.value)) hit.push(c.value);
  }
  return hit;
}
function suggestedCharges(esc, cands) {
  if (!cands.length) return { values: [], why: "" };
  const text = String((esc.draft && esc.draft.review_requested) || "");
  const amounts = [...text.matchAll(/\$\s?([\d,]+(?:\.\d{1,2})?)/g)].map((m) => Number(m[1].replace(/,/g, "")));
  const days = [...text.matchAll(new RegExp(`\\b(${MONTHS})[a-z]*\\.? \\d{1,2},? \\d{4}\\b`, "gi"))].map((m) => dayKey(m[0]));
  // Each amount with each date written (one charge named), else each amount alone when it fits exactly one charge.
  let values = days.length ? matchCharges(amounts.flatMap((amount) => days.map((day) => ({ amount, day }))), cands) : matchCharges(amounts.map((amount) => ({ amount })), cands);
  if (values.length) return { values, why: "named in the review requested" };
  values = matchCharges(((esc.draft && esc.draft.refund_charges) || []).map((x) => ({ amount: x.amount, day: dayKey(x.date) })), cands);
  if (values.length) return { values, why: values.length > 1 ? "the charges the request is about" : "the charge the request is about" };
  // Nothing named: for a refund request, the latest charge (said so); otherwise nothing (a plan change, a question).
  const refund = esc.draft && (esc.draft.request_type === "refund" || esc.draft.customer_asked_for_refund === true);
  if (!refund) return { values: [], why: "", none: "this request doesn't name a charge to refund" };
  const latest = [...cands].sort((a, b) => b.date - a.date)[0];
  return { values: [latest.value], why: "the latest charge; the request doesn't name one" };
}

function decisionView({ kind, esc, version, current }) {
  const meta = JSON.stringify({ id: esc.id, version, kind });
  const input = (block_id, label, { multiline = true, optional = false, max = 1500, placeholder } = {}) => ({
    type: "input", block_id, optional, label: { type: "plain_text", text: label },
    element: { type: "plain_text_input", action_id: "v", multiline, max_length: max, ...(placeholder ? { placeholder: { type: "plain_text", text: placeholder } } : {}) },
  });
  const s = STATUS[esc.status] || { label: esc.status };
  const override = STATUS[esc.status] && STATUS[esc.status].final && kind !== "reopen"
    ? [input("f_override", `This is already decided (${s.label}${current ? ` by ${current}` : ""}). Why change it?`, { max: 800 })] : [];
  const head = section(`*${esc.facts.name || "Customer"}* · ${esc.draft.issue} · ${esc.id}`);
  if (kind === "approve" && isDowngrade(esc)) {
    // Brandon, 2026-12-21: the new plan and when ("Plan + timing"). The agent makes the change in Chargebee.
    const f = esc.facts, cur = f.chargebee && f.chargebee.ok && f.chargebee.plan;
    const ids = targetPlans(f);
    const options = ids.map((id) => ({ text: plain(PLAN_NAME[id]), value: id }));
    const want = planIdOf(esc.draft.downgrade_to);
    const init = options.find((o) => o.value === want);
    const renews = renewalDate(f);
    return {
      type: "modal", callback_id: "succ_decision", private_metadata: meta, title: plain("Approve downgrade"), submit: plain("Approve downgrade"), close: plain("Cancel"),
      blocks: [head,
        context(`Current plan: *${cur ? [cur.label, f.chargebee.renewalShort].filter(Boolean).join(", ") : "unknown"}*. This records the decision; the agent makes the change in Chargebee. Nothing is sent to the customer.`),
        { type: "input", block_id: "f_plan", label: plain("Move them to"), element: { type: "static_select", action_id: "v", placeholder: plain("Pick the plan"), options, ...(init ? { initial_option: init } : {}) } },
        { type: "input", block_id: "f_timing", label: plain("When"), element: { type: "radio_buttons", action_id: "v", options: [radio("Now, with credit for the unused time", "now"), radio(`At renewal${renews ? ` (${renews})` : ""}`, "renewal")] } },
        input("f_note", "Note for the agent (optional)", { optional: true, max: 800 }),
        ...override],
    };
  }
  if (kind === "approve") {
    // The charges, grouped by where the refund is done. Each shows what's left to refund after earlier refunds;
    // a fully refunded charge isn't offered.
    const cands = refundCandidates(esc);
    const pick = suggestedCharges(esc, cands);
    const star = new Set(pick.values);
    const opt = (c) => ({ text: { type: "plain_text", text: clip(`${star.has(c.value) ? "⭐ " : ""}${c.text}`, 75) }, value: c.value });
    const groups = [];
    for (const label of [...new Set(cands.map((c) => c.group))]) groups.push({ label, options: cands.filter((c) => c.group === label).map(opt) });
    groups.push({ label: "Not listed", options: [{ text: { type: "plain_text", text: "Another charge (describe below)" }, value: "other" }] });
    const option_groups = groups.map((g) => ({ label: { type: "plain_text", text: clip(g.label, 75) }, options: g.options }));
    const initial = option_groups.flatMap((g) => g.options).filter((o) => star.has(o.value));
    const chosen = cands.filter((c) => star.has(c.value)).map((c) => c.text);
    const suggestion = chosen.length ? [context(`⭐ *Pre-selected:* ${chosen.join("; ")} (${pick.why}). Change it if a different charge is being refunded.`)] : pick.none ? [context(`Nothing pre-selected: ${pick.none}.`)] : [];
    return {
      type: "modal", callback_id: "succ_decision", private_metadata: meta, title: { type: "plain_text", text: "Approve refund" },
      submit: { type: "plain_text", text: "Record approval" }, close: { type: "plain_text", text: "Cancel" },
      blocks: [head, context("This records the decision only. No money moves here: the agent who escalated is pinged with the page to refund on (Chargebee for a membership.io plan, Stripe for everything else)."),
        // One or more charges: a refund can cover several (the last 3 months, a duplicate and its upsell). The one the
        // escalation is about comes pre-selected and starred, and can be changed (Karleigh, 2026-11-30: "a suggested one
        // first but the option to change it as well").
        ...suggestion,
        { type: "input", block_id: "f_charge", label: { type: "plain_text", text: "Charges to refund" }, hint: { type: "plain_text", text: "Pick every charge being refunded. The amount below covers them together." }, element: { type: "multi_static_select", action_id: "v", placeholder: { type: "plain_text", text: "Pick one or more" }, option_groups, ...(initial.length ? { initial_options: initial } : {}) } },
        // Brandon, 2026-11-26: a "Full amount with 5% fee" choice; one scope checkbox, "Cancel subscription"
        // ("a member doesn't always want to cancel"); no charge reference; a longer partial amount ("some cases we
        // can refund say last 3 months worth").
        { type: "input", block_id: "f_amount_mode", label: { type: "plain_text", text: "Amount" }, element: { type: "radio_buttons", action_id: "v", initial_option: radio("Full amount", "full"), options: [radio("Full amount", "full"), radio("Full amount with 5% fee", "fee"), radio("Partial amount (describe below)", "partial")] } },
        input("f_amount", "Partial amount (or the amount for another charge)", { optional: true, max: 500, placeholder: "e.g. $357, the last 3 months" }),
        { type: "input", block_id: "f_cancel", optional: true, label: { type: "plain_text", text: "Approval scope" }, element: { type: "checkboxes", action_id: "v", options: [{ text: { type: "plain_text", text: "Cancel subscription" }, value: "cancel" }] } },
        input("f_note", "Note (optional; for another charge, describe it here)", { optional: true }),
        ...override],
    };
  }
  if (kind === "deny") {
    return { type: "modal", callback_id: "succ_decision", private_metadata: meta, title: { type: "plain_text", text: isDowngrade(esc) ? "Deny downgrade" : "Deny refund" }, submit: { type: "plain_text", text: "Record denial" }, close: { type: "plain_text", text: "Cancel" },
      blocks: [head, context("This records the decision only. Nothing is sent to the customer."), input("f_reason", "Reason"), ...override] };
  }
  if (kind === "other") {
    const cats = ["Need More Information", "Billing Adjustment", "Upgrade Offer", "Fulfillment", "Exception", "Other"];
    return { type: "modal", callback_id: "succ_decision", private_metadata: meta, title: { type: "plain_text", text: "Other response" }, submit: { type: "plain_text", text: "Send response" }, close: { type: "plain_text", text: "Cancel" },
      blocks: [head,
        { type: "input", block_id: "f_category", optional: true, label: { type: "plain_text", text: "Outcome" }, element: { type: "static_select", action_id: "v", placeholder: { type: "plain_text", text: "Pick one (optional)" }, options: cats.map((c) => ({ text: { type: "plain_text", text: c }, value: c })) } },
        input("f_response", "Response (posted in the thread; the agent is notified)"), ...override] };
  }
  return { type: "modal", callback_id: "succ_decision", private_metadata: meta, title: { type: "plain_text", text: "Re-open review" }, submit: { type: "plain_text", text: "Re-open" }, close: { type: "plain_text", text: "Cancel" },
    blocks: [head, input("f_response", "The new information for Success")] };
}

// One picked charge ("cb|<invoice>|<left>|<cur>" or "st|<acct>|<payment>|<left>|<cur>") as the decision keeps it:
// a readable name ("AI Creator Lab, Aug 20, 2026 (Stripe)"), the refund link, what's refundable, and where the
// subscription is cancelled.
function chargeOf(value, esc) {
  const parts = value.split("|");
  if (parts[0] === "st") {
    const [, acct, id, full, cur] = parts;
    const label = (STRIPE_ACCOUNTS[acct] || { label: acct }).label;
    const list = acct === "mio" ? (esc.facts.mio && esc.facts.mio.payments) : (((esc.facts.stripe && esc.facts.stripe.accounts) || []).find((a) => a.key === acct) || {}).payments;
    const p = (list || []).find((x) => x.id === id);
    const what = acct === "mio" ? productName(p && p.what, LINE[p && p.category]) : productName(p && p.what, label);
    const left = p && p.refunded ? `, ${amt(Number(full), cur)} left of ${amt(p.amount, cur)}` : "";
    return { ref: `${what}${p && p.date ? `, ${fmtDate(p.date)}` : ""}${left} (Stripe)`, link: stripePaymentLink(acct, id), amount: Number(full), currency: cur || "USD", cancelLink: (p && p.cancelLink) || null, cancelLabel: (p && p.cancelLabel) || null };
  }
  const [, id, full, cur] = parts;
  const i = ((esc.facts.chargebee && esc.facts.chargebee.invoices) || []).find((x) => x.id === id);
  const left = i && i.refunded ? `, ${amt(Number(full), cur)} left of ${amt(i.amount, cur)}` : "";
  return { ref: i ? `${i.what || "membership.io plan"}, ${fmtDate(i.date)}${left} (Chargebee)` : `membership.io plan invoice ${id} (Chargebee)`, link: chargebeeInvoiceLink(id), amount: Number(full), currency: cur || "USD", cancelLink: (i && i.cancelLink) || null, cancelLabel: (i && i.cancelLabel) || null };
}

// Read + check a decision modal: { errors } or { decision }.
function readDecision(kind, values, esc) {
  const v = (b) => { const x = values[b] && values[b].v; return x ? (x.value != null ? String(x.value).trim() : x.selected_option ? x.selected_option.value : null) : null; };
  const errors = {};
  const d = { action: kind, override_reason: v("f_override") || null };
  if (kind === "approve" && isDowngrade(esc)) {
    const plan = v("f_plan"), timing = v("f_timing");
    if (!plan) errors.f_plan = "Pick the plan they move to.";
    if (!timing) errors.f_timing = "Pick when the downgrade happens.";
    const renews = renewalDate(esc.facts);
    const curPlan = esc.facts.chargebee && esc.facts.chargebee.ok && esc.facts.chargebee.plan;
    d.category = PLAN_NAME[plan] || plan || null;
    d.scope = timing === "now" ? "now" : "renewal";
    d.amount_note = timing === "now" ? "now, with credit for the unused time" : `at renewal${renews ? ` on ${renews}` : ""}`;
    d.charge_ref = "the subscription in Chargebee";
    d.refund_link = (curPlan && curPlan.link) || null;
    d.comment = v("f_note") || null;
    d.status_to = "downgrade_approved";
  } else if (kind === "approve") {
    const mode = v("f_amount_mode") || "full", partial = v("f_amount") || "", note = v("f_note");
    // One or more charges (Brandon, 2026-11-26: a single pick "only covers one case, one charge gets refunded").
    const x = values.f_charge && values.f_charge.v;
    const picked = !x ? [] : x.selected_options ? x.selected_options.map((o) => o.value) : x.selected_option ? [x.selected_option.value] : [];
    if (!picked.length) errors.f_charge = "Pick the charge, or charges, to refund.";
    // The partial amount is words or a figure: "$357, the last 3 months" has a dollar figure, checked against the
    // charges; "last 3 months worth" has none (the "3" isn't money), so whoever refunds works it out.
    const num = moneyIn(partial);
    const plain = /^\s*\$?\s*[\d,]+(\.\d{1,2})?\s*$/.test(partial);
    if (num != null && !(num > 0)) errors.f_amount = "Enter an amount like $59.50, or describe it.";
    const sel = values.f_cancel && values.f_cancel.v && values.f_cancel.v.selected_options;
    d.scope = sel && sel.some((o) => o.value === "cancel") ? CANCEL_SCOPE : null;
    const other = picked.includes("other");
    const items = picked.filter((p) => p !== "other").map((p) => chargeOf(p, esc));
    const curs = [...new Set(items.map((c) => c.currency))];
    if (curs.length > 1) errors.f_charge = "Pick charges in one currency.";
    const full = round2(items.reduce((t, c) => t + c.amount, 0));
    const cur = curs[0] || "USD";
    d.currency = cur;
    d.comment = note || null;
    if (other) {
      if (!note) errors.f_note = "Describe the other charge: account, date and amount.";
      if (!partial) errors.f_amount = items.length ? "Another charge isn't listed: enter the total to refund." : "Enter the amount to refund for that charge.";
    }
    if (items.length === 1 && !other) { d.charge_ref = items[0].ref; d.refund_link = items[0].link; }
    else if (!items.length) { d.charge_ref = note || "another charge"; d.refund_link = null; d.comment = null; }
    else {
      d.charge_ref = [...items.map((c) => c.ref), ...(other ? [note || "another charge"] : [])].join("; ");
      d.refund_link = items[0].link;
      d.charges = items.map((c) => ({ ref: c.ref, link: c.link, amount: c.amount, currency: c.currency, cancelLink: c.cancelLink, cancelLabel: c.cancelLabel }));
    }
    if (d.scope === CANCEL_SCOPE && items[0] && items[0].cancelLink) { d.cancel_link = items[0].cancelLink; d.cancel_label = items[0].cancelLabel; }
    if (mode === "partial" || other) {
      if (!partial) errors.f_amount = errors.f_amount || "Describe the partial amount, e.g. $357, the last 3 months.";
      else if (num != null && items.length && !other && num > full) errors.f_amount = `More than the charge${items.length > 1 ? "s" : ""} (${amt(full, cur)}).`;
      d.amount = num; d.amount_note = plain ? null : partial || null;
    } else if (mode === "fee") {
      // The customer gets the charges back less a 5% fee.
      const fee = round2(full * 0.05);
      d.amount = round2(full - fee);
      d.amount_note = `full ${amt(full, cur)} minus 5% fee of ${amt(fee, cur)}`;
    } else d.amount = full;
    d.status_to = "refund_approved";
  } else if (kind === "deny") {
    d.comment = v("f_reason"); if (!d.comment) errors.f_reason = "A reason is required.";
    d.status_to = isDowngrade(esc) ? "downgrade_denied" : "refund_denied";
  } else if (kind === "other") {
    d.comment = v("f_response"); if (!d.comment) errors.f_response = "A response is required.";
    d.category = v("f_category") || null;
    d.status_to = d.category === "Need More Information" ? "more_info" : "alternative";
  } else {
    d.comment = v("f_response"); if (!d.comment) errors.f_response = "Add the new information.";
    d.status_to = "pending_review";
  }
  if (STATUS[esc.status] && STATUS[esc.status].final && kind !== "reopen" && !d.override_reason) errors.f_override = "Say why the earlier decision changes.";
  return Object.keys(errors).length ? { errors } : { decision: d };
}

// ---- decisions written as thread replies (successReplies.js; Brandon, 2026-12-22) ----
// The charges Grok picks from, newest first (at most 12), in the order it numbers them back.
const replyCandidates = (esc) => [...refundCandidates(esc)].sort((a, b) => b.date - a.date).slice(0, 12);
// Grok's reading of the decider's reply → the record a button click makes (status_to and its details), or null for
// "none". `text` is the reply itself, kept as the decision's note: the decider's own words, not the model's summary.
const REPLY_WHEN = { now: "now", renewal: null, unknown: "when isn't said; see the reply" };
function replyDecision(v, esc, { text = "" } = {}) {
  if (!v || !v.decision || v.decision === "none") return null;
  const words = clip(text, 700) || null;
  const d = { status_to: v.decision, comment: words, via: "thread" };
  if (v.decision === "refund_approved") {
    const cands = replyCandidates(esc);
    let picked = v.charges.map((n) => cands[n - 1]).filter(Boolean).map((c) => c.value);
    if (!picked.length && v.amount) picked = matchCharges([{ amount: v.fee ? round2(v.amount / 0.95) : v.amount }, { amount: v.amount }], cands).slice(0, 1);
    const items = picked.map((x) => chargeOf(x, esc));
    const cur = (items[0] && items[0].currency) || "USD";
    const full = round2(items.reduce((t, c) => t + c.amount, 0));
    d.action = "approve";
    d.currency = cur;
    if (v.amount) { d.amount = v.amount; d.amount_note = v.fee ? (items.length ? `full ${amt(full, cur)} minus 5% fee` : "minus the 5% fee") : null; }
    else if (v.fee && items.length) { const fee = round2(full * 0.05); d.amount = round2(full - fee); d.amount_note = `full ${amt(full, cur)} minus 5% fee of ${amt(fee, cur)}`; }
    else if (items.length) d.amount = full;
    else d.amount_note = v.fee ? "minus the 5% fee; amount not given" : "amount not given";
    if (items.length === 1) { d.charge_ref = items[0].ref; d.refund_link = items[0].link; }
    else if (items.length > 1) {
      d.charge_ref = items.map((c) => c.ref).join("; ");
      d.refund_link = items[0].link;
      d.charges = items.map((c) => ({ ref: c.ref, link: c.link, amount: c.amount, currency: c.currency, cancelLink: c.cancelLink, cancelLabel: c.cancelLabel }));
    } else { d.charge_ref = "the charge in the reply"; d.refund_link = null; }
    if (v.cancel) {
      d.scope = CANCEL_SCOPE;
      if (items[0] && items[0].cancelLink) { d.cancel_link = items[0].cancelLink; d.cancel_label = items[0].cancelLabel; }
    }
    return withLinks(d, esc);
  } else if (v.decision === "downgrade_approved") {
    const id = v.downgrade_to || planIdOf(esc.draft && esc.draft.downgrade_to);
    const curPlan = esc.facts.chargebee && esc.facts.chargebee.ok && esc.facts.chargebee.plan;
    const renews = renewalDate(esc.facts);
    d.action = "approve";
    d.category = PLAN_NAME[id] || "the plan in the reply";
    d.scope = v.timing === "unknown" ? null : v.timing;
    d.amount_note = REPLY_WHEN[v.timing] || `at renewal${renews ? ` on ${renews}` : ""}`;
    d.charge_ref = "the subscription in Chargebee";
    d.refund_link = (curPlan && curPlan.link) || null;
    return withLinks(d, esc);
  } else if (v.decision === "refund_denied" || v.decision === "downgrade_denied") {
    d.action = "deny";
  } else {
    d.action = "other";
    d.category = v.decision === "more_info" ? "Need More Information" : v.category || "Other response";
  }
  return d;
}

// Every approval read from a reply carries direct links (Brandon, 2026-12-23: "When Karleigh approves via message the
// thread should ping the person with direct links to where they need to proceed with cancellation or refunds"). No
// matched charge: the customer in Chargebee, where the charge is found. A cancel or downgrade with no link: the live
// plan's subscription, else the customer. Only for reply decisions: a button decision names its charge itself.
function withLinks(d, esc) {
  if (!d || d.via !== "thread" || d.action !== "approve") return d;
  const cb = esc.facts && esc.facts.chargebee;
  const plan = cb && cb.ok && cb.plan && cb.plan.link ? cb.plan : null;
  const cust = cb && cb.ok ? (cb.customers || []).find((c) => c.url) : null;
  const custText = cust ? `${cust.name || cust.email || "the customer"} in Chargebee` : null;
  const out = { ...d };
  if (out.status_to === "refund_approved" && !out.refund_link && !chargesOf(out) && cust) {
    out.refund_link = cust.url;
    out.charge_ref = `${custText} (find the charge there)`;
  }
  if (out.status_to === "downgrade_approved" && !out.refund_link && cust) { out.refund_link = cust.url; out.charge_ref = custText; }
  if (out.scope === CANCEL_SCOPE && !out.cancel_link && !chargesOf(out)) {
    if (plan) { out.cancel_link = plan.link; out.cancel_label = `${plan.name || "membership.io plan"} subscription (Chargebee)`; }
    else if (cust) { out.cancel_link = cust.url; out.cancel_label = custText; }
  }
  return out;
}

// ---- HubSpot private notes (PRD 9) ----
const esc_ = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// A HubSpot note's content: a title and the same labelled lines as the Slack reply, the Slack link, the warning.
function noteContent(kind, esc, decision) {
  const p = templateParts(esc);
  if (kind === "posted") {
    return { title: `Escalated to Success (${esc.id})`, entries: [{ label: "Customer request", text: p.request || "not given" }, { label: "Review requested", text: p.review || "not given" }, { label: "Escalated by", user: esc.initiator }] };
  }
  const { title, entries } = decisionEntries(decision);
  return { title: `${title} (${esc.id})`, entries };
}
const INTERNAL = "Internal: never share spend or approval details with the customer.";
function noteHtml(kind, esc, { decision = null, names = {}, permalink = null } = {}) {
  const who = (id) => names[id] || id;
  const link = permalink || esc.permalink;
  const { title, entries } = noteContent(kind, esc, decision);
  const val = (e) => (e.user ? esc_(who(e.user)) : e.url ? `<a href="${esc_(e.url)}">${esc_(e.text)}</a>` : esc_(e.text));
  return [
    `<p><b>${esc_(title)}</b></p>`,
    ...entries.map((e) => (e.items
      ? `<p><b>${esc_(e.label)}:</b><br>${e.items.map((i) => `• ${val(i)}${i.after ? esc_(i.after) : ""}`).join("<br>")}</p>`
      : `<p><b>${esc_(e.label)}:</b> ${e.bold ? `<b>${val(e)}</b>` : val(e)}${e.after ? esc_(e.after) : ""}</p>`)),
    ...(link ? [`<p><a href="${esc_(link)}">Open the escalation in Slack</a></p>`] : []),
    `<p><i>${INTERNAL}</i></p>`,
  ].join("");
}
module.exports = { withLinks, replyDecision, replyCandidates, CANCEL_SCOPE, isDowngrade, lossFor, targetPlans, downgradeBlocks, planIdOf, barColor, CHECKED_COLOR, suggestedCharges, refundCandidates, featureRows, previewReply, payerLine, duplicateReply, fixPeriod, narrate, narrativePrompt, parseNarrative, templateParts, billingParts, plainLines, loadingView, messageView, previewView, duplicateView, postMessage, summaryBlocks, composeReason, mrkdwnSafe, decisionView, readDecision, decisionLine, decisionReply, decisionEntries, paymentRows, subscriptionRows, usageRows, noteHtml, ownWords, etTime, clip };
