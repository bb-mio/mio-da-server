// Read-only Chargebee lookups for support. Resolves a customer by id or email,
// then summarizes subscription + billing. NEVER writes (uses a read-only key).
// Email can match 0, 1, or many customers — the caller offers an id search to
// disambiguate (team members / different billing email / no account).

const DEFAULT_SITE = process.env.CHARGEBEE_SITE || "searchie.chargebee.com";

function summarizeSub(subs) {
  if (!subs.length) return null;
  const s = subs[0]; // most recent
  let plan = null; const addons = [];
  for (const it of s.subscription_items || []) {
    const info = { name: it.item_price_id || it.item_id || "item", amount: (it.amount || 0) / 100, quantity: it.quantity || 1 };
    if (it.item_type === "plan") plan = info;
    else if (it.item_type === "addon") addons.push(info);
  }
  return {
    id: s.id, status: s.status, plan, addons,
    mrr: (s.mrr || 0) / 100,
    nextBillingAt: s.next_billing_at || s.current_term_end || null,
    totalDues: (s.total_dues || 0) / 100,
    count: subs.length,
  };
}

function createChargebeeClient({ apiKey, site } = {}) {
  apiKey = apiKey || process.env.CHARGEBEE_API_KEY;
  site = site || DEFAULT_SITE;
  const base = `https://${site}/api/v2`;
  const consoleUrl = (id) => `https://${site}/d/customers/${id}`;

  async function get(path, params) {
    if (!apiKey) throw new Error("CHARGEBEE_API_KEY not set");
    const axios = require("axios");
    const r = await axios.get(`${base}/${path}`, { auth: { username: apiKey, password: "" }, params, timeout: 15000 });
    return r.data;
  }

  async function findCustomersByEmail(email) {
    const d = await get("customers", { "email[is]": email, limit: 10 });
    return (d.list || []).map((x) => x.customer);
  }
  // Same first and last name: a second account on another email (Sheelagh Starrett, 2026-11-09).
  async function findCustomersByName(first, last) {
    if (!first || !last) return [];
    const d = await get("customers", { "first_name[is]": first, "last_name[is]": last, limit: 10 });
    return (d.list || []).map((x) => x.customer);
  }
  // The cards on a customer (last 4 + expiry only), to confirm two accounts are the same person.
  async function customerCards(id) {
    const d = await get("payment_sources", { "customer_id[is]": id, limit: 5 });
    return (d.list || []).map((x) => x.payment_source).filter((p) => p && p.card).map((p) => ({ last4: p.card.last4, exp: `${p.card.expiry_month}/${String(p.card.expiry_year).slice(-2)}` }));
  }
  async function getCustomer(id) {
    try { return (await get(`customers/${encodeURIComponent(id)}`)).customer || null; }
    catch (e) { if (e.response && e.response.status === 404) return null; throw e; }
  }
  async function getSubscriptions(cid) {
    return ((await get("subscriptions", { "customer_id[is]": cid, limit: 10 })).list || []).map((x) => x.subscription);
  }
  // Recent invoices and credit notes (refunds), newest first: "was I charged twice", "did the
  // refund go through" (prefetch.js fetches this when Jev says a request needs billing records).
  async function recentBilling(cid, { invoices = 6, credits = 5 } = {}) {
    const [inv, cn] = await Promise.all([
      get("invoices", { "customer_id[is]": cid, limit: invoices, "sort_by[desc]": "date" }),
      get("credit_notes", { "customer_id[is]": cid, limit: credits, "sort_by[desc]": "date" }).catch(() => ({ list: [] })),
    ]);
    return {
      invoices: (inv.list || []).map(({ invoice: i }) => ({ id: i.id, date: i.date, total: (i.total || 0) / 100, paid: (i.amount_paid || 0) / 100, due: (i.amount_due || 0) / 100, status: i.status, currency: i.currency_code, dunning: i.dunning_status || null })),
      credits: (cn.list || []).map(({ credit_note: c }) => ({ id: c.id, date: c.date, total: (c.total || 0) / 100, refunded: (c.amount_refunded || 0) / 100, status: c.status, reason: c.create_reason_code || "", currency: c.currency_code, invoice: c.reference_invoice_id || null })),
    };
  }
  // Total spend = every PAID invoice combined (paginated across all pages).
  async function paidInvoiceTotal(cid) {
    let offset, cents = 0, pages = 0;
    do {
      const d = await get("invoices", { "customer_id[is]": cid, limit: 100, offset });
      for (const x of d.list || []) { const i = x.invoice; if (i.status === "paid") cents += i.total || 0; }
      offset = d.next_offset; pages++;
    } while (offset && pages < 20);
    return cents / 100;
  }

  async function summarize(customerOrId) {
    const customer = typeof customerOrId === "string" ? await getCustomer(customerOrId) : customerOrId;
    if (!customer) return null;
    const id = customer.id;
    const [subs, totalSpend] = await Promise.all([getSubscriptions(id), paidInvoiceTotal(id)]);
    return {
      customer: {
        id, url: consoleUrl(id),
        email: customer.email || "",
        name: [customer.first_name, customer.last_name].filter(Boolean).join(" ") || customer.company || "Unknown",
        company: customer.company || "",
        createdAt: customer.created_at,
      },
      subscription: summarizeSub(subs),
      billing: { totalSpend, currency: (subs[0] && subs[0].currency_code) || "USD" },
    };
  }

  // Returns { kind: "one"|"many"|"notfound"|"empty", ... }.
  async function lookup({ id, email } = {}) {
    if (id && id.trim()) {
      const s = await summarize(id.trim());
      return s ? { kind: "one", ...s } : { kind: "notfound", query: id.trim() };
    }
    if (email && email.trim()) {
      const custs = await findCustomersByEmail(email.trim());
      if (!custs.length) return { kind: "notfound", query: email.trim() };
      if (custs.length === 1) return { kind: "one", ...(await summarize(custs[0])) };
      return {
        kind: "many", query: email.trim(),
        customers: custs.map((c) => ({
          id: c.id, url: consoleUrl(c.id), email: c.email || "",
          name: [c.first_name, c.last_name].filter(Boolean).join(" ") || c.company || "Unknown",
          cardStatus: c.card_status || null,
        })),
      };
    }
    return { kind: "empty" };
  }

  // Is this email a known member.io customer? true / false / null (unknown on
  // error — callers must treat null as "don't penalize", never as spam).
  async function isCustomer(email) {
    if (!email || !/@/.test(email)) return null;
    try { return (await findCustomersByEmail(email.trim())).length > 0; }
    catch { return null; }
  }

  // What a customer has paid us, across every Chargebee customer on this email (clientValue.js):
  // the sum of paid invoices, the first one (tenure starts there), and the live subscription (or the
  // latest one when nothing is live). Brandon's spend figures are these paid-invoice totals.
  async function valueByEmail(email) {
    return valueOfCustomers(await findCustomersByEmail(email));
  }
  // The same, for customers known by id (a Nova team's "Chargebee Customer ID", whose email can differ
  // from the person writing in).
  async function valueByCustomerIds(ids) {
    const custs = (await Promise.all([...new Set(ids)].map((id) => getCustomer(id)))).filter(Boolean);
    return valueOfCustomers(custs);
  }
  async function valueOfCustomers(custs) {
    let paid = 0, firstPaidAt = null, live = null, latest = null;
    for (const c of custs) {
      let offset, pages = 0;
      do {
        const d = await get("invoices", { "customer_id[is]": c.id, "status[is]": "paid", limit: 100, offset });
        for (const x of d.list || []) {
          paid += (x.invoice.amount_paid || 0) / 100;
          if (x.invoice.date && (!firstPaidAt || x.invoice.date < firstPaidAt)) firstPaidAt = x.invoice.date;
        }
        offset = d.next_offset; pages++;
      } while (offset && pages < 20);
      for (const s of ((await get("subscriptions", { "customer_id[is]": c.id, limit: 50 })).list || []).map((x) => x.subscription)) {
        if (!latest || s.created_at > latest.created_at) latest = s;
        if (["active", "in_trial", "future", "paused", "non_renewing"].includes(s.status) && (!live || s.created_at > live.created_at)) live = s;
      }
    }
    const sub = live || latest;
    const items = (sub && sub.subscription_items) || [];
    const plan = items.find((i) => i.item_type === "plan");
    return {
      customers: custs.map((c) => c.id), emails: custs.map((c) => String(c.email || "").toLowerCase()), url: custs[0] ? consoleUrl(custs[0].id) : null,
      paid: Math.round(paid * 100) / 100, firstPaidAt,
      status: sub ? sub.status : null, planId: plan ? plan.item_price_id : null, mrr: sub ? (sub.mrr || 0) / 100 : 0,
      addons: items.filter((i) => i.item_type === "addon").map((i) => i.item_price_id),
    };
  }

  return { lookup, summarize, findCustomersByEmail, getCustomer, isCustomer, consoleUrl, site, recentBilling, valueByEmail, valueByCustomerIds, findCustomersByName, customerCards };
}

module.exports = { createChargebeeClient, summarizeSub, DEFAULT_SITE };
