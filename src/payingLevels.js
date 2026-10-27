// payingLevels — who pays whom, from one account lookup (Brandon, 2026-10-16: "This is
// imperative, because you have a few levels of paying members to deal with").
//
//   1. AUDIENCE / CONTACTS pay a CLIENT for access to that client's hub (the client's own
//      Stripe prices). They are our customers' customers, and they don't pay membership.io.
//   2. CLIENTS (our customers) pay membership.io for the platform: their Chargebee plan.
//   3. TME, ENTERPRISE and MASTERMIND: higher-tier customers who pay large sums. TME means a
//      member of The Membership Experience hub (hub.themembershipexperience.com), not of TME's
//      other hubs; Mastermind means the Connect Mastermind hub or a HubSpot "TME Mastermind"
//      Purchase tag (Brandon, 2026-10-19).
//
// A model reading the raw lookup once took a client hub's member prices for the customer's own
// plan. So the levels are worked out here, in code, and shown first wherever the lookup goes
// (lookup.js output for every DA run, and the fast lane's key facts).

// Our own teams: membership in their hubs is a relationship with us, not with a client.
const OUR_TEAMS = { 3001: "TME", 65314: "Membership.io Team", 5482: "Mio Templates" };
const TME_HUB = 32452; // The Membership Experience™, hub.themembershipexperience.com
const MASTERMIND_HUB = 26466; // Connect Mastermind

// Chargebee plan item ids → plain names (catalog read 2026-10-16). Billing period suffixes
// (-USD-Monthly, -Yearly, …) are stripped first.
const planFamily = (id) => String(id || "").replace(/-(?:USD|CAD|EUR|GBP|AUD)(?=-|$)/gi, "").replace(/-(?:Monthly|Yearly|Weekly|Every-\d+-months)$/i, "").toLowerCase();
const period = (id) => (/-Yearly$/i.test(id) ? "yearly" : /-Monthly$/i.test(id) ? "monthly" : "");
function planName(id) {
  const f = planFamily(id);
  const rules = [
    [/^enterprise/, "Enterprise"],
    [/^summit-/, "Summit Bundle (TME)"],
    [/^scale-tme-plus-bundle/, "Scale TME Plus Bundle"],
    [/^(tme-grow|grow-tme)/, "Grow (TME offer)"],
    [/^scale-vip/, "Scale VIP"],
    [/^stu-secret-weapon/, "Stu's Secret Weapon"],
    [/^(bf-)?scale|^scale/, "Scale"],
    [/^(bf-)?grow|^trends-grow|^grow/, "Grow"],
    [/^(bf-)?start|^start/, "Start"],
    [/^(may-2023-)?basic$/, "Legacy Basic"],
    [/^(may-2023-)?pro$/, "Legacy Pro"],
    [/^(may-2023-)?business$/, "Legacy Business"],
    [/^bf-creator|^creator-plus/, "Creator"],
    [/^creator$/, "Free (Creator)"],
    [/^pause$/, "Paused"],
    [/wisdom/, "Wisdom"],
  ];
  const hit = rules.find(([re]) => re.test(f));
  return hit ? hit[1] : f || "unknown plan";
}
const HIGH_TIER_PLAN = /^(enterprise|summit-|scale-tme-plus-bundle|tme-grow|grow-tme|scale-vip|stu-secret-weapon)/;

// Pure: the three levels for one lookup result (src/lookup.js lookupAccount).
function levels(a) {
  const out = { client: null, owns: [], worksOn: [], audience: [], ours: [], highTier: [] };
  const b = (a && a.billing) || {};
  if (b.kind === "one") {
    const s = b.subscription;
    out.client = s
      ? { id: s.id, plan: s.plan ? s.plan.name : null, name: s.plan ? planName(s.plan.name) : "no plan item", period: s.plan ? period(s.plan.name) : "", amount: s.plan ? s.plan.amount : null, addons: (s.addons || []).map((x) => x.name), status: s.status, nextBillingAt: s.nextBillingAt || null, count: s.count || 1, customer: b.customer.id }
      : { none: true, customer: b.customer.id };
    if (s && s.plan && HIGH_TIER_PLAN.test(planFamily(s.plan.name))) out.highTier.push(`${planName(s.plan.name)} plan in Chargebee`);
  } else if (b.kind === "many") out.client = { many: b.customers.map((c) => c.id) };
  else if (b.kind === "notfound") out.client = { notfound: true };
  else out.client = { error: b.error || "Chargebee unavailable" };

  // A team they're on with role Member/Admin is a client's team they work on as a TEAM MEMBER (a
  // platform user with a seat), not their own: that client pays membership.io. Not to be confused
  // with an AUDIENCE MEMBER, a contact in a client's hub (Brandon, 2026-10-27).
  for (const t of (a && a.teamHubs) || []) {
    const row = { team: t.team.id, teamName: t.team.f.name || "?", hubs: Array.isArray(t.hubs) ? t.hubs.map((h) => h.f.title || String(h.id)) : [] };
    const role = t.team.f.role;
    if (!role || /owner/i.test(role)) out.owns.push(row);
    else out.worksOn.push({ ...row, role, owner: t.team.f["owner->email"] || null });
  }
  // Owners are often members of their own hubs too; they pay nobody for those (nor for the hubs of a
  // client's team they work on).
  const ownTeams = new Set([...out.owns, ...out.worksOn].map((o) => String(o.team)));
  const ownHubs = new Set(((a && a.teamHubs) || []).flatMap((t) => (Array.isArray(t.hubs) ? t.hubs.map((h) => String(h.id)) : [])));
  for (const m of (a && a.memberships) || []) {
    for (const h of Array.isArray(m.hubs) ? m.hubs : []) {
      const team = h.f.team || {};
      if (ownHubs.has(String(h.id)) || (team.id && ownTeams.has(String(team.id)))) continue;
      const row = { hub: h.f.title || String(h.id), hubId: h.id, team: team.id || null, teamName: team.label || "?" };
      if (OUR_TEAMS[row.team]) out.ours.push({ ...row, ours: OUR_TEAMS[row.team] }); else out.audience.push(row);
      if (Number(h.id) === MASTERMIND_HUB) out.highTier.push("Connect Mastermind hub member");
      else if (Number(h.id) === TME_HUB) out.highTier.push("TME member (The Membership Experience hub)");
    }
  }
  const tags = (a && a.crm && a.crm.mastermind) || [];
  if (tags.includes("Purchase")) out.highTier.push(`Mastermind purchase in HubSpot (TME Mastermind: ${tags.join(", ")})`);
  return out;
}

const day = (sec) => new Date(Number(sec) * 1000).toISOString().slice(0, 10);
// Pure: the summary shown first, one line per level.
function render(a) {
  const v = levels(a);
  const L = [];
  if (v.highTier.length) L.push(`⭐ HIGH-TIER CUSTOMER: ${v.highTier.join("; ")}. Handle with care (escalate per the customer-caution rules).`);
  const c = v.client;
  let client;
  if (c.none) client = `Chargebee customer ${c.customer} with no subscription: not currently paying membership.io.`;
  else if (c.many) client = `${c.many.length} Chargebee customers share this email (${c.many.join(", ")}); check which is current.`;
  else if (c.notfound) client = "no Chargebee customer with this email: not a paying membership.io client under it.";
  else if (c.error) client = `unknown (${c.error}).`;
  else client = `${c.name}${c.period ? `, ${c.period}` : ""}${c.amount != null ? ` ($${c.amount})` : ""}${c.addons.length ? ` + add-ons ${c.addons.join(", ")}` : ""} · ${c.status}${c.nextBillingAt ? ` · next billing ${day(c.nextBillingAt)}` : ""} (Chargebee ${c.plan}${c.count > 1 ? `; ${c.count} subscriptions on file, latest shown` : ""})`;
  L.push(`• AS A CLIENT, what they pay membership.io: ${client}`);
  L.push(`  Their own teams and hubs: ${v.owns.length ? v.owns.map((o) => `team ${o.team} "${o.teamName}"${o.hubs.length ? ` (hubs: ${o.hubs.map((h) => `"${h}"`).join(", ")})` : " (no hubs)"}`).join("; ") : v.worksOn.length ? "none of their own (they're a team member on a client's team, below)" : "none (no owner account with this email)"}`);
  if (v.worksOn.length) L.push(`• AS A TEAM MEMBER on a client's membership.io team, not their own (a platform user with a seat on that client's account, not a hub audience member; the client pays membership.io): ${v.worksOn.map((o) => `team ${o.team} "${o.teamName}", team role ${o.role}${o.owner ? `, owner ${o.owner}` : ""}${o.hubs.length ? ` (hubs: ${o.hubs.map((h) => `"${h}"`).join(", ")})` : ""}`).join("; ")}`);
  L.push(`• AS AN AUDIENCE MEMBER of our clients' hubs (they pay that client, not membership.io): ${v.audience.length ? v.audience.map((x) => `"${x.hub}" (client team "${x.teamName}" ${x.team})`).join(", ") : "none"}`);
  if (v.ours.length) L.push(`• IN OUR OWN HUBS (TME / Membership.io): ${v.ours.map((x) => `"${x.hub}" (${x.ours})`).join(", ")}`);
  return L.join("\n");
}

module.exports = { levels, render, planName, planFamily, OUR_TEAMS, TME_HUB, MASTERMIND_HUB };
