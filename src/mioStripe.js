"use strict";
// mioStripe: the Membership.io ("Mio") Stripe account, acct_1F7REYBNy8nQkqEa, read through the billing key
// vault (no key in the DA; the vault only does reads). Brandon, 2026-11-24: "update the DA's knowledge and
// methods to use the Mio Stripe", and "We only need client value, ID's (subscription, product, price,
// invoices, etc.) so we can assemble direct URLs to the page the support agent needs to read or take action
// from. Logs are excellent for reading and understanding."
//
// What lives there:
//   - Chargebee's membership.io plan payments (Chargebee bills through this account): the card side of every
//     Chargebee invoice, with Stripe's real decline reason. Same money as Chargebee: NEVER added to spend.
//     Recognised by Chargebee's application id / "ChargeBee customer" description / Chargebee customer id.
//   - AI Creator Lab memberships ($27/mo, $297/yr) and workshop / lab purchases (Stripe Checkout).
//   - V3 platform plans (Start / Grow / Scale v1).
// Every object comes with its id and a direct dashboard link. The DA reads; a person acts in Stripe.
//
//   node src/mioStripe.js <email | cus_…> [--json]
const ACCT = "acct_1F7REYBNy8nQkqEa";
const VERSION = "2025-09-30.clover";
const OUT_OF_TIME = "Mio Stripe: out of time, partial";
const DASH = (p) => `https://dashboard.stripe.com/${ACCT}/${p}`;
const link = {
  customer: (id) => DASH(`customers/${id}`),
  subscription: (id) => DASH(`subscriptions/${id}`),
  payment: (id) => DASH(`payments/${id}`),
  dispute: (id) => DASH(`disputes/${id}`),
  product: (id) => DASH(`products/${id}`),
  price: (id) => DASH(`prices/${id}`),
};
const cbHost = () => { const s = process.env.CHARGEBEE_SITE || "searchie.chargebee.com"; return s.includes(".") ? s : `${s}.chargebee.com`; };
const cbLink = (id) => `https://${cbHost()}/d/customers/${id}`;

const CL = /creator lab|\blab\b|workshop|prompts|bundle|content plan|voice cloner|content multiplier|lead magnet|hook lab|offer lab|nurture lab|carousel/i;
const V3 = /^(start|grow|scale)\s*v\d/i;
const LIVE = ["active", "trialing", "past_due"];
const LABEL = { creator_lab: "Creator Lab", v3: "V3 plans", other: "other Mio Stripe sales" };
const lc = (s) => String(s || "").trim().toLowerCase();
const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
const day = (unix) => (unix ? new Date(unix * 1000).toISOString().slice(0, 10) : "?");
const usd = (cents, cur = "usd") => `${String(cur).toLowerCase() === "usd" ? "$" : ""}${(Number(cents || 0) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${String(cur).toLowerCase() === "usd" ? "" : ` ${String(cur).toUpperCase()}`}`;

// A charge with no description or checkout line items, named from its metadata: Creator Lab upsells carry only
// sku "bundle_upgrade" (Brandon, 2026-11-26: "The first payment says 'payment', the metadata in stripe says its a
// bundle upgrade for the Creator Lab"). "bundle_upgrade" → "Bundle upgrade".
const META_NAME = ["product_name", "productName", "product", "item_name", "item", "offer", "plan", "sku"];
function metaName(meta) {
  for (const k of META_NAME) {
    const v = meta && typeof meta[k] === "string" ? meta[k].trim() : "";
    if (v && !/^(prod|price|plan|sku)_[A-Za-z0-9]{6,}$/.test(v)) { const t = v.replace(/[_-]+/g, " ").trim(); return t.charAt(0).toUpperCase() + t.slice(1); }
  }
  return null;
}
const isChargebee = (c) => Boolean(c && (c.application || /chargebee/i.test(c.description || "") || (c.metadata && c.metadata.customer_id && c.metadata.source)));
const categoryOf = (names) => (names.some((n) => V3.test(n)) ? "v3" : names.some((n) => CL.test(n)) ? "creator_lab" : "other");

function makeGet({ fetchImpl = fetch, deadline = null, timeoutMs = 15000 } = {}) {
  return async function get(path) {
    if (deadline && Date.now() > deadline) throw new Error(OUT_OF_TIME);
    const vault = require("./billingVault");
    if (!vault.on()) throw new Error("the billing vault isn't configured (BILLING_VAULT_URL)");
    const r = await fetchImpl(vault.stripeUrl("mio", path), { headers: { "Stripe-Version": VERSION }, signal: AbortSignal.timeout(timeoutMs) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`Mio Stripe ${r.status}: ${(j.error && j.error.message) || ""}`.slice(0, 160)), { status: r.status });
    return j;
  };
}

// Everything the DA needs about the people behind these emails (and known cus_ ids). detail adds the refund
// and dispute records and a timeline (the CLI / a DA run); client value skips them (it's on a time budget).
async function facts(emailsIn, { get = makeGet(), customerIds = [], detail = false } = {}) {
  const out = { account: ACCT, customers: [], subscriptions: [], purchases: [], charges: [], net: {}, byCategory: {}, chargebeeCharges: 0, failed: [], refunds: [], disputes: [], creatorLab: null, v3Plan: null, firstAt: null, errors: [], partial: false };
  const soft = (p, what) => Promise.resolve(p).catch((e) => { if (e.message === OUT_OF_TIME) out.partial = true; else out.errors.push(`${what}: ${e.message}`); return null; });
  const emails = [...new Set((emailsIn || []).map(lc).filter(isEmail))].slice(0, 4);
  const found = new Map();
  await Promise.all(emails.map(async (e) => {
    const r = await soft(get(`customers/search?query=${encodeURIComponent(`email:'${e.replace(/'/g, "\\'")}'`)}&limit=10`), `customers for ${e}`);
    for (const c of (r && r.data) || []) found.set(c.id, c);
  }));
  for (const id of customerIds.filter((x) => /^cus_/.test(x) && !found.has(x))) {
    const c = await soft(get(`customers/${id}`), `customer ${id}`);
    if (c && c.id && !c.deleted) found.set(c.id, c);
  }
  const names = new Map();
  const productName = (p) => {
    if (!p) return Promise.resolve(null);
    if (typeof p === "object") return Promise.resolve(p.name || null);
    if (!names.has(p)) names.set(p, soft(get(`products/${p}`), "product").then((x) => (x && x.name) || p));
    return names.get(p);
  };

  for (const c of [...found.values()].slice(0, 8)) {
    const handle = String(c.description || "").match(/chargebee handle:\s*(\S+)/i);
    const cbId = handle ? handle[1] : (c.metadata && c.metadata.customer_id) || null;
    out.customers.push({ id: c.id, email: c.email || "", name: c.name || "", created: c.created || null, chargebeeId: cbId, chargebeeLink: cbId ? cbLink(cbId) : null, v3TeamId: (c.metadata && c.metadata.mio_billing_team_id) || null, link: link.customer(c.id) });
    if (c.created && (!out.firstAt || c.created < out.firstAt)) out.firstAt = c.created;
    const [subs, charges, sessions] = await Promise.all([
      soft(get(`subscriptions?customer=${c.id}&status=all&limit=20&expand[]=data.plan.product`), "subscriptions"),
      soft(get(`charges?customer=${c.id}&limit=100`), "charges"),
      soft(get(`checkout/sessions?customer=${c.id}&limit=30&expand[]=data.line_items`), "checkouts"),
    ]);
    for (const s of (subs && subs.data) || []) {
      const items = (s.items && s.items.data) || [];
      const nm = await Promise.all(items.map((i) => productName(i.price && i.price.product)));
      if (!nm.length && s.plan) nm.push(await productName(s.plan.product));
      const price = (items[0] && items[0].price) || s.plan || {};
      const periodEnd = s.current_period_end || (items[0] && items[0].current_period_end) || null;
      out.subscriptions.push({
        id: s.id, customer: c.id, status: s.status, live: LIVE.includes(s.status), products: nm.filter(Boolean), category: categoryOf(nm.filter(Boolean)),
        priceId: price.id || null, interval: (price.recurring && price.recurring.interval) || price.interval || null, amount: price.unit_amount != null ? price.unit_amount : price.amount, currency: price.currency || "usd",
        created: s.created || s.start_date || null, periodEnd, cancelAtPeriodEnd: Boolean(s.cancel_at_period_end), canceledAt: s.canceled_at || null, endedAt: s.ended_at || null,
        link: link.subscription(s.id), priceLink: price.id ? link.price(price.id) : null,
      });
    }
    const byPi = new Map();
    for (const s of (sessions && sessions.data) || []) {
      if (s.payment_status !== "paid") continue;
      const items = ((s.line_items && s.line_items.data) || []).map((l) => l.description).filter(Boolean);
      const p = { id: s.id, customer: c.id, created: s.created, items, total: s.amount_total, currency: s.currency || "usd", category: categoryOf(items), pi: s.payment_intent || null, link: s.payment_intent ? link.payment(s.payment_intent) : s.subscription ? link.subscription(s.subscription) : null };
      out.purchases.push(p);
      if (s.payment_intent) byPi.set(s.payment_intent, p);
    }
    for (const ch of (charges && charges.data) || []) {
      const cb = isChargebee(ch);
      const sess = ch.payment_intent ? byPi.get(ch.payment_intent) : null;
      const subCats = [...new Set(out.subscriptions.filter((s) => s.customer === c.id).map((s) => s.category))];
      const named = ch.description || metaName(ch.metadata);
      const category = cb ? null : sess ? sess.category : named && categoryOf([named]) !== "other" ? categoryOf([named]) : subCats.length === 1 ? subCats[0] : "other";
      const rec = {
        id: ch.id, pi: ch.payment_intent || null, customer: c.id, created: ch.created, amount: ch.amount, currency: ch.currency || "usd", status: ch.status,
        refunded: ch.amount_refunded || 0, fullyRefunded: Boolean(ch.refunded), disputed: Boolean(ch.disputed), source: cb ? "chargebee" : "direct", category,
        what: cb ? "membership.io plan payment (Chargebee)" : sess ? sess.items.join(" + ") : named || "payment",
        chargebeeCustomer: cb ? (ch.metadata && ch.metadata.customer_id) || cbId : null,
        failure: ch.status === "failed" ? { code: ch.failure_code || null, reason: (ch.outcome && ch.outcome.reason) || null, network: (ch.outcome && ch.outcome.network_status) || null, message: (ch.outcome && ch.outcome.seller_message) || ch.failure_message || null } : null,
        link: link.payment(ch.payment_intent || ch.id),
      };
      out.charges.push(rec);
      if (cb) out.chargebeeCharges++;
      if (rec.failure) out.failed.push(rec);
      if (!cb && ch.status === "succeeded") {
        const net = ch.amount - (ch.amount_refunded || 0);
        out.net[rec.currency] = (out.net[rec.currency] || 0) + net;
        if (rec.currency === "usd") out.byCategory[category] = (out.byCategory[category] || 0) + net;
      }
    }
  }

  if (detail) {
    await Promise.all(out.charges.filter((c) => c.disputed).slice(0, 5).map(async (c) => {
      const r = await soft(get(`disputes?charge=${c.id}&limit=5`), "disputes");
      for (const d of (r && r.data) || []) out.disputes.push({ id: d.id, charge: c.id, status: d.status, reason: d.reason, amount: d.amount, currency: d.currency, created: d.created, dueBy: (d.evidence_details && d.evidence_details.due_by) || null, link: link.dispute(d.id) });
    }));
    await Promise.all(out.charges.filter((c) => c.refunded > 0).slice(0, 8).map(async (c) => {
      const r = await soft(get(`refunds?charge=${c.id}&limit=10`), "refunds");
      for (const f of (r && r.data) || []) out.refunds.push({ id: f.id, charge: c.id, amount: f.amount, currency: f.currency, created: f.created, status: f.status, reason: f.reason || null, link: c.link });
    }));
  }

  const pick = (cat) => {
    const list = out.subscriptions.filter((s) => s.category === cat).sort((a, b) => (b.created || 0) - (a.created || 0));
    const s = list.find((x) => x.live) || list[0];
    return s ? { ...s, former: !s.live } : null;
  };
  out.creatorLab = pick("creator_lab");
  out.v3Plan = pick("v3");
  out.directNetUsd = Object.values(out.byCategory).reduce((a, b) => a + b, 0) / 100;
  return out;
}

// One line for a subscription: "Founding Member Monthly, active since 2026-03-02, renews 2026-12-02".
function subLine(s) {
  if (!s) return "none";
  const what = `${s.products.join(" + ") || "subscription"}${s.interval ? ` (${s.amount != null ? `${usd(s.amount, s.currency)}/` : ""}${s.interval})` : ""}`;
  const state = s.live
    ? `${s.status.replace(/_/g, " ")} since ${day(s.created)}${s.cancelAtPeriodEnd ? `, cancels at period end ${day(s.periodEnd)}` : s.periodEnd ? `, renews ${day(s.periodEnd)}` : ""}`
    : `${s.status.replace(/_/g, " ")}${s.canceledAt ? ` (cancelled ${day(s.canceledAt)})` : ""}${s.endedAt ? `, ended ${day(s.endedAt)}` : ""}`;
  return `${what}: ${state}. ${s.id} ${s.link}`;
}

// Newest first: what happened, with links. Built from the objects themselves.
function timeline(f, max = 15) {
  const ev = [];
  for (const c of f.customers) ev.push({ at: c.created, text: `Stripe customer created (${c.id})${c.chargebeeId ? `, Chargebee customer ${c.chargebeeId}` : ""}`, link: c.link });
  for (const p of f.purchases) ev.push({ at: p.created, text: `bought ${p.items.join(" + ")} for ${usd(p.total, p.currency)}`, link: p.link });
  for (const s of f.subscriptions) {
    ev.push({ at: s.created, text: `subscription started: ${s.products.join(" + ")}`, link: s.link });
    if (s.canceledAt) ev.push({ at: s.canceledAt, text: `subscription cancelled: ${s.products.join(" + ")}${s.endedAt && s.endedAt !== s.canceledAt ? ` (ended ${day(s.endedAt)})` : ""}`, link: s.link });
  }
  for (const c of f.charges) {
    if (c.status === "failed") ev.push({ at: c.created, text: `payment FAILED ${usd(c.amount, c.currency)} (${c.what}): ${[c.failure.reason, c.failure.code, c.failure.message].filter(Boolean).join("; ")}`, link: c.link });
    else if (c.source === "direct" && !(c.pi && f.purchases.some((p) => p.pi === c.pi) && !c.refunded && !c.disputed)) ev.push({ at: c.created, text: `paid ${usd(c.amount, c.currency)} (${c.what})${c.fullyRefunded ? ", FULLY REFUNDED" : c.refunded ? `, refunded ${usd(c.refunded, c.currency)}` : ""}${c.disputed ? ", DISPUTED" : ""}`, link: c.link });
  }
  for (const r of f.refunds) ev.push({ at: r.created, text: `refund ${usd(r.amount, r.currency)} (${r.status}${r.reason ? `, ${r.reason}` : ""}, ${r.id})`, link: r.link });
  for (const d of f.disputes) ev.push({ at: d.created, text: `dispute opened ${usd(d.amount, d.currency)}: ${d.reason}, ${d.status}${d.dueBy ? `, evidence due ${day(d.dueBy)}` : ""} (${d.id})`, link: d.link });
  const cbPaid = f.charges.filter((c) => c.source === "chargebee" && c.status === "succeeded").sort((a, b) => b.created - a.created);
  if (cbPaid[0]) ev.push({ at: cbPaid[0].created, text: `latest Chargebee plan payment ${usd(cbPaid[0].amount, cbPaid[0].currency)} succeeded (${f.chargebeeCharges} Chargebee payment(s) in Stripe)`, link: cbPaid[0].link });
  return ev.filter((e) => e.at).sort((a, b) => b.at - a.at).slice(0, max);
}

// The DA's read-out: every object with its id and a direct link (a person reads or acts there).
function report(f, { email = "" } = {}) {
  const L = [`MEMBERSHIP.IO STRIPE ("Mio Stripe", ${ACCT}) for ${email || "this person"}: Creator Lab, workshops, V3 plans and the card side of Chargebee's plan payments. READ-ONLY: refunds, cancellations and changes are done by a person on the linked page.`];
  if (f.partial) L.push("⚠️ The lookup ran out of time: this may be incomplete.");
  for (const e of f.errors) L.push(`⚠️ ${e}`);
  if (!f.customers.length) { L.push("• No Stripe customer in the Membership.io account for this email."); return L.join("\n"); }
  L.push(`• Stripe customers: ${f.customers.map((c) => `${c.id} (created ${day(c.created)}${c.chargebeeId ? `; Chargebee customer ${c.chargebeeId} ${c.chargebeeLink}` : ""}${c.v3TeamId ? `; V3 billing team ${c.v3TeamId}` : ""}) ${c.link}`).join(" | ")}`);
  L.push(`• Creator Lab membership: ${f.creatorLab ? `${f.creatorLab.former ? "FORMER: " : ""}${subLine(f.creatorLab)}` : "none"}`);
  if (f.v3Plan) L.push(`• V3 plan: ${f.v3Plan.former ? "FORMER: " : ""}${subLine(f.v3Plan)}`);
  const otherSubs = f.subscriptions.filter((s) => s !== f.creatorLab && s.id !== (f.creatorLab && f.creatorLab.id) && s.id !== (f.v3Plan && f.v3Plan.id));
  for (const s of otherSubs.slice(0, 4)) L.push(`• Other subscription: ${subLine(s)}`);
  if (f.purchases.length) L.push(`• Purchases (Stripe Checkout): ${f.purchases.sort((a, b) => b.created - a.created).slice(0, 8).map((p) => `${day(p.created)} ${p.items.join(" + ")} ${usd(p.total, p.currency)} ${p.link || ""}`).join(" | ")}`);
  const net = Object.entries(f.net).map(([cur, n]) => usd(n, cur)).join(" + ");
  L.push(`• Paid outside Chargebee (net of refunds): ${net || "$0.00"}${Object.keys(f.byCategory).length ? ` (${Object.entries(f.byCategory).map(([k, v]) => `${LABEL[k]} ${usd(v)}`).join(", ")})` : ""}. Chargebee's plan payments seen here: ${f.chargebeeCharges} (same money as Chargebee's invoices, not added).`);
  if (f.failed.length) L.push(`• Failed payments (Stripe's own reason): ${f.failed.slice(0, 6).map((c) => `${day(c.created)} ${usd(c.amount, c.currency)} ${c.what}: ${[c.failure.reason, c.failure.code, c.failure.message].filter(Boolean).join("; ")} ${c.link}`).join(" | ")}`);
  const ref = f.charges.filter((c) => c.refunded > 0);
  if (ref.length) L.push(`• Refunded: ${ref.slice(0, 6).map((c) => `${day(c.created)} ${usd(c.refunded, c.currency)} of ${usd(c.amount, c.currency)} (${c.what}) ${c.link}`).join(" | ")}`);
  if (f.disputes.length) L.push(`• DISPUTES: ${f.disputes.map((d) => `${d.id} ${usd(d.amount, d.currency)} ${d.reason}, ${d.status}${d.dueBy ? `, evidence due ${day(d.dueBy)}` : ""} ${d.link}`).join(" | ")}`);
  else if (f.charges.some((c) => c.disputed)) L.push("• A charge is DISPUTED: see its payment page.");
  const tl = timeline(f);
  if (tl.length) L.push("• Timeline (newest first):", ...tl.map((e) => `  ${day(e.at)} ${e.text} ${e.link || ""}`.trimEnd()));
  return L.join("\n");
}

// For client value: what this adds, and the indicators.
function valueParts(f) {
  if (!f) return { parts: [], indicators: [], live: false, direct: 0 };
  const parts = Object.entries(f.byCategory).filter(([, v]) => v > 0).map(([k, v]) => ({ label: LABEL[k], amount: v / 100 }));
  const indicators = [];
  if (f.creatorLab) indicators.push(f.creatorLab.live ? `Creator Lab member (${f.creatorLab.interval === "year" ? "annual" : f.creatorLab.interval === "month" ? "monthly" : f.creatorLab.status})` : "former Creator Lab member");
  else if ((f.byCategory.creator_lab || 0) > 0) indicators.push("Creator Lab workshop buyer");
  if (f.v3Plan) indicators.push(f.v3Plan.live ? `V3 ${f.v3Plan.products.join(" + ")}` : `former V3 ${f.v3Plan.products.join(" + ")}`);
  return { parts, indicators, live: Boolean((f.creatorLab && f.creatorLab.live) || (f.v3Plan && f.v3Plan.live)), direct: f.directNetUsd || 0 };
}

async function cli(argv) {
  require("./env");
  const arg = argv.find((a) => !a.startsWith("--"));
  if (!arg) { console.error("usage: node src/mioStripe.js <email | cus_…> [--json]"); process.exit(2); }
  const f = await facts(arg.startsWith("cus_") ? [] : [arg], { customerIds: arg.startsWith("cus_") ? [arg] : [], detail: true });
  console.log(argv.includes("--json") ? JSON.stringify(f, null, 2) : report(f, { email: arg }));
  process.exit(0);
}
if (require.main === module) cli(process.argv.slice(2)).catch((e) => { console.error("FAILED", e.message); process.exit(1); });

module.exports = { facts, report, timeline, valueParts, subLine, makeGet, isChargebee, categoryOf, metaName, link, ACCT, OUT_OF_TIME };
