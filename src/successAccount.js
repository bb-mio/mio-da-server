"use strict";
// successAccount: which membership.io account a Success escalation is about when the person writing in isn't the one
// paying. Brandon, 2026-12-08: "the DA escalated the wrong user" (Babyem wrote from info@, whose own Chargebee account
// was a plan cancelled in 2021; the plan renewing that week was on emma@), then "Also consider those who are VA's or
// team accounts. They may not share the same email address domain or they may not be a team member, or administrator
// of a hub of the owner's."
//
// Runs only when the sender's own Chargebee customers have no live subscription. Clues, strongest first; the first tier
// that leads to a live plan wins:
//   1. what the agent wrote when asking the DA to escalate ("THE AGENT ASKED: ... the owner is jane@coach.com");
//   2. what the customer wrote: an email address, or a hub address (x.membership.io, or a custom domain);
//   3. a business, hub or owner's name the customer wrote (read by a small model, kept only if copied exactly);
//   4. other addresses on the sender's company domain (HubSpot contacts), and addresses in the DA's own ticket notes.
// A clue leads to an owner email (a hub's owner or a team's owner through Nova, a name in Chargebee), then to that
// email's Chargebee customers and their live subscriptions. One paying account is used, and a person confirms it before
// posting; several are listed for a person to pick. READ-ONLY: Nova GETs, Chargebee and HubSpot reads, and a GET of
// a membership.io hub's public login page (fetchHubId).

const STAFF = /@(membership\.io|searchie\.io)$/i;
const NO_REPLY = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications?|bounces?)@/i;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const MIO_HOST_RE = /\b((?:[a-z0-9-]+\.)+membership\.io)\b/gi;
const URL_HOST_RE = /\bhttps?:\/\/((?:[a-z0-9-]+\.)+[a-z]{2,})/gi;
// Our own sites, never a customer's hub.
const MIO_SKIP = /^(app|help|www|community|cdn|api|status|blog|docs|go|support|login|mail|email|links?|f|t)\.membership\.io$/i;
// Hosts in a message that are never a hub's custom domain (saves a Nova read each).
const COMMON = ["google.com", "gmail.com", "googleusercontent.com", "youtube.com", "youtu.be", "vimeo.com", "loom.com", "zoom.us", "calendly.com", "facebook.com", "fb.me", "instagram.com", "linkedin.com", "twitter.com", "x.com", "tiktok.com", "stripe.com", "paypal.com", "hubspot.com", "hubspotlinks.com", "hs-sites.com", "hsforms.com", "mailchimp.com", "list-manage.com", "apple.com", "icloud.com", "microsoft.com", "outlook.com", "office.com", "live.com", "dropbox.com", "wetransfer.com", "bit.ly", "canva.com", "notion.so", "wistia.com", "searchie.io", "chargebee.com", "intercom.io", "typeform.com", "sendgrid.net", "mailgun.org", "mimecast.com", "urldefense.com", "aka.ms", "amazonaws.com", "cloudfront.net", "membership.io"];
const common = (h) => COMMON.some((d) => h === d || h.endsWith(`.${d}`));
const MAX = { emails: 6, hosts: 3, names: 3, check: 8, domain: 15 };

const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const uniq = (xs) => [...new Set(xs)];

// The three texts the clues come from.
function texts({ correspondence = [], ticket = {}, dossier = "" }) {
  const d = String(dossier || "");
  const i = d.indexOf("THE AGENT ASKED:");
  const agent = i >= 0 ? d.slice(i + "THE AGENT ASKED:".length).trim() : "";
  const notes = i >= 0 ? d.slice(0, i) : d;
  const customer = [ticket.subject, ticket.body, ...correspondence.filter((m) => m.who === "customer").map((m) => m.text)].filter(Boolean).join("\n\n");
  return { agent, customer, notes };
}

// Email addresses and hub addresses written in a text, minus ours and the sender's.
function cluesIn(text, sender) {
  const t = String(text || "");
  const emails = uniq((t.match(EMAIL_RE) || []).map((e) => e.toLowerCase().replace(/\.+$/, "")))
    .filter((e) => e !== sender && !STAFF.test(e) && !NO_REPLY.test(e)).slice(0, MAX.emails);
  const mio = uniq([...t.matchAll(MIO_HOST_RE)].map((m) => m[1].toLowerCase())).filter((h) => !MIO_SKIP.test(h)).slice(0, MAX.hosts);
  const custom = uniq([...t.matchAll(URL_HOST_RE)].map((m) => m[1].toLowerCase().replace(/^www\./, ""))).filter((h) => !common(h)).slice(0, MAX.hosts);
  return { emails, mio, custom };
}

const fieldsOf = (r) => { const f = {}; for (const x of (r && r.fields) || []) f[x.attribute || x.name] = x.belongsToId ? { label: x.value, id: x.belongsToId } : x.value; return f; };
const rowsOf = (j) => ((j && j.resources) || []).map((r) => ({ id: r.id && r.id.value != null ? r.id.value : r.id, f: fieldsOf(r) }));
// Nova shows a hub's owner as "Babyem(emma@babyem.co.uk)".
const ownerOfLabel = (label) => ((String(label || "").match(/\(([^()\s]+@[^()\s]+)\)\s*$/) || [])[1] || "").toLowerCase() || null;
const labelOf = (v) => (v && typeof v === "object" ? v.label : v);

// A membership.io hub address → its hub id. Its public login page either redirects to app.membership.io/redirect-hub/
// {hash} (hubs that sign in through the app) or is the hub's own login page, whose data names the hub ("hub_id":53911).
// Only *.membership.io is fetched (our own DNS), never another host from a message.
const MIO_HOST = /^(?:[a-z0-9-]+\.)+membership\.io$/i;
async function fetchHubId(host, { hubId = require("./lookup").hubIdOf } = {}) {
  if (!MIO_HOST.test(host)) return null;
  const axios = require("axios");
  const get = (h) => axios.get(`https://${h}/login`, { maxRedirects: 0, validateStatus: () => true, timeout: 8000, maxContentLength: 4e6, responseType: "text", headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15" } });
  let r = await get(host);
  let loc = String((r.headers && r.headers.location) || "");
  // A hub address that moved (a renamed subdomain): follow once, to another membership.io hub's login page.
  const moved = (loc.match(/^https:\/\/((?:[a-z0-9-]+\.)+membership\.io)\/login\b/i) || [])[1];
  if (r.status >= 300 && r.status < 400 && moved && moved.toLowerCase() !== host.toLowerCase()) { r = await get(moved); loc = String((r.headers && r.headers.location) || ""); }
  const body = typeof r.data === "string" ? r.data : "";
  const hash = (`${loc} ${body.slice(0, 4000)}`.match(/redirect-hub\/([A-Za-z0-9]{10})\b/) || [])[1];
  if (hash) return hubId(hash);
  const ids = uniq([...body.matchAll(/"hub_id":(\d+)/g)].map((m) => m[1]));
  return ids.length === 1 ? Number(ids[0]) : null;
}

// A hub address → the hub's owner email.
async function hubOwner(host, { nova, fetchHub = fetchHubId }) {
  if (/\.membership\.io$/.test(host)) {
    const id = await fetchHub(host);
    if (!id) return null;
    const f = fieldsOf((await nova(`/nova-api/hubs/${id}`) || {}).resource);
    const email = ownerOfLabel(labelOf(f.user));
    return email ? { email, hub: f.title || host } : null;
  }
  const row = rowsOf(await nova(`/nova-api/hubs?search=${encodeURIComponent(host)}&perPage=10`)).find((r) => String(r.f.domain || "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") === host);
  const email = row && ownerOfLabel(labelOf(row.f.user));
  return email ? { email, hub: row.f.title || host } : null;
}

// A business or hub name → the owners of the teams and hubs with exactly that name.
async function nameOwners(name, { nova }) {
  const n = norm(name);
  const [teams, hubs] = await Promise.all([
    nova(`/nova-api/teams?search=${encodeURIComponent(name)}&perPage=25`).catch(() => null),
    nova(`/nova-api/hubs?search=${encodeURIComponent(name)}&perPage=25`).catch(() => null),
  ]);
  const out = [];
  for (const t of rowsOf(teams)) if (norm(t.f.name) === n && t.f["owner->email"]) out.push({ email: String(t.f["owner->email"]).toLowerCase(), how: `owner of the team "${name}"` });
  for (const h of rowsOf(hubs)) { const e = norm(h.f.title) === n && ownerOfLabel(labelOf(h.f.user)); if (e) out.push({ email: e, how: `owner of the hub "${h.f.title}"` }); }
  return out;
}
// A person's full name → membership.io users and Chargebee customers with exactly that name.
async function personOwners(name, { nova, cb }) {
  const n = norm(name);
  const words = String(name).trim().split(/\s+/);
  const [users, custs] = await Promise.all([
    nova(`/nova-api/users?search=${encodeURIComponent(name)}&perPage=25`).catch(() => null),
    words.length >= 2 && cb.findCustomersByName ? cb.findCustomersByName(words[0], words.slice(1).join(" ")).catch(() => []) : [],
  ]);
  const out = [];
  for (const u of rowsOf(users)) if (norm(u.f.name) === n && u.f.email) out.push({ email: String(u.f.email).toLowerCase(), how: `the account of "${name}"` });
  for (const c of custs || []) if (c.email) out.push({ email: String(c.email).toLowerCase(), how: `the Chargebee customer "${name}"` });
  return out;
}

// The small model reads the customer's words for names (a VA rarely writes the owner's email). Every item must be
// copied exactly from the text, or it's dropped.
function namesPrompt(text, { sender, senderName }) {
  return [
    "Someone wrote to membership.io support. They may be writing for someone else's account: as an assistant, VA, team member or agency.",
    "From their messages below, list what names the account they are asking about. Reply with JSON only, nothing else:",
    '{"businesses": [], "people": []}',
    "- businesses: a business, brand, company, academy, membership or hub name the account belongs to.",
    `- people: the full name (first and last) of the person whose account it is, when the writer names them. Never the writer's own name (the writer is ${senderName || "unknown"}, ${sender}).`,
    "Copy every item exactly as it is written in the messages. [] when the messages name nothing. At most 3 of each.",
    "",
    "MESSAGES:",
    String(text).slice(0, 6000),
  ].join("\n");
}
function parseNames(reply, text, { senderName }) {
  const m = String(reply || "").match(/\{[\s\S]*\}/);
  let j = null;
  try { j = m ? JSON.parse(m[0]) : null; } catch { j = null; }
  if (!j) return { businesses: [], people: [] };
  const hay = String(text).toLowerCase().replace(/\s+/g, " ");
  const own = norm(senderName);
  const keep = (xs) => uniq((Array.isArray(xs) ? xs : []).map((x) => String(x || "").trim().replace(/\s+/g, " ")))
    .filter((x) => x.length >= 3 && x.length <= 80 && hay.includes(x.toLowerCase()) && norm(x) !== own).slice(0, MAX.names);
  return { businesses: keep(j.businesses), people: keep(j.people) };
}
function defaultExtract(prompt) {
  const path = require("path"), fs = require("fs");
  const { runMioVaRaw } = require("./mioVaRunner");
  const { V3_ENV_ALLOW } = require("./v3Prompt");
  const cwd = path.join(__dirname, "..", "data", "success-draft-cwd");
  fs.mkdirSync(cwd, { recursive: true });
  return runMioVaRaw(prompt, {
    cwd, model: process.env.SUCCESS_ACCOUNT_MODEL || "haiku", thinkTokens: 0,
    extraArgs: ["--tools", '""', "--strict-mcp-config"], envAllow: V3_ENV_ALLOW,
    noFallback: true, llmFallback: false, timeoutMs: 60000, fallbackText: "success escalation account names",
  });
}

// Other addresses on the sender's company domain (not Gmail and the like, not ours), from HubSpot.
async function domainContacts(email, { hs }) {
  const reg = require("./clientRegistry");
  const domain = reg.companyDomain(reg.domainOf(email));
  if (!domain || !hs) return { domain: null, list: [] };
  const r = await hs.call("/crm/v3/objects/contacts/search", { filterGroups: [{ filters: [{ propertyName: "hs_email_domain", operator: "EQ", value: domain }] }], properties: ["email", "firstname", "lastname"], limit: MAX.domain });
  const list = [];
  for (const c of (r && r.results) || []) {
    const p = c.properties || {};
    const e = String(p.email || "").trim().toLowerCase();
    if (e && e !== email) list.push({ email: e, name: [p.firstname, p.lastname].filter(Boolean).join(" ").trim() || null, how: `another address on ${domain}` });
  }
  return { domain, list };
}

async function payingAccount({ email, own = [], correspondence = [], ticket = {}, dossier = "", senderName = null }, deps) {
  const { cb, hs = null, nova = null, fetchHub = fetchHubId, extract = null, log = () => {} } = deps || {};
  if (!email || !cb || !cb.liveSubscriptions) return null;
  if (own.length && (await cb.liveSubscriptions(own.map((c) => c.id))).length) return null; // the sender pays: nothing to find
  const T = texts({ correspondence, ticket, dossier });
  const out = { domain: null, checked: 0, found: [], tier: null, errors: [] };
  const seen = new Set([email]);
  const soft = async (p, what) => { try { return await p; } catch (e) { out.errors.push(`${what}: ${e.message}`); return null; } };

  // Each candidate email → its Chargebee customers → live subscriptions.
  async function check(cands) {
    const fresh = [];
    for (const c of cands) if (c && c.email && !seen.has(c.email) && !STAFF.test(c.email)) { seen.add(c.email); fresh.push(c); }
    const res = await Promise.all(fresh.slice(0, MAX.check).map(async (c) => {
      const customers = await soft(cb.findCustomersByEmail(c.email), "Chargebee");
      if (!customers || !customers.length) return null;
      const live = await soft(cb.liveSubscriptions(customers.map((x) => x.id)), "Chargebee");
      return live && live.length ? { email: c.email, name: c.name || null, how: c.how, customers, live } : null;
    }));
    out.checked += Math.min(fresh.length, MAX.check);
    return res.filter(Boolean);
  }
  // Emails and hub addresses in a text → candidates.
  async function fromText(text, where) {
    const c = cluesIn(text, email);
    const cands = c.emails.map((e) => ({ email: e, how: `${where}` }));
    if (nova) {
      const hubs = await Promise.all([...c.mio, ...c.custom].map((h) => soft(hubOwner(h, { nova, fetchHub }), `hub ${h}`).then((o) => (o ? { email: o.email, how: `owner of the hub ${h}, ${where}` } : null))));
      cands.push(...hubs.filter(Boolean));
    }
    return cands;
  }
  const tiers = [
    { tier: "agent", run: () => (T.agent ? fromText(T.agent, "named by the agent") : []) },
    { tier: "message", run: () => fromText(T.customer, "named in the customer's message") },
    { tier: "names", run: async () => {
      if (!extract || !nova || !T.customer) return [];
      const names = parseNames(await soft(extract(namesPrompt(T.customer, { sender: email, senderName })), "account names"), T.customer, { senderName });
      if (names.businesses.length || names.people.length) log(`success account: names in the message: ${[...names.businesses, ...names.people].join(", ")}`);
      const lists = await Promise.all([
        ...names.businesses.map((n) => soft(nameOwners(n, { nova }), `name ${n}`)),
        ...names.people.map((n) => soft(personOwners(n, { nova, cb }), `name ${n}`)),
      ]);
      return lists.flat().filter(Boolean).map((c) => ({ ...c, how: `${c.how}, named in the customer's message` }));
    } },
    { tier: "domain", run: async () => {
      const d = (await soft(domainContacts(email, { hs }), "HubSpot")) || { domain: null, list: [] };
      out.domain = d.domain;
      return [...d.list, ...cluesIn(T.notes, email).emails.map((e) => ({ email: e, how: "named in the DA's notes on the ticket" }))];
    } },
  ];
  for (const t of tiers) {
    const found = await check((await soft(t.run(), t.tier)) || []);
    if (found.length) { out.found = found; out.tier = t.tier; break; }
  }
  return out;
}

module.exports = { payingAccount, texts, cluesIn, parseNames, namesPrompt, fetchHubId, hubOwner, nameOwners, personOwners, domainContacts, defaultExtract, ownerOfLabel };
