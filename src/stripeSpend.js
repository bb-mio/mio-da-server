// stripeSpend: what a client paid on the TME and North Results Stripe accounts, and the other emails
// they paid from (Brandon, 2026-11-11: "a true value of what a client has spent in the TME and
// Northresults side combined. Watch out for emails that are associated with a customer because there
// have been instances that a client emails us and turns out they were paying from a totally different
// email"). Read-only restricted keys: STRIPE_RK_TME (The Membership Experience Plus) and
// STRIPE_RK_NORTHRESULTS (North Results, SamCart sales). membership.io plans are billed through
// Chargebee's own Stripe gateway, never these two accounts (checked 2026-11-11), so nothing here
// repeats Chargebee money.
//
// Counted: every customer on their emails, duplicate profiles included (Brandon, 2026-11-16: "combine
// the TME Net Spend from a Stripe profile (even if there are duplicates, include those)"; Janice
// Anderson has two TME profiles on one email; customer search ignores capitalisation), the HubSpot
// contact's Stripe customer id (it points at North Results), every other customer charged on the same
// card, an email they paid as on their own charges, and those emails in the other account.
// A card used by STRIPE_SHARED_CARD_EMAILS (4) or more emails is a shared card (a VA or agency paying
// for several clients): listed, never counted. A customer with only the same name counts when the same
// card (last 4 + expiry) or phone confirms it; otherwise it's listed as possible (Brandon: "Show as
// possible, match by chargebee customer id, etc.").
//
// Speed (2026-11-16): on a congested network each Stripe call took 3-5 s and the one-at-a-time lookup
// took 30 s, so the 10 s budget cut it off and the card showed a low total without saying so. Calls now
// run in parallel (STRIPE_CONCURRENCY per account), their own profiles first, and whatever the budget
// (budgetMs, STRIPE_BUDGET_MS) cut off is listed in `partial`, so the card can say the total may be low.
const VERSION = "2024-06-20"; // search needs a newer API version than either account's default
const sharedAt = () => Number(process.env.STRIPE_SHARED_CARD_EMAILS || 4);
const budgetDefault = () => Number(process.env.STRIPE_BUDGET_MS || 12000);
const perAccount = () => Number(process.env.STRIPE_CONCURRENCY || 6);
const lc = (s) => String(s || "").trim().toLowerCase();
const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
const digits = (p) => String(p || "").replace(/\D/g, "").slice(-10);
const quote = (s) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const OUT_OF_TIME = "Stripe: out of time, totals are partial";

function accountsFrom(env = process.env) {
  const list = [
    { key: "tme", label: "TME", token: env.STRIPE_RK_TME },
    { key: "nr", label: "North Results", token: env.STRIPE_RK_NORTHRESULTS },
  ];
  // Through the key vault (BILLING_VAULT_URL): the DA holds no Stripe key at all.
  if (require("./billingVault").on(env)) return list.map((a) => ({ key: a.key, label: a.label, vault: require("./billingVault").url(env) }));
  return list.filter((a) => a.token);
}

// GET only. deadline: a time after which calls stop and the result is partial (the ticket card waits
// at most 20 s for the whole value).
function makeApi({ fetchImpl = fetch, timeoutMs = 8000, deadline = null } = {}) {
  return async function api(acct, path) {
    for (let i = 0; i < 4; i++) {
      if (deadline && Date.now() > deadline) throw new Error(OUT_OF_TIME);
      let r;
      try {
        r = await fetchImpl(acct.vault ? `${acct.vault}/stripe/${acct.key}/v1/${path}` : `https://api.stripe.com/v1/${path}`, {
          headers: acct.vault ? { "Stripe-Version": VERSION } : { Authorization: `Bearer ${acct.token}`, "Stripe-Version": VERSION }, signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        // Node's network errors can have an empty message: name the code. One retry, unless it timed out.
        const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
        if (!timedOut && i === 0) continue;
        throw new Error(`${acct.label} Stripe: ${timedOut ? "timed out" : (e && ((e.cause && e.cause.code) || e.code || e.message)) || "network error"}`);
      }
      if (r.status === 429) { await new Promise((res) => setTimeout(res, 700 * (i + 1))); continue; }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(`${acct.label} Stripe ${r.status}: ${(j.error && j.error.message) || ""}`.slice(0, 160)), { status: r.status });
      return j;
    }
    throw new Error(`${acct.label} Stripe: rate limited`);
  };
}

// At most n calls in flight; the rest wait their turn.
function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, res, rej } = queue.shift();
    Promise.resolve().then(fn).then(res, rej).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((res, rej) => { queue.push({ fn, res, rej }); next(); });
}
// A promise started now and awaited later: mark it handled so an early failure isn't an unhandled
// rejection (the await still throws).
const early = (p) => { p.catch(() => {}); return p; };

// Pure: what charges paid (succeeded, minus refunds), in USD.
function netPaid(charges) {
  let cents = 0, n = 0, firstAt = null, lastAt = null, otherCurrency = 0;
  for (const c of charges || []) {
    if (!c || c.status !== "succeeded" || c.paid === false) continue;
    if (lc(c.currency || "usd") !== "usd") { otherCurrency++; continue; }
    cents += (c.amount || 0) - (c.amount_refunded || 0);
    n++;
    const t = (c.created || 0) * 1000;
    if (t && (!firstAt || t < firstAt)) firstAt = t;
    if (t && (!lastAt || t > lastAt)) lastAt = t;
  }
  return { paid: Math.round(cents) / 100, charges: n, firstAt, lastAt, otherCurrency };
}
// Pure: the newest successful payments with their ids (cents), so a Success escalation can offer one for a
// refund decision and link to its Stripe page. The refund itself is done by a person in Stripe.
function recentPayments(charges, n = 8) {
  return (charges || []).filter((c) => c && c.status === "succeeded" && c.paid !== false)
    .sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, n)
    .map((c) => ({ id: c.id, pi: typeof c.payment_intent === "string" ? c.payment_intent : (c.payment_intent && c.payment_intent.id) || null, amount: c.amount || 0, refunded: c.amount_refunded || 0, currency: lc(c.currency || "usd"), created: c.created || null, description: String(c.description || "").slice(0, 80) }));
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
  for (const c of charges || []) for (const e of [c && c.billing_details && c.billing_details.email, c && c.receipt_email].map(lc)) if (isEmail(e) && !own.has(e)) s.add(e);
  return [...s];
}
const sameCard = (a, b) => !!(a && b && a.last4 && a.last4 === b.last4 && a.exp === b.exp);

async function stripeSpend({ emails = [], stripeCustomerIds = [], names = [], phones = [], accounts = accountsFrom(), budgetMs = budgetDefault(), api = makeApi({ deadline: Date.now() + budgetMs }) } = {}) {
  const seeds = new Map();
  emails.map(lc).forEach((e, i) => { if (isEmail(e) && !seeds.has(e)) seeds.set(e, i === 0 ? "the email they wrote from" : "their HubSpot contact's other email"); });
  const out = { accounts: [], paid: 0, firstAt: null, linked: [], shared: [], possible: [], emails: [], cards: [], phones: [], subscriptions: [], errors: [], partial: [] };
  const per = accounts.map((acct) => {
    const lim = limiter(perAccount());
    return { acct, customers: new Map(), subs: 0, call: (path) => lim(() => api(acct, path)) };
  });

  // A step that fails (out of time, an API error) is recorded and the rest carry on.
  const step = async (st, what, fn) => {
    try { await fn(); } catch (e) {
      const msg = (e && e.message) || String(e);
      if (!out.errors.includes(msg)) out.errors.push(msg);
      const label = `${st.acct.label} ${what}`;
      if (!out.partial.includes(label)) out.partial.push(label);
    }
  };
  const chargesOf = async (st, id) => {
    let rows = [], after;
    for (let p = 0; p < 3; p++) {
      const j = await st.call(`charges?customer=${encodeURIComponent(id)}&limit=100${after ? `&starting_after=${after}` : ""}`);
      rows = rows.concat(j.data || []);
      if (!j.has_more || !rows.length) break;
      after = rows[rows.length - 1].id;
    }
    return rows;
  };
  const byEmail = async (st, e) => (await st.call(`customers/search?limit=50&query=${encodeURIComponent(`email:'${quote(e)}'`)}`)).data || [];
  // Register a customer once (the first reason wins), then fetch what it paid and, in TME, its
  // subscriptions (every status: Brandon, 2026-11-12, "Stripe for The Membership Experience will be
  // your source of truth for active subscriptions").
  const register = (st, c, reason, charges = null) => {
    if (!c || !c.id || c.deleted || st.customers.has(c.id)) return null;
    const rec = { id: c.id, email: lc(c.email), name: c.name || "", phone: digits(c.phone), reason, charges: charges || [], fetch: !charges };
    st.customers.set(c.id, rec);
    return rec;
  };
  const fill = (st, rec) => Promise.all([
    rec.fetch ? step(st, "payments", async () => { rec.charges = await chargesOf(st, rec.id); }) : null,
    st.acct.key === "tme" && st.subs++ < 8 ? step(st, "subscriptions", async () => {
      const j = await st.call(`subscriptions?customer=${encodeURIComponent(rec.id)}&status=all&limit=20&expand[]=data.plan.product`);
      for (const x of j.data || []) {
        const plan = x.plan || {};
        out.subscriptions.push({ account: st.acct.label, email: rec.email, product: (plan.product && plan.product.name) || "subscription", interval: plan.interval || null,
          amount: plan.amount != null ? plan.amount / 100 : null, status: x.status, since: (x.start_date || x.created || 0) * 1000 || null, endedAt: (x.ended_at || x.canceled_at || 0) * 1000 || null });
      }
    }) : null,
  ]);
  const fillAll = (st, recs) => Promise.all(recs.filter(Boolean).map((r) => fill(st, r)));

  // Same-name candidates: one search per name per account, started now, read at step 5.
  const nameList = [...new Set(names.map((n) => String(n || "").trim()).filter((n) => n.length >= 5 && /\S\s+\S/.test(n)))].slice(0, 2);
  const nameHits = per.map((st) => nameList.map((n) => ({ n, p: early(st.call(`customers/search?limit=10&query=${encodeURIComponent(`name:'${quote(n)}'`)}`)) })));

  // 1. Their own profiles: every customer on their emails (duplicates included) and HubSpot's Stripe
  // customer id. All searches start together; email matches register first.
  const own = async (st) => {
    const mail = [...seeds].map(([e, why]) => ({ why, p: early(byEmail(st, e)) }));
    const ids = [...new Set(stripeCustomerIds.filter(Boolean))].map((id) => early(st.call(`customers/${encodeURIComponent(id)}`).catch((e) => { if (e.status === 404) return null; throw e; }))); // 404: the other account's
    const recs = [];
    for (const { why, p } of mail) await step(st, "customers on their emails", async () => { for (const c of await p) recs.push(register(st, c, why)); });
    for (const p of ids) await step(st, "HubSpot's Stripe customer", async () => { recs.push(register(st, await p, "their HubSpot contact's Stripe customer")); });
    await fillAll(st, recs);
  };
  // 2. Everyone else charged on their cards (shared cards listed, not counted).
  const sameCards = async (st) => {
    const mine = [...st.customers.values()];
    const cards = cardsOf(mine.flatMap((r) => r.charges)).slice(0, 4);
    const found = cards.map((card) => early(st.call(`charges/search?limit=100&expand[]=data.customer&query=${encodeURIComponent(`payment_method_details.card.fingerprint:'${quote(card.fingerprint)}'`)}`)));
    const recs = [];
    for (let i = 0; i < cards.length; i++) {
      await step(st, "same-card search", async () => {
        const custs = new Map();
        for (const ch of (await found[i]).data || []) if (ch.customer && typeof ch.customer === "object" && !ch.customer.deleted) custs.set(ch.customer.id, ch.customer);
        const onCard = new Set([...custs.values()].map((c) => lc(c.email)).concat(mine.map((r) => r.email)).filter(isEmail));
        if (onCard.size >= sharedAt()) { out.shared.push({ account: st.acct.label, last4: cards[i].last4, emails: onCard.size }); return; }
        for (const c of custs.values()) recs.push(register(st, c, `same card ••${cards[i].last4}`));
      });
    }
    await fillAll(st, recs);
  };
  // 3. The emails they paid as on their own charges.
  const payers = async (st) => {
    const known = new Set([...seeds.keys(), ...[...st.customers.values()].map((r) => r.email)]);
    const list = payerEmails([...st.customers.values()].flatMap((r) => r.charges), known).slice(0, 4).map((e) => ({ e, p: early(byEmail(st, e)) }));
    const recs = [];
    for (const { e, p } of list) await step(st, "payer-email search", async () => { for (const c of await p) recs.push(register(st, c, `paid as ${e} on their own charge`)); });
    await fillAll(st, recs);
  };
  await Promise.all(per.map(async (st) => { await own(st); await sameCards(st); await payers(st); }));

  // 4. An email found in one account, in the other.
  const found = new Map();
  for (const st of per) for (const r of st.customers.values()) if (isEmail(r.email) && !seeds.has(r.email) && !found.has(r.email)) found.set(r.email, `${r.reason}, ${st.acct.label}`);
  await Promise.all(per.map(async (st) => {
    const list = [...found].slice(0, 6).filter(([e]) => ![...st.customers.values()].some((r) => r.email === e)).map(([e, why]) => ({ e, why, p: early(byEmail(st, e)) }));
    const recs = [];
    for (const { e, why, p } of list) await step(st, "other-account search", async () => { for (const c of await p) recs.push(register(st, c, `${e}, found by ${why}`)); });
    await fillAll(st, recs);
  }));

  // 5. Same name, another email: counted only when the same card or phone confirms it.
  const everyone = per.flatMap((st) => [...st.customers.values()]);
  const knownCards = cardsOf(everyone.flatMap((r) => r.charges));
  const knownPhones = new Set(phones.map(digits).concat(everyone.map((r) => r.phone)).filter((p) => p.length >= 7));
  await Promise.all(per.map(async (st, k) => {
    const cands = [];
    for (const { n, p } of nameHits[k]) await step(st, "same-name search", async () => {
      for (const c of (await p).data || []) if (!c.deleted && !st.customers.has(c.id) && !cands.some((x) => x.c.id === c.id)) cands.push({ c, n });
    });
    const recs = [];
    await Promise.all(cands.map(({ c, n }) => step(st, "same-name search", async () => {
      const ch = await chargesOf(st, c.id);
      const card = cardsOf(ch).find((x) => knownCards.some((y) => sameCard(y, x)));
      const phone = digits(c.phone).length >= 7 && knownPhones.has(digits(c.phone));
      if (card || phone) { recs.push(register(st, { ...c, name: c.name || n }, `same name and ${card ? `same card ••${card.last4} (exp ${card.exp})` : "same phone"}`, ch)); return; }
      const p = netPaid(ch);
      if (p.paid > 0 && !out.possible.some((x) => x.email === lc(c.email) && x.account === st.acct.label)) out.possible.push({ account: st.acct.label, email: lc(c.email), name: c.name || n, paid: p.paid, reason: "same name only" });
    })));
    await fillAll(st, recs);
  }));

  for (const st of per) {
    const rs = [...st.customers.values()];
    const all = rs.flatMap((r) => r.charges);
    const p = netPaid(all);
    out.accounts.push({ key: st.acct.key, label: st.acct.label, customers: rs.length, ...p, recent: recentPayments(all) });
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

module.exports = { stripeSpend, accountsFrom, makeApi, netPaid, recentPayments, cardsOf, payerEmails, sameCard, limiter, VERSION, OUT_OF_TIME };

if (require.main === module) {
  require("./env");
  const email = process.argv[2];
  if (!email) { console.error("usage: node src/stripeSpend.js <email> [--name \"First Last\"] [--budget ms]"); process.exit(1); }
  const ni = process.argv.indexOf("--name");
  const bi = process.argv.indexOf("--budget");
  stripeSpend({ emails: [email], names: ni > 0 ? [process.argv[ni + 1]] : [], ...(bi > 0 ? { budgetMs: Number(process.argv[bi + 1]) } : {}) })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
    .catch((e) => { console.error(e.message); process.exit(1); });
}
