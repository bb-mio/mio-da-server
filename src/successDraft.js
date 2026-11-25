"use strict";
// successDraft: the words and the Slack views of a Success escalation (PRD "Digital Assistant |
// Success Escalation Workflow" v1.0, sections 6-8).
// - narrate(): the model writes ONLY the narrative fields (issue, customer request, reason, review
//   requested) from the correspondence; every figure comes from successFacts.
// - templateParts(): the Success team's escalation format, filled from facts + narrative.
// - previewView / postBlocks / decision modals / noteHtml: what people see.
const { STATUS } = require("./successStore");
const { money, fmtDate, fmtMs, stripePaymentLink, chargebeeInvoiceLink, STRIPE_ACCOUNTS, MIO_LABEL } = require("./successFacts");

const clip = (s, n) => { const t = String(s || "").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const noDash = (s) => String(s || "").replace(/\s*[—–]\s*/g, ", ");
const bullets = (lines) => lines.filter(Boolean).map((l) => `• ${l}`).join("\n");
const section = (text) => ({ type: "section", text: { type: "mrkdwn", text: clip(text, 2990) } });
const context = (text) => ({ type: "context", elements: [{ type: "mrkdwn", text: clip(text, 2990) }] });
const etTime = (ms) => new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

// ---- billing lines (shared by the template, the preview and the model's facts) ----
function cbMissing(cb) {
  if (!cb) return "_Unknown (no customer email to check)_";
  if (!cb.ok) return `_Unknown (Chargebee unavailable${cb.error ? `: ${cb.error}` : ""})_`;
  if (cb.notFound) return "_Not found in Chargebee_";
  return null;
}
function billingParts(f) {
  const cb = f.chargebee, st = f.stripe, miss = cbMissing(cb);
  const plan = miss || (cb.plan ? cb.plan.label : "_No subscription on file_");
  const net = miss || Object.keys(cb.net).map((c) => `${money(cb.net[c], c)} net (${money(cb.gross[c] || 0, c)} paid, ${money(cb.refunded[c] || 0, c)} refunded; Chargebee invoices, all time, ${cb.customers.length} customer${cb.customers.length === 1 ? "" : "s"})`).join("; ") || `${money(0)} (no paid invoices)`;
  const lastDates = (l) => { const inv = fmtDate(l.invoiceDate), out = [`invoiced ${inv}`]; if (l.paidAt && fmtDate(l.paidAt) !== inv) out.push(`paid ${fmtDate(l.paidAt)}`); if (l.paymentDate && fmtDate(l.paymentDate) !== fmtDate(l.paidAt || l.invoiceDate)) out.push(`payment ${fmtDate(l.paymentDate)}`); return out.join(", "); };
  const last = miss || (cb.last ? `${money(cb.last.amount, cb.last.currency)} on ${fmtDate(cb.last.paymentDate || cb.last.paidAt || cb.last.invoiceDate)}, invoice ${cb.last.invoice} (${lastDates(cb.last)})` : "_No successful charge found_");
  const renewal = miss || (cb.renewal || "_Not found_");
  let stripe;
  if (!st) stripe = "_Unknown (Stripe not checked)_";
  else if (!st.ok) stripe = "_Unknown (Stripe lookup unavailable)_";
  else {
    stripe = st.accounts.map((a) => `${a.label} ${money(a.net)} net (${a.charges} payment${a.charges === 1 ? "" : "s"}${a.lastAt ? `, last ${fmtMs(a.lastAt)}` : ""})`).join("; ") + `, USD; accounts checked: ${st.accounts.map((a) => a.label).join(", ")}`;
    if (st.partial.length || st.errors.length) stripe += ". *Partial: the lookup was incomplete*";
  }
  const tme = st ? (st.ok ? `${st.tme.status} (${st.tme.evidence})` : "Unverified (Stripe lookup unavailable)") : "_Unknown (Stripe not checked)_";
  const history = miss ? [] : [...cb.coupons.map((c) => c.line), ...cb.history];
  // The Membership.io Stripe account (null when it wasn't checked): Creator Lab, direct sales, failures, disputes.
  const mio = f.mio;
  let creatorLab = null, mioNet = null, mioPayments = [], failed = [], disputes = [];
  if (mio && !mio.ok) creatorLab = mioNet = "_Unknown (Membership.io Stripe lookup unavailable)_";
  else if (mio) {
    creatorLab = mio.creatorLab ? `${mio.creatorLab.line}${mio.creatorLab.link ? ` (<${mio.creatorLab.link}|Stripe>)` : ""}` : "Not found";
    const cats = Object.entries(mio.byCategory).filter(([, v]) => v).map(([k, v]) => `${MIO_LABEL[k] || k} ${money(v)}`);
    mioNet = mio.payments.length ? `${money(mio.netUsd)} net, refunds taken off${cats.length ? ` (${cats.join(", ")})` : ""}` : "None";
    if (mio.partial || mio.errors.length) mioNet += ". *Partial: the lookup was incomplete*";
    mioPayments = mio.payments.slice(0, 4).map((p) => `${fmtDate(p.date)}: ${money(p.amount, p.currency)} ${p.what || "payment"}${p.refunded ? (p.refundable ? `, ${money(p.refunded, p.currency)} refunded` : ", fully refunded") : ""}${p.disputed ? ", DISPUTED" : ""}, Stripe payment ${p.id} (<${p.link}|Stripe>)`);
    failed = mio.failed.map((x) => `${fmtDate(x.date)}: ${money(x.amount, x.currency)} ${x.what} failed: ${x.reason} (<${x.link}|Stripe>)`);
    disputes = mio.disputes.map((x) => `${money(x.amount, x.currency)} ${x.reason}, ${x.status}${x.dueBy ? `, evidence due ${fmtDate(x.dueBy)}` : ""} (<${x.link}|Stripe>)`);
    if (!disputes.length && mio.disputedCharges) disputes = [`${mio.disputedCharges} disputed payment${mio.disputedCharges === 1 ? "" : "s"}: see the payment page in Stripe`];
  }
  return { plan, net, last, renewal, stripe, tme, history, products: st && st.ok ? st.products : [], addons: cb && cb.addons ? cb.addons : [], dues: cb && cb.dues ? cb.dues : null, creatorLab, mioNet, mioPayments, failed, disputes };
}
// Plain text for the model: no Slack links, bold or italics. An underscore inside a word stays (pi_3Ab…,
// insufficient_funds); only italic markers at a word's edge go.
const noLinks = (l) => l.replace(/\s*\(<https?:[^|>]+\|[^>]+>\)/g, "").replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2").replace(/\*/g, "").replace(/(?<!\w)_|_(?!\w)/g, "");
const plainLines = (f) => {
  const b = billingParts(f);
  return [
    `Current plan: ${b.plan}`, `Membership.io lifetime net paid: ${b.net}`, `Last successful charge: ${b.last}`, `Subscription / renewal: ${b.renewal}`, `TME+ status: ${b.tme}`, `Other TME lifetime net paid (Stripe): ${b.stripe}`,
    ...(b.products.length ? [`Other TME products: ${b.products.join("; ")}`] : []),
    ...(b.history.length ? ["Billing history (newest first):", ...b.history.map((h) => `  ${h}`)] : []),
    ...(b.creatorLab != null ? [`Creator Lab (Membership.io Stripe): ${b.creatorLab}`] : []),
    ...(b.mioNet != null ? [`Membership.io Stripe paid outside Chargebee: ${b.mioNet}`] : []),
    ...(b.mioPayments.length ? ["Membership.io Stripe payments outside Chargebee (newest first):", ...b.mioPayments.map((h) => `  ${h}`)] : []),
    ...(b.failed.length ? ["Failed payments (Stripe's reason):", ...b.failed.map((h) => `  ${h}`)] : []),
    ...(b.disputes.length ? ["Disputes:", ...b.disputes.map((h) => `  ${h}`)] : []),
  ].map(noLinks);
};

// ---- the narrative (model) ----
function narrativePrompt({ facts, dossier = "", note = "" }) {
  const conv = facts.correspondence.slice(-10).map((m) => `[${m.who === "customer" ? "CUSTOMER" : "OUR TEAM"}, ${m.at ? new Date(m.at).toISOString().slice(0, 10) : "date unknown"}, ${m.from}]\n${m.text.slice(0, 1800)}`).join("\n\n");
  return [
    "You write the narrative parts of a Success team escalation for membership.io support. Reply with ONLY one JSON object, no other text:",
    '{"issue": "", "request": "", "reason": "", "review_requested": "", "request_type": "refund|cancellation|upgrade|billing_adjustment|app_entitlement|other", "customer_asked_for_refund": false}',
    "",
    "- issue: a short noun phrase (max 8 words) that completes \"Escalating <name>'s ___ for review\", e.g. \"refund request after the annual renewal\".",
    "- request: a neutral, concise account of what the CUSTOMER actually asked for, and any relevant reply from our team. Only from the correspondence. Say who said what (\"The customer says...\", \"Our team replied...\").",
    "- reason: why this needs Success judgment. Facts first, then open questions, each starting \"Open question:\".",
    "- review_requested: the specific decision(s) Success needs to make. For a refund, name the charge (amount, date, invoice) exactly as BILLING FACTS gives it.",
    "Rules: never attribute a refund request the customer didn't make; customer_asked_for_refund is true only if they asked for money back. Use only numbers, dates, coupon and plan names, and billing periods (monthly or yearly) that appear in BILLING FACTS or the correspondence; never invent or calculate one, and never call a monthly plan annual. Don't say a discount applies to future renewals unless BILLING FACTS says so. A one-time or expired coupon followed by a full-price charge is not a pricing error by itself. INTERNAL ANALYSIS is our team's conclusions, not the customer's words. Plain sentences, no markdown, no em dashes. Each field under 700 characters.",
    "",
    `TICKET: ${facts.ticket.subject || "(no subject)"} (stage: ${facts.ticket.stage || "unknown"})`,
    `CUSTOMER: ${facts.name || "name unknown"} <${facts.email || "email unknown"}>`,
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

function parseNarrative(out) {
  const s = String(out || "");
  const a = s.indexOf("{"), z = s.lastIndexOf("}");
  if (a < 0 || z <= a) return null;
  let j;
  try { j = JSON.parse(s.slice(a, z + 1)); } catch { return null; }
  const str = (k, n) => clip(noDash(typeof j[k] === "string" ? j[k] : ""), n);
  const r = { issue: str("issue", 80), request: str("request", 2800), reason: str("reason", 2800), review_requested: str("review_requested", 2800), request_type: String(j.request_type || "other"), customer_asked_for_refund: j.customer_asked_for_refund === true };
  return r.issue && r.request ? r : null;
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
    if (r) return { ...r, issue: fixPeriod(r.issue, facts) };
    log("success draft: the model's reply wasn't usable JSON");
  } catch (e) { log(`success draft: model failed: ${e.message}`); }
  const lastCustomer = [...facts.correspondence].reverse().find((m) => m.who === "customer");
  return {
    issue: clip(facts.ticket.subject || "support request", 80),
    request: lastCustomer ? clip(`The customer wrote: "${lastCustomer.text.replace(/\s+/g, " ")}"`, 1200) : "",
    reason: "", review_requested: "", request_type: "other", customer_asked_for_refund: false, aiFailed: true,
  };
}

// ---- the template (PRD 7) ----
function templateParts(esc) {
  const f = esc.facts, d = esc.draft, b = billingParts(f);
  const name = f.name || "Unknown name";
  const details = [
    `*Name:* ${f.name || "_Not found_"}`,
    `*Email:* ${f.email || "_Not found_"}`,
    `*HubSpot Ticket:* <${f.ticket.url}|View Ticket>`,
    `*Current Plan:* ${b.plan}`,
    `*TME+ Status:* ${b.tme}`,
    b.creatorLab != null ? `*Creator Lab:* ${b.creatorLab}` : null,
    b.products.length ? `*Other TME Products:* ${b.products.join("; ")}` : null,
    b.addons.length ? `*Add-ons:* ${b.addons.join(", ")}` : null,
    b.dues ? `*Outstanding dues:* ${b.dues}` : null,
  ];
  const billing = [
    `*Membership.io Lifetime Net Paid:* ${b.net}`,
    `*Other TME Lifetime Net Paid (Stripe):* ${b.stripe}`,
    b.mioNet != null ? `*Membership.io Stripe, Paid Outside Chargebee (Creator Lab, workshops, V3):* ${b.mioNet}` : null,
    b.mioPayments.length ? `*Recent Membership.io Stripe Payments:* ${b.mioPayments.join("; ")}` : null,
    `*Last Successful Charge:* ${b.last}`,
    `*Current Subscription / Renewal:* ${b.renewal}`,
    b.failed.length ? `*Failed Payments (Stripe's reason):* ${b.failed.join("; ")}` : null,
    b.disputes.length ? `*Disputes:* ${b.disputes.join("; ")}` : null,
  ];
  const history = b.history.length ? `*Relevant Billing History:*\n${b.history.slice(0, 10).map((h) => `   ◦ ${h}`).join("\n")}` : "";
  const notes = [...f.warnings.map((w) => `⚠️ ${w}`), ...f.verification];
  return { name, issue: d.issue || "request", details, billing, history, request: d.request, reason: d.reason, review: d.review_requested, sources: f.sources.join("; "), notes };
}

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
  blocks.push(section(`*${clip(`Success Team Escalation | ${p.name}`, 200)}*\n\n*Customer Details:*\n${bullets(p.details)}`));
  blocks.push(section(`*Billing and Customer History:*\n${bullets(p.billing)}${p.history ? `\n${p.history}` : ""}`));
  blocks.push({ type: "divider" });
  blocks.push(input("f_issue", "Issue / request (completes \"Escalating <name>'s ___ for review\")", p.issue, { multiline: false, max: 120 }));
  blocks.push(input("f_request", "Customer Request", p.request));
  blocks.push(input("f_reason", "Reason for Escalation", p.reason));
  blocks.push(input("f_review", "Success Team Review Requested", p.review, { hint: "For a refund, name the charge: amount, date, invoice." }));
  if (esc.facts.needsConfirm) {
    blocks.push({ type: "input", block_id: "f_confirm", label: { type: "plain_text", text: "Account match" },
      element: { type: "checkboxes", action_id: "v", options: [{ text: { type: "mrkdwn", text: "I checked the matched accounts (see the notes below) belong to this customer" }, value: "yes" }] } });
  }
  if (mode === "update") blocks.push(input("f_update_reason", "What changed? (posted in the escalation thread)", "", { max: 1000 }));
  const notes = p.notes.length ? `\n${bullets(p.notes)}` : "";
  blocks.push(context(`*Source / Verification Notes:* ${p.sources}${notes}`));
  return {
    type: "modal", callback_id: "success_post", private_metadata: JSON.stringify({ draftId }),
    title: { type: "plain_text", text: "Success escalation" },
    submit: { type: "plain_text", text: mode === "update" ? "Update escalation" : "Post escalation" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: blocks.slice(0, 100),
  };
}

// Already escalated (PRD 6): update the existing one, or create a new one with a reason.
function duplicateView({ existing, ticketId, test, card, source }) {
  const s = STATUS[existing.status] || { label: existing.status, emoji: "" };
  return {
    type: "modal", callback_id: "success_dup", private_metadata: JSON.stringify({ ticketId, test: !!test, existingId: existing.id, card, source }),
    title: { type: "plain_text", text: "Already escalated" },
    submit: { type: "plain_text", text: "Continue" }, close: { type: "plain_text", text: "Cancel" },
    blocks: [
      section(`This ticket was escalated to Success ${fmtMs(existing.created_at)} by <@${existing.initiator}>: ${s.emoji} *${s.label}*${existing.permalink ? ` · <${existing.permalink}|View escalation>` : ""}.`),
      { type: "input", block_id: "f_choice", label: { type: "plain_text", text: "What do you want to do?" },
        element: { type: "radio_buttons", action_id: "v", initial_option: { text: { type: "plain_text", text: "Update the existing escalation" }, value: "update" },
          options: [{ text: { type: "plain_text", text: "Update the existing escalation" }, value: "update" }, { text: { type: "plain_text", text: "Create a new escalation" }, value: "new" }] } },
      { type: "input", block_id: "f_new_reason", optional: true, label: { type: "plain_text", text: "Reason for a new escalation (required for a new one)" },
        element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 1000 } },
    ],
  };
}

// ---- the post in #8-mio-success-questions (PRD 7, 8) ----
// "Chargebee invoice 105041" / "Stripe payment pi_…", from the refund link itself.
function refundLabel(link) {
  const id = decodeURIComponent(String(link || "").split("/").pop() || "");
  return /chargebee\.com/i.test(link) ? `Chargebee invoice ${id}` : `Stripe payment ${id}`;
}
function decisionLine(d) {
  const who = `<@${d.actor}>`;
  const over = d.override_reason ? ` (changed the earlier decision: ${d.override_reason})` : "";
  if (d.action === "approve") return `🟢 ${who} approved a refund of ${money(d.amount, d.currency || "USD")} for ${d.charge_ref}${d.scope ? `. Scope: ${d.scope}` : ""}${d.comment ? `. Note: ${d.comment}` : ""}${over}. Status: refund approved, pending processing.${d.refund_link ? ` Refund here: <${d.refund_link}|${refundLabel(d.refund_link)}>.` : ""} No money has moved; the refund is processed separately.`;
  if (d.action === "deny") return `🔴 ${who} denied the refund. Reason: ${d.comment}${over}`;
  if (d.action === "other") return `${d.status_to === "more_info" ? "🟠" : "🔵"} ${who}${d.category ? ` (${d.category})` : ""}: ${d.comment}${over}`;
  if (d.action === "reopen") return `↩️ ${who} re-opened the review: ${d.comment}`;
  if (d.action === "update") return `🔄 ${who} updated the escalation: ${d.comment}`;
  return `${who}: ${d.action}${d.comment ? ` (${d.comment})` : ""}`;
}

// The thread reply when a refund is approved (Brandon, 2026-11-25): the agent who escalated is pinged with
// the page to refund on, Chargebee for a membership.io plan payment, Stripe for everything else.
function approvedReply(esc, d) {
  const head = d.refund_link
    ? `<@${esc.initiator}> Approved - Refund here: <${d.refund_link}|${refundLabel(d.refund_link)}>`
    : `<@${esc.initiator}> Approved - Refund here: no direct link for this charge, find it in Chargebee or Stripe`;
  const over = d.override_reason ? ` (changed the earlier decision: ${d.override_reason})` : "";
  return `${head}\n${money(d.amount, d.currency || "USD")} of ${d.charge_ref}, approved by <@${d.actor}>${d.scope ? `. Scope: ${d.scope}` : ""}${d.comment ? `. Note: ${d.comment}` : ""}${over}.`;
}

function postBlocks(esc, decisions = []) {
  const p = templateParts(esc);
  const s = STATUS[esc.status] || { label: esc.status, emoji: "⚪" };
  const blocks = [];
  if (esc.test) blocks.push(context("🧪 *TEST escalation in your DMs.* Nothing is written to HubSpot; the HubSpot notes it would write are shown in the thread. You can decide it yourself."));
  blocks.push({ type: "header", text: { type: "plain_text", text: clip(`Success Team Escalation | ${p.name} | ${p.issue}`, 150), emoji: true } });
  blocks.push(section(`Hi Karleigh and Success Team,\n\nEscalating ${p.name}'s ${p.issue} for review.`));
  blocks.push(section(`*Customer Details:*\n${bullets(p.details)}`));
  blocks.push(section(`*Billing and Customer History:*\n${bullets(p.billing)}`));
  if (p.history) blocks.push(section(p.history));
  blocks.push(section(`*Customer Request:*\n${p.request || "_Not provided_"}`));
  blocks.push(section(`*Reason for Escalation:*\n${p.reason || "_Not provided_"}`));
  blocks.push(section(`*Success Team Review Requested:*\n${p.review || "_Not provided_"}`));
  blocks.push(context(`*Source / Verification Notes:* ${p.sources}${p.notes.length ? `\n${bullets(p.notes)}` : ""}`));
  blocks.push({ type: "divider" });
  blocks.push(context(`${s.emoji} *${s.label}* · ${esc.id} · escalated by <@${esc.initiator}> · data as of ${etTime(esc.snapshot_at || esc.created_at)}`));
  const shown = decisions.filter((d) => d.action !== "update").slice(-6);
  if (shown.length) blocks.push(context(`*Decision history:*\n${shown.map((d) => `${etTime(d.at)}: ${decisionLine(d)}`).join("\n")}`));
  const btn = (text, action_id, style) => ({ type: "button", text: { type: "plain_text", text, emoji: true }, action_id, value: esc.id, ...(style ? { style } : {}) });
  const actions = [btn("Approve Refund", "succ_approve", "primary"), btn("Deny Refund", "succ_deny", "danger"), btn("Other", "succ_other")];
  if (esc.status === "more_info") actions.push(btn("↩️ Re-open review", "succ_reopen"));
  blocks.push({ type: "actions", block_id: "succ_actions", elements: actions });
  return blocks;
}

// ---- decision modals (PRD 8) ----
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
  if (kind === "approve") {
    // The charges, grouped by where the refund is done. Each shows what's left to refund after earlier refunds;
    // a fully refunded charge isn't offered.
    const opt = (text, value) => ({ text: { type: "plain_text", text: clip(text, 75) }, value });
    const left = (x) => (x.refundable != null ? x.refundable : x.amount);
    const groups = [];
    const inv = ((esc.facts.chargebee && esc.facts.chargebee.invoices) || []).filter((i) => left(i) > 0);
    if (inv.length) groups.push({ label: "Membership.io plan: refund in Chargebee", options: inv.map((i) => opt(`${money(left(i), i.currency)} on ${fmtDate(i.date)} · invoice ${i.id}${i.refunded ? ` (${money(i.refunded, i.currency)} refunded)` : ""}`, `cb|${i.id}|${left(i)}|${i.currency}`)) });
    const stripe = (acct, list, label) => {
      const ok = (list || []).filter((p) => left(p) > 0).slice(0, 10);
      if (ok.length) groups.push({ label, options: ok.map((p) => opt(`${money(left(p), p.currency)} on ${fmtDate(p.date)} · ${p.what || "payment"}${p.refunded ? ` (${money(p.refunded, p.currency)} refunded)` : ""}`, `st|${acct}|${p.id}|${left(p)}|${p.currency}`)) });
    };
    stripe("mio", esc.facts.mio && esc.facts.mio.payments, "Creator Lab and other Membership.io Stripe: refund in Stripe");
    for (const a of (esc.facts.stripe && esc.facts.stripe.accounts) || []) stripe(a.key, a.payments, `${a.label} Stripe: refund in Stripe`);
    groups.push({ label: "Not listed", options: [opt("Another charge (describe below)", "other")] });
    const option_groups = groups.map((g) => ({ label: { type: "plain_text", text: clip(g.label, 75) }, options: g.options }));
    const last = esc.facts.chargebee && esc.facts.chargebee.last;
    const initial = last ? option_groups.flatMap((g) => g.options).find((o) => o.value.startsWith(`cb|${last.invoice}|`)) : null;
    return {
      type: "modal", callback_id: "succ_decision", private_metadata: meta, title: { type: "plain_text", text: "Approve refund" },
      submit: { type: "plain_text", text: "Record approval" }, close: { type: "plain_text", text: "Cancel" },
      blocks: [head, context("This records the decision only. No money moves here: the agent who escalated is pinged with the page to refund on (Chargebee for a membership.io plan, Stripe for everything else)."),
        { type: "input", block_id: "f_charge", label: { type: "plain_text", text: "Charge to refund" }, element: { type: "static_select", action_id: "v", option_groups, ...(initial ? { initial_option: initial } : {}) } },
        { type: "input", block_id: "f_amount_mode", label: { type: "plain_text", text: "Amount" }, element: { type: "radio_buttons", action_id: "v", initial_option: { text: { type: "plain_text", text: "Full amount of that charge" }, value: "full" }, options: [{ text: { type: "plain_text", text: "Full amount of that charge" }, value: "full" }, { text: { type: "plain_text", text: "Partial amount" }, value: "partial" }] } },
        input("f_amount", "Partial amount, or the amount for another charge (USD)", { multiline: false, optional: true, max: 20, placeholder: "e.g. 59.50" }),
        input("f_ref", "Charge reference (needed for another charge, e.g. a Stripe or TME payment)", { multiline: false, optional: true, max: 200 }),
        input("f_scope", "Approval scope (optional)", { multiline: false, optional: true, max: 300, placeholder: "e.g. refund and cancel the subscription" }),
        input("f_note", "Note (optional)", { optional: true }),
        ...override],
    };
  }
  if (kind === "deny") {
    return { type: "modal", callback_id: "succ_decision", private_metadata: meta, title: { type: "plain_text", text: "Deny refund" }, submit: { type: "plain_text", text: "Record denial" }, close: { type: "plain_text", text: "Cancel" },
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

// Read + check a decision modal: { errors } or { decision }.
function readDecision(kind, values, esc) {
  const v = (b) => { const x = values[b] && values[b].v; return x ? (x.value != null ? String(x.value).trim() : x.selected_option ? x.selected_option.value : null) : null; };
  const errors = {};
  const d = { action: kind, override_reason: v("f_override") || null };
  if (kind === "approve") {
    const charge = v("f_charge") || "", mode = v("f_amount_mode") || "full", amtRaw = (v("f_amount") || "").replace(/[$,\s]/g, ""), ref = v("f_ref");
    const amt = amtRaw ? Number(amtRaw) : null;
    if (amtRaw && !(amt > 0)) errors.f_amount = "Enter an amount like 59.50.";
    if (charge === "other") {
      if (!ref) errors.f_ref = "Describe the charge (account, date, amount or Stripe id).";
      if (!amtRaw) errors.f_amount = "Enter the amount to refund for that charge.";
      d.charge_ref = ref || "another charge"; d.amount = amt; d.currency = "USD";
    } else {
      let id, full, cur;
      if (charge.startsWith("st|")) {
        let acct;
        [, acct, id, full, cur] = charge.split("|");
        const list = acct === "mio" ? (esc.facts.mio && esc.facts.mio.payments) : (((esc.facts.stripe && esc.facts.stripe.accounts) || []).find((a) => a.key === acct) || {}).payments;
        const p = (list || []).find((x) => x.id === id);
        d.charge_ref = `${p && p.what ? `${p.what}, ` : ""}${(STRIPE_ACCOUNTS[acct] || { label: acct }).label} Stripe payment ${id}${p && p.date ? ` on ${fmtDate(p.date)}` : ""} (${p && p.refunded ? `${money(Number(full), cur)} left of ${money(p.amount, cur)}` : money(Number(full), cur)})${ref ? `, ${ref}` : ""}`;
        d.refund_link = stripePaymentLink(acct, id);
      } else {
        [, id, full, cur] = charge.split("|");
        const i = ((esc.facts.chargebee && esc.facts.chargebee.invoices) || []).find((x) => x.id === id);
        d.charge_ref = `invoice ${id} (${i && i.refunded ? `${money(Number(full), cur)} left of ${money(i.amount, cur)}` : money(Number(full), cur)})${ref ? `, ${ref}` : ""}`;
        d.refund_link = chargebeeInvoiceLink(id);
      }
      d.currency = cur || "USD";
      if (mode === "partial") {
        if (!amtRaw) errors.f_amount = "Enter the partial amount.";
        else if (amt > Number(full)) errors.f_amount = `More than the charge (${money(Number(full), cur)}).`;
        d.amount = amt;
      } else d.amount = Number(full);
    }
    d.scope = v("f_scope") || null; d.comment = v("f_note") || null;
    d.status_to = "refund_approved";
  } else if (kind === "deny") {
    d.comment = v("f_reason"); if (!d.comment) errors.f_reason = "A reason is required.";
    d.status_to = "refund_denied";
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

// ---- HubSpot private notes (PRD 9) ----
const esc_ = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unSlack = (s) => String(s || "").replace(/<@([A-Z0-9]+)>/g, (m, id) => `@${id}`).replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)").replace(/[*_]/g, "");
function noteHtml(kind, esc, { decision = null, names = {}, permalink = null } = {}) {
  const who = (id) => names[id] || id;
  const link = permalink || esc.permalink;
  const s = STATUS[esc.status] || { label: esc.status };
  const p = templateParts(esc);
  const parts = [];
  if (kind === "posted") {
    parts.push(`<p><b>Success escalation ${esc.id}</b> posted to #8-mio-success-questions by ${esc_(who(esc.initiator))}. Status: ${esc_(s.label)}.</p>`);
    parts.push(`<p><b>Customer request:</b> ${esc_(p.request)}</p><p><b>Review requested:</b> ${esc_(p.review)}</p>`);
  } else if (kind === "updated") {
    parts.push(`<p><b>Success escalation ${esc.id} updated</b> by ${esc_(who(decision.actor))}: ${esc_(decision.comment)}</p>`);
  } else {
    const line = unSlack(decisionLine(decision)).replace(/@([A-Z0-9]{6,})/g, (m, id) => who(id));
    parts.push(`<p><b>Success decision on escalation ${esc.id}:</b> ${esc_(STATUS[decision.status_to] ? STATUS[decision.status_to].label : decision.status_to)}.</p><p>${esc_(line)}</p>`);
    if (decision.refund_link) parts.push(`<p><a href="${esc_(decision.refund_link)}">Refund here: ${esc_(refundLabel(decision.refund_link))}</a></p>`);
  }
  if (link) parts.push(`<p><a href="${esc_(link)}">Open the escalation in Slack</a></p>`);
  parts.push("<p><i>Internal: never share spend or approval details with the customer.</i></p>");
  return parts.join("");
}

module.exports = { fixPeriod, narrate, narrativePrompt, parseNarrative, templateParts, billingParts, plainLines, loadingView, messageView, previewView, duplicateView, postBlocks, decisionView, readDecision, decisionLine, approvedReply, refundLabel, noteHtml, etTime, clip };
