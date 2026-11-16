// Keep the tests off the real caches in data/.
const os = require("os");
const path = require("path");
process.env.HS_CONTACT_PROPS_FILE = path.join(os.tmpdir(), `cv-props-${process.pid}.json`);
process.env.HS_DEAL_PIPELINES_FILE = path.join(os.tmpdir(), `cv-pipes-${process.pid}.json`);
process.env.CLIENT_REGISTRY_FILE = path.join(os.tmpdir(), `cv-reg-${process.pid}.json`);
const test = require("node:test");
const assert = require("node:assert");
const { valueFrom, dealsFrom, levelOf, levelWhy, worth, planLabel, assess, cardLine, promptBlock } = require("./clientValue");
const { parseCanvasHtml } = require("./clientRegistry");

const NOW = Date.parse("2026-10-27T12:00:00Z");
const yearsAgo = (y) => Math.round((NOW - y * 3.156e10) / 1000); // Chargebee seconds

test("levels: Brandon's ten escalated customers (2026-10-27), by spend, tenure and status", () => {
  const cases = [
    ["DiscoverDance: $12,405 since Jul 2024", { spend: 12405, years: 2.2 }, "very_high"],
    ["Mags Kirk: cancelled", { spend: 5458, years: 6, cancelled: true }, "cancelled"],
    ["Seth Perler: $10,509 since Jun 2022, legacy", { spend: 10509, years: 4.3 }, "high"],
    ["Erica Jordan Thomas: $2,539 since Jul 2023", { spend: 2539, years: 3.3 }, "medium"],
    ["Petra Fisher: $8,024 since Sep 2021", { spend: 8024, years: 5.1 }, "high"],
    ["cryinginmycheesecake: $2,202 since Jun 2023", { spend: 2202, years: 3.4, extras: 1 }, "medium"],
    ["Mia Hewett: $11,922 since Dec 2021", { spend: 11922, years: 4.8 }, "very_high"],
    ["Roseann: non-renewing", { spend: 8938, years: 3.3, cancelled: true }, "cancelled"],
    ["Tammy Vigue: $1,904 since Dec 2024", { spend: 1904, years: 1.9 }, "low"],
    ["Jeremy (Mastermind deal $16,200)", { spend: 16200, years: 0.3 }, "very_high"],
  ];
  for (const [who, input, want] of cases) assert.equal(levelOf(input), want, who);
  // Brandon's own examples: a year and $2k with extras is valuable; $1k on a legacy plan isn't.
  assert.equal(levelOf({ spend: 2000, years: 1, extras: 2 }), "medium");
  assert.equal(levelOf({ spend: 1000, years: 3 }), "low");
  assert.equal(levelOf({ spend: 0, years: 0 }), null);
});

test("each level says which line it crossed", () => {
  assert.equal(levelWhy({ level: "very_high", spend: 12405, years: 2.2 }), "over $11k");
  assert.equal(levelWhy({ level: "very_high", spend: 6000, years: 1.1 }), "~$5.5k a year, over $5k a year");
  assert.equal(levelWhy({ level: "high", spend: 8024, years: 5.1 }), "over $7.5k");
  assert.equal(levelWhy({ level: "medium", spend: 6839, years: 7 }), "over $4k");
  assert.equal(levelWhy({ level: "medium", spend: 2539, years: 3.3 }), "over $2k with 3 years");
  assert.equal(levelWhy({ level: "medium", spend: 2100, years: 1.2, addons: ["AI-Chat"], extras: 1 }), "over $2k with extras (AI-Chat)");
  assert.equal(levelWhy({ level: "low", spend: 1904, years: 1.9 }), "under $2k");
  assert.equal(levelWhy({ level: "cancelled", status: "non_renewing" }), "non_renewing: not counted");
});

const PIPES = {
  mm: { label: "TME Mastermind Tracker", stages: { act: { label: "Purchased / Active", won: true }, up: { label: "Upcoming Renewal", won: false }, lost: { label: "Lost / Cancelled", won: false }, pz: { label: "Paused (Monthly Only)", won: false } } },
  mms: { label: "TME Mastermind Sales", stages: { w: { label: "Closed Won", won: true } } },
  tme: { label: "[ARCHIVE] - TME 2024", stages: { w: { label: "Purchased", won: true } } },
  bf: { label: "[ARCHIVE] - Black Friday 24", stages: { w: { label: "Purchased", won: true } } },
  mio: { label: "Mio - Sales", stages: { w: { label: "Closed Won", won: true } } },
  plus: { label: "TME Plus", stages: { w: { label: "Annual", won: true }, l: { label: "Lost", won: false } } },
};

test("deals: outside Chargebee counts; Mio and Black Friday plan deals don't; the Tracker decides Mastermind", () => {
  const d = dealsFrom([
    { dealname: "Monthly", amount: "16200", pipeline: "mm", dealstage: "act", closedate: "2026-06-25" },
    { dealname: "ruth", amount: "16200", pipeline: "mms", dealstage: "w" },               // same money as the Tracker
    { dealname: "Upsell Purchase", amount: "297", pipeline: "tme", dealstage: "w", closedate: "2024-03-01" },
    { dealname: "Grow Annual - BF 2024", amount: "714", pipeline: "bf", dealstage: "w" }, // a Chargebee charge
    { dealname: "Demo", amount: "5995", pipeline: "mio", dealstage: "w" },                // a Chargebee charge
    { dealname: "Annual", amount: "1764", pipeline: "plus", dealstage: "l" },             // not won
  ], PIPES);
  assert.deepEqual(d.outside.map((x) => [x.name, x.amount]), [["Monthly", 16200], ["Upsell Purchase", 297]]);
  assert.equal(d.mastermind.state, "current");
  assert.equal(new Date(d.firstAt).toISOString().slice(0, 7), "2024-03");
  assert.equal(dealsFrom([{ amount: "16200", pipeline: "mm", dealstage: "lost" }], PIPES).mastermind.state, "former");
  assert.equal(dealsFrom([{ amount: "13200", pipeline: "mm", dealstage: "pz" }], PIPES).mastermind.state, "paused");
});

const META = [
  { name: "mm_amt", label: "30. History - TME Mastermind - Amount", type: "number" },
  { name: "anniv_amt", label: "30. History - TME Anniversary - Amount - Sept 2026", type: "number" },
  { name: "ws", label: "30. History - TME Workshop - Evergreen", type: "enumeration" },
  { name: "y23", label: "50. Mechanical - TME 2023", type: "enumeration" },
  { name: "jv", label: "50. Mechanical - TME Partners - May 2025", type: "enumeration" },
  { name: "opt", label: "Opted out of email: TME Partner Communications", type: "enumeration" },
];

test("HubSpot: TME fields are context; Mastermind amounts never count (the Tracker does)", () => {
  const h = valueFrom({ mm_amt: "16200", anniv_amt: "1000", ws: "Registered", y23: "Early Bird", jv: "Past JV", opt: "true", dfy_inquiry: "Hub Set Up" }, META);
  assert.deepEqual(h.tmeAmounts.map((x) => x.amount), [1000]);
  assert.equal(h.tme, 1000);
  assert.ok(h.tmeBuyer && h.tmePartner);
  assert.match(h.notes.join(" "), /TME contact without a purchase on these: TME Workshop - Evergreen = Registered/);
  assert.equal(h.dfy, "Hub Set Up");
});

test("worth: Chargebee paid + outside deals; tenure from the first paid invoice; non-renewing isn't counted", () => {
  const h = valueFrom({}, META);
  const cb = { customers: ["c1"], paid: 2539, firstPaidAt: yearsAgo(3.3), status: "active", planId: "scale-USD-Monthly", mrr: 261, addons: [], url: "https://cb/c1" };
  const w = worth(h, dealsFrom([], PIPES), cb, { now: NOW });
  assert.equal(w.level, "medium");
  assert.equal(Math.round(w.years * 10) / 10, 3.3);
  assert.equal(w.caution, false);
  assert.equal(w.plan, "Scale monthly, $261/mo");
  const roseann = worth(h, dealsFrom([], PIPES), { ...cb, paid: 8938, status: "non_renewing" }, { now: NOW });
  assert.equal(roseann.level, "cancelled");
  assert.equal(roseann.caution, false);
  // Jeremy: free platform plan, $16,200 Mastermind; his "Mastermind - Amount" field isn't added again.
  const jeremy = worth(valueFrom({ mm_amt: "16200" }, META), dealsFrom([{ dealname: "Monthly", amount: "16200", pipeline: "mm", dealstage: "act", closedate: "2026-06-25" }], PIPES), { customers: ["c2"], paid: 0, firstPaidAt: null, status: "active", planId: "creator-USD-Monthly", mrr: 0, addons: [] }, { now: NOW });
  assert.equal(jeremy.spend, 16200);
  assert.equal(jeremy.level, "very_high");
  assert.match(jeremy.reasons.join(" "), /Very high value: \$16,200 since Jun 2026\. Mastermind member \(TME Mastermind Tracker: Purchased \/ Active\)/);
  // No Chargebee customer: HubSpot's figure and dates stand in.
  const hsOnly = worth(valueFrom({ mio_customer_value: "8100", mio_trial_start_date: "2020-01-01T00:00:00Z", mio_subscription_status: "active" }, META), dealsFrom([], PIPES), null, { now: NOW });
  assert.equal(hsOnly.level, "high");
  assert.match(hsOnly.platformSource, /HubSpot/);
});

test("plan labels say which kind of legacy it is", () => {
  assert.equal(planLabel("business-USD-Monthly", 209), "Legacy Business monthly (true legacy, unmetered hours), $209/mo");
  assert.equal(planLabel("may-2023-basic-USD-Monthly", 69), "Legacy Basic monthly (May 2023 legacy, metered hours), $69/mo");
  assert.equal(planLabel("grow-USD-Yearly", 99), "Grow yearly, $99/mo");
  assert.equal(planLabel(null), null);
});

// ---- assess, with a fake HubSpot and Chargebee ----
const REG = { clients: parseCanvasHtml(`<h1>VIP Clients</h1><table><tr><th>Customer</th><th>Emails</th><th>Plan (Chargebee)</th></tr>
<tr><td>Matthias Barker</td><td>m@matthiasjbarker.com, admin@matthiasjbarker.com, shana@beengaging.com (VA)</td><td>Scale yearly</td></tr></table>
<h1>Enterprise Customers</h1><table><tr><th>Customer</th><th>Account holder emails</th></tr><tr><td>Team Porterfield (Amy Porterfield)</td><td>support@amyporterfield.com</td></tr></table>`) };

function fakeHs({ contacts, tickets = {}, deals = {} }) {
  const byId = Object.fromEntries(Object.values(contacts).map((c) => [c.id, c]));
  return {
    async call(p, body) {
      if (p === "/crm/v3/properties/contacts") return { results: META };
      if (p === "/crm/v3/pipelines/deals") return { results: Object.entries(PIPES).map(([id, x]) => ({ id, label: x.label, stages: Object.entries(x.stages).map(([sid, st]) => ({ id: sid, label: st.label, metadata: { probability: st.won ? "1.0" : "0.0" } })) })) };
      if (p === "/crm/v3/objects/contacts/search") { const f = body.filterGroups[0].filters[0]; const c = contacts[f.value]; return { results: c && f.propertyName === "email" ? [{ id: c.id }] : [] }; }
      if (p === "/crm/v3/objects/contacts/batch/read") return { results: [{ id: body.inputs[0].id, properties: byId[body.inputs[0].id].props }] };
      let m = /contacts\/(\d+)\/associations\/tickets/.exec(p);
      if (m) return { results: (tickets[m[1]] || []).map((t) => ({ toObjectId: Number(t.id) })) };
      m = /contacts\/(\d+)\/associations\/deals/.exec(p);
      if (m) return { results: (deals[m[1]] || []).map((d, i) => ({ toObjectId: Number(`${m[1]}${i}`) })) };
      if (p === "/crm/v3/objects/deals/batch/read") { const all = Object.entries(deals).flatMap(([cid, ds]) => ds.map((d, i) => [`${cid}${i}`, d])); return { results: body.inputs.map((x) => ({ id: x.id, properties: (all.find(([k]) => k === x.id) || [])[1] })) }; }
      if (p === "/crm/v3/objects/tickets/batch/read") { const all = Object.values(tickets).flat(); return { results: body.inputs.map((i) => { const t = all.find((x) => x.id === i.id); return { id: t.id, properties: { subject: t.subject, content: t.body, createdate: t.date } }; }) }; }
      throw new Error(`unexpected ${p}`);
    },
  };
}
const fakeCb = (byEmail) => ({ async valueByEmail(e) { return byEmail[e] || { customers: [], paid: 0, addons: [] }; } });
const CB_SHANA = { customers: ["s"], paid: 4676, firstPaidAt: yearsAgo(7.2), status: "active", planId: "business-USD-Monthly", mrr: 79, addons: ["AI-Chat"], url: "https://cb/s" };
const CB_MATTHIAS = { customers: ["m"], paid: 12000, firstPaidAt: yearsAgo(2.2), status: "active", planId: "scale-USD-Yearly", mrr: 183, addons: [], url: "https://cb/m" };
const SHANA = { id: "179724798081", props: { email: "shana@beengaging.com", firstname: "Shana", anniv_amt: "1000", y23: "Purchase" } };
const MATTHIAS = { id: "500", props: { email: "m@matthiasjbarker.com" } };

test("Shana: medium on her own, but she works for Matthias Barker (VIP), so the card says check first", async () => {
  const hs = fakeHs({ contacts: { "shana@beengaging.com": SHANA, "m@matthiasjbarker.com": MATTHIAS }, tickets: { "179724798081": [{ id: "48996840070", subject: "Matthais Barker Hub Question", body: "Does Membership.io have API access to pull data?", date: "2026-10-01T19:42:27Z" }] } });
  const a = await assess("Shana@BeEngaging.com", { hs, cb: fakeCb({ "shana@beengaging.com": CB_SHANA, "m@matthiasjbarker.com": CB_MATTHIAS }), nova: null, teams: [], reg: REG });
  assert.equal(a.self.level, "medium");
  assert.equal(a.self.spend, 5676);
  assert.ok(a.caution);
  const l = a.links.find((x) => x.client.name === "Matthias Barker");
  assert.deepEqual(l.kinds.sort(), ["named", "works-for"]);
  assert.equal(l.value.level, "very_high");
  const line = cardLine(a);
  assert.match(line, /^⚠️ \*Check before replying:\* 🟡 medium value: \$5\.7k spent \(\$4\.7k membership\.io \+ \$1k TME\), over \$4k · since \w{3} 2019 \(~\$\d+ a year\) · TME buyer · Legacy Business monthly \(true legacy, unmetered hours\), \$79\/mo · works for \*Matthias Barker \(VIP\)\*, very high value \(\$12k spent, over \$11k\) \(the canvas lists them as VA; their ticket from 2026-10-01 <https:\/\/app\.hubspot\.com\/contacts\/23365482\/record\/0-5\/48996840070\|Matthais Barker Hub Question>\)/);
  assert.match(promptBlock(a), /Why this level: \$5,676 spent \(\$4,676 membership\.io \+ \$1,000 TME\), over \$4k, over 7\.\d years\. Indicators: TME buyer\./); // tenure counts to today, so not an exact figure
  assert.match(promptBlock(a), /Their own value: MEDIUM VALUE/);
  assert.match(promptBlock(a), /WORKS FOR Matthias Barker \(VIP\): the canvas lists them as VA/);
});

test("a team member (platform user) on a client's team gets the client's caution; an unlisted owner's value decides", async () => {
  const hs = fakeHs({ contacts: { "va@agency.co": { id: "9", props: { email: "va@agency.co" } }, "m@matthiasjbarker.com": MATTHIAS, "boss@small.co": { id: "10", props: { email: "boss@small.co" } } } });
  const cb = fakeCb({ "m@matthiasjbarker.com": CB_MATTHIAS, "boss@small.co": { ...CB_MATTHIAS, customers: ["b"], paid: 900 } });
  const a = await assess("va@agency.co", { hs, cb, nova: null, reg: REG, teams: [{ teamId: 66251, teamName: "Matthias Barker", ownerEmail: "m@matthiasjbarker.com", role: "Member" }, { teamId: 1, teamName: "Own", ownerEmail: "va@agency.co", role: "Owner" }] });
  assert.ok(a.caution);
  assert.match(cardLine(a), /^⚠️ \*Check before replying:\* works for \*Matthias Barker \(VIP\)\*, very high value \(\$12k spent, over \$11k\) \(team member \(platform user, role Member\) on their membership\.io team 66251 "Matthias Barker" in Nova\)/);
  const b = await assess("va@agency.co", { hs, cb, nova: null, reg: REG, teams: [{ teamId: 7, teamName: "Small Co", ownerEmail: "boss@small.co", role: "Admin" }] });
  assert.ok(!b.caution);
  assert.equal(cardLine(b), "");
  assert.match(promptBlock(b), /WORKS FOR Small Co: team member \(platform user, role Admin\) on their membership\.io team 7/);
});

test("tickets: a subject naming the client counts; one passing mention in a body doesn't; an audience member is noted as one", async () => {
  const hs = fakeHs({ contacts: {
    "tammy@x.com": { id: "21", props: { email: "tammy@x.com" } },
    "fan@gmail.com": { id: "22", props: { email: "fan@gmail.com" } },
    "support@amyporterfield.com": { id: "23", props: {} },
  }, tickets: {
    "21": [{ id: "1", subject: "Thumbnails for scroll sections", body: "I am in Amy Porterfield's momentum membership that has this", date: "2025-01-19" }],
    "22": [{ id: "2", subject: "Can't log in to Amy Porterfield's course", body: "", date: "2026-09-01" }],
  } });
  const cb = fakeCb({});
  const t = await assess("tammy@x.com", { hs, cb, nova: null, teams: [], reg: REG });
  assert.ok(!t.caution);
  assert.equal(cardLine(t), "");
  assert.match(promptBlock(t), /Mentions Team Porterfield \(Amy Porterfield\) \(Enterprise\).*\n  One passing mention in a ticket body/);
  const f = await assess("fan@gmail.com", { hs, cb, nova: async () => ({}), teams: [], audienceTeams: [{ teamId: 205, teamName: "Amy Porterfield" }], reg: REG });
  assert.ok(!f.caution);
  assert.match(cardLine(f), /^ℹ️ Audience member \(contact\) in the hubs of \*Team Porterfield \(Amy Porterfield\) \(Enterprise\)\*: named in their tickets, but they're that client's customer, not their staff/);
});

test("a current Mastermind member is check-first even when they've paid us little; a cancelled one isn't counted", async () => {
  const hs = fakeHs({ contacts: { "j@r2r.com": { id: "31", props: { email: "j@r2r.com", mm_amt: "16200" } }, "gone@x.com": { id: "32", props: { email: "gone@x.com" } } }, deals: { "31": [{ dealname: "Monthly", amount: "16200", pipeline: "mm", dealstage: "act", closedate: "2026-06-25" }] } });
  const cb = fakeCb({ "j@r2r.com": { customers: ["j"], paid: 0, firstPaidAt: null, status: "active", planId: "creator-USD-Monthly", mrr: 0, addons: [] }, "gone@x.com": { customers: ["g"], paid: 5458, firstPaidAt: yearsAgo(6), status: "cancelled", planId: "pro-USD-Yearly", mrr: 0, addons: [] } });
  const j = await assess("j@r2r.com", { hs, cb, nova: null, teams: [], reg: REG });
  assert.match(cardLine(j), /^🔴 \*Very high value, check before replying:\* \$16\.2k spent \(\$16\.2k Mastermind\), over \$11k · since Jun 2026 · Mastermind member \(Purchased \/ Active\) · Free \(Creator\) monthly$/);
  const g = await assess("gone@x.com", { hs, cb, nova: null, teams: [], reg: REG });
  assert.equal(g.self.level, "cancelled");
  assert.ok(!g.caution);
  assert.equal(cardLine(g), "");
  assert.match(promptBlock(g), /Cancelled or set not to renew: not counted/);
});

test("HubSpot down: no crash, the error is shown, the canvas still flags them", async () => {
  const hs = { async call() { throw new Error("HubSpot 503 on /x"); } };
  const a = await assess("shana@beengaging.com", { hs, cb: fakeCb({}), nova: null, teams: [], reg: REG });
  assert.ok(a.caution);
  assert.match(promptBlock(a), /⚠️ (HubSpot properties|HubSpot deal pipelines|value): HubSpot 503/);
  assert.match(cardLine(a), /works for \*Matthias Barker \(VIP\)\* \(the canvas lists them as VA\)/);
});

// 2026-11-11: the TME and North Results Stripe accounts, and money paid from other emails (Brandon:
// clients sometimes turn out to be "paying from a totally different email").
const { mergeCb } = require("./clientValue");
const stripeOf = (over = {}) => ({
  paid: 6000, firstAt: Date.parse("2022-03-01T00:00:00Z"),
  accounts: [{ key: "tme", label: "TME", paid: 4000, charges: 12 }, { key: "nr", label: "North Results", paid: 2000, charges: 3 }],
  linked: [{ account: "TME", email: "ann.billing@other.com", reason: "same card ••4242", paid: 1500 }],
  shared: [{ account: "TME", last4: "1111", emails: 5 }],
  possible: [{ account: "North Results", email: "different.ann@z.com", name: "Ann Lee", paid: 70, reason: "same name only" }],
  emails: ["ann@x.com", "ann.billing@other.com"], errors: [], ...over,
});

test("worth: Stripe replaces the HubSpot deals it already holds; the deals win only when they're larger", () => {
  const h = valueFrom({ email: "ann@x.com" }, META);
  const cb = { customers: ["c1"], paid: 1000, firstPaidAt: yearsAgo(1), status: "active", planId: "grow-USD-Monthly", mrr: 99, addons: [], url: "https://cb/c1" };
  const tmeDeal = dealsFrom([{ dealname: "TME 2024", amount: "2497", pipeline: "tme", dealstage: "w", closedate: "2024-03-01" }], PIPES);
  const w = worth(h, tmeDeal, cb, { now: NOW, stripe: stripeOf() });
  assert.equal(w.spend, 7000); // 1000 Chargebee + 6000 Stripe; the $2,497 deal is inside the Stripe money
  assert.equal(w.stripeUsed, true);
  assert.deepStrictEqual(w.parts.map((p) => [p.label, p.amount]), [["membership.io", 1000], ["TME", 4000], ["North Results", 2000]]);
  assert.equal(new Date(w.since).toISOString().slice(0, 7), "2022-03"); // the first Stripe payment is older
  assert.ok(w.indicators.includes("TME buyer"));
  // A $16,200 Mastermind deal paid outside Stripe: the deals are larger, so they count, not both.
  const mm = dealsFrom([{ dealname: "Monthly", amount: "16200", pipeline: "mm", dealstage: "act", closedate: "2026-06-25" }], PIPES);
  const w2 = worth(h, mm, cb, { now: NOW, stripe: stripeOf({ paid: 300, accounts: [{ key: "tme", label: "TME", paid: 300, charges: 1 }] }) });
  assert.equal(w2.spend, 17200);
  assert.equal(w2.stripeUsed, false);
  assert.deepStrictEqual(w2.parts.map((p) => p.label), ["membership.io", "Mastermind"]);
});

test("mergeCb: two Chargebee accounts add up; the live one's plan and status win", () => {
  const cancelled = { customers: ["a"], emails: ["s@aol.com"], paid: 238, firstPaidAt: 1600000000, status: "cancelled", planId: "start-USD-Monthly", mrr: 0, addons: [], url: "https://cb/a" };
  const live = { customers: ["b"], emails: ["s@icloud.com"], paid: 1190, firstPaidAt: 1500000000, status: "active", planId: "grow-USD-Monthly", mrr: 119, addons: ["x"], why: ["Chargebee account on s@icloud.com (their HubSpot contact's other email)"] };
  const m = mergeCb(cancelled, live);
  assert.deepStrictEqual([m.customers, m.paid, m.firstPaidAt, m.status, m.planId, m.url], [["a", "b"], 1428, 1500000000, "active", "grow-USD-Monthly", "https://cb/a"]);
  assert.deepStrictEqual(m.extra, live.why);
  assert.equal(mergeCb(null, live).paid, 1190);
  assert.equal(mergeCb(cancelled, null), cancelled);
});

test("assess: Stripe, a team they own and a HubSpot other email all count; shared cards and name-only matches are shown, not counted", async () => {
  const hs = fakeHs({ contacts: { "ann@x.com": { id: "41", props: { email: "ann@x.com", firstname: "Ann", lastname: "Lee", hs_additional_emails: "ann@old.com", stripe_customer_id: "cus_H" } } } });
  const calls = [];
  const stripe = async (q) => { calls.push(q); return stripeOf(); };
  const cb = {
    async valueByEmail(e) { return e === "ann@x.com" ? { customers: ["c1"], emails: ["ann@x.com"], paid: 1000, firstPaidAt: yearsAgo(1), status: "cancelled", planId: "start-USD-Monthly", mrr: 0, addons: [], url: "https://cb/c1" } : { customers: [], paid: 0, addons: [] }; },
    async findCustomersByEmail(e) { return e === "ann@old.com" ? [{ id: "c2", email: e }] : []; },
    async valueByCustomerIds(ids) { return { customers: ids, emails: [], paid: ids.length * 500, firstPaidAt: yearsAgo(4), status: "active", planId: "grow-USD-Monthly", mrr: 99, addons: [] }; },
  };
  const nova = async (p) => (p === "/nova-api/teams/77" ? { resource: { fields: [{ attribute: "ComputedField", name: "Chargebee Customer ID", value: "c3" }] } } : {});
  const a = await assess("ann@x.com", { hs, cb, nova, stripe, teams: [{ teamId: 77, teamName: "Ann Co", ownerEmail: "ann@x.com", role: "Owner" }], reg: REG });
  assert.deepStrictEqual(calls[0], { emails: ["ann@x.com", "ann@old.com"], stripeCustomerIds: ["cus_H"], names: ["Ann Lee"], phones: [] });
  // 1000 (ann@x.com, cancelled) + 1000 (team 77's account c3 + ann@old.com's c2) + 6000 Stripe
  assert.equal(a.self.spend, 8000);
  assert.equal(a.self.status, "active"); // the live account decides: not "cancelled"
  assert.equal(a.self.level, "high");
  const block = promptBlock(a);
  assert.match(block, /Spend \$8,000 = \$2,000 from Chargebee paid invoices \(3 Chargebee accounts\) \+ \$4,000 TME Stripe \(12 payments, net of refunds\) \+ \$2,000 North Results Stripe/);
  assert.match(block, /Paid from other emails or accounts \(counted, the same person\): billing account of their team 77 "Ann Co" \(Nova\); Chargebee account on ann@old\.com \(their HubSpot contact's other email\); ann\.billing@other\.com: \$1,500 in TME Stripe \(same card ••4242\)/);
  assert.match(block, /Shared card, NOT counted: ••1111 in TME Stripe, used by 5 emails/);
  assert.match(block, /POSSIBLE other accounts, same name only \(NOT counted; confirm before relying on them\): different\.ann@z\.com \$70 in North Results Stripe/);
  assert.match(cardLine(a), /^🟠 \*High value, check before replying:\* \$8k spent \(\$2k membership\.io \+ \$4k TME \+ \$2k North Results\), over \$7\.5k · since .* · also paid from ann@old\.com, ann\.billing@other\.com/);
});

test("assess: no Stripe in tests unless given; Stripe errors show without breaking the value", async () => {
  const hs = fakeHs({ contacts: { "ann@x.com": { id: "41", props: { email: "ann@x.com" } } } });
  const cb = fakeCb({ "ann@x.com": { customers: ["c1"], paid: 1000, firstPaidAt: yearsAgo(1), status: "active", planId: "start-USD-Monthly", mrr: 49, addons: [] } });
  const a = await assess("ann@x.com", { hs, cb, nova: null, teams: [], reg: REG });
  assert.equal(a.self.spend, 1000);
  assert.equal(a.self.stripe, null);
  const b = await assess("ann@x.com", { hs, cb, nova: null, teams: [], reg: REG, stripe: async () => stripeOf({ paid: 0, accounts: [], linked: [], shared: [], possible: [], errors: ["North Results Stripe 401: Invalid API Key"] }) });
  assert.equal(b.self.spend, 1000);
  assert.ok(b.errors.some((e) => /Stripe: North Results Stripe 401/.test(e)));
});

test("assess: a same-name Chargebee account counts when a phone or card confirms it, otherwise it's listed as possible", async () => {
  const hs = fakeHs({ contacts: { "bea@x.com": { id: "51", props: { email: "bea@x.com", firstname: "Bea", lastname: "Ray", phone: "+1 (555) 010-2000" } } } });
  const cb = {
    async valueByEmail(e) { return e === "bea@x.com" ? { customers: ["c1"], emails: ["bea@x.com"], paid: 100, firstPaidAt: yearsAgo(1), status: "cancelled", planId: "start-USD-Monthly", mrr: 0, addons: [], url: "https://cb/c1" } : { customers: [], paid: 0, addons: [] }; },
    async findCustomersByEmail() { return []; },
    async findCustomersByName(f, l) { return f === "Bea" && l === "Ray" ? [{ id: "c1", email: "bea@x.com" }, { id: "c8", email: "bea@work.com", phone: "5550102000" }, { id: "c9", email: "bea@icloud.com" }] : []; },
    async customerCards(id) { return id === "c1" ? [{ last4: "1111", exp: "1/30" }] : id === "c9" ? [{ last4: "2222", exp: "2/29" }] : []; },
    async valueByCustomerIds(ids) { return { customers: ids, emails: [], paid: ids.length * 500, firstPaidAt: yearsAgo(2), status: "active", planId: "grow-USD-Monthly", mrr: 119, addons: [] }; },
  };
  const a = await assess("bea@x.com", { hs, cb, nova: null, teams: [], reg: REG, stripe: null });
  assert.equal(a.self.spend, 600); // 100 + the phone-confirmed bea@work.com (500)
  const block = promptBlock(a);
  assert.match(block, /Paid from other emails or accounts \(counted, the same person\): Chargebee account on bea@work\.com \(same name and same phone\)/);
  assert.match(block, /POSSIBLE other accounts, same name only \(NOT counted; confirm before relying on them\): bea@icloud\.com: membership\.io account, \$500 paid, active \(Grow monthly, \$119\/mo\)/);
});

// 2026-11-12 (Brandon): "Should someone with real TME spend but a cancelled plan still count as cancelled?
// No, but make a distinction between TME and Membership.io users. Stripe for The Membership Experience
// will be your source of truth for active subscriptions."
const sub = (product, status, interval = "year", over = {}) => ({ account: "TME", email: "m@x.com", product, interval, status, amount: 1764, since: Date.parse("2024-03-01T00:00:00Z"), endedAt: status === "canceled" ? Date.parse("2025-06-01T00:00:00Z") : null, ...over });
const cbGone = { customers: ["g"], paid: 5458, firstPaidAt: yearsAgo(6), status: "cancelled", planId: "pro-USD-Yearly", mrr: 0, addons: [], url: "https://cb/g" };

test("TME vs membership.io: a cancelled plan with TME money or a live TME subscription isn't 'cancelled'", () => {
  const h = valueFrom({ email: "m@x.com" }, META);
  const live = worth(h, dealsFrom([], PIPES), cbGone, { now: NOW, stripe: stripeOf({ paid: 7056, accounts: [{ key: "tme", label: "TME", paid: 7056, charges: 6 }], linked: [], shared: [], possible: [], subscriptions: [sub("The Membership Experience Plus", "active")] }) });
  assert.equal(live.cancelled, false);
  assert.equal(live.level, "very_high"); // 5,458 + 7,056
  assert.equal(live.status, "cancelled"); // membership.io's own status stays what Chargebee says
  assert.ok(live.indicators.includes("The Membership Experience Plus: active (yearly) since Mar 2024"));
  // the card keeps the two apart too: the membership.io plan says it's cancelled
  assert.match(cardLine({ self: { ...live, found: true }, links: [], caution: live.caution }), /The Membership Experience Plus: active \(yearly\) since Mar 2024 · membership\.io plan cancelled \(Legacy Pro yearly/);
  // TME money but the subscription ended: still counted (real TME spend), shown as former
  const former = worth(h, dealsFrom([], PIPES), cbGone, { now: NOW, stripe: stripeOf({ paid: 3000, accounts: [{ key: "tme", label: "TME", paid: 3000, charges: 3 }], linked: [], shared: [], possible: [], subscriptions: [sub("The Membership Experience Plus", "canceled")] }) });
  assert.equal(former.cancelled, false);
  assert.ok(former.indicators.includes("The Membership Experience Plus: former, ended Jun 2025"));
  // Nothing on the TME side: a cancelled plan is still "cancelled"
  assert.equal(worth(h, dealsFrom([], PIPES), cbGone, { now: NOW, stripe: stripeOf({ paid: 0, accounts: [], linked: [], shared: [], possible: [], subscriptions: [] }) }).cancelled, true);
});

test("an active Connect Mastermind subscription in TME Stripe makes them a current Mastermind member", () => {
  const h = valueFrom({ email: "m@x.com" }, META);
  const w = worth(h, dealsFrom([], PIPES), { ...cbGone, paid: 0 }, { now: NOW, stripe: stripeOf({ paid: 1470, accounts: [{ key: "tme", label: "TME", paid: 1470, charges: 10 }], linked: [], shared: [], possible: [], subscriptions: [sub("Connect Mastermind", "active", "month", { amount: 147 })] }) });
  assert.equal(w.mastermind.state, "current");
  assert.equal(w.caution, true);
  assert.match(w.reasons.join(" "), /Mastermind member \(TME Stripe: Connect Mastermind subscription active\)/);
});

test("the DA's notes keep membership.io and TME apart", async () => {
  const hs = fakeHs({ contacts: { "m@x.com": { id: "61", props: { email: "m@x.com" } } } });
  const cb = fakeCb({ "m@x.com": cbGone });
  const st = stripeOf({ paid: 7056, accounts: [{ key: "tme", label: "TME", paid: 7056, charges: 6 }], linked: [], shared: [], possible: [], subscriptions: [sub("The Membership Experience Plus", "active")] });
  const a = await assess("m@x.com", { hs, cb, nova: null, teams: [], reg: REG, stripe: async () => st });
  const block = promptBlock(a);
  assert.match(block, /membership\.io user: Legacy Pro yearly .*\(cancelled\) · TME member: The Membership Experience Plus: active \(yearly\) since Mar 2024 \(TME Stripe, the source of truth for active TME subscriptions\)/);
  assert.match(block, /membership\.io plan status cancelled/);
});

// Janice Anderson (2026-11-16): her Nov 2 card said $12.5k ($12k membership.io + a $499 TME deal); TME
// Stripe holds $8,095 across two profiles on her email, so the total is about $21k.
test("worth: TME Stripe net spend (duplicate profiles summed by stripeSpend) is added to Chargebee", () => {
  const h = valueFrom({ email: "jan@x.com" }, META);
  const cb = { customers: ["c1"], paid: 12568.6, firstPaidAt: yearsAgo(6), status: "active", planId: "scale-USD-Monthly", mrr: 219, addons: [], url: "https://cb/c1" };
  const deal = dealsFrom([{ dealname: "TME Upgrade", amount: "499", pipeline: "tme", dealstage: "w", closedate: "2024-03-01" }], PIPES);
  const st = stripeOf({ paid: 8392, linked: [], shared: [], possible: [], accounts: [{ key: "tme", label: "TME", customers: 2, paid: 8095, charges: 23 }, { key: "nr", label: "North Results", customers: 1, paid: 297, charges: 1 }] });
  const w = worth(h, deal, cb, { now: NOW, stripe: st });
  assert.equal(w.spend, 20960.6);
  assert.deepStrictEqual(w.parts.map((p) => [p.label, p.amount]), [["membership.io", 12568.6], ["TME", 8095], ["North Results", 297]]);
  assert.equal(w.level, "very_high");
  assert.equal(w.stripePartial, null);
});

test("a Stripe lookup cut short is flagged on the card and in the DA's block, even below medium", () => {
  const h = valueFrom({ email: "jan@x.com" }, META);
  const cb = { customers: ["c1"], paid: 300, firstPaidAt: yearsAgo(1), status: "active", planId: "start-USD-Monthly", mrr: 49, addons: [], url: "https://cb/c1" };
  const none = dealsFrom([], PIPES);
  const st = stripeOf({ paid: 200, linked: [], shared: [], possible: [], partial: ["TME same-card search"], errors: ["Stripe: out of time, totals are partial"], accounts: [{ key: "tme", label: "TME", customers: 1, paid: 200, charges: 2 }] });
  const w = worth(h, none, cb, { now: NOW, stripe: st });
  assert.deepStrictEqual(w.stripePartial, ["TME same-card search"]);
  const a = { self: { ...h, ...w, found: true, notes: [], possible: [] }, links: [], caution: false, errors: [] };
  assert.match(cardLine(a), /Spend not fully checked:\* \$500 found so far/);
  assert.match(promptBlock(a), /Stripe lookup was cut short \(TME same-card search\): the TME \/ North Results total above may be LOW/);
  // At a level the card already shows, the note rides along in the summary.
  const big = worth(h, none, { ...cb, paid: 20000 }, { now: NOW, stripe: st });
  assert.match(cardLine({ ...a, self: { ...h, ...big, found: true, notes: [], possible: [] } }), /Stripe only partly checked \(slow network\), so this may be higher/);
});
