"use strict";
// successFacts: what a Success escalation states, from HubSpot, Chargebee, the Membership.io Stripe
// account (Creator Lab, workshops, V3) and the TME / North Results Stripe accounts (PRD "Digital
// Assistant | Success Escalation Workflow" v1.0, sections 5.1-5.4). Every financial field is computed
// here from billing records, never written by the model. Anything missing or ambiguous is marked
// (Unknown / Not found / Needs verification).
const PORTAL = process.env.HUBSPOT_PORTAL_ID || "23365482";
const STAFF = /@(membership\.io|searchie\.io)\s*$/i;
const LIVE = ["active", "in_trial", "future", "paused", "non_renewing"];
const STRIPE_LIVE = ["active", "trialing", "past_due"];

// Where a person refunds a payment (the DA never does). Brandon, 2026-11-25: "Membership.io refunds happen
// in Chargebee while all other things usually happen in Stripe": a membership.io plan payment links to its
// Chargebee invoice; Creator Lab, workshops, V3, TME and North Results payments link to the Stripe payment.
const STRIPE_ACCOUNTS = { mio: { id: "acct_1F7REYBNy8nQkqEa", label: "Membership.io" }, tme: { id: "acct_1H1zSlHVmxAYi813", label: "TME" }, nr: { id: "acct_1A6ZWcJpvOmB2dKM", label: "North Results" } };
const stripePaymentLink = (acct, id) => (STRIPE_ACCOUNTS[acct] && id ? `https://dashboard.stripe.com/${STRIPE_ACCOUNTS[acct].id}/payments/${encodeURIComponent(id)}` : null);
const cbHost = () => { const s = process.env.CHARGEBEE_SITE || "searchie.chargebee.com"; return s.includes(".") ? s : `${s}.chargebee.com`; };
const chargebeeInvoiceLink = (id) => (id ? `https://${cbHost()}/d/invoices/${encodeURIComponent(id)}` : null);
// Where a cancellation is done (Brandon, 2026-11-26: a "Refund and Cancel" needs a "link to subscription in chargebee
// or stripe"): the subscription the charge belongs to, else the customer's page.
const chargebeeSubscriptionLink = (id) => (id ? `https://${cbHost()}/d/subscriptions/${encodeURIComponent(id)}` : null);
const chargebeeCustomerLink = (id) => (id ? `https://${cbHost()}/d/customers/${encodeURIComponent(id)}` : null);
const MIO_LABEL = { creator_lab: "Creator Lab", v3: "V3 plans", other: "other sales" };

const fmtDate = (unix) => (unix ? new Date(Number(unix) * 1000).toLocaleDateString("en-US", { timeZone: "America/New_York", year: "numeric", month: "short", day: "numeric" }) : null);
const fmtMs = (ms) => (ms ? fmtDate(Math.floor(Number(ms) / 1000)) : null);
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
function money(n, cur = "USD") {
  const s = Math.abs(Number(n || 0)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = Number(n) < 0 ? "-" : "";
  return String(cur || "USD").toUpperCase() === "USD" ? `${sign}$${s}` : `${sign}${s} ${String(cur).toUpperCase()}`;
}
// Money as people read it: "$297", "$6.95" (no ".00").
const amt = (n, cur = "USD") => money(n, cur).replace(/\.00(?= |$)/, "");
const periodLabel = (n, unit) => (!unit ? null : Number(n) > 1 ? `every ${n} ${unit}s` : ({ year: "Yearly", month: "Monthly", week: "Weekly", day: "Daily" }[unit] || unit));

function couponTerm(k) {
  if (!k || k.error) return "term unknown";
  if (k.durationType === "one_time") return "one-time";
  if (k.durationType === "forever") return "recurring, no end";
  if (k.durationType === "limited_period") return `recurring for ${k.durationMonths || "?"} month${Number(k.durationMonths) === 1 ? "" : "s"}`;
  return k.durationType || "term unknown";
}
function couponLabel(k, id) {
  if (!k || k.error) return `coupon ${id} (details unavailable${k && k.error ? `: ${k.error}` : ""})`;
  const off = k.discountType === "percentage" && k.percent != null ? `${k.percent}% off` : k.amount != null ? `${money(k.amount)} off` : "discount";
  return `coupon "${k.name}" (${off}, ${couponTerm(k)})`;
}

// What an invoice was for, as Chargebee names it: the plan line ("Grow Offer Plan (Monthly)", the period from
// the price id grow-notrl-USD-Monthly), else the first line ("Audience To Income Summit - All-Access Pass").
function invoiceWhat(i) {
  const lines = (i.lines || []).filter((l) => l.description);
  const l = lines.find((x) => /plan/i.test(x.entityType)) || lines[0];
  if (!l) return null;
  const per = String(l.entityId || "").match(/(monthly|yearly|annual|quarterly|weekly)$/i);
  return `${l.description}${per ? ` (${per[1][0].toUpperCase()}${per[1].slice(1).toLowerCase()})` : ""}${lines.length > 1 ? ` + ${lines.length - 1} more` : ""}`;
}

// ---- Chargebee (PRD 5.3) ----
function chargebeeFacts(snap) {
  const subs = [...(snap.subscriptions || [])].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const current = subs.find((s) => LIVE.includes(s.status)) || subs[0] || null;
  const others = subs.filter((s) => s !== current);
  const invoices = [...(snap.invoices || [])].sort((a, b) => (a.date || 0) - (b.date || 0));
  const paid = invoices.filter((i) => i.status === "paid");
  const refunds = (snap.credits || []).filter((c) => c.refunded > 0);

  // Lifetime net per currency: payments on paid invoices minus refunds (credit notes refunded).
  const net = {}, gross = {}, refunded = {};
  for (const i of paid) { gross[i.currency] = round2((gross[i.currency] || 0) + i.paid); net[i.currency] = round2((net[i.currency] || 0) + i.paid); }
  for (const c of refunds) { refunded[c.currency] = round2((refunded[c.currency] || 0) + c.refunded); net[c.currency] = round2((net[c.currency] || 0) - c.refunded); }

  const charged = paid.filter((i) => i.paid > 0);
  const when = (i) => i.paymentDate || i.paidAt || i.date || 0;
  const refundedOn = {};
  for (const c of refunds) if (c.invoice) refundedOn[c.invoice] = round2((refundedOn[c.invoice] || 0) + c.refunded);
  const last = charged.slice().sort((a, b) => when(b) - when(a))[0] || null;

  const price = (id) => (snap.itemPrices || {})[id] || null;
  const coupon = (id) => (snap.coupons || {})[id] || null;
  let plan = null, renewal = null, renewalShort = null;
  if (current) {
    const ip = price(current.planItemPriceId);
    const name = (ip && ip.name) || current.planItemPriceId || "Unknown plan";
    const per = periodLabel(current.billingPeriod, current.billingPeriodUnit);
    const regular = ip && ip.price != null ? ip.price : current.planUnitPrice;
    plan = { name, subscriptionId: current.id, period: per, unit: current.billingPeriodUnit || null, every: Number(current.billingPeriod) || 1, status: current.status, regularPrice: regular, currency: current.currency, link: chargebeeSubscriptionLink(current.id), label: `${name}${per ? `, ${per}` : ""}, ${current.status.replace(/_/g, "-")}${regular != null ? ` (plan price ${money(regular, current.currency)})` : ""}` };
    const recurring = current.coupons.map((c) => ({ ...c, k: coupon(c.id) })).filter((c) => c.k && !c.k.error && c.k.durationType !== "one_time" && !(c.k.durationType === "limited_period" && c.appliedCount >= (c.k.durationMonths || 0)));
    if (current.status === "non_renewing") { renewal = `Set to cancel at the end of the term on ${fmtDate(current.currentTermEnd) || "an unknown date"}; no further renewal is scheduled`; renewalShort = `cancels ${fmtDate(current.currentTermEnd) || "at the end of the term"}`; }
    else if (current.status === "cancelled") { renewal = `Cancelled ${fmtDate(current.cancelledAt) || "(date unknown)"}${current.cancelReason ? ` (${current.cancelReason.replace(/_/g, " ")})` : ""}`; renewalShort = `cancelled ${fmtDate(current.cancelledAt) || ""}`.trim(); }
    else if (current.status === "paused") { renewal = `Paused${current.pauseDate ? ` since ${fmtDate(current.pauseDate)}` : ""}${current.resumeDate ? `, resumes ${fmtDate(current.resumeDate)}` : ""}`; renewalShort = `paused${current.resumeDate ? `, resumes ${fmtDate(current.resumeDate)}` : ""}`; }
    else if (current.nextBillingAt) {
      renewal = `Next billing ${fmtDate(current.nextBillingAt)}`;
      renewalShort = `renews ${fmtDate(current.nextBillingAt)}${recurring.length ? " (a coupon still applies)" : ""}`;
      if (recurring.length) renewal += `; ${recurring.map((c) => couponLabel(c.k, c.id)).join(", ")} still applies, so check the renewal amount in Chargebee`;
      else if (regular != null) renewal += ` at the plan price ${money(regular, current.currency)} (no recurring coupon on the subscription)`;
    } else { renewal = `No next billing date (status ${current.status})`; renewalShort = current.status.replace(/_/g, " "); }
  }

  // Coupons seen on the subscription or on invoices, with where they were applied.
  const couponUse = {};
  for (const i of invoices) for (const d of i.discounts) if (d.coupon) {
    const u = couponUse[d.coupon] || (couponUse[d.coupon] = { id: d.coupon, invoices: 0, first: null, last: null, total: 0 });
    u.invoices++; u.total = round2(u.total + d.amount);
    if (!u.first || i.date < u.first) u.first = i.date;
    if (!u.last || i.date > u.last) u.last = i.date;
  }
  for (const s of subs) for (const c of s.coupons) if (!couponUse[c.id]) couponUse[c.id] = { id: c.id, invoices: 0, first: null, last: null, total: 0, onSubscription: true };
  // Each coupon's status (Brandon, 2026-11-26: "Separate table for coupons applied, with status (active, expired),
  // when the coupon expired"): one-time = expired the day it was used; limited = active while it still applies to a
  // live subscription, else expired at its end (apply_till, or first use + its months; the last use if it was
  // removed early); forever = active while the subscription is live.
  const nowS = Math.floor(Date.now() / 1000);
  const addMonths = (unix, n) => { const d = new Date(unix * 1000); d.setUTCMonth(d.getUTCMonth() + Number(n)); return Math.floor(d.getTime() / 1000); };
  const couponStatus = (u, k) => {
    const live = subs.find((x) => LIVE.includes(x.status) && x.coupons.some((c) => c.id === u.id));
    const sc = live && live.coupons.find((c) => c.id === u.id);
    const dt = k && !k.error ? k.durationType : null;
    if (dt === "one_time") return u.invoices ? { status: "Expired", until: u.first } : { status: live ? "Active" : "Expired", until: null };
    if (dt === "limited_period") {
      const end = (sc && sc.applyTill) || (u.first && k.durationMonths ? addMonths(u.first, k.durationMonths) : null);
      const left = !sc || !k.durationMonths || sc.appliedCount < k.durationMonths;
      const active = Boolean(sc) && left && (!end || end > nowS);
      return { status: active ? "Active" : "Expired", until: active ? end : end && end <= nowS ? end : u.last };
    }
    if (dt === "forever") {
      if (live) return { status: "Active", until: null };
      const had = subs.find((x) => x.coupons.some((c) => c.id === u.id));
      return { status: "Expired", until: (had && (had.cancelledAt || had.currentTermEnd)) || u.last };
    }
    return { status: "Unknown", until: null };
  };
  const coupons = Object.values(couponUse).map((u) => {
    const k = coupon(u.id);
    const where = u.invoices ? `applied on ${u.invoices} invoice${u.invoices === 1 ? "" : "s"} (${fmtDate(u.first)}${u.first !== u.last ? ` to ${fmtDate(u.last)}` : ""}), ${money(u.total)} off in total` : "on the subscription, not applied to an invoice yet";
    const off = !k || k.error ? "details unavailable" : k.discountType === "percentage" && k.percent != null ? `${k.percent}% off` : k.amount != null ? `${amt(k.amount)} off` : "discount";
    const short = `"${(k && k.name) || u.id}" ${off}, ${couponTerm(k)}${u.invoices ? `, used ${fmtDate(u.first)}${u.first !== u.last ? ` to ${fmtDate(u.last)}` : ""}` : ", not used yet"}`;
    const st = couponStatus(u, k);
    return { id: u.id, name: (k && k.name) || u.id, off, oneTime: !!(k && k.durationType === "one_time"), term: couponTerm(k), line: `${couponLabel(k, u.id)}: ${where}`, short, status: st.status, until: st.until };
  });

  // History, newest first, consecutive look-alike invoices grouped ("Jun 4 to Oct 4: 5 invoices, $0.00 each").
  const sig = (i) => `${i.status}|${i.paid}|${i.total}|${i.discounts.map((d) => d.coupon || d.type).sort().join(",")}`;
  const groups = [];
  for (const i of invoices) {
    const g = groups[groups.length - 1];
    if (g && g.sig === sig(i)) g.items.push(i); else groups.push({ sig: sig(i), items: [i] });
  }
  const invLine = (g) => {
    const a = g.items[0], z = g.items[g.items.length - 1];
    const disc = a.discounts.filter((d) => d.coupon).map((d) => couponLabel(coupon(d.coupon), d.coupon));
    const status = a.status === "paid" ? (a.paid > 0 ? "paid" : "invoiced, nothing charged") : a.status.replace(/_/g, " ");
    if (g.items.length > 1) return `${fmtDate(a.date)} to ${fmtDate(z.date)}: ${g.items.length} invoices, ${money(a.paid, a.currency)} ${status} each${disc.length ? `, ${disc.join(", ")}` : ""} (invoices ${a.id} to ${z.id})`;
    const dates = [`invoiced ${fmtDate(a.date)}`];
    if (a.paidAt && fmtDate(a.paidAt) !== fmtDate(a.date)) dates.push(`paid ${fmtDate(a.paidAt)}`);
    if (a.paymentDate && fmtDate(a.paymentDate) !== fmtDate(a.paidAt || a.date)) dates.push(`payment ${fmtDate(a.paymentDate)}`);
    return `${fmtDate(a.paymentDate || a.paidAt || a.date)}: ${money(a.status === "paid" ? a.paid : a.total, a.currency)} ${status}${a.status !== "paid" && a.due ? ` (${money(a.due, a.currency)} due)` : ""}${disc.length ? `, ${disc.join(", ")}` : ""}, invoice ${a.id} (${dates.join(", ")})`;
  };
  const history = [
    ...groups.slice().reverse().slice(0, 6).map((g) => ({ at: g.items[g.items.length - 1].date, line: invLine(g) })),
    ...refunds.map((c) => ({ at: c.date, line: `${fmtDate(c.date)}: refund ${money(c.refunded, c.currency)}, credit note ${c.id}${c.invoice ? ` against invoice ${c.invoice}` : ""}${c.reason ? ` (${c.reason.replace(/_/g, " ")})` : ""}` })),
  ].sort((a, b) => (b.at || 0) - (a.at || 0)).map((x) => x.line);

  return {
    ok: true,
    customers: snap.customers || [],
    plan, renewal, renewalShort,
    addons: current ? current.addons.map((a) => `${(price(a.id) || {}).name || a.id}${a.quantity > 1 ? ` x${a.quantity}` : ""}`) : [],
    // The recurring add-ons and the other live subscriptions, for the card's Subscriptions table (Brandon,
    // 2026-11-26: "recurring addons need to be in a table").
    addonList: current ? current.addons.map((a) => {
      const ip = price(a.id) || {};
      const each = ip.price != null ? ip.price : a.quantity ? a.amount / a.quantity : null;
      return { name: ip.name || a.id, quantity: a.quantity || 1, total: a.amount || (each != null ? each * (a.quantity || 1) : null), currency: ip.currency || current.currency, every: ip.period || current.billingPeriod, unit: ip.periodUnit || current.billingPeriodUnit };
    }) : [],
    otherLive: others.filter((s) => LIVE.includes(s.status)).map((s) => {
      const ip = price(s.planItemPriceId) || {};
      const when = s.status === "non_renewing" ? `cancels ${fmtDate(s.currentTermEnd)}` : s.nextBillingAt ? `renews ${fmtDate(s.nextBillingAt)}` : "";
      return { name: ip.name || s.planItemPriceId || s.id, status: s.status, price: ip.price != null ? ip.price : s.planUnitPrice, currency: s.currency, every: s.billingPeriod, unit: s.billingPeriodUnit, when, link: chargebeeSubscriptionLink(s.id) };
    }),
    dues: current && current.dues > 0 ? money(current.dues, current.currency) : null,
    otherSubscriptions: others.map((s) => `${(price(s.planItemPriceId) || {}).name || s.planItemPriceId || s.id} (${s.status.replace(/_/g, " ")}, ${s.id})`),
    net, gross, refunded,
    last: last ? { invoice: last.id, amount: last.paid, currency: last.currency, invoiceDate: last.date, paidAt: last.paidAt, paymentDate: last.paymentDate, subscriptionId: last.subscriptionId } : null,
    coupons, history,
    // What can still be refunded on each recent invoice (paid minus refunded credit notes against it), and its
    // Chargebee page, where a membership.io refund is issued.
    invoices: charged.slice().sort((a, b) => when(b) - when(a)).slice(0, 10).map((i) => {
      const r = refundedOn[i.id] || 0;
      const what = invoiceWhat(i);
      return { id: i.id, amount: i.paid, currency: i.currency, date: when(i), refunded: r, refundable: round2(Math.max(0, i.paid - r)), what, link: chargebeeInvoiceLink(i.id),
        cancelLink: i.subscriptionId ? chargebeeSubscriptionLink(i.subscriptionId) : chargebeeCustomerLink(i.customerId), cancelLabel: i.subscriptionId ? `${what || "membership.io plan"} subscription (Chargebee)` : "the customer in Chargebee" };
    }),
    errors: snap.errors || [],
  };
}

// ---- Stripe across TME and North Results (PRD 5.2), from clientValue's lookup ----
function stripeFacts(self) {
  const s = (self && self.stripe) || null;
  if (!s) return { ok: false, accounts: [], subscriptions: [], tme: { status: "Unverified", evidence: "Stripe lookup unavailable" }, products: [], notes: [], partial: [], errors: [] };
  const accounts = (s.accounts || []).map((a) => ({ key: a.key, label: a.label, net: round2(a.paid), charges: a.charges || 0, customers: a.customers || 0, lastAt: a.lastAt || null, otherCurrency: a.otherCurrency || 0, payments: stripePayments(a.key, a.recent) }));
  const subs = s.subscriptions || [];
  const isTme = (x) => /^(tme|TME)$/.test(String(x.account)) || /membership experience/i.test(String(x.account));
  const mastermind = (x) => /mastermind/i.test(x.product || "");
  const tmeSubs = subs.filter((x) => isTme(x) && !mastermind(x)).sort((a, b) => (b.since || 0) - (a.since || 0));
  const partial = [...(s.partial || [])], errors = [...(s.errors || [])].map(String);
  const incomplete = partial.length || errors.length;
  let tme;
  const live = tmeSubs.find((x) => STRIPE_LIVE.includes(x.status));
  if (live) tme = { status: "Verified active", evidence: `TME Stripe subscription "${live.product}" (${live.status}${live.since ? `, since ${fmtMs(live.since)}` : ""})` };
  else if (tmeSubs.length) tme = { status: "Historical", evidence: `TME Stripe subscription "${tmeSubs[0].product}" (${tmeSubs[0].status}${tmeSubs[0].endedAt ? `, ended ${fmtMs(tmeSubs[0].endedAt)}` : ""})` };
  else if (incomplete) tme = { status: "Unverified", evidence: "the Stripe lookup was incomplete" };
  else tme = { status: "Not found", evidence: "no TME Stripe subscription on the matched profiles" };
  const products = [...new Set(subs.filter((x) => !(live && x === live)).map((x) => `${x.product}${x.status ? ` (${x.status}${STRIPE_LIVE.includes(x.status) ? "" : x.endedAt ? `, ended ${fmtMs(x.endedAt)}` : ""})` : ""}`))];
  const notes = [];
  for (const l of s.linked || []) notes.push(`Stripe ${l.account}: counted a linked profile ${l.email} (${l.reason || "linked"}${l.paid ? `, ${money(l.paid)} net` : ""})`);
  for (const p of s.possible || []) notes.push(`Stripe ${p.account}: possible other profile ${p.email}${p.paid != null ? ` (${money(p.paid)} net)` : ""}, same name only, NOT counted. Needs verification.`);
  for (const c of s.shared || []) notes.push(`Stripe ${c.account}: the card ending ${c.last4} is used by ${c.emails} emails (an agency or VA card?), so its charges were NOT counted`);
  for (const a of accounts) if (a.otherCurrency) notes.push(`Stripe ${a.label}: ${a.otherCurrency} non-USD charge(s) not included in the USD total`);
  return { ok: true, accounts, subscriptions: subs, tme, products, notes, partial, errors, emails: s.emails || [] };
}

// Stripe payments (amounts in cents, from stripeSpend.recentPayments or mioStripe) as the escalation shows
// them: major units, what can still be refunded, and the payment's Stripe page.
function stripePayments(acct, list) {
  return (list || []).map((c) => {
    const id = c.pi || c.id, cents = Number(c.amount || 0), back = Number(c.refunded || 0);
    return { id, charge: c.id, amount: round2(cents / 100), refunded: round2(back / 100), refundable: round2(Math.max(0, cents - back) / 100), currency: String(c.currency || "usd").toUpperCase(), date: c.created || null, what: c.what || c.description || null, category: c.category || null, disputed: Boolean(c.disputed), link: c.link || stripePaymentLink(acct, id), cancelLink: c.cancelLink || null, cancelLabel: c.cancelLabel || null };
  });
}

// ---- the Membership.io Stripe account (mioStripe.facts): Creator Lab, workshops, V3 plans. Chargebee's plan
// payments also run through it (same money as Chargebee's invoices): only their failures are used here. ----
function mioFacts(m) {
  if (!m) return { ok: false, customers: 0, creatorLab: null, payments: [], failed: [], disputes: [], netUsd: 0, byCategory: {}, partial: false, errors: [] };
  // "Member, $297/year, renews Aug 20, 2027" / "Former member, cancelled Mar 2, 2026"
  const subShort = (s) => {
    const price = s.amount != null && s.interval ? `${amt(s.amount / 100, s.currency)}/${s.interval}` : null;
    const state = s.live
      ? (s.cancelAtPeriodEnd ? `cancels ${fmtDate(s.periodEnd)}` : s.periodEnd ? `renews ${fmtDate(s.periodEnd)}` : s.status.replace(/_/g, " "))
      : (s.canceledAt ? `cancelled ${fmtDate(s.canceledAt)}` : s.status.replace(/_/g, " "));
    return [s.live ? "Member" : "Former member", price, state].filter(Boolean).join(", ");
  };
  const cl = m.creatorLab;
  const creatorLab = cl ? { short: subShort(cl), link: cl.link } : (m.byCategory.creator_lab || 0) > 0 ? { short: "No membership, bought workshops or labs", link: null } : null;
  // Each purchase's subscription (same customer and product line, a live one first), for a cancellation link.
  const subFor = (c) => (m.subscriptions || []).filter((s) => s.customer === c.customer && s.category === c.category).sort((a, b) => (Number(b.live) - Number(a.live)) || ((b.created || 0) - (a.created || 0)))[0] || null;
  const customerLink = (id) => ((m.customers || []).find((x) => x.id === id) || {}).link || null;
  const direct = m.charges.filter((c) => c.source === "direct" && c.status === "succeeded").sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 10).map((c) => {
    const s = subFor(c);
    return { ...c, cancelLink: s ? s.link : customerLink(c.customer), cancelLabel: s ? `${s.products.join(" + ") || "subscription"} subscription (Stripe)` : "the customer in Stripe" };
  });
  const failed = m.failed.slice().sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 3).map((c) => ({ date: c.created, amount: round2(c.amount / 100), currency: String(c.currency || "usd").toUpperCase(), what: c.what, reason: String(c.failure.reason || c.failure.code || "no reason given").replace(/_/g, " "), link: c.link }));
  const disputes = m.disputes.map((d) => ({ id: d.id, amount: round2(d.amount / 100), currency: String(d.currency || "usd").toUpperCase(), reason: String(d.reason || "").replace(/_/g, " "), status: String(d.status || "").replace(/_/g, " "), dueBy: d.dueBy, link: d.link }));
  // Live subscriptions, plus a former Creator Lab or V3 membership, for the Subscriptions table.
  const keep = (m.subscriptions || []).filter((s) => s.live);
  for (const s of [m.creatorLab, m.v3Plan]) if (s && !s.live && !keep.some((k) => k.id === s.id)) keep.push(s);
  const subs = keep.map((s) => ({ name: s.products.join(" + ") || "subscription", category: s.category, amount: s.amount != null ? round2(s.amount / 100) : null, currency: String(s.currency || "usd").toUpperCase(), interval: s.interval, status: s.status, live: s.live, periodEnd: s.periodEnd, cancelAtPeriodEnd: s.cancelAtPeriodEnd, ended: s.endedAt || s.canceledAt || null, link: s.link }));
  return {
    ok: true, customers: m.customers.length, creatorLab, subs, payments: stripePayments("mio", direct), failed, disputes,
    disputedCharges: m.charges.filter((c) => c.disputed).length,
    netUsd: round2(m.directNetUsd || 0), byCategory: Object.fromEntries(Object.entries(m.byCategory).map(([k, v]) => [k, round2(v / 100)])),
    partial: Boolean(m.partial), errors: m.errors || [],
  };
}

// ---- gather everything for one ticket (PRD 4, steps 3-5) ----
// Who is writing in (Brandon, 2026-11-26: "One thing to be aware is if the escalated account is a team member or
// associated with a different account"). Sets f.account and asks for a check before posting when:
//   - they're a team member (admin, …) on someone else's account: billing and refunds are the owner's. With no
//     Chargebee account of their own, the billing shown is the team's Chargebee customer, i.e. the owner's;
//   - their own Chargebee account doesn't bill the team the card is about;
// and lists the other accounts they're on. Emails are never in brackets here (the preview drops bracketed ids).
async function accountCheck(f, u, { email, cb, warn }) {
  const main = u.teams[0];
  const others = u.otherTeams || [];
  if (!main) return;
  f.account = { role: main.role || "owner", team: main.name || null, owner: main.owner || null, others };
  if (main.role && main.role !== "owner" && main.billed) {
    // They pay for it (its Chargebee account is on their email) without being its owner in membership.io.
    f.account.billing = "theirs";
    f.verification.push(`Account: ${email} pays for ${main.name || "this team"} (its Chargebee account is on their email) but is a team ${main.role} on it, not its owner; the owner is ${main.owner || "unknown"}.`);
  } else if (main.role && main.role !== "owner") {
    f.needsConfirm = true;
    f.verification.push(`Account: ${email} is a team ${main.role} on ${main.name || "this team"}, not its owner; the owner is ${main.owner || "unknown"}. Billing and refunds belong to the owner's account. Confirm the owner asked for this.`);
    const own = f.chargebee && f.chargebee.ok && !f.chargebee.notFound;
    if (cb && f.chargebee && f.chargebee.ok && f.chargebee.notFound && main.chargebeeId) {
      try {
        f.chargebee = chargebeeFacts(await cb.billingSnapshot([main.chargebeeId]));
        f.chargebee.via = main.owner || "the team owner";
        f.chargebee.throughTeam = true;
        f.matched.chargebee = f.chargebee.customers.map((c) => c.id);
        f.account.billing = "owner";
        f.verification = f.verification.filter((v) => !/^Chargebee: no customer found for /.test(v));
        f.sources.push(`Chargebee: the team owner's account (${main.chargebeeId}), found through the team`);
        f.verification.push(`Chargebee: no account on ${email}; the billing shown is the team owner's, ${main.owner || "the owner"}, found through the team. Needs verification.`);
      } catch (e) { warn(`Chargebee billing of the team owner unavailable (${e.message})`); }
    } else if (own) {
      f.account.billing = "their own";
      f.verification.push(`Chargebee: the billing shown is ${email}'s own Chargebee account, not the team's; the team is billed to its owner. Needs verification.`);
    }
  } else if (main.chargebeeId && !main.billed && f.chargebee && f.chargebee.ok && !f.chargebee.notFound) {
    f.needsConfirm = true;
    f.account.billing = "another account";
    f.verification.push(`Account: ${main.name || "their team"} is billed to another Chargebee customer than the one on ${email}. Needs verification: the billing shown may not be this account's.`);
  }
}

async function gatherFacts({ ticketId, hubspot, cb, assess, mio = null, usage = null, features = null, payer = null, dossier = "", log = () => {}, now = Date.now }) {
  const f = { at: now(), ticket: { id: String(ticketId), url: `https://app.hubspot.com/contacts/${PORTAL}/record/0-5/${ticketId}` }, contact: null, name: null, email: null, correspondence: [], chargebee: null, stripe: null, mio: null, usage: null, features: null, account: null, deals: null, warnings: [], verification: [], sources: [], needsConfirm: false, matched: {} };
  const warn = (m) => { f.warnings.push(m); log(`success facts ${ticketId}: ${m}`); };
  let t = null;
  try {
    t = await hubspot.fetchTicket(ticketId);
    f.ticket = { ...f.ticket, subject: t.subject || "", stage: t.stageName || null, pipeline: t.pipelineName || null, createdAt: t.createdAt || null, lastCustomerAt: t.lastCustomerResponseAt || null, ownerId: t.ownerId || null, senderEmail: t.senderEmail || null, senderName: t.senderName || null, body: String(t.body || "").slice(0, 4000) };
  } catch (e) { warn(`HubSpot ticket unavailable (${e.message}); add the customer's request yourself before posting`); }
  const email = String((t && t.senderEmail) || "").trim().toLowerCase() || null;
  f.email = email;
  if (!email) warn("No customer email on the ticket, so Chargebee and Stripe weren't checked");

  const soft = (p, what) => Promise.resolve(p).catch((e) => { warn(`${what} unavailable (${e.message})`); return null; });
  // The conversation, the sender's HubSpot contact and their own Chargebee customers first: they decide which account
  // the billing is read from (successAccount.js).
  const [emails, contact, owners, own] = await Promise.all([
    soft(hubspot.getTicketEmails(ticketId, 12), "HubSpot conversation"),
    email && hubspot.contactByEmail ? soft(hubspot.contactByEmail(email, ["firstname", "lastname", "company"]), "HubSpot contact") : null,
    hubspot.fetchOwners ? soft(hubspot.fetchOwners(require("axios")), "HubSpot owners") : null,
    email && cb ? soft(cb.findCustomersByEmail(email), "Chargebee") : null,
  ]);
  // HubSpot (5.1)
  f.correspondence = (emails || []).map((m) => ({ at: m.ts || null, from: m.from || "", who: m.from && !STAFF.test(m.from) ? "customer" : "us", subject: m.subject || "", text: String(m.text || "").replace(/\n{3,}/g, "\n\n").slice(0, 2500) }));
  if (!f.correspondence.length && f.ticket.body) f.correspondence = [{ at: Date.parse(f.ticket.createdAt) || null, from: email || "", who: "customer", subject: f.ticket.subject, text: f.ticket.body.slice(0, 2500) }];

  // The account the billing is read from: the sender's own, unless it has no live plan and the ticket points to one
  // paying account (an assistant, a VA, another address at the company; successAccount.js). The sender stays the
  // customer on the card (name, contact, conversation); Chargebee, Stripe, usage and features follow the paying account,
  // and a person confirms the link before posting.
  let cbCustomers = own;
  let acct = email;
  if (email && payer && own) {
    const cp = contact && contact.properties ? [contact.properties.firstname, contact.properties.lastname].filter(Boolean).join(" ") : null;
    const p = await soft(payer(email, own, cb, { correspondence: f.correspondence, ticket: f.ticket, dossier, senderName: cp || f.ticket.senderName || null }), "Account lookup");
    const ownState = own.length ? "its own Chargebee account has no live plan" : "it has no Chargebee account";
    if (p) f.accountLookup = { checked: p.checked, tier: p.tier, found: p.found.length, domain: p.domain || null };
    if (p && (p.errors || []).length) log(`success facts ${ticketId}: account lookup: ${p.errors.join("; ")}`);
    if (p && p.found.length === 1) {
      const alt = p.found[0];
      acct = alt.email; cbCustomers = alt.customers;
      f.payer = { email: alt.email, name: alt.name || null, how: alt.how, sender: email };
      f.needsConfirm = true;
      f.verification.push(`Account: ${email} wrote in, but ${ownState}. The live plan shown is on ${alt.email}, ${alt.how}. Confirm ${email} writes for that account before posting.`);
      f.sources.push(`Paying account: ${alt.email}, ${alt.how}; ${p.checked} address${p.checked === 1 ? "" : "es"} checked`);
    } else if (p && p.found.length > 1) {
      f.needsConfirm = true;
      f.verification.push(`Account: ${email} wrote in, but ${ownState}. Live plans for this request are on ${p.found.map((x) => `${x.email}, ${x.how}`).join("; ")}. Confirm which account this is about; the billing shown is ${email}'s own.`);
    }
  }
  // What each current plan includes (a downgrade card shows what they'd lose); cached, so nearly free.
  const plansP = cb && cb.planCatalog ? cb.planCatalog().catch(() => null) : null;
  const [value, mioRaw] = await Promise.all([
    acct ? soft(assess(acct, { ticket: t, stripeBudgetMs: Number(process.env.STRIPE_BUDGET_RUN_MS || 40000) }), "Stripe and HubSpot value lookup") : null,
    acct && mio ? soft(mio([acct]), "Membership.io Stripe") : null,
  ]);

  // Usage (successUsage.js): the team billed on these Chargebee customers, its content, hubs and members, app activity,
  // earlier tickets. Started now, alongside what follows; read at the end.
  const usageP = acct && usage ? soft(usage({ email: acct, chargebeeIds: (cbCustomers || []).map((c) => String(c.id)), contactId: contact && contact.id, ticketId, ticketAt: Date.parse((t && t.createdAt) || "") || null }), "Usage lookup") : null;
  // Features (successFeatures.js): their setup, read as the team's owner, once the usage lookup has found the team.
  const featuresP = usageP && features ? usageP.then((u) => { const team = u && (u.teams.find((x) => x.billed) || u.teams[0]); return team ? features({ team }).catch((e) => ({ ok: false, reason: "the lookup failed", error: e.message })) : null; }) : null;
  if (!f.correspondence.length) warn("Couldn't retrieve the conversation; write the customer's request yourself before posting");
  if (owners && f.ticket.ownerId) f.ticket.owner = owners[String(f.ticket.ownerId)] || null;
  if (contact) {
    const p = contact.properties || {};
    f.contact = { id: contact.id, name: [p.firstname, p.lastname].filter(Boolean).join(" ") || null, company: p.company || null, url: `https://app.hubspot.com/contacts/${PORTAL}/record/0-1/${contact.id}` };
  }
  const self = value && value.self ? value.self : null;
  f.name = (f.contact && f.contact.name) || f.ticket.senderName || (self && acct === email ? self.name : null) || null;
  f.sources.push(`HubSpot: ticket ${ticketId}${f.correspondence.length ? `, ${f.correspondence.length} message${f.correspondence.length === 1 ? "" : "s"}` : ""}${f.contact ? `, contact ${f.contact.id}` : ""}`);

  // Chargebee (5.3, 5.4): customers on the ticket's email; if none, the contact's other HubSpot emails (flagged).
  if (email && cb) {
    let custs = cbCustomers || [], via = acct;
    if (cbCustomers && !custs.length && self && (self.otherEmails || []).length) {
      for (const other of self.otherEmails) {
        const found = (await soft(cb.findCustomersByEmail(other), "Chargebee")) || [];
        if (found.length) { custs = found; via = other; break; }
      }
      if (custs.length) { f.needsConfirm = true; f.verification.push(`Chargebee: no customer on ${acct}; matched on ${via}, another email on the HubSpot contact. Needs verification.`); }
    }
    if (cbCustomers === null) f.chargebee = { ok: false, error: null }; // the warning already says why
    else if (!custs.length) { f.chargebee = { ok: true, notFound: true }; f.verification.push(`Chargebee: no customer found for ${[acct, ...((self && self.otherEmails) || [])].join(", ")}`); }
    else {
      try {
        f.chargebee = chargebeeFacts(await cb.billingSnapshot(custs.map((c) => c.id)));
        f.chargebee.via = via;
        if (custs.length > 1) { f.needsConfirm = true; f.verification.push(`Chargebee: ${custs.length} customers on ${via} (${custs.map((c) => c.id).join(", ")}); totals combine them. Confirm they're all this customer.`); }
        if (f.chargebee.otherSubscriptions.length) f.verification.push(`Chargebee: other subscriptions on file: ${f.chargebee.otherSubscriptions.join("; ")}`);
        for (const e of f.chargebee.errors) f.verification.push(`Chargebee: ${e}`);
      } catch (e) { f.chargebee = { ok: false, error: e.message }; warn(`Chargebee billing unavailable (${e.message}); billing fields are Unknown. Retry before posting.`); }
    }
    f.matched.chargebee = (f.chargebee && f.chargebee.customers ? f.chargebee.customers.map((c) => c.id) : []);
    if (f.chargebee && f.chargebee.ok && !f.chargebee.notFound) f.sources.push(`Chargebee: ${f.chargebee.customers.length} customer${f.chargebee.customers.length === 1 ? "" : "s"} (${f.matched.chargebee.join(", ")}), ${f.chargebee.history.length ? "invoices and credit notes" : "no invoices"}`);
  }

  // Stripe (5.2) and HubSpot deals, with discrepancies shown rather than resolved.
  if (email) {
    f.stripe = stripeFacts(self);
    if (!self) warn("Stripe lookup unavailable; TME figures are Unknown");
    else {
      if (f.stripe.partial.length || f.stripe.errors.length) warn(`Stripe lookup incomplete (${[...f.stripe.partial, ...f.stripe.errors].join("; ")}); TME totals are partial`);
      for (const n of f.stripe.notes) f.verification.push(n);
      f.sources.push(`Stripe: ${f.stripe.accounts.map((a) => `${a.label} (${a.customers} profile${a.customers === 1 ? "" : "s"})`).join(", ")}`);
      const stripeTme = f.stripe.accounts.reduce((s, a) => s + a.net, 0);
      const dealsTme = Number(self.tme || 0);
      f.deals = { tme: dealsTme, outside: (self.outside || []).map((d) => `${d.name} ${money(d.amount)} (${d.pipeline}, ${d.stage})`) };
      if (dealsTme && Math.abs(dealsTme - stripeTme) >= 1) f.verification.push(`HubSpot won TME deals total ${money(dealsTme)}, Stripe shows ${money(stripeTme)} net. Not reconciled: the deals may not have been charged in Stripe, or were paid elsewhere.`);
      if (self.mastermind && self.mastermind.stage) f.verification.push(`TME Mastermind Tracker: ${self.mastermind.stage}`);
      f.matched.stripeProfiles = f.stripe.accounts.reduce((s, a) => s + a.customers, 0);
    }
  }
  // Membership.io Stripe: Creator Lab and other direct sales, exact and net of refunds, with live status.
  if (email && mio) {
    f.mio = mioFacts(mioRaw);
    if (mioRaw) {
      for (const e of f.mio.errors) warn(`Membership.io Stripe: ${e}; Creator Lab figures may be incomplete`);
      if (f.mio.partial) warn("Membership.io Stripe lookup ran out of time; Creator Lab figures are partial");
      f.sources.push(`Membership.io Stripe: ${f.mio.customers} customer${f.mio.customers === 1 ? "" : "s"}`);
      f.matched.mioStripe = mioRaw.customers.map((c) => c.id);
    }
  }
  if (usageP) {
    const u = await usageP;
    f.usage = u ? { ok: true, ...u } : { ok: false, teams: [], errors: [] };
    if (u) {
      await accountCheck(f, u, { email: acct, cb, warn });
      for (const e of u.errors) warn(`Usage: ${e}; that part of the usage is unknown`);
      f.sources.push(`Usage: ${u.teams.length ? `team ${u.teams.map((x) => x.id).join(", ")} (Nova)` : `no creator account${(u.memberOf || []).length ? `, member of ${u.memberOf.length} hub${u.memberOf.length === 1 ? "" : "s"}` : ""} (Nova)`}${u.app ? ", app activity (PostHog)" : ""}${u.tickets ? ", earlier tickets (HubSpot)" : ""}`);
    }
  }
  if (featuresP) {
    const sub = f.chargebee && f.chargebee.ok && f.chargebee.plan && f.chargebee.plan.subscriptionId;
    const [fx, ent] = await Promise.all([featuresP, sub && cb && cb.entitlements ? cb.entitlements(sub).catch(() => null) : null]);
    if (fx) {
      f.features = { ...fx, plan: require("./successFeatures").planFeatures(ent) };
      if (fx.ok) f.sources.push(`Features: their setup, read as the team's owner (Nova, ${fx.hubs} hub${fx.hubs === 1 ? "" : "s"})${ent ? ", plan entitlements (Chargebee)" : ""}`);
      else log(`success facts ${ticketId}: features not read (${fx.reason}${fx.error ? `: ${fx.error}` : ""})`);
    }
  }
  // Nothing pointed to another account, and the sender has paid us nothing lately: maybe an assistant or VA writing for
  // an owner the ticket never names (Brandon, 2026-12-08). A person checks before posting.
  if (f.accountLookup && !f.accountLookup.found) {
    const c = f.chargebee;
    const has = c && c.ok && !c.notFound;
    const lastPaid = has && c.last ? c.last.paymentDate || c.last.paidAt || c.last.invoiceDate : null;
    const recent = lastPaid && now() - Number(lastPaid) * 1000 < 400 * 864e5;
    const tme = f.stripe && ((f.stripe.accounts || []).some((a) => a.net > 0) || /active/i.test((f.stripe.tme && f.stripe.tme.status) || ""));
    const creatorLab = f.mio && f.mio.ok && f.mio.customers > 0;
    if (c && c.ok && !recent && !tme && !creatorLab) {
      const what = has ? `no live plan, and nothing has been billed to it ${lastPaid ? `since ${fmtDate(lastPaid)}` : "ever"}` : "no membership.io plan";
      f.needsConfirm = true;
      f.verification.push(`Account: ${email} has ${what}, and nothing in the ticket points to the account they write for. Confirm it's their own account; if they write for someone else, an assistant or VA, mention me with the owner's email or hub address to escalate again.`);
    }
  }
  if (plansP) f.plans = (await plansP) || null;
  if (f.contact) f.matched.hubspotContact = f.contact.id;
  return f;
}

const ticketLink = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/0-5/${id}`;

module.exports = { ticketLink, gatherFacts, chargebeeFacts, stripeFacts, mioFacts, stripePayments, stripePaymentLink, chargebeeInvoiceLink, STRIPE_ACCOUNTS, MIO_LABEL, money, amt, fmtDate, fmtMs, couponTerm, couponLabel };
