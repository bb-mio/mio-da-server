// creatorlab — READ-ONLY Creator Lab lookups for the DA (member.dev / Mio V3).
//
// The only credential is a full-owner team key (Marcus, 2026-07-29: member.dev has no
// read-only keys yet, MIO-3295): it can delete hubs, products, API keys and team
// members. This module is the DA's sole interface to it, and it physically cannot
// write. request() refuses, before anything is sent, every call outside a six-endpoint
// read allowlist. The one POST it permits is the segment PREVIEW (creates nothing),
// limited to email/name/tag conditions, anchored on an identity, unpaginated, and
// capped at 50 results, so it can't double as a bulk export. The egress guard also
// blocks write verbs to api.member.dev at the network layer, so a raw curl with the key
// is refused too.
//
// Out of scope by design (Brandon, 2026-09-25): editing tags, sending password-reset or
// magic-link emails (rate limits, spam, data integrity), and payments (Creator Lab
// payments live in Stripe; member.dev holds none, so tags are not proof of payment).
//
// The DA shares this key's hourly limits (~300/hr per endpoint class) with Brandon's
// dashboard, so it self-caps at CREATORLAB_HOURLY_CAP (60) per class and fails fast on a
// 429 instead of sleeping (Retry-After can be ~3600s).
//
// CLI: node src/creatorlab.js <lookup|tags|has-tag|dupes|access|tag-list|segment-list> ... [--json]

const fs = require("fs");
const path = require("path");

const DEFAULT_CRED = "/Users/brandon/.mioda-creatorlab/credentials.json";
const DATA_DIR = path.join(__dirname, "..", "data");
const HOURLY_CAP = () => Number(process.env.CREATORLAB_HOURLY_CAP || 60);
const HOUR = 3600 * 1000;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

// Verified live 2026-09-25: email "is" -> 422 unsupported operator; "contains" works.
const SEARCH_OPS = { email: ["contains"], first_name: ["contains"], last_name: ["contains"], has_tag: ["has", "has_not"] };
const FREEMAIL = /^@|^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|icloud|me|mac|aol|proton|protonmail|pm|msn|gmx|mail)\.(com|net|me|ca|fr|de|es|it|co\.uk|co|[a-z]{2})$/i;
const GENERIC_LOCAL = new Set(["info", "admin", "hello", "support", "contact", "team", "mail", "office", "sales", "billing", "noreply", "no-reply", "hi"]);

class Blocked extends Error {
  constructor(msg) { super(`BLOCKED (never sent): ${msg}`); this.blocked = true; }
}

function loadCreds(file = process.env.CREATORLAB_CRED_FILE || DEFAULT_CRED) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error(`Creator Lab credentials not readable at ${file}`); }
  if (!j.apiKey || !j.teamId) throw new Error("Creator Lab credentials file is incomplete");
  return { apiKey: j.apiKey, teamId: j.teamId, base: String(j.base || "https://api.member.dev/api/v1").replace(/\/$/, "") };
}

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The complete allowlist. Anything that doesn't match exactly is refused before sending.
function routes(teamId) {
  const T = esc(teamId);
  return [
    { cls: "tags:list", method: "GET", re: new RegExp(`^/teams/${T}/tags$`), query: ["page[size]", "page[after]"] },
    { cls: "contacts:lookup", method: "GET", re: new RegExp(`^/teams/${T}/contacts/$`), query: ["filter[email]"], requireQuery: ["filter[email]"] },
    { cls: "contacts:get", method: "GET", re: new RegExp(`^/teams/${T}/contacts/${UUID}$`), query: [] },
    { cls: "contacts:tags", method: "GET", re: new RegExp(`^/teams/${T}/contacts/${UUID}/tags$`), query: ["page[size]", "page[after]"] },
    { cls: "segments:list", method: "GET", re: new RegExp(`^/teams/${T}/segments$`), query: ["page[size]", "page[after]"] },
    { cls: "segments:search", method: "POST", re: new RegExp(`^/teams/${T}/segments/search$`), query: [], body: validateSearch },
    // Added 2026-10-28 (Brandon: prove a person has used Creator Lab, for disputes). Both read-only:
    // the team's hubs (to find the creator-lab hub's id by slug) and ONE contact's login/search stats
    // in one hub (ContactHubStats: login_count, last_login_at, search_count, last_search_at). The
    // hub-wide activity list stays out (that would be a bulk export).
    { cls: "hubs:list", method: "GET", re: new RegExp(`^/teams/${T}/hubs/$`), query: [] },
    { cls: "activity:contact", method: "GET", re: new RegExp(`^/teams/${T}/hubs/${UUID}/activity/contacts/${UUID}$`), query: [] },
  ];
}

function validateSearch(body) {
  const d = body && body.data;
  if (!d || d.type !== "segment_search" || !d.attributes) throw new Blocked("segment search body must be a segment_search resource");
  const { conditions, page } = d.attributes;
  if (!conditions || conditions.version !== 1 || !Array.isArray(conditions.groups) || !conditions.groups.length) throw new Blocked("segment search needs a version-1 condition tree");
  if (conditions.groups.length > 5) throw new Blocked("segment search: at most 5 condition groups");
  if (page && page.after) throw new Blocked("segment search pagination is not allowed (lookups only, no bulk export)");
  if (page && Number(page.size) > 50) throw new Blocked("segment search page size is capped at 50");
  for (const g of conditions.groups) {
    if (!Array.isArray(g.conditions) || !g.conditions.length) throw new Blocked("empty condition group");
    let anchored = false;
    for (const c of g.conditions) {
      const ops = SEARCH_OPS[c && c.type];
      if (!ops) throw new Blocked(`search condition '${c && c.type}' is not allowed (only ${Object.keys(SEARCH_OPS).join(", ")})`);
      if (!ops.includes(c.operator)) throw new Blocked(`operator '${c.operator}' is not allowed for ${c.type}`);
      if (c.type !== "has_tag") {
        const t = String((c.value && c.value.text) || "").trim();
        if (t.length < 3) throw new Blocked(`${c.type} search text must be at least 3 characters`);
        if (c.type === "email" && FREEMAIL.test(t)) throw new Blocked("email search must target a person, not a mail domain");
        anchored = true;
      }
    }
    // Groups are OR'd, so a tag-only group would list everyone holding that tag: that is a
    // bulk export, not a lookup. Every group must be anchored on an email or name.
    if (!anchored) throw new Blocked("each search group needs an email or name condition (no tag-only listing)");
  }
}

function budget(dataDir, cls, now = Date.now()) {
  const f = path.join(dataDir, "creatorlab-budget.json");
  let b = {};
  try { b = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  const recent = (b[cls] || []).filter((t) => now - t < HOUR);
  if (recent.length >= HOURLY_CAP()) {
    const e = new Error(`DA hourly budget for ${cls} is used up (${HOURLY_CAP()}/hr; the key is shared with Brandon's dashboard). Try again later.`);
    e.budget = true;
    throw e;
  }
  recent.push(now);
  b[cls] = recent;
  try { fs.writeFileSync(f, JSON.stringify(b)); } catch {}
}

function audit(dataDir, line) {
  try { fs.appendFileSync(path.join(dataDir, "creatorlab-audit.log"), `${new Date().toISOString()} ${line}\n`); } catch {}
}

// Only what a support answer needs. The record also holds phone, location, timezone and
// consent data; those never leave this function.
function trimContact(c) {
  const a = (c && c.attributes) || {};
  return {
    team_contact_id: c && c.id,
    // The platform-wide person id. Hub login stats are keyed by THIS, not the team contact id
    // (checked 2026-10-28: the team contact id 404s for everyone, this one returns the stats).
    contact_id: a.contact_id || null,
    email: a.email || null,
    name: [a.first_name, a.last_name].filter(Boolean).join(" ") || null,
    first_name: a.first_name || null,
    last_name: a.last_name || null,
    email_verified: !!a.email_verified_at,
    created_at: a.created_at || null,
    deleted_at: a.deleted_at || null,
    source: a.source || null,
  };
}

// ---- segment rules ------------------------------------------------------------
// Semantics verified 2026-09-25 against the live rules: groups are OR'd, conditions
// within a group follow the group's logic. ("Owners of X" = [has X] OR [has bundle];
// "Non-owners of X" = [not X AND not bundle], its exact complement.)

const condTagIds = (c) => [c.value && c.value.tag_id, ...((c.value && c.value.tag_ids) || [])].filter(Boolean);

function evalSegment(seg, tagIds) {
  const groups = ((seg.conditions || {}).groups) || [];
  if (!groups.length) return { evaluable: false, reason: "no conditions" };
  const results = [];
  for (const g of groups) {
    const r = [];
    for (const c of g.conditions || []) {
      if (c.type !== "has_tag" || !["has", "has_not"].includes(c.operator)) return { evaluable: false, reason: `uses a '${c.type}' condition` };
      const any = condTagIds(c).some((id) => tagIds.has(id));
      r.push(c.operator === "has" ? any : !any);
    }
    results.push(String(g.logic || "AND").toUpperCase() === "OR" ? r.some(Boolean) : r.every(Boolean));
  }
  return { evaluable: true, member: results.some(Boolean) };
}

function describeRule(seg, tagName) {
  return (((seg.conditions || {}).groups) || []).map((g) => {
    const parts = (g.conditions || []).map((c) => (c.type === "has_tag"
      ? `${c.operator === "has_not" ? "NOT " : ""}${condTagIds(c).map(tagName).join(" / ")}`
      : `${c.type} ${c.operator} ${JSON.stringify((c.value && c.value.text) || c.value)}`));
    return parts.length > 1 ? `(${parts.join(String(g.logic).toUpperCase() === "OR" ? " or " : " and ")})` : parts[0];
  }).join(" OR ");
}

const isGate = (name) => /(owners of|owners$|buyers$)/i.test(name || "") && !/non-/i.test(name || "");

// ---- tag resolution -------------------------------------------------------------

function resolveTag(query, catalog) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return { error: "no tag given" };
  const exact = catalog.filter((t) => t.slug === q || t.name.toLowerCase() === q);
  if (exact.length === 1) return { tag: exact[0] };
  const words = q.split(/[\s-]+/).filter(Boolean);
  const hits = catalog.filter((t) => words.every((w) => `${t.name} ${t.slug}`.toLowerCase().includes(w)));
  if (hits.length === 1) return { tag: hits[0] };
  if (!hits.length) return { error: `no tag matches '${query}'. Tags: ${catalog.map((t) => t.name).join("; ")}` };
  return { error: `'${query}' is ambiguous: ${hits.map((t) => t.name).join("; ")}` };
}

// ---- client -----------------------------------------------------------------------

function createClient({ creds, fetchImpl = globalThis.fetch, hubspotFetch = globalThis.fetch, dataDir = DATA_DIR } = {}) {
  creds = creds || loadCreds();
  const allow = routes(creds.teamId);
  const T = creds.teamId;

  async function request(method, pathname, { query = {}, body } = {}) {
    method = String(method).toUpperCase();
    const r = allow.find((x) => x.method === method && x.re.test(pathname));
    if (!r) throw new Blocked(`${method} ${pathname} is outside the read-only allowlist`);
    for (const k of Object.keys(query)) if (!r.query.includes(k)) throw new Blocked(`query parameter '${k}' is not allowed on ${r.cls}`);
    for (const k of r.requireQuery || []) if (!query[k]) throw new Blocked(`${r.cls} requires ${k} (no unfiltered contact listing)`);
    if (r.body) r.body(body);
    else if (body !== undefined) throw new Blocked(`${r.cls} takes no body`);
    budget(dataDir, r.cls);

    const qs = Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
    const t0 = Date.now();
    let res, status = 0;
    try {
      res = await fetchImpl(`${creds.base}${pathname}${qs ? `?${qs}` : ""}`, {
        method,
        headers: { Authorization: `Bearer ${creds.apiKey}`, Accept: "application/vnd.api+json", ...(body ? { "Content-Type": "application/vnd.api+json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      status = res.status;
    } finally {
      audit(dataDir, `${method} ${pathname}${query["filter[email]"] ? ` email=${query["filter[email]"]}` : ""} -> ${status} ${Date.now() - t0}ms [${r.cls}]`);
    }
    let json = null;
    try { json = await res.json(); } catch {}
    if (status === 429) {
      const ra = Number(res.headers && res.headers.get && res.headers.get("retry-after")) || 0;
      const e = new Error(`Creator Lab API rate limit hit on ${r.cls}${ra ? `, resets in about ${Math.ceil(ra / 60)} min` : ""} (not retrying)`);
      e.rateLimited = true;
      throw e;
    }
    if (status >= 400 || !res.ok) {
      const d = json && ((json.errors && json.errors[0] && (json.errors[0].detail || json.errors[0].title)) || json.detail);
      const e = new Error(`member.dev ${status} on ${r.cls}: ${String(d || "error").slice(0, 200)}`);
      e.status = status;
      throw e;
    }
    return json;
  }

  // Tags and segment rules change rarely: 1 hour. Contact reads get a short memo so one
  // DA answer (tags, then access, then dupes) doesn't re-fetch the same person ~4 times,
  // while a tag a human just fixed still shows up on a re-check a couple of minutes later.
  const CONTACT_TTL = Number(process.env.CREATORLAB_CONTACT_TTL_S || 120) * 1000;
  const cacheFile = path.join(dataDir, "creatorlab-cache.json");
  async function cached(name, fn, ttl = HOUR) {
    let c = {};
    try { c = JSON.parse(fs.readFileSync(cacheFile, "utf8")); } catch {}
    if (c[name] && Date.now() - c[name].at < c[name].ttl) return c[name].data;
    const data = await fn();
    for (const k of Object.keys(c)) if (Date.now() - c[k].at >= c[k].ttl) delete c[k];
    c[name] = { at: Date.now(), ttl, data };
    try { fs.writeFileSync(cacheFile, JSON.stringify(c)); } catch {}
    return data;
  }

  // Lists answer {meta:{has_more}, links:{next}}; search answers meta.next_cursor.
  function nextCursor(j) {
    if (!j || !j.meta || !j.meta.has_more) return null;
    if (j.meta.next_cursor) return j.meta.next_cursor;
    try { return new URL(j.links.next, "https://x").searchParams.get("page[after]"); } catch { return null; }
  }

  async function allPages(p, maxPages = 5) {
    const out = [];
    let after = null;
    for (let i = 0; i < maxPages; i++) {
      const j = await request("GET", p, { query: { "page[size]": "100", ...(after ? { "page[after]": after } : {}) } });
      out.push(...((j && j.data) || []));
      after = nextCursor(j);
      if (!after) break;
    }
    return out;
  }

  const tagCatalog = () => cached("tags", async () => (await allPages(`/teams/${T}/tags`)).map((t) => ({ id: t.id, name: t.attributes.name, slug: t.attributes.slug })));
  const segmentRules = () => cached("segments", async () => (await allPages(`/teams/${T}/segments`)).map((s) => ({
    id: s.id, name: s.attributes.name, is_active: s.attributes.is_active, validation_error: s.attributes.validation_error || null, conditions: s.attributes.conditions,
  })));

  async function lookup(email) {
    const e = String(email).trim().toLowerCase();
    return cached(`lookup:${e}`, async () => {
      const j = await request("GET", `/teams/${T}/contacts/`, { query: { "filter[email]": e } });
      return ((j && j.data) || []).map(trimContact);
    }, CONTACT_TTL);
  }

  const contactTagIds = (tcid) => cached(`ctags:${tcid}`, async () => {
    const j = await request("GET", `/teams/${T}/contacts/${tcid}/tags`, { query: { "page[size]": "100" } });
    // Items are full tag resources (verified 2026-09-25), so x.id is the tag id.
    return ((j && j.data) || []).map((x) => x.id).filter(Boolean);
  }, CONTACT_TTL);

  async function withTags(contacts) {
    const cat = await tagCatalog();
    const byId = new Map(cat.map((t) => [t.id, t]));
    for (const c of contacts) {
      c.tag_ids = await contactTagIds(c.team_contact_id);
      c.tags = c.tag_ids.map((id) => (byId.get(id) || { name: `unknown tag ${id}` }).name);
    }
    return contacts;
  }

  async function search(conditionGroups, size = 25) {
    const body = { data: { type: "segment_search", attributes: { conditions: { version: 1, groups: conditionGroups }, page: { size } } } };
    const j = await request("POST", `/teams/${T}/segments/search`, { body });
    return ((j && j.data) || []).map((x) => x.id);
  }

  const getContact = (tcid) => cached(`contact:${tcid}`, async () => {
    const j = await request("GET", `/teams/${T}/contacts/${tcid}`);
    return trimContact(j && j.data);
  }, CONTACT_TTL);

  // HubSpot contact history: previous addresses live in hs_additional_emails after a
  // merge. One read-only GET with the DA's existing token.
  async function hubspotAliases(email) {
    const tok = process.env.HUBSPOT_TOKEN;
    if (!tok) return null;
    try {
      const u = `https://api.hubapi.com/crm/v3/objects/contacts/${encodeURIComponent(email)}?idProperty=email&properties=email,hs_additional_emails,firstname,lastname`;
      const r = await hubspotFetch(u, { headers: { Authorization: `Bearer ${tok}` } });
      if (!r.ok) return { found: false, status: r.status };
      const p = ((await r.json()) || {}).properties || {};
      const emails = [p.email, ...String(p.hs_additional_emails || "").split(/[;,\s]+/)].map((e) => String(e || "").trim().toLowerCase()).filter((e) => e.includes("@"));
      return { found: true, emails: [...new Set(emails)], firstname: p.firstname || null, lastname: p.lastname || null };
    } catch (e) {
      return { found: false, error: e.message };
    }
  }

  // The Creator Lab hub's id, found by slug (CREATORLAB_HUB_SLUG, default "creator-lab"). Cached a day.
  const hubId = () => cached("hub", async () => {
    const slug = process.env.CREATORLAB_HUB_SLUG || "creator-lab";
    const j = await request("GET", `/teams/${T}/hubs/`);
    const h = ((j && j.data) || []).find((x) => x.attributes && x.attributes.slug === slug);
    if (!h) throw new Error(`no hub with slug "${slug}" on the Creator Lab team`);
    return h.id;
  }, 24 * HOUR);

  // One person's use of the Creator Lab hub, by their platform-wide contact_id (NOT team_contact_id).
  // A 404 for a real contact_id means no stats row: they have never logged in to the hub.
  async function contactActivity(contactId) {
    if (!contactId) throw new Error("no contact_id on this contact, so its hub activity can't be read");
    const hub = await hubId();
    try {
      const j = await request("GET", `/teams/${T}/hubs/${hub}/activity/contacts/${contactId}`);
      const a = (j && j.data && j.data.attributes) || {};
      return { logins: a.login_count || 0, last_login_at: a.last_login_at || null, searches: a.search_count || 0, last_search_at: a.last_search_at || null, first_seen_at: a.created_at || null };
    } catch (e) {
      if (e.status === 404) return { logins: 0, last_login_at: null, searches: 0, last_search_at: null, first_seen_at: null, none: true };
      throw e;
    }
  }

  // ---- commands ----

  async function cmdActivity(email) {
    const contacts = await withTags(await lookup(email));
    for (const c of contacts) c.activity = await contactActivity(c.contact_id);
    return { email, contacts };
  }

  async function cmdLookup(email) {
    return { email, contacts: await lookup(email) };
  }

  async function cmdTags(email) {
    return { email, contacts: await withTags(await lookup(email)) };
  }

  async function cmdHasTag(email, tagQuery) {
    const res = resolveTag(tagQuery, await tagCatalog());
    if (res.error) return { email, error: res.error };
    const contacts = await withTags(await lookup(email));
    return { email, tag: res.tag, contacts: contacts.map((c) => ({ ...c, has: c.tag_ids.includes(res.tag.id) })) };
  }

  async function cmdDupes(emails, { name = null, hubspot = true } = {}) {
    const candidates = new Set(emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean));
    let hs = null;
    if (hubspot && emails[0]) {
      hs = await hubspotAliases(emails[0]);
      if (hs && hs.found) {
        hs.emails.forEach((e) => candidates.add(e));
        if (!name && hs.firstname && hs.lastname) name = `${hs.firstname} ${hs.lastname}`;
      }
    }
    const found = new Map(); // team_contact_id -> contact
    const note = (c, how) => { if (!found.has(c.team_contact_id)) found.set(c.team_contact_id, { ...c, matched: how }); };
    for (const e of [...candidates].slice(0, 6)) for (const c of await lookup(e)) note(c, `exact email ${e}`);

    const fuzzyIds = new Map();
    // Local parts, plus-addressing stripped (jane+cl@x.co and jane@x.co are the same person).
    const locals = [...new Set([...candidates].map((e) => e.split("@")[0].split("+")[0]).filter((l) => l.length >= 4 && !GENERIC_LOCAL.has(l)))].slice(0, 3);
    for (const l of locals) for (const id of await search([{ logic: "AND", conditions: [{ type: "email", operator: "contains", value: { text: l } }] }])) fuzzyIds.set(id, `email contains "${l}"`);
    const [first, ...rest] = String(name || "").trim().split(/\s+/);
    const last = rest.join(" ");
    if (first && last && first.length >= 3 && last.length >= 3) {
      for (const id of await search([{ logic: "AND", conditions: [
        { type: "first_name", operator: "contains", value: { text: first } },
        { type: "last_name", operator: "contains", value: { text: last } },
      ] }])) if (!fuzzyIds.has(id)) fuzzyIds.set(id, `name "${first} ${last}"`);
    }
    let fuzzyChecked = 0;
    for (const [id, how] of fuzzyIds) {
      if (found.has(id)) continue;
      if (fuzzyChecked++ >= 8) break;
      note(await getContact(id), `possible: ${how}`);
    }
    const contacts = await withTags([...found.values()].slice(0, 10));
    const ent = (c) => c.tags.filter((t) => /^owns /i.test(t)).sort().join("|");
    const split = contacts.length > 1 && new Set(contacts.map(ent)).size > 1;
    return { emails: [...candidates], name, hubspot: hs, contacts, split, truncated: fuzzyIds.size > 8 || found.size > 10 };
  }

  async function cmdAccess(email, workshop = "") {
    const [contacts, rules, cat] = [await withTags(await lookup(email)), await segmentRules(), await tagCatalog()];
    const byId = new Map(cat.map((t) => [t.id, t.name]));
    const tagName = (id) => byId.get(id) || id;
    const w = String(workshop || "").trim().toLowerCase();
    const gates = rules.filter((s) => isGate(s.name) && (!w || s.name.toLowerCase().includes(w)));
    const out = contacts.map((c) => {
      const ids = new Set(c.tag_ids);
      return {
        ...c,
        access: gates.map((s) => {
          const r = evalSegment(s, ids);
          const referenced = new Set(((s.conditions || {}).groups || []).flatMap((g) => (g.conditions || []).flatMap(condTagIds)));
          const bundlesNotCounted = c.tag_ids.filter((id) => /bundle/i.test(tagName(id)) && !referenced.has(id)).map(tagName);
          return { segment: s.name, active: s.is_active, validation_error: s.validation_error, rule: describeRule(s, tagName), ...r, bundlesNotCounted };
        }),
      };
    });
    return { email, workshop: workshop || null, gatesMatched: gates.map((s) => s.name), contacts: out };
  }

  return {
    request, tagCatalog, segmentRules, lookup, contactActivity,
    commands: { lookup: cmdLookup, tags: cmdTags, "has-tag": cmdHasTag, dupes: cmdDupes, access: cmdAccess, activity: cmdActivity,
      "tag-list": async () => ({ tags: await tagCatalog() }),
      "segment-list": async () => {
        const [rules, cat] = [await segmentRules(), await tagCatalog()];
        const byId = new Map(cat.map((t) => [t.id, t.name]));
        return { segments: rules.map((s) => ({ name: s.name, active: s.is_active, validation_error: s.validation_error, rule: describeRule(s, (id) => byId.get(id) || id) })) };
      } },
  };
}

// ---- text output (what the DA reads) ----------------------------------------------

const fmtContact = (c) => `${c.email} | ${c.name || "(no name)"} | ${c.email_verified ? "email verified" : "email NOT verified"} | created ${String(c.created_at || "?").slice(0, 10)}${c.deleted_at ? ` | DELETED ${String(c.deleted_at).slice(0, 10)}` : ""}${c.source ? ` | source ${c.source}` : ""}`;
const NO_ACCOUNT = (e) => `No Creator Lab account with the exact email ${e}. They may have signed up with a different address: try \`dupes ${e}\`.`;
const PAY_NOTE = "Tags record access, not payment. Payments live in Stripe and can't be confirmed here (refunded customers can keep their tags, MIO-3915).";

function render(cmd, r) {
  if (r.error) return `ERROR: ${r.error}`;
  const L = [];
  if (cmd === "lookup") {
    if (!r.contacts.length) return NO_ACCOUNT(r.email);
    r.contacts.forEach((c) => L.push(fmtContact(c)));
    if (r.contacts.length > 1) L.push(`⚠️ ${r.contacts.length} accounts share this email.`);
  } else if (cmd === "tags") {
    if (!r.contacts.length) return NO_ACCOUNT(r.email);
    r.contacts.forEach((c) => { L.push(fmtContact(c)); L.push(`  tags: ${c.tags.length ? c.tags.join("; ") : "(none)"}`); });
    L.push(PAY_NOTE);
  } else if (cmd === "has-tag") {
    if (!r.contacts.length) return NO_ACCOUNT(r.email);
    r.contacts.forEach((c) => L.push(`${c.has ? "YES" : "NO"}: ${c.email} ${c.has ? "has" : "does not have"} "${r.tag.name}"  (all tags: ${c.tags.join("; ") || "none"})`));
    L.push(PAY_NOTE);
  } else if (cmd === "dupes") {
    L.push(`Checked: ${r.emails.join(", ")}${r.name ? ` + name "${r.name}"` : ""}${r.hubspot ? (r.hubspot.found ? " (HubSpot history included)" : " (no HubSpot contact found)") : ""}`);
    if (!r.contacts.length) L.push("No Creator Lab accounts found for any of these.");
    r.contacts.forEach((c) => { L.push(`- ${fmtContact(c)}  [${c.matched}]`); L.push(`    tags: ${c.tags.join("; ") || "(none)"}`); });
    if (r.split) L.push("⚠️ SPLIT ENTITLEMENTS: these accounts hold different access tags, so the person may be logging in to the one without the purchase.");
    if (r.truncated) L.push("(more possible matches exist; narrow the search)");
    L.push("Possible matches are leads, not confirmations. Never merge accounts from here.");
  } else if (cmd === "access") {
    if (!r.contacts.length) return NO_ACCOUNT(r.email);
    if (!r.gatesMatched.length) return `No access segment matches "${r.workshop}". Try \`segment-list\` for the workshop names.`;
    r.contacts.forEach((c) => {
      L.push(fmtContact(c));
      L.push(`  tags: ${c.tags.join("; ") || "(none)"}`);
      for (const a of c.access) {
        const health = !a.active ? " ⚠️ SEGMENT INACTIVE" : a.validation_error ? ` ⚠️ SEGMENT ERROR: ${a.validation_error}` : "";
        if (!a.evaluable) { L.push(`  ? ${a.segment}: can't evaluate here (${a.reason}); rule: ${a.rule}${health}`); continue; }
        L.push(`  ${a.member ? "✅ HAS ACCESS" : "❌ PAYWALLED"}: ${a.segment}${a.member ? "" : ` (needs ${a.rule})`}${health}`);
        if (!a.member && a.bundlesNotCounted.length) L.push(`     note: holds ${a.bundlesNotCounted.join(", ")}, which this workshop's access rule does not include`);
      }
    });
    L.push(PAY_NOTE);
  } else if (cmd === "activity") {
    if (!r.contacts.length) return NO_ACCOUNT(r.email);
    r.contacts.forEach((c) => {
      const a = c.activity || {};
      L.push(fmtContact(c));
      L.push(`  tags: ${c.tags.join("; ") || "(none)"}`);
      L.push(a.none || !a.logins ? "  activity: NEVER LOGGED IN to the Creator Lab hub (no login record)"
        : `  activity: ${a.logins} login${a.logins === 1 ? "" : "s"}, last ${String(a.last_login_at).slice(0, 10)}; ${a.searches} search${a.searches === 1 ? "" : "es"}${a.last_search_at ? `, last ${String(a.last_search_at).slice(0, 10)}` : ""}; first seen ${String(a.first_seen_at || "?").slice(0, 10)}`);
    });
    L.push("Logins and searches in the Creator Lab hub (member.dev). Watching a replay through a direct link may not count as a login.");
  } else if (cmd === "tag-list") {
    r.tags.forEach((t) => L.push(`${t.name}  (${t.slug})`));
  } else if (cmd === "segment-list") {
    r.segments.forEach((s) => L.push(`${s.name}${!s.active ? " [INACTIVE]" : ""}${s.validation_error ? " [ERROR]" : ""}: ${s.rule}`));
  }
  return L.join("\n");
}

module.exports = { createClient, validateSearch, evalSegment, describeRule, resolveTag, trimContact, routes, render, Blocked, loadCreds };

// ---- CLI ----------------------------------------------------------------------------

if (require.main === module) {
  require("./env");
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const noHub = argv.includes("--no-hubspot");
  const nameIdx = argv.indexOf("--name");
  const name = nameIdx >= 0 ? argv[nameIdx + 1] : null;
  const args = argv.filter((a, i) => !a.startsWith("--") && !(nameIdx >= 0 && i === nameIdx + 1));
  const [cmd, ...rest] = args;
  const usage = "usage: creatorlab.js lookup <email> | tags <email> | has-tag <email> <tag words> | dupes <email> [more emails] [--name \"First Last\"] [--no-hubspot] | access <email> [workshop] | activity <email> | tag-list | segment-list  [--json]";
  (async () => {
    const client = createClient();
    const fn = client.commands[cmd];
    if (!fn) { console.log(usage); process.exit(2); }
    let r;
    if (cmd === "has-tag") r = await fn(rest[0], rest.slice(1).join(" "));
    else if (cmd === "access") r = await fn(rest[0], rest.slice(1).join(" "));
    else if (cmd === "dupes") r = await fn(rest, { name, hubspot: !noHub });
    else r = await fn(rest[0]);
    console.log(json ? JSON.stringify(r, null, 2) : render(cmd, r));
  })().catch((e) => { console.log(e.blocked ? e.message : `ERROR: ${e.message}`); process.exit(1); });
}
