// Black Friday 2026 for the office TV (Rick, 2026-11-13/16). Two parts, both read-only:
//   New customers: subscriptions on Chargebee's bf-start/grow/scale-2026 plans (staff tests left
//     out), with the cash from their paid invoices since the checkout opened (Nov 11). A cancelled
//     or in-trial account that buys has its existing subscription moved onto the bf plan, so the
//     plan, not the subscription's creation date, is what counts.
//   Upgrades: deals marked Won in HubSpot's "Mio - Black Friday Ascension 2026" pipeline, grouped by
//     the plan the customer ends on (from the deal name: Publish Together, Scale, Grow). The cash is
//     the deal's amount, or the path's first-year price when Customer Success hasn't filled it in.
// Only totals leave this module, plus (Brandon, 2026-11-16) each side's latest sales for the TV's sale
// toast: kind, plan, amount and time, with a hashed id so a screen shows each sale once. No names,
// emails or Chargebee/HubSpot ids.
//
// The last good result is kept in data/bf-sales-cache.json; a failed read on either side keeps the
// last good numbers for that side.

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");

const PLANS = { start: "bf-start-2026-USD-Monthly", grow: "bf-grow-2026-USD-Monthly", scale: "bf-scale-2026-USD-Monthly" };
const PIPELINE = "959046007"; // HubSpot "Mio - Black Friday Ascension 2026"
const SALE_START = Date.parse("2026-11-11T00:00:00-05:00"); // the BF checkout went live on prod Nov 11
const PATH_PRICE = { grow: 714, scale: 1314, pt: 1000 }; // first year, master doc
const FREE_PT = 10; // Publish Together is free for the first 10 to Scale annual
const COUNTED = new Set(["active", "non_renewing", "future", "paused"]); // bought and not refunded/cancelled
const STAFF = /@(membership\.io|searchie\.io|northresults\.[a-z]+)$/i;
const CACHE = path.join(__dirname, "..", "..", "data", "bf-sales-cache.json");
// The sales page's countdown (Brandon, 2026-11-16: the TV's timer matches it). Its deadline lives in the
// page's countdown script, read again on every run so a moved deadline reaches the TV within 30 min.
const SALES_PAGE = "https://membership.io/black-friday";
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DEADLINE_RANGE = [Date.parse("2026-11-20T00:00:00Z"), Date.parse("2026-12-10T00:00:00Z")];

const isStaff = (email) => STAFF.test(String(email || "").trim().toLowerCase().replace(/\+[^@]*@/, "@"));
// The sale toast's feed: the latest few per side, an opaque stable id each, the plan's display name.
const RECENT = 20;
const PLAN_NAME = { start: "Start", grow: "Grow", scale: "Scale", pt: "Publish Together" };
const ref = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const toIso = (v) => {
  if (!v) return null;
  const t = /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const newestFirst = (list) => list.sort((a, b) => b.at.localeCompare(a.at)).slice(0, RECENT);

// ---- Chargebee -------------------------------------------------------------------------------------
function chargebee({ apiKey, site, fetchImpl = fetch }) {
  const host = String(site || "").includes(".") ? site : `${site}.chargebee.com`;
  const vault = !apiKey && require("../billingVault").on(); // the key vault: no key in the DA (2026-11-24)
  const auth = vault ? null : "Basic " + Buffer.from(`${apiKey}:`).toString("base64");
  return async function get(p, params = {}) {
    const u = new URL(vault ? `${require("../billingVault").chargebeeBase()}${p}` : `https://${host}/api/v2${p}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const r = await fetchImpl(u, { headers: auth ? { authorization: auth } : {}, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`Chargebee ${r.status} on ${p}`);
    return r.json();
  };
}

async function list(get, p, params) {
  const out = [];
  let offset;
  do {
    const j = await get(p, { limit: 100, ...params, ...(offset ? { offset } : {}) });
    out.push(...(j.list || []));
    offset = j.next_offset;
  } while (offset && out.length < 5000);
  return out;
}

// → [{ plan: "start"|"grow"|"scale", status, staff, cents, ref, firstAt, firstCents }] one per
// subscription. firstAt / firstCents: its first paid invoice since the sale opened (the purchase).
async function fetchNew({ get }) {
  const ids = Object.values(PLANS);
  const rows = await list(get, "/subscriptions", { "item_price_id[in]": JSON.stringify(ids) });
  const subs = rows.map(({ subscription: s, customer: c }) => {
    const item = (s.subscription_items || []).map((i) => i.item_price_id).find((x) => ids.includes(x));
    const plan = Object.keys(PLANS).find((k) => PLANS[k] === item) || null;
    return { id: s.id, plan, status: s.status, staff: isStaff(c?.email) };
  });
  // Cash: paid invoices on the counted subscriptions since the sale opened.
  const counted = subs.filter((s) => s.plan && !s.staff && COUNTED.has(s.status));
  const cents = {};
  const first = {};
  for (let i = 0; i < counted.length; i += 50) {
    const chunk = counted.slice(i, i + 50).map((s) => s.id);
    const inv = await list(get, "/invoices", { "subscription_id[in]": JSON.stringify(chunk), "status[is]": "paid", "date[after]": String(Math.floor(SALE_START / 1000) - 1) });
    for (const { invoice } of inv) {
      const sid = invoice.subscription_id;
      cents[sid] = (cents[sid] || 0) + (invoice.amount_paid || 0);
      const at = invoice.paid_at || invoice.date || 0;
      if (at && (!first[sid] || at < first[sid].at)) first[sid] = { at, cents: invoice.amount_paid || 0 };
    }
  }
  return subs.map(({ id, ...s }) => ({
    ...s, cents: cents[id] || 0, ref: ref(`cb:${id}`),
    firstAt: first[id] ? new Date(first[id].at * 1000).toISOString() : null, firstCents: first[id]?.cents || 0,
  }));
}

function summarizeNew(subs) {
  const plans = Object.fromEntries(Object.keys(PLANS).map((k) => [k, { n: 0, cash: 0 }]));
  let staffTests = 0;
  for (const s of subs) {
    if (!s.plan) continue;
    if (s.staff) { staffTests++; continue; }
    if (!COUNTED.has(s.status)) continue;
    plans[s.plan].n++;
    plans[s.plan].cash += s.cents / 100;
  }
  for (const k of Object.keys(plans)) plans[k].cash = Math.round(plans[k].cash);
  const total = Object.values(plans).reduce((a, p) => a + p.n, 0);
  const cash = Object.values(plans).reduce((a, p) => a + p.cash, 0);
  // Counted purchases with a paid invoice, newest first.
  const recent = newestFirst(subs.filter((s) => s.plan && !s.staff && COUNTED.has(s.status) && s.ref && s.firstAt)
    .map((s) => ({ id: s.ref, kind: "new", plan: PLAN_NAME[s.plan], amount: Math.round(s.firstCents / 100), at: s.firstAt })));
  return { total, cash, plans, staffTests, recent };
}

// ---- HubSpot -----------------------------------------------------------------------------------------
async function hs(p, { token, method = "GET", body, fetchImpl = fetch }) {
  const r = await fetchImpl("https://api.hubapi.com" + p, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`HubSpot ${r.status} on ${p.split("?")[0]}`);
  return r.json();
}

// → { stages, deals: [{ name, stage, amount, staff, ref, wonAt }] }. Only Won deals get their contacts
// checked (staff tests are left out); nothing but the staff flag is kept from a contact. wonAt: when
// the deal entered the Won stage (HubSpot's date-entered property; last modified if that's missing).
async function fetchUpgrades({ token, fetchImpl }) {
  const pipe = await hs(`/crm/v3/pipelines/deals/${PIPELINE}`, { token, fetchImpl });
  const wonStages = (pipe.stages || []).filter((s) => /^won$/i.test(String(s.label).trim())).map((s) => s.id);
  const wonIds = new Set(wonStages);
  const entered = wonStages.flatMap((id) => [`hs_v2_date_entered_${id}`, `hs_date_entered_${id}`]);
  const deals = [];
  let after;
  do {
    const j = await hs("/crm/v3/objects/deals/search", {
      token, fetchImpl, method: "POST",
      body: { filterGroups: [{ filters: [{ propertyName: "pipeline", operator: "EQ", value: PIPELINE }] }], properties: ["dealname", "dealstage", "amount", "hs_lastmodifieddate", ...entered], limit: 100, after },
    });
    for (const d of j.results || []) {
      const p = d.properties;
      const won = wonIds.has(p.dealstage);
      const wonAt = won ? toIso(entered.map((k) => p[k]).find(Boolean) || p.hs_lastmodifieddate) : null;
      deals.push({ id: d.id, name: p.dealname || "", stage: p.dealstage, amount: p.amount, won, wonAt });
    }
    after = j.paging?.next?.after;
  } while (after && deals.length < 5000);
  const won = deals.filter((d) => d.won);
  const staffDeal = new Set();
  for (let i = 0; i < won.length; i += 100) {
    const chunk = won.slice(i, i + 100);
    const a = await hs("/crm/v4/associations/deals/contacts/batch/read", { token, fetchImpl, method: "POST", body: { inputs: chunk.map((d) => ({ id: d.id })) } });
    const byDeal = new Map((a.results || []).map((r) => [String(r.from.id), (r.to || []).map((t) => String(t.toObjectId))]));
    const contactIds = [...new Set([...byDeal.values()].flat())];
    const staffContacts = new Set();
    for (let k = 0; k < contactIds.length; k += 100) {
      const c = await hs("/crm/v3/objects/contacts/batch/read", { token, fetchImpl, method: "POST", body: { properties: ["email"], inputs: contactIds.slice(k, k + 100).map((id) => ({ id })) } });
      for (const x of c.results || []) if (isStaff(x.properties?.email)) staffContacts.add(String(x.id));
    }
    for (const [dealId, cs] of byDeal) if (cs.length && cs.every((id) => staffContacts.has(id))) staffDeal.add(dealId);
  }
  return deals.map(({ id, ...d }) => ({ ...d, ref: ref(`hs:${id}`), staff: staffDeal.has(String(id)) }));
}

const pathOf = (name) => (/publish/i.test(name) ? "pt" : /scale/i.test(name) ? "scale" : /grow/i.test(name) ? "grow" : "other");

function summarizeUpgrades(deals) {
  const paths = { grow: { n: 0, cash: 0 }, scale: { n: 0, cash: 0 }, pt: { n: 0, cash: 0 }, other: { n: 0, cash: 0 } };
  let estimated = 0, open = 0;
  for (const d of deals) {
    if (d.staff) continue;
    if (!d.won) { open++; continue; }
    const p = pathOf(d.name);
    const amount = Number(d.amount) || 0;
    if (!amount) estimated++;
    paths[p].n++;
    paths[p].cash += amount || PATH_PRICE[p] || 0;
  }
  const cash = Math.round(Object.values(paths).reduce((a, p) => a + p.cash, 0));
  for (const p of Object.values(paths)) p.cash = Math.round(p.cash);
  const total = Object.values(paths).reduce((a, p) => a + p.n, 0);
  // Won deals on a known path, newest first; the amount is the path price when the deal has none.
  const recent = newestFirst(deals.filter((d) => !d.staff && d.won && d.ref && d.wonAt && pathOf(d.name) !== "other").map((d) => {
    const p = pathOf(d.name);
    const amount = Number(d.amount) || 0;
    return { id: d.ref, kind: "upgrade", plan: PLAN_NAME[p], amount: Math.round(amount || PATH_PRICE[p]), at: d.wonAt, ...(amount ? {} : { estimated: true }) };
  }));
  return { total, cash, paths, freePtClaimed: Math.min(FREE_PT, paths.scale.n), estimated, open, recent };
}

// The countdown deadline on the sales page: the page's script chunks (listed in its HTML) are read,
// the Black Friday one first, and the latest date in the sale's window is the deadline. → ISO or null.
async function fetchDeadline({ fetchImpl = fetch } = {}) {
  const get = async (url) => {
    const r = await fetchImpl(url, { headers: { "user-agent": BROWSER_UA }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`sales page ${r.status} on ${url.replace("https://membership.io", "")}`);
    return r.text();
  };
  const html = await get(SALES_PAGE);
  const chunks = [...new Set(html.match(/\/_nuxt\/[A-Za-z0-9_-]+\.js/g) || [])];
  const scripts = [];
  for (const c of chunks) scripts.push(await get(`https://membership.io${c}`));
  scripts.sort((a, b) => Number(/blackFridayPreview/.test(b)) - Number(/blackFridayPreview/.test(a)));
  for (const js of scripts) {
    if (!/blackFriday/i.test(js)) continue;
    const dates = [...js.matchAll(/new Date\("(\d{4}-\d\d-\d\dT[\d:.]+Z)"\)/g)].map((m) => Date.parse(m[1]))
      .filter((t) => t >= DEADLINE_RANGE[0] && t <= DEADLINE_RANGE[1]);
    if (dates.length) return new Date(Math.max(...dates)).toISOString();
  }
  return null;
}

// → { data, error? }. Each side falls back to its last good numbers on its own.
async function bfSales({ apiKey = process.env.CHARGEBEE_API_KEY, site = process.env.CHARGEBEE_SITE || "searchie.chargebee.com", token = process.env.HUBSPOT_TOKEN, cache = CACHE, fetchImpl, now = Date.now(), deadlineMaxAgeMs = 0 } = {}) {
  const cached = (() => { try { return JSON.parse(fs.readFileSync(cache, "utf8")); } catch { return null; } })();
  const errors = [];
  let newCustomers = cached?.newCustomers ?? null;
  let upgrades = cached?.upgrades ?? null;
  let deadline = cached?.deadline ?? null;
  let deadlineCheckedAt = cached?.deadlineCheckedAt ?? null;
  try {
    if (!apiKey && !require("../billingVault").on()) throw new Error("no CHARGEBEE_API_KEY");
    newCustomers = summarizeNew(await fetchNew({ get: chargebee({ apiKey, site, fetchImpl }) }));
  } catch (e) { errors.push(`chargebee: ${e.message}`); }
  try {
    if (!token) throw new Error("no HUBSPOT_TOKEN");
    upgrades = summarizeUpgrades(await fetchUpgrades({ token, fetchImpl }));
  } catch (e) { errors.push(`hubspot: ${e.message}`); }
  // The sales page's deadline: re-read when older than deadlineMaxAgeMs (every run by default).
  const deadlineFresh = deadline && deadlineCheckedAt && now - Date.parse(deadlineCheckedAt) < deadlineMaxAgeMs;
  if (!deadlineFresh) {
    try {
      const d = await fetchDeadline({ fetchImpl });
      if (d) { deadline = d; deadlineCheckedAt = new Date(now).toISOString(); }
    } catch (e) { errors.push(`deadline: ${e.message}`); }
  }
  if (!newCustomers && !upgrades) return { data: null, error: errors.join("; ") };
  const data = { checkedAt: new Date(now).toISOString(), newCustomers, upgrades, deadline, deadlineCheckedAt };
  if (!errors.length) fs.writeFileSync(cache, JSON.stringify(data));
  return errors.length ? { data, error: errors.join("; ") } : { data };
}

module.exports = { bfSales, summarizeNew, summarizeUpgrades, pathOf, isStaff, fetchDeadline, PLANS, PIPELINE };
