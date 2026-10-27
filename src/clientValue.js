// clientValue — what a requester is worth to us, who they work for, and whether a reply to them
// needs the caution check first (Brandon, 2026-10-27: "What about high spend. TME purchase and other
// purchase flags to indicate the value of a client?" and "identifying if the client is a team
// member/assistant for an existing member i.e. Shana is a community manager for Matthias Barker and
// therefore the ticket is marked as with caution high spend").
//
// Their own value is customer-caution/check.py ported to Node, same thresholds: lifetime spend =
// max(Mio customer value, total revenue) + every TME "…Amount" purchase; done-for-you; a cancelled or
// non-renewing plan. $1k+ is caution, $5k+ always escalates. One change from check.py: a TME
// programme field counts only when its value says they bought ("Purchase", "Upgrade", "Early Bird",
// "VIP Ticket", All Buyers "Yes", or "Cancelled"/"Failed Payment" on a paid one) or were a partner ("Past Affiliate", "Past JV"). "Registered",
// "Opted In", "Enrolled", "Free Ticket" and email opt-outs are leads, not customers: a context note
// only (on 2026-10-27 the check.py rule flagged a $0 workshop registrant as caution).
//
// Two kinds of "member", never mixed up (Brandon, 2026-10-27):
//   TEAM MEMBER      a membership.io platform user with a seat on a client's team (Nova team role
//                    Member or Admin): staff working on that client's account.
//   AUDIENCE MEMBER  a contact in a client's hub: the client's customer, who pays the client, not us.
//
// Who they work for comes from evidence, strongest first:
//   canvas    the VIP/Enterprise canvas lists their email under a client (clientRegistry.js)
//   Nova      they're a team member on someone else's team (role Member/Admin): its owner is the client,
//             and a team owner who isn't on the canvas gets their own value checked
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

const SPEND_CAUTION = Number(process.env.CLIENT_SPEND_CAUTION || 1000);
const SPEND_HIGH = Number(process.env.CLIENT_SPEND_HIGH || 5000);
const NOTES_NOISE = 5;
const HS = "https://api.hubapi.com";
const PORTAL = process.env.HUBSPOT_PORTAL_ID || "23365482";
const PROPS_FILE = process.env.HS_CONTACT_PROPS_FILE || path.join(__dirname, "..", "data", "hs-contact-props.json");
const BASE_PROPS = ["email", "firstname", "lastname", "company", "lifecyclestage", "mio_customer_value", "total_revenue", "dfy_inquiry", "recent_conversion_event_name", "mio_is_cancelled", "mio_subscription_status", "mio_chargebee_plan_id", "mio_chargebee_plan_price", "hs_predictivescoringtier", "mio_graduation_health", "num_contacted_notes", "open_tickets"];

const short = (label) => String(label).replace(/^\d+\.\s*(Mechanical|History|Sales)\s*-\s*/i, "");
const contactUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/0-1/${id}`;
const ticketUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/0-5/${id}`;
const money = (x) => { const n = parseFloat(x); return Number.isFinite(n) ? n : 0; };
const usd = (n) => (n >= 1000 ? `$${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : `$${Math.round(n)}`);
const usdFull = (n) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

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

// Pure: check.py's build(), on one contact's property values.
function valueFrom(v, meta) {
  const byName = Object.fromEntries(meta.map((p) => [p.name, p]));
  const amounts = [];
  const flags = [];
  for (const [name, val] of Object.entries(v || {})) {
    if (val == null || val === "") continue;
    const m = byName[name];
    if (!m || !/\bTME\b/i.test(m.label)) continue;
    if (m.type === "number" && /amount/i.test(m.label)) { const a = money(val); if (a > 0) amounts.push({ label: m.label, amount: a }); }
    else if (m.type === "enumeration" && !["no", "0", "false"].includes(String(val).toLowerCase())) {
      const kind = tmeKind(m.label, val);
      if (kind) flags.push({ label: m.label, value: String(val), kind });
    }
  }
  amounts.sort((a, b) => b.amount - a.amount);
  const tme = amounts.reduce((s, a) => s + a.amount, 0);
  const mio = money(v.mio_customer_value);
  const revenue = money(v.total_revenue);
  const spend = Math.max(mio, revenue) + tme;
  const status = String(v.mio_subscription_status || "").toLowerCase();
  const reasons = [];
  const notes = [];
  const flagsShort = [];
  if (v.dfy_inquiry || /done for you/i.test(String(v.recent_conversion_event_name || ""))) {
    reasons.push(`Done-for-you buyer or enquiry (${v.dfy_inquiry || "recent conversion"}): someone else may own the reply.`);
    flagsShort.push("done-for-you");
  }
  if (spend >= SPEND_HIGH) reasons.push(`High lifetime spend (${usdFull(spend)}).`);
  else if (spend >= SPEND_CAUTION) reasons.push(`Meaningful lifetime spend (${usdFull(spend)}).`);
  const bought = flags.filter((f) => f.kind === "bought");
  const partner = flags.filter((f) => f.kind === "partner");
  const leads = flags.filter((f) => f.kind === "other");
  if (tme > 0 || bought.length) {
    reasons.push(`TME buyer (${usdFull(tme)} in recorded amounts; bought ${bought.length} programme(s): ${bought.slice(0, 4).map((f) => `${short(f.label)} = ${f.value}`).join("; ") || "amounts only"}). Partner-side relationship.`);
    flagsShort.push(`TME buyer${bought.length ? ` (${bought.length} programme${bought.length === 1 ? "" : "s"})` : ""}`);
  }
  if (partner.length) {
    reasons.push(`TME partner history: ${partner.slice(0, 3).map((f) => `${short(f.label)} = ${f.value}`).join("; ")}.`);
    flagsShort.push("TME partner/affiliate");
  }
  if (leads.length) notes.push(`TME contact without a purchase on these: ${leads.slice(0, 4).map((f) => `${short(f.label)} = ${f.value}`).join("; ")} (lead or past activity, not a caution reason on its own).`);
  if (String(v.mio_is_cancelled) === "1" || ["cancelled", "canceled", "non_renewing"].includes(status)) {
    reasons.push(`Subscription shows ${v.mio_subscription_status || "cancelled"}: churn or refund exposure.`);
    flagsShort.push(`plan ${v.mio_subscription_status || "cancelled"}`);
  }
  if (v.hs_predictivescoringtier === "tier_1") notes.push("HubSpot contact priority: tier_1.");
  if (money(v.mio_graduation_health) < 0) notes.push(`Graduation health ${v.mio_graduation_health} (negative).`);
  if (money(v.num_contacted_notes) >= NOTES_NOISE) notes.push(`${v.num_contacted_notes} prior contact notes: long relationship history.`);
  if (money(v.open_tickets) > 0) notes.push(`${v.open_tickets} open ticket(s).`);
  return {
    name: [v.firstname, v.lastname].filter(Boolean).join(" ") || v.email || "",
    email: v.email || null, company: v.company || null,
    plan: v.mio_chargebee_plan_id || null, planPrice: v.mio_chargebee_plan_price || null, status: v.mio_subscription_status || null,
    mioValue: mio, revenue, tme, tmeAmounts: amounts, tmeFlags: flags, spend,
    level: spend >= SPEND_HIGH ? "high" : spend >= SPEND_CAUTION ? "caution" : null,
    caution: reasons.length > 0, reasons, notes, flagsShort,
  };
}

async function contactId(hs, email) {
  const q = (prop, op) => hs.call("/crm/v3/objects/contacts/search", { filterGroups: [{ filters: [{ propertyName: prop, operator: op, value: email }] }], properties: ["email"], limit: 1 });
  let j = await q("email", "EQ");
  if (!(j.results || []).length) j = await q("hs_additional_emails", "CONTAINS_TOKEN");
  return (j.results || [])[0] ? String(j.results[0].id) : null;
}

// One contact's value (check.py rules), by email.
async function contactValue(hs, meta, email) {
  const id = await contactId(hs, email);
  if (!id) return { found: false, email };
  const names = [...new Set([...BASE_PROPS, ...tmeProps(meta).map((p) => p.name)])];
  const j = await hs.call("/crm/v3/objects/contacts/batch/read", { properties: names, inputs: [{ id }] });
  const v = ((j.results || [])[0] || {}).properties || {};
  return { found: true, contactId: id, url: contactUrl(id), ...valueFrom(v, meta) };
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

async function assess(email, { ticket = null, hs, nova, teams, audienceTeams, reg, log = () => {} } = {}) {
  email = String(email || "").trim().toLowerCase();
  const out = { email, self: null, links: [], caution: false, errors: [] };
  const soft = (p, what) => Promise.resolve(p).catch((e) => { out.errors.push(`${what}: ${e.message}`); return null; });
  reg = reg || (await registry.ensureFresh({ log }));
  if (hs === undefined) hs = process.env.HUBSPOT_TOKEN ? hsClient() : null;
  if (nova === undefined) nova = require("./lookup").novaRo;

  const meta = hs ? await soft(propertyMeta(hs), "HubSpot properties") : null;
  const [self, teamRows] = await Promise.all([
    hs && meta ? soft(contactValue(hs, meta, email), "HubSpot value") : null,
    teams ? teams : nova ? soft(novaTeams(email, nova), "Nova teams") : null,
  ]);
  out.self = self;

  const links = new Map();
  const add = (client, kind, how, extra = {}) => {
    const key = client.name.toLowerCase();
    const l = links.get(key) || { client, kinds: new Set(), how: [], tickets: [] };
    l.kinds.add(kind);
    if (how && !l.how.includes(how)) l.how.push(how);
    if (extra.ticket && !l.tickets.some((t) => t.id === extra.ticket.id)) l.tickets.push(extra.ticket);
    if (extra.value) l.value = extra.value;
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
  if (hs && self && self.found) for (const t of (await soft(pastTickets(hs, self.contactId), "past tickets")) || []) if (!ticket || t.id !== String(ticket.id)) tickets.push(t);
  const own = listed && !listed.role ? listed.client.name : null;
  for (const t of tickets) {
    for (const m of registry.mentions(`${t.subject}\n${t.text}`, reg)) {
      if (m.client.name === own) continue;
      add(m.client, "named", null, { ticket: { id: t.id, subject: t.subject, date: String(t.createdAt || "").slice(0, 10), current: !!t.current, matched: m.matched, url: t.id ? ticketUrl(t.id) : null } });
    }
  }
  out.links = [...links.values()];
  for (const l of out.links) l.tickets.sort((x, y) => (y.current ? 1 : 0) - (x.current ? 1 : 0) || String(y.date).localeCompare(String(x.date)));

  // A ticket naming a client can come from one of that client's audience members (a contact in their
  // hub, writing about it): check before calling it "works for".
  // it "works for".
  const namedOnly = out.links.filter((l) => l.kinds.size === 1 && l.kinds.has("named"));
  if (namedOnly.length && nova) {
    const aud = audienceTeams || (await soft(novaAudienceTeams(email, nova), "Nova memberships")) || [];
    for (const l of namedOnly) if (aud.some((t) => (l.client.aliases || [l.client.name]).some((a) => sameName(a, t.teamName)))) l.audience = true;
  }
  // What each client they work for is worth (their first listed email pays us).
  if (hs && meta) {
    for (const l of out.links.filter((x) => !x.audience && x.client.emails && x.client.emails[0]).slice(0, 3)) {
      if (listed && !listed.role && l.client.name === listed.client.name && self && self.found && l.client.emails[0].email === email) { l.value = self; continue; }
      l.value = await soft(contactValue(hs, meta, l.client.emails[0].email), `value of ${l.client.name}`);
    }
  }
  for (const l of out.links) {
    l.kinds = [...l.kinds];
    l.caution = !l.audience && (!!l.client.tier || !!(l.value && l.value.caution));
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
const verb = (l) => (l.audience ? "audience member (contact) in the hubs of" : l.kinds.includes("account") ? "on the account of" : "works for");

// One context line for the ticket card; "" when there's nothing to flag.
function cardLine(a) {
  if (!a) return "";
  const bits = [];
  const s = a.self;
  if (s && s.found && s.spend >= SPEND_CAUTION) bits.push(`${usd(s.spend)} lifetime`);
  if (s && s.found) bits.push(...s.flagsShort);
  for (const l of a.links.filter((x) => x.caution).slice(0, 2)) {
    const v = l.value && l.value.found && l.value.spend >= SPEND_CAUTION && l.value !== s ? `, ${usd(l.value.spend)} lifetime` : "";
    bits.push(`${verb(l)} *${linkLabel(l)}*${v} (${evidence(l, { slack: true })})`);
  }
  if (a.caution) return `⚠️ *Caution, check before replying:* ${bits.join(" · ")}`.slice(0, 2900);
  const aud = a.links.filter((l) => l.audience);
  if (aud.length) return `ℹ️ Audience member (contact) in the hubs of ${aud.map((l) => `*${linkLabel(l)}*`).join(", ")}: named in their tickets, but they're that client's customer, not their staff`.slice(0, 2900);
  return "";
}

// The section the DA reads (lookup.js output).
function promptBlock(a) {
  const L = ["CLIENT VALUE AND WHO THEY WORK FOR (customer-caution rules, computed in code; read before drafting):"];
  L.push(a.caution
    ? "• ⚠️ CAUTION: a reply to this person needs escalating and discussing before it goes out (say so in your answer, and name the reasons below)."
    : "• No caution flags from their value or who they work for.");
  const s = a.self;
  if (!s) L.push("• Their own value: not checked (HubSpot unavailable).");
  else if (!s.found) L.push("• Their own value: no HubSpot contact with this email.");
  else {
    L.push(`• Their own value (HubSpot contact ${s.contactId}, ${s.url}): lifetime ${usdFull(s.spend)} (Mio customer value ${usdFull(s.mioValue)}, total revenue ${usdFull(s.revenue)}, TME ${usdFull(s.tme)}) · plan ${s.plan || "none"}${s.status ? `, ${s.status}` : ""}${s.company ? ` · company ${s.company}` : ""}`);
    if (s.tmeAmounts.length) L.push(`  TME purchases: ${s.tmeAmounts.slice(0, 6).map((x) => `${usdFull(x.amount)} ${x.label}`).join("; ")}`);
    if (s.tmeFlags.length) L.push(`  TME programme fields: ${s.tmeFlags.slice(0, 10).map((x) => `${short(x.label)} = ${x.value} (${x.kind === "bought" ? "bought" : x.kind === "partner" ? "partner" : "no purchase"})`).join("; ")}`);
    for (const r of s.reasons) L.push(`  ! ${r}`);
    for (const n of s.notes) L.push(`  - ${n}`);
  }
  if (!a.links.length) L.push("• Works for: no client found (canvas, Nova team access, company domain and their tickets checked).");
  for (const l of a.links) {
    L.push(`• ${l.audience ? "AUDIENCE MEMBER (contact) in the hubs of" : l.kinds.includes("account") ? "On the account of" : "WORKS FOR"} ${linkLabel(l)}: ${evidence(l)}`);
    if (l.audience) L.push("  They're an audience member (contact) in this client's hub: the client's customer, who pays the client, not membership.io. A ticket naming the client is about that hub access; it doesn't make them the client's staff or a platform user on the client's team.");
    const v = l.value;
    if (v && v.found && v !== s) L.push(`  ${l.client.name}'s own value: lifetime ${usdFull(v.spend)} (TME ${usdFull(v.tme)}) · plan ${v.plan || "none"}${v.status ? `, ${v.status}` : ""}${v.reasons.length ? ` · ${v.reasons.join(" ")}` : ""} (${v.url})`);
    if (l.client.note) L.push(`  Canvas: ${l.client.note}`);
  }
  for (const e of a.errors) L.push(`⚠️ ${e}`);
  return L.join("\n");
}

module.exports = { assess, valueFrom, cardLine, promptBlock, contactValue, propertyMeta, pastTickets, novaTeams, novaAudienceTeams, hsClient, sameName, SPEND_CAUTION, SPEND_HIGH };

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
