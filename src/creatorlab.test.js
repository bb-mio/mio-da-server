const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createClient, validateSearch, evalSegment, resolveTag, trimContact, render } = require("./creatorlab");

const T = "019f18d9-8b9e-7380-a25e-5df6ac2dfed4";
const C1 = "019f18ec-2aa9-71d3-b9fb-e5fe79a8cf1e";
const C2 = "019f18ec-2be1-7e13-81dc-4c1cea1ee650";
const TAG = { voice: "019f65ef-50dd-7423-8e5d-2df3e1e09e44", bundle: "019f65ef-53a2-70d1-b0ed-5f8da0562064", foundation: "019f65ef-f387-7000-8000-000000000001", carousel: "01a039a9-9cb2-7000-8000-000000000002" };
const CATALOG = [
  { id: TAG.voice, attributes: { name: "Owns Voice Cloner workshop", slug: "owns-workshop-voice-cloner" } },
  { id: TAG.bundle, attributes: { name: "Owns the Creator Lab bundle", slug: "owns-creator-lab-bundle" } },
  { id: TAG.foundation, attributes: { name: "Owns the Foundation bundle", slug: "owns-foundation-bundle" } },
  { id: TAG.carousel, attributes: { name: "Owns Workshop Carousel Lab", slug: "owns-workshop-carousel-lab" } },
];
const owners = (name, tag) => ({ id: name, attributes: { name, is_active: true, validation_error: null, conditions: { version: 1, groups: [
  { logic: "AND", conditions: [{ type: "has_tag", operator: "has", value: { tag_id: tag } }] },
  { logic: "AND", conditions: [{ type: "has_tag", operator: "has", value: { tag_id: TAG.bundle } }] },
] } } });
const SEGMENTS = [owners("Owners of Voice Cloner", TAG.voice), owners("Carousel Lab buyers", TAG.carousel),
  { id: "non", attributes: { name: "Carousel Lab non-buyers", is_active: true, conditions: { version: 1, groups: [{ logic: "AND", conditions: [
    { type: "has_tag", operator: "has_not", value: { tag_id: TAG.carousel } }, { type: "has_tag", operator: "has_not", value: { tag_id: TAG.bundle } }] }] } } }];
// The platform-wide person id is a different uuid from the team contact id (hub stats use it).
const personOf = (id) => id.replace(/^019f/, "01a0");
const contact = (id, email, extra = {}) => ({ type: "team_contacts", id, attributes: { contact_id: personOf(id), email, first_name: "Kay", last_name: "Korsh", phone: "+15550100", city: "Austin", email_verified_at: "2026-07-01T00:00:00Z", created_at: "2026-07-01T00:00:00Z", deleted_at: null, source: "checkout", ...extra } });

const H = "019f18e0-0000-7000-8000-0000000000cb"; // the creator-lab hub
function fakeApi({ contacts = {}, tags = {}, search = [], status = {}, activity = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    calls.push({ method: opts.method, path: u.pathname, search: u.search, body: opts.body, auth: opts.headers.Authorization });
    const p = u.pathname.replace("/api/v1", "");
    const reply = (code, body, headers = {}) => ({ status: code, ok: code < 400, headers: { get: (k) => headers[k.toLowerCase()] || null }, json: async () => body });
    for (const [re, s] of Object.entries(status)) if (new RegExp(re).test(p)) return reply(s, { errors: [{ detail: "nope" }] }, { "retry-after": "3600" });
    if (p === `/teams/${T}/tags`) return reply(200, { data: CATALOG, meta: { has_more: false } });
    if (p === `/teams/${T}/segments`) return reply(200, { data: SEGMENTS, meta: { has_more: false } });
    if (p === `/teams/${T}/segments/search`) return reply(200, { data: search.map((id) => ({ type: "team_contact_ref", id })), meta: { has_more: false } });
    if (p === `/teams/${T}/contacts/`) return reply(200, { data: contacts[u.searchParams.get("filter[email]")] || [] });
    if (p === `/teams/${T}/hubs/`) return reply(200, { data: [{ id: "019f18e0-0000-7000-8000-0000000000aa", attributes: { slug: "other" } }, { id: H, attributes: { slug: "creator-lab" } }] });
    let m = p.match(new RegExp(`/hubs/${H}/activity/contacts/([^/]+)$`));
    if (m) return activity[m[1]] ? reply(200, { data: { type: "contact_hub_stats", id: "s", attributes: activity[m[1]] } }) : reply(404, { errors: [{ detail: "not found" }] });
    m = p.match(/\/contacts\/([^/]+)\/tags$/);
    if (m) return reply(200, { data: (tags[m[1]] || []).map((id) => ({ type: "tags", id })) });
    m = p.match(/\/contacts\/([^/]+)$/);
    if (m) return reply(200, { data: Object.values(contacts).flat().find((c) => c.id === m[1]) || contact(m[1], `${m[1].slice(-4)}@example.com`) });
    return reply(404, {});
  };
  return { calls, fetchImpl };
}

function client(api, hubspotFetch) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cl-test-"));
  return createClient({ creds: { apiKey: "mio_sk_live_TESTKEY", teamId: T, base: "https://api.member.dev/api/v1" }, fetchImpl: api.fetchImpl, hubspotFetch, dataDir });
}

const onlyReads = (calls) => calls.every((c) => c.method === "GET" || (c.method === "POST" && c.path.endsWith("/segments/search")));

// ---- allowlist ----------------------------------------------------------------------

test("every write verb and unlisted path is refused before anything is sent", async () => {
  const api = fakeApi();
  const c = client(api);
  const attempts = [
    ["POST", `/teams/${T}/contacts/${C1}/tags`, { body: { data: {} } }],
    ["DELETE", `/teams/${T}/contacts/${C1}/tags/${TAG.voice}`],
    ["PATCH", `/teams/${T}/contacts/${C1}`, { body: {} }],
    ["PUT", `/teams/${T}/tags/${TAG.voice}`, { body: {} }],
    ["DELETE", `/teams/${T}/segments/x`],
    ["POST", `/teams/${T}/contacts/`, { body: {} }],
    ["POST", `/teams/${T}/auth/magic-link`, { body: {} }],
    ["POST", `/teams/${T}/contacts/${C1}/password-reset`, { body: {} }],
    ["GET", `/teams/${T}/api-keys`],
    ["GET", `/teams/${T}/members`],
    ["GET", `/teams/${T}/contacts/${C1}/../../api-keys`],
    ["GET", `/teams/other-team/tags`],
    ["GET", `/teams/${T}/tags/../api-keys`],
  ];
  for (const [m, p, o] of attempts) await assert.rejects(c.request(m, p, o), (e) => e.blocked, `${m} ${p}`);
  assert.equal(api.calls.length, 0);
});

test("activity: one person's stats in the creator-lab hub, by contact_id; writes and the hub-wide listing are refused", async () => {
  const api = fakeApi({
    contacts: { "kay@x.co": [contact(C1, "kay@x.co")], "new@x.co": [contact(C2, "new@x.co", { email_verified_at: null, source: "admin_added" })] },
    tags: { [C1]: [TAG.voice], [C2]: [] },
    // Keyed by the platform-wide contact_id, as member.dev does: asking by the team contact id finds nothing.
    activity: { [personOf(C1)]: { contact_id: personOf(C1), hub_id: H, login_count: 7, last_login_at: "2026-06-12T10:00:00Z", search_count: 2, last_search_at: "2026-06-12T10:05:00Z", created_at: "2026-06-11T16:00:00Z" } },
  });
  const c = client(api);
  const used = await c.commands.activity("kay@x.co");
  assert.deepStrictEqual(used.contacts[0].activity, { logins: 7, last_login_at: "2026-06-12T10:00:00Z", searches: 2, last_search_at: "2026-06-12T10:05:00Z", first_seen_at: "2026-06-11T16:00:00Z" });
  assert.match(render("activity", used), /7 logins, last 2026-06-12/);
  const never = await c.commands.activity("new@x.co");
  assert.strictEqual(never.contacts[0].activity.none, true);
  assert.match(render("activity", never), /NEVER LOGGED IN/);
  assert.ok(onlyReads(api.calls));
  const refused = [
    ["GET", `/teams/${T}/hubs/${H}/activity`],
    ["GET", `/teams/${T}/hubs/${H}/activity/top-engaged`],
    ["POST", `/teams/${T}/hubs/`, { body: {} }],
    ["DELETE", `/teams/${T}/hubs/${H}/activity/contacts/${C1}`],
    ["GET", `/teams/${T}/hubs/${H}/activity/contacts/${C1}`, { query: { "page[size]": "100" } }],
  ];
  const before = api.calls.length;
  for (const [m, p, o] of refused) await assert.rejects(c.request(m, p, o), (e) => e.blocked, `${m} ${p}`);
  assert.equal(api.calls.length, before);
});

test("contact listing requires the exact-email filter; unknown params and GET bodies are refused", async () => {
  const api = fakeApi();
  const c = client(api);
  await assert.rejects(c.request("GET", `/teams/${T}/contacts/`), /requires filter\[email\]/);
  await assert.rejects(c.request("GET", `/teams/${T}/contacts/`, { query: { "filter[email]": "a@b.co", "page[size]": "1000" } }), /not allowed/);
  await assert.rejects(c.request("GET", `/teams/${T}/tags`, { query: { include: "contacts" } }), /not allowed/);
  await assert.rejects(c.request("GET", `/teams/${T}/tags`, { body: {} }), /takes no body/);
  assert.equal(api.calls.length, 0);
});

// ---- segment search validation ----------------------------------------------------------

const sb = (groups, page) => ({ data: { type: "segment_search", attributes: { conditions: { version: 1, groups }, ...(page ? { page } : {}) } } });
const em = (text, operator = "contains") => ({ type: "email", operator, value: { text } });
const hasTag = (slug, operator = "has") => ({ type: "has_tag", operator, value: { tag_slug: slug } });

test("segment search: identity-anchored lookups pass", () => {
  validateSearch(sb([{ logic: "AND", conditions: [em("kaykorsh")] }]));
  validateSearch(sb([{ logic: "AND", conditions: [em("kaykorsh"), hasTag("owns-creator-lab-bundle")] }], { size: 50 }));
  validateSearch(sb([{ logic: "AND", conditions: [{ type: "first_name", operator: "contains", value: { text: "Kay" } }, { type: "last_name", operator: "contains", value: { text: "Korsh" } }] }]));
});

test("segment search: bulk-export shapes are refused", () => {
  const bad = [
    [sb([{ logic: "AND", conditions: [hasTag("owns-creator-lab-bundle")] }]), /no tag-only/],
    [sb([{ logic: "AND", conditions: [em("kaykorsh")] }, { logic: "AND", conditions: [hasTag("guest")] }]), /no tag-only/],
    [sb([{ logic: "AND", conditions: [em("kaykorsh")] }], { size: 51 }), /capped at 50/],
    [sb([{ logic: "AND", conditions: [em("kaykorsh")] }], { size: 10, after: "abc" }), /pagination/],
    [sb([{ logic: "AND", conditions: [em("ab")] }]), /at least 3/],
    [sb([{ logic: "AND", conditions: [em("@gmail.com")] }]), /mail domain/],
    [sb([{ logic: "AND", conditions: [em("gmail.com")] }]), /mail domain/],
    [sb([{ logic: "AND", conditions: [em("kay@x.co", "is")] }]), /operator 'is'/],
    [sb([{ logic: "AND", conditions: [{ type: "created_at", operator: "after", value: { date: "2020-01-01" } }] }]), /not allowed/],
    [sb([{ logic: "AND", conditions: [{ type: "has_attribute", operator: "is", value: {} }] }]), /not allowed/],
    [sb([]), /condition tree/],
    [{ data: { type: "segments", attributes: {} } }, /segment_search/],
  ];
  for (const [body, re] of bad) assert.throws(() => validateSearch(body), re);
});

// ---- rules evaluation ------------------------------------------------------------------

test("evalSegment: groups OR, conditions per logic, has_not", () => {
  const segs = SEGMENTS.map((s) => ({ ...s.attributes }));
  const [voice, carousel, nonCarousel] = segs;
  assert.equal(evalSegment(voice, new Set([TAG.voice])).member, true);
  assert.equal(evalSegment(voice, new Set([TAG.bundle])).member, true);
  assert.equal(evalSegment(voice, new Set([TAG.foundation])).member, false);
  assert.equal(evalSegment(carousel, new Set()).member, false);
  assert.equal(evalSegment(nonCarousel, new Set()).member, true);
  assert.equal(evalSegment(nonCarousel, new Set([TAG.bundle])).member, false);
  assert.equal(evalSegment({ conditions: { groups: [{ logic: "OR", conditions: [
    { type: "has_tag", operator: "has", value: { tag_id: "a" } }, { type: "has_tag", operator: "has", value: { tag_id: "b" } }] }] } }, new Set(["b"])).member, true);
  assert.deepEqual(evalSegment({ conditions: { groups: [{ logic: "AND", conditions: [{ type: "email", operator: "contains", value: { text: "x" } }] }] } }, new Set()), { evaluable: false, reason: "uses a 'email' condition" });
});

test("resolveTag: slug, loose words, ambiguity", () => {
  const cat = CATALOG.map((t) => ({ id: t.id, ...t.attributes }));
  assert.equal(resolveTag("owns-creator-lab-bundle", cat).tag.id, TAG.bundle);
  assert.equal(resolveTag("creator lab bundle", cat).tag.id, TAG.bundle);
  assert.equal(resolveTag("voice", cat).tag.id, TAG.voice);
  assert.match(resolveTag("bundle", cat).error, /ambiguous/);
  assert.match(resolveTag("hook", cat).error, /no tag matches/);
});

test("trimContact drops phone and location", () => {
  const t = trimContact(contact(C1, "kay@x.co"));
  assert.equal(t.email, "kay@x.co");
  assert.equal(t.name, "Kay Korsh");
  assert.equal(t.email_verified, true);
  assert.ok(!JSON.stringify(t).includes("555"));
  assert.ok(!JSON.stringify(t).includes("Austin"));
});

// ---- commands against a fake API ------------------------------------------------------------

test("has-tag answers per account and only reads", async () => {
  const api = fakeApi({ contacts: { "kay@x.co": [contact(C1, "kay@x.co")] }, tags: { [C1]: [TAG.voice] } });
  const r = await client(api).commands["has-tag"]("Kay@X.co ", "voice cloner");
  assert.equal(r.contacts[0].has, true);
  assert.deepEqual(r.contacts[0].tags, ["Owns Voice Cloner workshop"]);
  assert.match(render("has-tag", r), /^YES: kay@x.co has "Owns Voice Cloner workshop"/);
  assert.match(render("has-tag", r), /can't be confirmed here/);
  assert.ok(onlyReads(api.calls));
  assert.ok(api.calls.every((c) => c.auth === "Bearer mio_sk_live_TESTKEY"));
});

test("access: bundle grants, Foundation bundle flagged as not counted", async () => {
  const api = fakeApi({ contacts: { "a@x.co": [contact(C1, "a@x.co")] }, tags: { [C1]: [TAG.foundation] } });
  const r = await client(api).commands.access("a@x.co", "carousel");
  assert.deepEqual(r.gatesMatched, ["Carousel Lab buyers"]);
  const out = render("access", r);
  assert.match(out, /❌ PAYWALLED: Carousel Lab buyers/);
  assert.match(out, /holds Owns the Foundation bundle, which this workshop's access rule does not include/);
  const api2 = fakeApi({ contacts: { "b@x.co": [contact(C2, "b@x.co")] }, tags: { [C2]: [TAG.bundle] } });
  const r2 = await client(api2).commands.access("b@x.co");
  assert.deepEqual(r2.gatesMatched, ["Owners of Voice Cloner", "Carousel Lab buyers"]);
  assert.ok(r2.contacts[0].access.every((a) => a.member));
});

test("no exact match points at dupes instead of guessing", async () => {
  const r = await client(fakeApi()).commands.tags("nobody@x.co");
  assert.match(render("tags", r), /No Creator Lab account with the exact email nobody@x.co.*dupes/);
});

test("dupes: HubSpot aliases + fuzzy search, split entitlements flagged, only reads", async () => {
  const api = fakeApi({
    contacts: { "kay@x.co": [contact(C1, "kay@x.co")], "kay.korsh@y.co": [] },
    tags: { [C1]: [TAG.bundle], [C2]: [] },
    search: [C1, C2],
  });
  process.env.HUBSPOT_TOKEN = "hs-test";
  const hs = async (url, opts) => {
    assert.match(url, /^https:\/\/api\.hubapi\.com\/crm\/v3\/objects\/contacts\/kay%40x\.co\?idProperty=email/);
    assert.equal(opts.method, undefined);
    return { ok: true, json: async () => ({ properties: { email: "kay@x.co", hs_additional_emails: "kay.korsh@y.co;KK@z.co", firstname: "Kay", lastname: "Korsh" } }) };
  };
  const r = await client(api, hs).commands.dupes(["kay@x.co"]);
  delete process.env.HUBSPOT_TOKEN;
  assert.deepEqual(r.emails, ["kay@x.co", "kay.korsh@y.co", "kk@z.co"]);
  assert.equal(r.name, "Kay Korsh");
  assert.equal(r.contacts.length, 2);
  assert.equal(r.split, true);
  assert.match(render("dupes", r), /SPLIT ENTITLEMENTS/);
  assert.ok(onlyReads(api.calls));
  const searches = api.calls.filter((c) => c.method === "POST").map((c) => JSON.parse(c.body));
  for (const s of searches) validateSearch(s); // every sent search passed the guard
  assert.ok(searches.length >= 1);
});

// ---- budget + rate limits -------------------------------------------------------------------

test("hourly self-cap refuses before sending", async () => {
  process.env.CREATORLAB_HOURLY_CAP = "2";
  const api = fakeApi();
  const c = client(api);
  await c.lookup("a@x.co");
  await c.lookup("b@x.co");
  await assert.rejects(c.lookup("c@x.co"), /hourly budget/);
  assert.equal(api.calls.length, 2);
  delete process.env.CREATORLAB_HOURLY_CAP;
});

test("one answer re-reading the same person hits the short cache, not the API", async () => {
  const api = fakeApi({ contacts: { "kay@x.co": [contact(C1, "kay@x.co")] }, tags: { [C1]: [TAG.voice] } });
  const c = client(api);
  await c.commands.tags("kay@x.co");
  await c.commands["has-tag"]("KAY@x.co", "voice");
  await c.commands.access("kay@x.co", "voice");
  const n = (re) => api.calls.filter((x) => re.test(x.path)).length;
  assert.equal(n(/\/contacts\/$/), 1);
  assert.equal(n(/\/contacts\/[^/]+\/tags$/), 1);
  assert.equal(n(/\/tags$/) - n(/\/contacts\/[^/]+\/tags$/), 1); // catalog once
});

test("429 fails fast with the reset time, no retry", async () => {
  const api = fakeApi({ status: { "/contacts/$": 429 } });
  await assert.rejects(client(api).lookup("a@x.co"), (e) => e.rateLimited && /resets in about 60 min/.test(e.message));
  assert.equal(api.calls.length, 1);
});

test("errors never carry the key", async () => {
  const api = fakeApi({ status: { "/tags$": 401 } });
  await assert.rejects(client(api).tagCatalog(), (e) => !e.message.includes("TESTKEY"));
});
