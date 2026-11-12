// stripeSpend: what a client paid on the TME and North Results Stripe accounts, and the other emails
// they paid from (Brandon, 2026-11-11: "a true value of what a client has spent in the TME and
// Northresults side combined. Watch out for emails that are associated with a customer because there
// have been instances that a client emails us and turns out they were paying from a totally different
// email"). Read-only restricted keys: STRIPE_RK_TME (The Membership Experience Plus) and
// STRIPE_RK_NORTHRESULTS (North Results, SamCart sales). membership.io plans are billed through
// Chargebee's own Stripe gateway, never these two accounts (checked 2026-11-11), so nothing here
// repeats Chargebee money.
//
// Counted: customers on their emails (the one they wrote from and their HubSpot contact's others), the
// HubSpot contact's Stripe customer id (it points at North Results), every other customer charged on
// the same card, an email they paid as on their own charges, and those emails in the other account.
// A card used by STRIPE_SHARED_CARD_EMAILS (4) or more emails is a shared card (a VA or agency paying
// for several clients): listed, never counted. A customer with only the same name counts when the same
// card (last 4 + expiry) or phone confirms it; otherwise it's listed as possible (Brandon: "Show as
// possible, match by chargebee customer id, etc.").
const VERSION = "2024-06-20"; // search needs a newer API version than either account's default
const sharedAt = () => Number(process.env.STRIPE_SHARED_CARD_EMAILS || 4);
const lc = (s) => String(s || "").trim().toLowerCase();
const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
const digits = (p) => String(p || "").replace(/\D/g, "").slice(-10);
const quote = (s) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");

function accountsFrom(env = process.env) {
  return [
    { key: "tme", label: "TME", token: env.STRIPE_RK_TME },
    { key: "nr", label: "North Results", token: env.STRIPE_RK_NORTHRESULTS },
  ].filter((a) => a.token);
}

// GET only. deadline: a time after which calls stop and the result is partial (the ticket card waits
// at most 20 s for the whole value).
function makeApi({ fetchImpl = fetch, timeoutMs = 8000, deadline = null } = {}) {
  return async function api(acct, path) {
    for (let i = 0; i < 4; i++) {
      if (deadline && Date.now() > deadline) throw new Error("Stripe: out of time, totals are partial");
      const r = await fetchImpl(`https://api.stripe.com/v1/${path}`, {
        headers: { Authorization: `Bearer ${acct.token}`, "Stripe-Version": VERSION }, signal: AbortSignal.timeout(timeoutMs),
      });
      if (r.status === 429) { await new Promise((res) => setTimeout(res, 700 * (i + 1))); continue; }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(`${acct.label} Stripe ${r.status}: ${(j.error && j.error.message) || ""}`.slice(0, 160)), { status: r.status });
      return j;
    }
    throw new Error(`${acct.label} Stripe: rate limited`);
  };
}

// Pure: what charges paid (succeeded, minus refunds), in USD.
function netPaid(charges) {
  let cents = 0, n = 0, firstAt = null, lastAt = null, otherCurrency = 0;
  for (const c of charges || []) {
    if (c.status !== "succeeded" || c.paid === false) continue;
    if (lc(c.currency || "usd") !== "usd") { otherCurrency++; continue; }
    cents += (c.amount || 0) - (c.amount_refunded || 0);
    n++;
    const t = (c.created || 0) * 1000;
    if (t && (!firstAt || t < firstAt)) firstAt = t;
    if (t && (!lastAt || t > lastAt)) lastAt = t;
  }
  return { paid: Math.round(cents) / 100, charges: n, firstAt, lastAt, otherCurrency };
}
const cardOf = (c) => {
  const k = c && c.payment_method_details && c.payment_method_details.card;
  return k && k.fingerprint ? { fingerprint: k.fingerprint, last4: k.last4, exp: `${k.exp_month}/${String(k.exp_year).slice(-2)}`, brand: k.brand } : null;
};
function cardsOf(charges) {
  const m = new Map();
  for (const c of charges || []) { const k = cardOf(c); if (k && !m.has(k.fingerprint)) m.set(k.fingerprint, k); }
  return [...m.values()];
}
// Emails on their own charges that aren't theirs (the payer typed another one at checkout).
function payerEmails(charges, own) {
  const s = new Set();
  for (const c of charges || []) for (const e of [c.billing_details && c.billing_details.email, c.receipt_email].map(lc)) if (isEmail(e) && !own.has(e)) s.add(e);
  return [...s];
}
const sameCard = (a, b) => !!(a && b && a.last4 && a.last4 === b.last4 && a.exp === b.exp);

async function stripeSpend({ emails = [], stripeCustomerIds = [], names = [], phones = [], accounts = accountsFrom(), api = makeApi({ deadline: Date.now() + 10000 }) } = {}) {
  const seeds = new Map();
  emails.map(lc).forEach((e, i) => { if (isEmail(e) && !seeds.has(e)) seeds.set(e, i === 0 ? "the email they wrote from" : "their HubSpot contact's other email"); });
  const out = { accounts: [], paid: 0, firstAt: null, linked: [], shared: [], possible: [], emails: [], cards: [], phones: [], subscriptions: [], errors: [] };
  const per = [];

  const chargesOf = async (acct, id) => {
    let rows = [], after;
    for (let p = 0; p < 3; p++) {
      const j = await api(acct, `charges?customer=${encodeURIComponent(id)}&limit=100${after ? `&starting_after=${after}` : ""}`);
      rows = rows.concat(j.data || []);
      if (!j.has_more || !rows.length) break;
      after = rows[rows.length - 1].id;
    }
    return rows;
  };
  const byEmail = async (acct, e) => (await api(acct, `customers/search?limit=50&query=${encodeURIComponent(`email:'${quote(e)}'`)}`)).data || [];
  const add = async (st, c, reason) => {
    if (!c || !c.id || c.deleted || st.customers.has(c.id)) return;
    const rec = { id: c.id, email: lc(c.email), name: c.name || "", phone: digits(c.phone), reason, charges: [] };
    st.customers.set(c.id, rec);
    rec.charges = await chargesOf(st.acct, c.id);
  };
  const soft = async (fn) => { try { await fn(); } catch (e) { if (!out.errors.includes(e.message)) out.errors.push(e.message); } };

  // 1-3. Each account: their emails and HubSpot's Stripe customer id, then the same card, then the
  // emails they paid as.
  await Promise.all(accounts.map(async (acct) => {
    const st = { acct, customers: new Map() };
    per.push(st);
    await soft(async () => {
      for (const [e, why] of seeds) for (const c of await byEmail(acct, e)) await add(st, c, why);
      for (const id of stripeCustomerIds.filter(Boolean)) {
        if (st.customers.has(id)) continue;
        try { await add(st, await api(acct, `customers/${encodeURIComponent(id)}`), "their HubSpot contact's Stripe customer"); }
        catch (e) { if (e.status !== 404) throw e; } // it belongs to the other account
      }
      const own = [...st.customers.values()];
      for (const card of cardsOf(own.flatMap((r) => r.charges)).slice(0, 4)) {
        const j = await api(acct, `charges/search?limit=100&expand[]=data.customer&query=${encodeURIComponent(`payment_method_details.card.fingerprint:'${quote(card.fingerprint)}'`)}`);
        const custs = new Map();
        for (const ch of j.data || []) if (ch.customer && typeof ch.customer === "object" && !ch.customer.deleted) custs.set(ch.customer.id, ch.customer);
        const onCard = new Set([...custs.values()].map((c) => lc(c.email)).concat(own.map((r) => r.email)).filter(isEmail));
        if (onCard.size >= sharedAt()) { out.shared.push({ account: acct.label, last4: card.last4, emails: onCard.size }); continue; }
        for (const c of custs.values()) await add(st, c, `same card ••${card.last4}`);
      }
      const known = new Set([...seeds.keys(), ...[...st.customers.values()].map((r) => r.email)]);
      for (const e of payerEmails([...st.customers.values()].flatMap((r) => r.charges), known).slice(0, 4)) {
        for (const c of await byEmail(acct, e)) await add(st, c, `paid as ${e} on their own charge`);
      }
    });
  }));

  // 4. An email found in one account, in the other.
  const found = new Map();
  for (const st of per) for (const r of st.customers.values()) if (isEmail(r.email) && !seeds.has(r.email) && !found.has(r.email)) found.set(r.email, `${r.reason}, ${st.acct.label}`);
  await Promise.all(per.map((st) => soft(async () => {
    for (const [e, why] of [...found].slice(0, 6)) {
      if ([...st.customers.values()].some((r) => r.email === e)) continue;
      for (const c of await byEmail(st.acct, e)) await add(st, c, `${e}, found by ${why}`);
    }
  })));

  // 5. Same name, another email: counted only when the same card or phone confirms it.
  const everyone = per.flatMap((st) => [...st.customers.values()]);
  const knownCards = cardsOf(everyone.flatMap((r) => r.charges));
  const knownPhones = new Set(phones.map(digits).concat(everyone.map((r) => r.phone)).filter((p) => p.length >= 7));
  const nameList = [...new Set(names.map((n) => String(n || "").trim()).filter((n) => n.length >= 5 && /\S\s+\S/.test(n)))].slice(0, 2);
  await Promise.all(per.map((st) => soft(async () => {
    for (const n of nameList) {
      for (const c of (await api(st.acct, `customers/search?limit=10&query=${encodeURIComponent(`name:'${quote(n)}'`)}`)).data || []) {
        if (st.customers.has(c.id) || c.deleted) continue;
        const ch = await chargesOf(st.acct, c.id);
        const card = cardsOf(ch).find((k) => knownCards.some((x) => sameCard(x, k)));
        const phone = digits(c.phone).length >= 7 && knownPhones.has(digits(c.phone));
        if (card || phone) {
          st.customers.set(c.id, { id: c.id, email: lc(c.email), name: c.name || n, phone: digits(c.phone), charges: ch,
            reason: `same name and ${card ? `same card ••${card.last4} (exp ${card.exp})` : "same phone"}` });
          continue;
        }
        const p = netPaid(ch);
        if (p.paid > 0 && !out.possible.some((x) => x.email === lc(c.email) && x.account === st.acct.label)) out.possible.push({ account: st.acct.label, email: lc(c.email), name: c.name || n, paid: p.paid, reason: "same name only" });
      }
    }
  })));

  // 6. TME subscriptions, every status (Brandon, 2026-11-12: "Stripe for The Membership Experience will
  // be your source of truth for active subscriptions"): The Membership Experience Plus and Connect
  // Mastermind, from TME Stripe only.
  await Promise.all(per.filter((x) => x.acct.key === "tme").map((st) => soft(async () => {
    for (const r of [...st.customers.values()].slice(0, 8)) {
      const j = await api(st.acct, `subscriptions?customer=${encodeURIComponent(r.id)}&status=all&limit=20&expand[]=data.plan.product`);
      for (const x of j.data || []) {
        const plan = x.plan || {};
        out.subscriptions.push({ account: st.acct.label, email: r.email, product: (plan.product && plan.product.name) || "subscription", interval: plan.interval || null,
          amount: plan.amount != null ? plan.amount / 100 : null, status: x.status, since: (x.start_date || x.created || 0) * 1000 || null, endedAt: (x.ended_at || x.canceled_at || 0) * 1000 || null });
      }
    }
  })));

  for (const st of per) {
    const rs = [...st.customers.values()];
    const p = netPaid(rs.flatMap((r) => r.charges));
    out.accounts.push({ key: st.acct.key, label: st.acct.label, customers: rs.length, ...p });
    out.paid += p.paid;
    if (p.firstAt && (!out.firstAt || p.firstAt < out.firstAt)) out.firstAt = p.firstAt;
    for (const r of rs) {
      if (isEmail(r.email) && !out.emails.includes(r.email)) out.emails.push(r.email);
      if (!seeds.has(r.email)) out.linked.push({ account: st.acct.label, email: r.email || r.id, reason: r.reason, paid: netPaid(r.charges).paid });
    }
  }
  // What identifies them, for confirming a same-name account elsewhere (Chargebee): cards and phones.
  const finalAll = per.flatMap((st) => [...st.customers.values()]);
  out.cards = cardsOf(finalAll.flatMap((r) => r.charges)).map((k) => ({ last4: k.last4, exp: k.exp }));
  out.phones = [...new Set(finalAll.map((r) => r.phone).filter((x) => x.length >= 7))];
  out.accounts.sort((a, b) => (a.key === "tme" ? -1 : 1) - (b.key === "tme" ? -1 : 1));
  out.paid = Math.round(out.paid * 100) / 100;
  return out;
}

module.exports = { stripeSpend, accountsFrom, makeApi, netPaid, cardsOf, payerEmails, sameCard, VERSION };

if (require.main === module) {
  require("./env");
  const email = process.argv[2];
  if (!email) { console.error("usage: node src/stripeSpend.js <email> [--name \"First Last\"]"); process.exit(1); }
  const ni = process.argv.indexOf("--name");
  stripeSpend({ emails: [email], names: ni > 0 ? [process.argv[ni + 1]] : [] })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
    .catch((e) => { console.error(e.message); process.exit(1); });
}
