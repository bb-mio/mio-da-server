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
  assert.match(promptBlock(a), /Why this level: \$5,676 spent \(\$4,676 membership\.io \+ \$1,000 TME\), over \$4k, over 7\.2 years\. Indicators: TME buyer\./);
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
