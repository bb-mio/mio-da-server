// lookup — a whole account from one email, with the lookups running at the same time
// (Brandon, 2026-10-14: "concurrent lookups at the same time rather than sequentially").
//
// The DA used to walk Nova one call per step: user → teams → hubs, member records →
// hubs, then Chargebee, with a model turn between each. On 2026-10-14 Nova alone was
// 21 of the 38 minutes spent waiting on tools, about 6 s a call. Here everything that
// doesn't depend on something else starts together (at most LOOKUP_CONCURRENCY Nova
// reads at once), and the DA gets one summary.
//
// READ-ONLY: Nova through nova-ro.mjs (GET-only), Chargebee through chargebeeClient.
//   node src/lookup.js person@example.com
const { execFile } = require("child_process");

const NOVA_RO = process.env.NOVA_RO || "/Users/brandon/nova-tools/nova-ro.mjs";
const NOVA_UI = "https://app.membership.io/nova/resources";
const HUB_SALT = "App\\Hub" + "1438499399441188823337594627364527448737137662314561870272";

// A small gate so a big account can't open dozens of Nova sessions at once.
function gate(limit) {
  let running = 0;
  const waiting = [];
  return async (fn) => {
    if (running >= limit) await new Promise((r) => waiting.push(r));
    else running++;
    try { return await fn(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
  };
}

// One Nova read through the GET-only tool.
// 5 s per address: Node 20's 250 ms connect limit fails every Nova read on a slow network
// (an export test lost its hub that way, 2026-10-20).
const SLOW_NET = "--network-family-autoselection-attempt-timeout=5000";
function novaRo(path) {
  return new Promise((resolve, reject) => execFile(process.execPath, [SLOW_NET, NOVA_RO, path], { maxBuffer: 1 << 24, timeout: 90000 }, (err, out) => {
    let j;
    try { j = JSON.parse(out); } catch { return reject(err || new Error(`unreadable Nova reply for ${path.split("?")[0]}`)); }
    if (j && j.message && !j.resources && !j.resource) return reject(new Error(`Nova: ${j.message}`));
    resolve(j);
  }));
}

const fieldsOf = (r) => {
  const f = {};
  for (const x of r.fields || []) f[x.attribute || x.name] = x.belongsToId ? { label: x.value, id: x.belongsToId } : x.value;
  return f;
};
const rowsOf = (j) => (j && j.resources ? j.resources : []).map((r) => ({ id: r.id && r.id.value != null ? r.id.value : r.id, f: fieldsOf(r) }));

// A hub hash (from a hub's public login redirect) → its id; null unless it round-trips.
function hubIdOf(hash) {
  try {
    let H = require("hashids");
    H = H.default || H;
    const [id] = new H(HUB_SALT, 10).decode(String(hash || ""));
    return id && hubHash(Number(id)) === String(hash) ? Number(id) : null;
  } catch { return null; }
}
function hubHash(id) {
  try {
    let H = require("hashids");
    H = H.default || H;
    return new H(HUB_SALT, 10).encode(Number(id));
  } catch { return null; }
}

// A team row from users→teams carries the user's role on it; no role (older rows) counts as theirs.
const isOwnTeam = (team) => !team.f.role || /owner/i.test(team.f.role);

const via = (target, parent, id, rel, type) => `/nova-api/${target}?viaResource=${parent}&viaResourceId=${id}&viaRelationship=${rel}&relationshipType=${type}&perPage=50`;

// The HubSpot property that records TME Mastermind purchases (values: Purchase, Annual, Monthly,
// Cancelled, Paused, Ascended, Partner). "Purchase" marks a Mastermind member (Brandon, 2026-10-19).
const MASTERMIND_PROP = "n50__mechanical___tme_mastermind";

async function lookupAccount(email, { nova = novaRo, chargebee = null, hubspot, clientValue, concurrency = Number(process.env.LOOKUP_CONCURRENCY || 6) } = {}) {
  const started = Date.now();
  const limit = gate(concurrency);
  let reads = 0;
  const read = (path) => limit(() => { reads++; return nova(path); }).then(rowsOf);
  const soft = (p) => p.catch((e) => ({ error: e.message }));
  const enc = encodeURIComponent(email);
  const isThem = (r) => String(r.f.email || "").toLowerCase() === email.toLowerCase();
  const cb = chargebee || (() => { try { return require("./chargebeeClient").createChargebeeClient(); } catch { return null; } })();
  // HubSpot (Mastermind purchase tags): pass null to skip; by default only when a token is set.
  const hs = hubspot !== undefined ? hubspot : process.env.HUBSPOT_TOKEN ? require("./hubspotClient").createHubspotClient() : null;

  // 1. Everything that only needs the email, at once.
  const [users, audiences, billing, crm] = await Promise.all([
    soft(read(`/nova-api/users?search=${enc}&perPage=25`)),
    soft(read(`/nova-api/audiences?search=${enc}&perPage=50`)),
    cb ? cb.lookup({ email }).catch((e) => ({ kind: "error", error: e.message })) : Promise.resolve({ kind: "error", error: "Chargebee not configured" }),
    hs ? hs.contactByEmail(email, [MASTERMIND_PROP]).then(
      (c) => (c ? { found: true, id: c.id, mastermind: String(c.properties[MASTERMIND_PROP] || "").split(";").map((x) => x.trim()).filter(Boolean) } : { found: false, mastermind: [] }),
      (e) => ({ error: e.message })) : Promise.resolve(null),
  ]);
  const owners = Array.isArray(users) ? users.filter(isThem) : [];
  const members = Array.isArray(audiences) ? audiences.filter(isThem) : [];

  // 2. Their teams and member hubs, at once.
  const [ownerTeams, memberships] = await Promise.all([
    Promise.all(owners.map(async (u) => ({ user: u, teams: await soft(read(via("teams", "users", u.id, "teams", "belongsToMany"))) }))),
    Promise.all(members.map(async (a) => ({ audience: a, hubs: await soft(read(via("hubs", "audiences", a.id, "hubs", "belongsToMany"))) }))),
  ]);

  // Their value and who they work for (clientValue.js), from the teams and memberships just read;
  // runs alongside the hub reads below. On by default for real runs; tests pass their own HubSpot.
  const valueOn = clientValue !== undefined ? !!clientValue : hubspot === undefined && !!process.env.HUBSPOT_TOKEN;
  const valueP = !valueOn ? Promise.resolve(null) : require("./clientValue").assess(email, {
    nova,
    stripeBudgetMs: Number(process.env.STRIPE_BUDGET_RUN_MS || 40000), // a run takes minutes: let Stripe finish
    teams: ownerTeams.flatMap((o) => (Array.isArray(o.teams) ? o.teams : []).map((t) => ({ teamId: t.id, teamName: t.f.name || "?", ownerEmail: String(t.f["owner->email"] || "").toLowerCase(), role: String(t.f.role || "") }))),
    audienceTeams: memberships.flatMap((m) => (Array.isArray(m.hubs) ? m.hubs : []).map((h) => h.f.team || {})).filter((t) => t.id).map((t) => ({ teamId: t.id, teamName: t.label || "?" })),
  }).catch((e) => ({ error: e.message }));

  // 3. The hubs on each team they're on (their own, or a client's they work on), at once.
  const teams = ownerTeams.flatMap((o) => (Array.isArray(o.teams) ? o.teams.map((t) => ({ user: o.user, team: t })) : []));
  const teamHubs = await Promise.all(teams.map(async (x) => ({ ...x, hubs: await soft(read(via("hubs", "teams", x.team.id, "hubs", "hasMany"))) })));

  // 4. Their own hubs' details and prices, at once (pricing/checkout tickets go account →
  // hub record → the hub's prices nearly every time; traced over a week of runs, 2026-10-14).
  const ownHubs = teamHubs.flatMap((t) => (Array.isArray(t.hubs) ? t.hubs : [])).slice(0, Number(process.env.LOOKUP_HUB_DETAILS || 6));
  const hubDetails = {};
  await Promise.all(ownHubs.map(async (h) => {
    const [rec, prices] = await Promise.all([
      soft(limit(() => { reads++; return nova(`/nova-api/hubs/${h.id}`); }).then((j) => fieldsOf(j.resource || {}))),
      soft(read(via("prices", "hubs", h.id, "prices", "belongsToMany"))),
    ]);
    hubDetails[h.id] = { rec, prices };
  }));

  const value = await valueP;
  return {
    email, ms: Date.now() - started, reads, value,
    errors: [users, audiences].filter((x) => x && x.error).map((x) => x.error),
    owners: ownerTeams, teamHubs, hubDetails, memberships, billing, crm,
  };
}

const hubLine = (h) => {
  const hash = hubHash(h.id);
  return `${h.id} "${h.f.title || "?"}"${hash ? ` (hash ${hash})` : ""}`;
};

function format(r) {
  const L = [`Account lookup for ${r.email}: ${r.reads} Nova reads, run concurrently, ${(r.ms / 1000).toFixed(1)}s`];
  for (const e of r.errors) L.push(`⚠️ ${e}`);
  // Who pays whom, worked out in code (payingLevels.js): audience members pay a client, clients
  // pay membership.io, TME / Enterprise / Mastermind pay large sums. Never mix them up.
  L.push("", "WHO PAYS WHOM (computed from everything below; read this first):", require("./payingLevels").render(r));
  if (r.value) L.push("", r.value.error ? `CLIENT VALUE: ⚠️ ${r.value.error}` : require("./clientValue").promptBlock(r.value));
  L.push("", "AS A CLIENT: their owner/team accounts (Nova users). Clients pay membership.io; their plan is under CHARGEBEE:");
  if (!r.owners.length) L.push("• none: no user account with this email");
  for (const o of r.owners) {
    L.push(`• user ${o.user.id} ${o.user.f.name || ""} · ${NOVA_UI}/users/${o.user.id}`);
    if (o.teams && o.teams.error) L.push(`  ⚠️ teams: ${o.teams.error}`);
    for (const t of r.teamHubs.filter((x) => x.user.id === o.user.id)) {
      const hubs = Array.isArray(t.hubs) ? (t.hubs.length ? t.hubs.map(hubLine).join(" · ") : "no hubs") : `⚠️ ${t.hubs.error}`;
      const theirs = isOwnTeam(t.team);
      L.push(`  – team ${t.team.id} "${t.team.f.name || "?"}"${theirs ? "" : ` (NOT THEIR OWN: they're a TEAM MEMBER, role "${t.team.f.role || "?"}", on a client's membership.io team, a platform user with a seat on that account (not a hub audience member); owner ${t.team.f["owner->email"] || "?"})`} · ${NOVA_UI}/teams/${t.team.id} · hubs: ${hubs}`);
      for (const h of Array.isArray(t.hubs) ? t.hubs : []) {
        const d = (r.hubDetails || {})[h.id];
        if (!d) continue;
        const rec = d.rec && !d.rec.error ? d.rec : null;
        const secs = rec && /(\d+)\s*Seconds/.exec(String(rec.ComputedField || ""));
        const facts = rec ? [`gateway ${rec.paymentgateway ? `"${rec.paymentgateway.label || rec.paymentgateway}"` : "none"}`, `domain ${rec.domain || "none"}`, `created ${String(rec.created_at || "?").slice(0, 10)}`, secs ? `content ${(Number(secs[1]) / 3600).toFixed(1)} h` : null].filter(Boolean).join(" · ") : `⚠️ ${d.rec && d.rec.error}`;
        const prices = Array.isArray(d.prices)
          ? (d.prices.length ? d.prices.map((p) => `${p.f["product.name"] || "?"} (${p.f.ComputedField || "?"}, ${p.f.type || "?"}${p.f.is_active === false ? ", INACTIVE" : ""})`).join(" · ") : "none")
          : `⚠️ ${d.prices.error}`;
        L.push(`    · hub ${h.id}: ${facts} · ${NOVA_UI}/hubs/${h.id}`);
        L.push(`      what THEIR members pay them (this hub's prices, not their own plan): ${prices}`);
      }
    }
  }
  L.push("", "AS AN AUDIENCE MEMBER: hubs they belong to (audience records, one per team). Members pay the hub's owner, not membership.io:");
  if (!r.memberships.length) L.push("• none: not a member anywhere");
  for (const m of r.memberships) {
    const a = m.audience;
    if (!Array.isArray(m.hubs)) { L.push(`• audience ${a.id} ${a.f.name || ""}: ⚠️ ${m.hubs.error}`); continue; }
    if (!m.hubs.length) { L.push(`• audience ${a.id} ${a.f.name || ""}: no hubs · ${NOVA_UI}/audiences/${a.id}`); continue; }
    const team = m.hubs[0].f.team && m.hubs[0].f.team.label ? `team "${m.hubs[0].f.team.label}" (${m.hubs[0].f.team.id})` : "team ?";
    L.push(`• ${team} · audience ${a.id} ${a.f.name || ""} · ${NOVA_UI}/audiences/${a.id}`);
    L.push(`  hubs: ${m.hubs.map(hubLine).join(" · ")}`);
  }
  if (r.crm) L.push("", r.crm.error ? `HUBSPOT: ⚠️ ${r.crm.error}` : !r.crm.found ? "HUBSPOT: no contact with this email" : `HUBSPOT: contact ${r.crm.id} · TME Mastermind tags: ${r.crm.mastermind.length ? r.crm.mastermind.join(", ") : "none"}`);
  L.push("", "CHARGEBEE: what they pay membership.io as a client:");
  const b = r.billing || {};
  if (b.kind === "one") {
    const s = b.subscription || {};
    L.push(`• customer ${b.customer.id} ${b.customer.name} · ${b.customer.url}`);
    if (!b.subscription) L.push("  subscription: none");
    else {
      const when = s.nextBillingAt ? new Date(s.nextBillingAt * 1000).toISOString().slice(0, 10) : "?";
      const plan = s.plan ? `${s.plan.name} ($${s.plan.amount})` : "no plan item";
      const addons = (s.addons || []).map((a) => a.name).join(", ");
      L.push(`  subscription ${s.id}: ${s.status} · ${plan}${addons ? ` + ${addons}` : ""} · next billing ${when}${s.totalDues ? ` · dues $${s.totalDues}` : ""}${s.count > 1 ? ` · ${s.count} subscriptions on file (latest shown)` : ""}`);
    }
    if (b.billing) L.push(`  total paid: ${b.billing.totalSpend} ${b.billing.currency}`);
  } else if (b.kind === "many") {
    L.push(`• ${b.customers.length} customers with this email: ${b.customers.map((c) => `${c.id} ${c.name} ${c.url}`).join(" · ")}`);
  } else if (b.kind === "notfound") L.push("• no Chargebee customer with this email");
  else L.push(`• ⚠️ ${b.error || "unavailable"}`);
  return L.join("\n");
}

module.exports = { lookupAccount, format, hubHash, hubIdOf, gate, novaRo, rowsOf, via, isOwnTeam };

if (require.main === module) {
  require("./env");
  const email = (process.argv[2] || "").trim();
  if (!/@/.test(email)) { console.log("usage: node src/lookup.js person@example.com"); process.exit(2); }
  lookupAccount(email).then((r) => console.log(format(r))).catch((e) => { console.error("lookup failed:", e.message); process.exit(1); });
}
