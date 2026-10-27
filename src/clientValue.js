// clientValue — what a requester is worth to us, who they work for, and whether a reply to them
// needs checking first (Brandon, 2026-10-27: "What about high spend. TME purchase and other purchase
// flags to indicate the value of a client?" and "identifying if the client is a team
// member/assistant for an existing member i.e. Shana is a community manager for Matthias Barker and
// therefore the ticket is marked as with caution high spend").
//
// Their own value (Brandon, 2026-10-27, calibrated on 10 escalated customers he rated):
//   spend   = what they paid membership.io (Chargebee paid invoices, every customer on the email)
//             + what they bought outside Chargebee (HubSpot deals: TME, TME Plus, Connect, the
//             Accelerator, DFY; Mastermind from the TME Mastermind Tracker pipeline, the source of
//             truth for Mastermind members). Deals in Mio pipelines are Chargebee charges: skipped.
//   tenure  = since their first paid invoice.
//   level   very high  $11k+, or $5k+ a year for a year or more
//           high       $7.5k+
//           medium     $4k+, or $2k+ with 2+ years or add-ons (extra hours, AI Chat, mobile app…)
//           low        anything less
//           cancelled  cancelled or non-renewing: not counted ("Do not consider")
//   A legacy plan doesn't lower it (a long-time legacy client is still high value); it's noted.
//   Very high, high, a current Mastermind member, and done-for-you mean "check before replying";
//   medium is shown, low isn't. TME programme fields only add context: "Registered", "Opted In" and
//   the like are leads, not purchases.
//
// Two kinds of "member", never mixed up (Brandon, 2026-10-27):
//   TEAM MEMBER      a membership.io platform user with a seat on a client's team (Nova team role
//                    Member or Admin): staff working on that client's account.
//   AUDIENCE MEMBER  a contact in a client's hub: the client's customer, who pays the client, not us.
//
// Who they work for comes from evidence, strongest first:
//   canvas    the VIP/Enterprise canvas lists their email under a client (clientRegistry.js)
//   Nova      they're a team member on someone else's team (role Member/Admin): its owner is the
//             client, and a team owner who isn't on the canvas gets their own value checked
//   domain    their company email domain is a client's (gmail and the like never count)
//   tickets   their past HubSpot tickets, or this one, name a client ("Matthais Barker Hub Question");
//             typos allowed. If they're an audience member (contact) of that client's hubs instead,
//             it's noted as that, never as someone who works for the client.
// The requester gets the stronger of their own flags and their client's. Read-only throughout.
//
//   node src/clientValue.js <email> [--ticket <hubspot ticket id>]
require("./env");
const fs = require("fs");
const path = require("path");
const registry = require("./clientRegistry");

const T = {
  veryHigh: Number(process.env.VALUE_VERY_HIGH || 11000),
  veryHighPerYear: Number(process.env.VALUE_VERY_HIGH_PER_YEAR || 5000),
  high: Number(process.env.VALUE_HIGH || 7500),
  medium: Number(process.env.VALUE_MEDIUM || 4000),
  mediumWithTenure: Number(process.env.VALUE_MEDIUM_TENURED || 2000),
};
const LEVEL_LABEL = { very_high: "Very high value", high: "High value", medium: "Medium value", low: "Low value", cancelled: "Cancelled" };
const NOTES_NOISE = 5;
const HS = "https://api.hubapi.com";
const PORTAL = process.env.HUBSPOT_PORTAL_ID || "23365482";
const PROPS_FILE = process.env.HS_CONTACT_PROPS_FILE || path.join(__dirname, "..", "data", "hs-contact-props.json");
const PIPES_FILE = process.env.HS_DEAL_PIPELINES_FILE || path.join(__dirname, "..", "data", "hs-deal-pipelines.json");
const BASE_PROPS = ["email", "firstname", "lastname", "company", "lifecyclestage", "mio_customer_value", "total_revenue", "dfy_inquiry", "recent_conversion_event_name", "mio_subscription_status", "mio_chargebee_plan_id", "mio_chargebee_addons", "mio__mobile_app", "mio_custom_domain", "mio_trial_start_date", "hs_first_subscription_create_date", "hs_v2_date_entered_customer", "hs_predictivescoringtier", "mio_graduation_health", "num_contacted_notes", "open_tickets"];

const short = (label) => String(label).replace(/^\d+\.\s*(Mechanical|History|Sales)\s*-\s*/i, "");
const contactUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/0-1/${id}`;
const ticketUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/0-5/${id}`;
const money = (x) => { const n = parseFloat(x); return Number.isFinite(n) ? n : 0; };
const usd = (n) => (n >= 1000 ? `$${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : `$${Math.round(n)}`);
const usdFull = (n) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const monthYear = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

function hsClient({ token = process.env.HUBSPOT_TOKEN, fetchImpl = fetch } = {}) {
  if (!token) throw new Error("HUBSPOT_TOKEN not set");
  return {
    async call(p, body) {
      const r = await fetchImpl(HS + p, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`HubSpot ${r.status} on ${p.split("?")[0]}`);
      return r.json();
    },
  };
}

// Contact property definitions (their labels say which are TME purchases), cached for a day.
async function propertyMeta(hs, { now = Date.now() } = {}) {
  try {
    const c = JSON.parse(fs.readFileSync(PROPS_FILE, "utf8"));
    if (now - c.fetchedAt < 864e5 && c.props.length) return c.props;
  } catch {}
  const j = await hs.call("/crm/v3/properties/contacts");
  const props = (j.results || []).map((p) => ({ name: p.name, label: p.label || "", type: p.type }));
  try { fs.writeFileSync(PROPS_FILE, JSON.stringify({ fetchedAt: now, props })); } catch {}
  return props;
}
const tmeProps = (meta) => meta.filter((p) => /\bTME\b/i.test(p.label) && (p.type === "number" || p.type === "enumeration"));
// What a TME programme field's value says (multi-select values are ";"-separated).
// "Cancelled" / "Failed Payment" on a paid programme (TME Plus) mean they were paying members.
const TME_BOUGHT = /\b(purchased?|upgrade|early bird|vip ticket|buyers?|cancell?ed|failed payment)\b/i;
const TME_PARTNER = /\b(affiliate|jv|partners?)\b/i;
function tmeKind(label, value) {
  if (/opted out of email/i.test(label)) return null;
  const parts = String(value).split(";").map((x) => x.trim());
  if (parts.some((x) => TME_BOUGHT.test(x)) || (/all buyers/i.test(label) && parts.some((x) => /^(yes|true)$/i.test(x)))) return "bought";
  if (parts.some((x) => TME_PARTNER.test(x))) return "partner";
  return "other";
}

// Pure: what one HubSpot contact record says: TME purchases and programme fields, done-for-you,
// add-on signals, dates for when Chargebee has nothing, and context notes.
function valueFrom(v, meta) {
  const byName = Object.fromEntries(meta.map((p) => [p.name, p]));
  const amounts = [];
  const flags = [];
  for (const [name, val] of Object.entries(v || {})) {
    if (val == null || val === "") continue;
    const m = byName[name];
    if (!m || !/\bTME\b/i.test(m.label)) continue;
    // Mastermind money comes from the TME Mastermind Tracker deals, never these fields (Jeremy's
    // "TME Mastermind - Amount" repeated his $16,200 Tracker deal).
    if (m.type === "number" && /amount/i.test(m.label)) { const a = money(val); if (a > 0 && !/mastermind/i.test(m.label)) amounts.push({ label: m.label, amount: a }); }
    else if (m.type === "enumeration" && !["no", "0", "false"].includes(String(val).toLowerCase())) {
      const kind = tmeKind(m.label, val);
      if (kind) flags.push({ label: m.label, value: String(val), kind });
    }
  }
  amounts.sort((a, b) => b.amount - a.amount);
  const notes = [];
  const bought = flags.filter((f) => f.kind === "bought");
  const partner = flags.filter((f) => f.kind === "partner");
  const leads = flags.filter((f) => f.kind === "other");
  if (bought.length) notes.push(`TME buyer: ${bought.slice(0, 4).map((f) => `${short(f.label)} = ${f.value}`).join("; ")}.`);
  if (partner.length) notes.push(`TME partner history: ${partner.slice(0, 3).map((f) => `${short(f.label)} = ${f.value}`).join("; ")}.`);
  if (leads.length) notes.push(`TME contact without a purchase on these: ${leads.slice(0, 4).map((f) => `${short(f.label)} = ${f.value}`).join("; ")}.`);
  if (v.hs_predictivescoringtier === "tier_1") notes.push("HubSpot contact priority: tier_1.");
  if (money(v.mio_graduation_health) < 0) notes.push(`Graduation health ${v.mio_graduation_health} (negative).`);
  if (money(v.num_contacted_notes) >= NOTES_NOISE) notes.push(`${v.num_contacted_notes} prior contact notes: long relationship history.`);
  if (money(v.open_tickets) > 0) notes.push(`${v.open_tickets} open ticket(s).`);
  const dates = [v.mio_trial_start_date, v.hs_first_subscription_create_date, v.hs_v2_date_entered_customer].map((d) => Date.parse(d)).filter(Boolean);
  return {
    name: [v.firstname, v.lastname].filter(Boolean).join(" ") || v.email || "",
    email: v.email || null, company: v.company || null,
    hsSpend: Math.max(money(v.mio_customer_value), money(v.total_revenue)),
    hsPlan: v.mio_chargebee_plan_id || null, hsStatus: v.mio_subscription_status || null,
    hsAddons: String(v.mio_chargebee_addons || "").split(",").map((x) => x.trim()).filter(Boolean),
    hsSince: dates.length ? Math.min(...dates) : null,
    mobileApp: /^yes$/i.test(String(v.mio__mobile_app || "")), customDomain: money(v.mio_custom_domain) > 0,
    tme: amounts.reduce((sum, x) => sum + x.amount, 0), tmeAmounts: amounts, tmeFlags: flags,
    tmeBuyer: bought.length > 0 || amounts.length > 0, tmePartner: partner.length > 0,
    dfy: v.dfy_inquiry || /done for you/i.test(String(v.recent_conversion_event_name || "")) ? (v.dfy_inquiry || "recent conversion") : null,
    notes,
  };
}

// HubSpot deal pipelines, cached for a day: which are billed outside Chargebee, and their stages.
const MASTERMIND_TRACKER = /TME Mastermind Tracker/i; // the source of truth for Mastermind members (Brandon, 2026-10-27)
const SKIPPED_PIPELINE = /TME Mastermind Sales/i;     // the same money as the Tracker's deals
const CHARGEBEE_BILLED = /^(\[ARCHIVE\]\s*-?\s*)?(Mio\b|Platform\b|Self-Serve)|Black Friday|\bBF \d|CS Upgrades|Stu DCA Fulfillment/i;
const OUTSIDE = /\b(TME|Mastermind|Connect|Accelerator|Predictable Profits|DCA|DFY)\b/i;
async function dealPipelines(hs, { now = Date.now() } = {}) {
  try {
    const c = JSON.parse(fs.readFileSync(PIPES_FILE, "utf8"));
    if (now - c.fetchedAt < 864e5 && Object.keys(c.pipes).length) return c.pipes;
  } catch {}
  const j = await hs.call("/crm/v3/pipelines/deals");
  const pipes = {};
  for (const p of j.results || []) {
    pipes[p.id] = { label: p.label, stages: Object.fromEntries((p.stages || []).map((st) => [st.id, { label: st.label, won: !!(st.metadata && st.metadata.probability === "1.0") }])) };
  }
  try { fs.writeFileSync(PIPES_FILE, JSON.stringify({ fetchedAt: now, pipes })); } catch {}
  return pipes;
}

// Pure: a contact's deals → what they bought outside Chargebee, and their Mastermind status.
function dealsFrom(deals, pipes) {
  const outside = [];
  const mm = [];
  for (const d of deals || []) {
    const pipe = pipes[d.pipeline];
    if (!pipe) continue;
    const stage = pipe.stages[d.dealstage] || { label: String(d.dealstage), won: false };
    const row = { name: d.dealname || "", amount: money(d.amount), pipeline: pipe.label, stage: stage.label, at: Date.parse(d.closedate) || null };
    if (MASTERMIND_TRACKER.test(pipe.label)) {
      const state = /lost|cancel/i.test(stage.label) ? "former" : /paused/i.test(stage.label) ? "paused" : "current";
      mm.push({ ...row, state });
      if (state !== "former") outside.push(row);
    } else if (!SKIPPED_PIPELINE.test(pipe.label) && OUTSIDE.test(pipe.label) && !CHARGEBEE_BILLED.test(pipe.label) && stage.won) outside.push(row);
  }
  const mastermind = mm.find((x) => x.state === "current") || mm.find((x) => x.state === "paused") || mm.find((x) => x.state === "former") || null;
  return { outside, mastermind, firstAt: outside.map((x) => x.at).filter(Boolean).sort((x, y) => x - y)[0] || null };
}

// Pure: the level from spend, tenure and add-ons.
function levelOf({ spend, years, cancelled, extras = 0 }) {
  if (cancelled) return "cancelled";
  if (!(spend > 0)) return null;
  if (spend >= T.veryHigh || (years >= 1 && spend / years >= T.veryHighPerYear)) return "very_high";
  if (spend >= T.high) return "high";
  if (spend >= T.medium || (spend >= T.mediumWithTenure && (years >= 2 || extras > 0))) return "medium";
  return "low";
}

// Pure: which line the level crossed, in words ("over $11k", "$2k+ with 3 years").
function levelWhy({ level, spend, years, addons = [], extras = 0, status }) {
  const k = (n) => usd(n);
  if (level === "cancelled") return `${status || "cancelled"}: not counted`;
  if (level === "very_high") return spend >= T.veryHigh ? `over ${k(T.veryHigh)}` : `~${usd(spend / years)} a year, over ${k(T.veryHighPerYear)} a year`;
  if (level === "high") return `over ${k(T.high)}`;
  if (level === "medium") {
    if (spend >= T.medium) return `over ${k(T.medium)}`;
    if (years >= 2) return `over ${k(T.mediumWithTenure)} with ${Math.floor(years)} years`;
    return `over ${k(T.mediumWithTenure)} with extras (${addons.slice(0, 3).join(", ") || `${extras}`})`;
  }
  if (level === "low") return spend < T.mediumWithTenure ? `under ${k(T.mediumWithTenure)}` : `under ${k(T.medium)}, under 2 years, no extras`;
  return "nothing paid on record";
}

// Plan name with what kind of legacy it is (Brandon: the May 2023 legacy plans are metered, unlike the
// true legacy plans with unmetered upload hours).
function planLabel(planId, mrr) {
  if (!planId) return null;
  const { planName, planFamily } = require("./payingLevels");
  const fam = planFamily(planId);
  const legacy = /^may-2023-(basic|pro|business)$/.test(fam) ? "May 2023 legacy, metered hours" : /^(basic|pro|business)$/.test(fam) ? "true legacy, unmetered hours" : null;
  const period = /yearly/i.test(planId) ? " yearly" : /monthly/i.test(planId) ? " monthly" : "";
  return `${planName(planId)}${period}${legacy ? ` (${legacy})` : ""}${mrr ? `, $${Math.round(mrr)}/mo` : ""}`;
}

// Pure: one person's value, from HubSpot (h), their deals (d) and Chargebee (cb, null if none).
function worth(h, d, cb, { now = Date.now() } = {}) {
  const hasCb = !!(cb && cb.customers && cb.customers.length);
  const isMm = (x) => MASTERMIND_TRACKER.test(x.pipeline);
  const mastermindSpend = d.outside.filter(isMm).reduce((sum, x) => sum + x.amount, 0);
  // TME deals and the TME "…Amount" contact fields record the same purchases: take the larger.
  const others = d.outside.filter((x) => !isMm(x));
  const dealsOther = others.reduce((sum, x) => sum + x.amount, 0);
  const otherSpend = Math.max(dealsOther, h.tme);
  const platform = hasCb ? cb.paid : h.hsSpend;
  const spend = platform + mastermindSpend + otherSpend;
  // Where the money came from, for the card: membership.io, Mastermind, TME, Connect, …
  const family = (p) => (/connect/i.test(p) ? "Connect" : /accelerator/i.test(p) ? "Accelerator" : /\b(dfy|dca)\b/i.test(p) ? "DFY" : "TME");
  const parts = [];
  if (platform > 0) parts.push({ label: "membership.io", amount: platform });
  if (mastermindSpend > 0) parts.push({ label: "Mastermind", amount: mastermindSpend });
  if (h.tme > dealsOther) parts.push({ label: "TME", amount: h.tme });
  else for (const f of ["TME", "Connect", "Accelerator", "DFY"]) { const a = others.filter((x) => family(x.pipeline) === f).reduce((sum, x) => sum + x.amount, 0); if (a > 0) parts.push({ label: f, amount: a }); }
  const starts = [hasCb && cb.firstPaidAt ? cb.firstPaidAt * 1000 : null, d.firstAt, hasCb ? null : h.hsSince].filter(Boolean);
  const since = starts.length ? Math.min(...starts) : null;
  const years = since ? (now - since) / 3.156e10 : 0;
  const mmCurrent = !!(d.mastermind && d.mastermind.state !== "former");
  const status = hasCb ? cb.status : h.hsStatus;
  const cancelled = !mmCurrent && (hasCb ? !["active", "in_trial", "future", "paused"].includes(cb.status) : /cancel|non_renewing/i.test(String(h.hsStatus || "")));
  const addons = hasCb ? cb.addons : h.hsAddons;
  const extras = addons.length + (h.mobileApp ? 1 : 0) + (h.customDomain ? 1 : 0);
  const level = levelOf({ spend, years, cancelled, extras });
  const why = levelWhy({ level, spend, years, addons, extras, status });
  const indicators = [];
  if (d.mastermind) indicators.push(d.mastermind.state === "current" ? `Mastermind member (${d.mastermind.stage})` : d.mastermind.state === "paused" ? "Mastermind member, paused" : "former Mastermind member");
  if (h.tmeBuyer || parts.some((x) => x.label === "TME")) indicators.push("TME buyer");
  if (h.tmePartner) indicators.push("TME partner");
  const reasons = [];
  if (level === "very_high" || level === "high") reasons.push(`${LEVEL_LABEL[level]}: ${usdFull(spend)}${since ? ` since ${monthYear(since)}` : ""}${years >= 1 ? ` (~${usd(spend / years)} a year)` : ""}.`);
  if (mmCurrent) reasons.push(`Mastermind member (TME Mastermind Tracker: ${d.mastermind.stage}).`);
  if (h.dfy) reasons.push(`Done-for-you buyer or enquiry (${h.dfy}): someone else may own the reply.`);
  return {
    spend, parts, why, indicators, platform, platformSource: hasCb ? "Chargebee paid invoices" : "HubSpot Mio customer value (no Chargebee customer)",
    mastermindSpend, otherSpend, outside: d.outside, mastermind: d.mastermind,
    since, years, level, cancelled, status,
    plan: planLabel(hasCb ? cb.planId : h.hsPlan, hasCb ? cb.mrr : 0), addons, extras,
    chargebeeUrl: hasCb ? cb.url : null,
    caution: reasons.length > 0, reasons,
  };
}

async function contactId(hs, email) {
  const q = (prop, op) => hs.call("/crm/v3/objects/contacts/search", { filterGroups: [{ filters: [{ propertyName: prop, operator: op, value: email }] }], properties: ["email"], limit: 1 });
  let j = await q("email", "EQ");
  if (!(j.results || []).length) j = await q("hs_additional_emails", "CONTAINS_TOKEN");
  return (j.results || [])[0] ? String(j.results[0].id) : null;
}

async function contactDeals(hs, cid) {
  const a = await hs.call(`/crm/v4/objects/contacts/${cid}/associations/deals?limit=100`);
  const ids = (a.results || []).map((r) => String(r.toObjectId));
  if (!ids.length) return [];
  const b = await hs.call("/crm/v3/objects/deals/batch/read", { properties: ["dealname", "amount", "dealstage", "pipeline", "closedate"], inputs: ids.slice(0, 100).map((id) => ({ id })) });
  return (b.results || []).map((x) => x.properties || {});
}

// One person's value, by email: HubSpot contact + deals, and Chargebee.
async function contactValue(hs, meta, email, { cb, pipes } = {}) {
  const [id, cbv] = await Promise.all([
    contactId(hs, email),
    cb ? cb.valueByEmail(email).catch((e) => ({ error: e.message })) : Promise.resolve(null),
  ]);
  const cbOk = cbv && !cbv.error ? cbv : null;
  if (!id && !(cbOk && cbOk.customers.length)) return { found: false, email, chargebeeError: cbv && cbv.error ? cbv.error : null };
  let h = valueFrom({ email }, meta);
  let deals = [];
  if (id) {
    const names = [...new Set([...BASE_PROPS, ...tmeProps(meta).map((p) => p.name)])];
    const [j, ds] = await Promise.all([
      hs.call("/crm/v3/objects/contacts/batch/read", { properties: names, inputs: [{ id }] }),
      contactDeals(hs, id).catch(() => []),
    ]);
    h = valueFrom(((j.results || [])[0] || {}).properties || {}, meta);
    deals = ds;
  }
  const w = worth(h, dealsFrom(deals, pipes || {}), cbOk);
  return { found: true, contactId: id, url: id ? contactUrl(id) : null, ...h, ...w, chargebeeError: cbv && cbv.error ? cbv.error : null };
}

// Their tickets, newest first (subject and the opening message).
async function pastTickets(hs, cid, { limit = 40 } = {}) {
  const a = await hs.call(`/crm/v4/objects/contacts/${cid}/associations/tickets?limit=100`);
  const ids = (a.results || []).map((r) => String(r.toObjectId)).sort((x, y) => Number(y) - Number(x)).slice(0, limit);
  if (!ids.length) return [];
  const b = await hs.call("/crm/v3/objects/tickets/batch/read", { properties: ["subject", "content", "createdate"], inputs: ids.map((id) => ({ id })) });
  return (b.results || []).map((t) => ({ id: String(t.id), subject: t.properties.subject || "", text: String(t.properties.content || "").slice(0, 4000), createdAt: t.properties.createdate || null }));
}

// Nova: the teams this email's user accounts are on, with their role and each team's owner.
async function novaTeams(email, nova) {
  const { rowsOf, via } = require("./lookup");
  const users = rowsOf(await nova(`/nova-api/users?search=${encodeURIComponent(email)}&perPage=25`)).filter((u) => String(u.f.email || "").toLowerCase() === email);
  const out = [];
  for (const u of users) {
    for (const t of rowsOf(await nova(via("teams", "users", u.id, "teams", "belongsToMany")))) out.push({ teamId: t.id, teamName: t.f.name || "?", ownerEmail: String(t.f["owner->email"] || "").toLowerCase(), role: String(t.f.role || "") });
  }
  return out;
}
// Nova: the client teams whose hubs this email is an audience member of.
async function novaAudienceTeams(email, nova, { max = 10 } = {}) {
  const { rowsOf, via } = require("./lookup");
  const auds = rowsOf(await nova(`/nova-api/audiences?search=${encodeURIComponent(email)}&perPage=50`)).filter((a) => String(a.f.email || "").toLowerCase() === email).slice(0, max);
  const teams = new Map();
  for (const a of auds) for (const h of rowsOf(await nova(via("hubs", "audiences", a.id, "hubs", "belongsToMany")))) { const t = h.f.team || {}; if (t.id) teams.set(String(t.id), { teamId: t.id, teamName: t.label || "?" }); }
  return [...teams.values()];
}

const sameName = (a, b) => {
  const x = registry.tokens(a);
  const y = registry.tokens(b);
  return x.length > 0 && x.length === y.length && x.every((w, i) => w === y[i] || (w.length >= 5 && registry.osa(w, y[i]) <= 1));
};
const isOwner = (role) => /owner/i.test(role || "");
const valuable = (v) => !!(v && v.found && (v.level === "very_high" || v.level === "high" || (v.mastermind && v.mastermind.state !== "former")));

async function assess(email, { ticket = null, hs, cb, nova, teams, audienceTeams, reg, log = () => {} } = {}) {
  email = String(email || "").trim().toLowerCase();
  const out = { email, self: null, links: [], caution: false, errors: [] };
  const soft = (p, what) => Promise.resolve(p).catch((e) => { out.errors.push(`${what}: ${e.message}`); return null; });
  reg = reg || (await registry.ensureFresh({ log }));
  if (hs === undefined) hs = process.env.HUBSPOT_TOKEN ? hsClient() : null;
  if (nova === undefined) nova = require("./lookup").novaRo;
  if (cb === undefined) cb = process.env.CHARGEBEE_API_KEY ? require("./chargebeeClient").createChargebeeClient() : null;

  const [meta, pipes] = hs ? await Promise.all([soft(propertyMeta(hs), "HubSpot properties"), soft(dealPipelines(hs), "HubSpot deal pipelines")]) : [null, null];
  const value = (e) => contactValue(hs, meta, e, { cb, pipes: pipes || {} });
  const [self, teamRows] = await Promise.all([
    hs && meta ? soft(value(email), "value") : null,
    teams ? teams : nova ? soft(novaTeams(email, nova), "Nova teams") : null,
  ]);
  out.self = self;
  if (self && self.chargebeeError) out.errors.push(`Chargebee: ${self.chargebeeError}`);

  const links = new Map();
  const add = (client, kind, how, extra = {}) => {
    const key = client.name.toLowerCase();
    const l = links.get(key) || { client, kinds: new Set(), how: [], tickets: [] };
    l.kinds.add(kind);
    if (how && !l.how.includes(how)) l.how.push(how);
    if (extra.ticket && !l.tickets.some((t) => t.id === extra.ticket.id)) l.tickets.push(extra.ticket);
    links.set(key, l);
  };

  // 1. The canvas lists this email under a client.
  const listed = registry.byEmail(email, reg);
  if (listed) add(listed.client, listed.role ? "works-for" : "account", listed.role ? `the canvas lists them as ${listed.role}` : "the canvas lists this email on the account");
  // 2. Same company email domain as a client.
  for (const c of registry.byDomain(email, reg)) if (!listed || listed.client.name !== c.name) add(c, "works-for", `same company email domain (@${registry.domainOf(email)})`);
  // 3. On someone else's team in Nova.
  for (const t of teamRows || []) {
    if (isOwner(t.role) || !t.ownerEmail || t.ownerEmail === email) continue;
    const how = `team member (platform user, role ${t.role || "?"}) on their membership.io team ${t.teamId} "${t.teamName}" in Nova`;
    const c = (registry.byEmail(t.ownerEmail, reg) || {}).client;
    if (c) add(c, "works-for", how);
    else add({ name: t.teamName, tier: null, aliases: [t.teamName], emails: [{ email: t.ownerEmail }] }, "works-for", how);
  }
  // 4. Their tickets name a client.
  const tickets = [];
  if (ticket && (ticket.subject || ticket.body)) tickets.push({ id: String(ticket.id || ""), subject: ticket.subject || "", text: String(ticket.body || "").slice(0, 4000), createdAt: ticket.createdAt || null, current: true });
  if (hs && self && self.found && self.contactId) for (const t of (await soft(pastTickets(hs, self.contactId), "past tickets")) || []) if (!ticket || t.id !== String(ticket.id)) tickets.push(t);
  const own = listed && !listed.role ? listed.client.name : null;
  for (const t of tickets) {
    const inSubject = new Set(registry.mentions(t.subject, reg).map((m) => m.client.name));
    for (const m of registry.mentions(`${t.subject}\n${t.text}`, reg)) {
      if (m.client.name === own) continue;
      add(m.client, "named", null, { ticket: { id: t.id, subject: t.subject, date: String(t.createdAt || "").slice(0, 10), current: !!t.current, matched: m.matched, inSubject: inSubject.has(m.client.name), url: t.id ? ticketUrl(t.id) : null } });
    }
  }
  out.links = [...links.values()];
  for (const l of out.links) l.tickets.sort((x, y) => (y.current ? 1 : 0) - (x.current ? 1 : 0) || String(y.date).localeCompare(String(x.date)));

  // Tickets alone are evidence only when they're clearly about the client: named in a subject, named in
  // 2+ tickets, or their domain/email used. One passing mention ("I'm in Amy Porterfield's membership")
  // is just a mention.
  for (const l of out.links) {
    if (l.kinds.size === 1 && l.kinds.has("named")) l.weak = !(l.tickets.some((t) => t.inSubject || /[.@]/.test(t.matched)) || l.tickets.length >= 2);
  }
  // A ticket naming a client can come from one of that client's audience members (a contact in their
  // hub, writing about it): check before calling it "works for".
  const namedOnly = out.links.filter((l) => l.kinds.size === 1 && l.kinds.has("named"));
  if (namedOnly.length && nova) {
    const aud = audienceTeams || (await soft(novaAudienceTeams(email, nova), "Nova memberships")) || [];
    for (const l of namedOnly) if (aud.some((t) => (l.client.aliases || [l.client.name]).some((a) => sameName(a, t.teamName)))) l.audience = true;
  }
  // What each client they work for is worth (their first listed email pays us).
  if (hs && meta) {
    for (const l of out.links.filter((x) => !x.audience && !x.weak && x.client.emails && x.client.emails[0]).slice(0, 3)) {
      if (listed && !listed.role && l.client.name === listed.client.name && self && self.found && l.client.emails[0].email === email) { l.value = self; continue; }
      l.value = await soft(value(l.client.emails[0].email), `value of ${l.client.name}`);
    }
  }
  for (const l of out.links) {
    l.kinds = [...l.kinds];
    l.caution = !l.audience && !l.weak && (!!l.client.tier || valuable(l.value));
  }
  out.caution = !!(self && self.caution) || out.links.some((l) => l.caution);
  return out;
}

// ---- rendering ----
const linkLabel = (l) => `${l.client.name}${l.client.tier ? ` (${l.client.tier})` : ""}`;
function evidence(l, { slack = false } = {}) {
  const parts = [...l.how];
  for (const t of l.tickets.slice(0, 2)) {
    const subj = (t.subject || "(no subject)").replace(/[<>|]/g, "").slice(0, 70);
    const where = t.current ? "this ticket" : `their ticket from ${t.date || "?"}`;
    parts.push(slack && t.url ? `${where} <${t.url}|${subj}>` : `${where} "${subj}"${t.url ? ` (${t.url})` : ""}`);
  }
  if (l.tickets.length > 2) parts.push(`${l.tickets.length - 2} more ticket(s)`);
  return parts.join("; ");
}
const verb = (l) => (l.audience ? "audience member (contact) in the hubs of" : l.weak ? "mentions" : l.kinds.includes("account") ? "on the account of" : "works for");

// "$5.7k spent ($4.7k membership.io + $1k TME), over $4k · since Aug 2019 (~$793 a year) · Legacy Business…"
function spentText(v) {
  const p = v.parts || [];
  const split = p.length > 1 || (p.length === 1 && p[0].label !== "membership.io") ? ` (${p.map((x) => `${usd(x.amount)} ${x.label}`).join(" + ")})` : "";
  return `${usd(v.spend)} spent${split}${v.why ? `, ${v.why}` : ""}`;
}
function summary(v) {
  const bits = [spentText(v)];
  if (v.since) bits.push(`since ${monthYear(v.since)}${v.years >= 1 ? ` (~${usd(v.spend / v.years)} a year)` : ""}`);
  bits.push(...(v.indicators || []));
  if (v.plan) bits.push(v.plan);
  return bits.join(" · ");
}

// One context line for the ticket card; "" when there's nothing to flag. Their own level is explained
// whenever it's shown: what they spent and where (membership.io, TME, Mastermind), the line it crossed,
// and the TME / Mastermind indicators (Brandon, 2026-10-27).
function cardLine(a) {
  if (!a) return "";
  const s = a.self && a.self.found ? a.self : null;
  const lvl = s ? s.level : null;
  const mmCurrent = !!(s && s.mastermind && s.mastermind.state !== "former");
  const head = lvl === "very_high" ? "🔴 *Very high value, check before replying:*"
    : lvl === "high" ? "🟠 *High value, check before replying:*"
    : a.caution ? "⚠️ *Check before replying:*"
    : lvl === "medium" ? "🟡 *Medium value:*" : null;
  const bits = [];
  if (s && (["very_high", "high", "medium"].includes(lvl) || mmCurrent)) {
    // Under the ⚠️ heading the level isn't named yet: say it.
    const prefix = head && head.startsWith("⚠️") ? (lvl === "medium" ? "🟡 medium value: " : lvl === "low" ? "low value: " : !lvl ? "no platform spend: " : "") : "";
    bits.push(prefix + summary(s));
  }
  if (s && s.dfy) bits.push(`done-for-you enquiry (${String(s.dfy).replace(/;/g, ", ")}): the DFY team may own this`);
  for (const l of a.links.filter((x) => x.caution).slice(0, 2)) {
    const v = l.value && l.value.found && l.value !== s && ["very_high", "high", "medium"].includes(l.value.level) ? `, ${LEVEL_LABEL[l.value.level].toLowerCase()} (${spentText(l.value)})` : "";
    bits.push(`${verb(l)} *${linkLabel(l)}*${v} (${evidence(l, { slack: true })})`);
  }
  if (s && lvl === "cancelled" && bits.length) bits.push(`their own plan is ${s.status || "cancelled"} (${usd(s.spend)} spent, not counted${s.indicators.length ? `; ${s.indicators.join(", ")}` : ""})`);
  if (head && bits.length) return `${head} ${bits.join(" · ")}`.slice(0, 2900);
  const aud = a.links.filter((l) => l.audience);
  if (aud.length) return `ℹ️ Audience member (contact) in the hubs of ${aud.map((l) => `*${linkLabel(l)}*`).join(", ")}: named in their tickets, but they're that client's customer, not their staff`.slice(0, 2900);
  return "";
}

// The section the DA reads (lookup.js output).
function promptBlock(a) {
  const L = ["CLIENT VALUE AND WHO THEY WORK FOR (computed in code from Chargebee, HubSpot deals and the canvas; read before drafting):"];
  L.push(a.caution
    ? "• ⚠️ CHECK BEFORE REPLYING: a reply to this person needs escalating and discussing before it goes out (say so at the top of your answer, with the reasons below)."
    : "• No caution flags from their value or who they work for.");
  const s = a.self;
  if (!s) L.push("• Their own value: not checked (HubSpot unavailable).");
  else if (!s.found) L.push("• Their own value: no HubSpot contact or Chargebee customer with this email.");
  else {
    L.push(`• Their own value: ${s.level ? LEVEL_LABEL[s.level].toUpperCase() : "NONE (nothing paid)"} · ${summary(s)}${s.status ? ` · plan status ${s.status}` : ""}${s.company ? ` · company ${s.company}` : ""}`);
    L.push(`  Why this level: ${usdFull(s.spend)} spent${s.parts.length ? ` (${s.parts.map((x) => `${usdFull(x.amount)} ${x.label}`).join(" + ")})` : ""}, ${s.why}${s.years ? `, over ${s.years.toFixed(1)} years` : ""}. Indicators: ${s.indicators.length ? s.indicators.join(", ") : "no TME or Mastermind purchase"}.`);
    L.push(`  Spend ${usdFull(s.spend)} = ${usdFull(s.platform)} from ${s.platformSource}${s.mastermindSpend ? ` + ${usdFull(s.mastermindSpend)} Mastermind (Tracker)` : ""}${s.otherSpend ? ` + ${usdFull(s.otherSpend)} TME and other programmes bought outside Chargebee` : ""}.${s.chargebeeUrl ? ` Chargebee: ${s.chargebeeUrl}` : ""}${s.url ? ` HubSpot: ${s.url}` : ""}`);
    if (s.outside.length) L.push(`  Bought outside Chargebee: ${s.outside.slice(0, 6).map((x) => `${x.name || "deal"} ${usdFull(x.amount)} (${x.pipeline}, ${x.stage})`).join("; ")}`);
    if (s.mastermind) L.push(`  Mastermind: ${s.mastermind.state === "former" ? "former member" : s.mastermind.state === "paused" ? "paused member" : "CURRENT member"} (TME Mastermind Tracker: ${s.mastermind.name || "deal"} ${usdFull(s.mastermind.amount)}, ${s.mastermind.stage}).`);
    if (s.addons.length || s.mobileApp || s.customDomain) L.push(`  Extras: ${[...s.addons, s.mobileApp ? "mobile app" : null, s.customDomain ? "custom domain" : null].filter(Boolean).join(", ")}`);
    if (s.level === "cancelled") L.push("  Cancelled or set not to renew: not counted as a valuable client.");
    for (const r of s.reasons) L.push(`  ! ${r}`);
    for (const n of s.notes) L.push(`  - ${n}`);
    L.push(`  (Levels: very high $${T.veryHigh / 1000}k+ or $${T.veryHighPerYear / 1000}k+ a year; high $${T.high / 1000}k+; medium $${T.medium / 1000}k+, or $${T.mediumWithTenure / 1000}k+ with 2+ years or add-ons; cancelled or non-renewing isn't counted. Very high, high, Mastermind and done-for-you mean check before replying.)`);
  }
  if (!a.links.length) L.push("• Works for: no client found (canvas, Nova team access, company domain and their tickets checked).");
  for (const l of a.links) {
    L.push(`• ${l.audience ? "AUDIENCE MEMBER (contact) in the hubs of" : l.weak ? "Mentions" : l.kinds.includes("account") ? "On the account of" : "WORKS FOR"} ${linkLabel(l)}: ${evidence(l)}`);
    if (l.weak) L.push("  One passing mention in a ticket body: not evidence they work for this client.");
    if (l.audience) L.push("  They're an audience member (contact) in this client's hub: the client's customer, who pays the client, not membership.io. A ticket naming the client is about that hub access; it doesn't make them the client's staff or a platform user on the client's team.");
    const v = l.value;
    if (v && v.found && v !== s) L.push(`  ${l.client.name}'s own value: ${v.level ? LEVEL_LABEL[v.level] : "none"} · ${summary(v)}${v.mastermind && v.mastermind.state !== "former" ? " · Mastermind member" : ""}`);
    if (l.client.note) L.push(`  Canvas: ${l.client.note}`);
  }
  for (const e of a.errors) L.push(`⚠️ ${e}`);
  return L.join("\n");
}

module.exports = { assess, valueFrom, dealsFrom, levelOf, levelWhy, worth, planLabel, cardLine, promptBlock, contactValue, propertyMeta, dealPipelines, pastTickets, novaTeams, novaAudienceTeams, hsClient, sameName, T };

if (require.main === module) {
  const args = process.argv.slice(2);
  const email = args.find((x) => /@/.test(x));
  const ti = args.indexOf("--ticket");
  if (!email) { console.log("usage: node src/clientValue.js <email> [--ticket <hubspot ticket id>]"); process.exit(2); }
  (async () => {
    let ticket = null;
    if (ti >= 0 && args[ti + 1]) {
      const t = await hsClient().call(`/crm/v3/objects/tickets/${args[ti + 1]}?properties=subject,content,createdate`);
      ticket = { id: t.id, subject: t.properties.subject, body: t.properties.content, createdAt: t.properties.createdate };
    }
    const a = await assess(email, { ticket, log: console.error });
    console.log(promptBlock(a));
    console.log(`\nCard line: ${cardLine(a) || "(none)"}`);
    process.exit(0);
  })().catch((e) => { console.error(`clientValue: ${e.message}`); process.exit(1); });
}
