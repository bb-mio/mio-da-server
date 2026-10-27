// Keep the tests off the real caches in data/.
process.env.HS_CONTACT_PROPS_FILE = require("path").join(require("os").tmpdir(), `cv-props-${process.pid}.json`);
process.env.CLIENT_REGISTRY_FILE = require("path").join(require("os").tmpdir(), `cv-reg-${process.pid}.json`);
const test = require("node:test");
const assert = require("node:assert");
const { valueFrom, assess, cardLine, promptBlock } = require("./clientValue");
const { parseCanvasHtml } = require("./clientRegistry");

const META = [
  { name: "tme_anniv_amount", label: "30. History - TME Anniversary - Amount - Sept 2026", type: "number" },
  { name: "tme_partners", label: "50. Mechanical - TME Partners - May 2025", type: "enumeration" },
  { name: "tme_2019", label: "50. Mechanical - TME 2019", type: "enumeration" },
  { name: "tme_count", label: "TME purchase count", type: "number" },
  { name: "mio_customer_value", label: "Mio customer value", type: "number" },
];
const REG = { clients: parseCanvasHtml(`<h1>VIP Clients</h1><table><tr><th>Customer</th><th>Emails</th><th>Plan (Chargebee)</th></tr>
<tr><td>Matthias Barker</td><td>m@matthiasjbarker.com, admin@matthiasjbarker.com, shana@beengaging.com (VA)</td><td>Scale yearly</td></tr></table>
<h1>Enterprise Customers</h1><table><tr><th>Customer</th><th>Account holder emails</th></tr><tr><td>Team Porterfield (Amy Porterfield)</td><td>support@amyporterfield.com</td></tr></table>`) };

test("value: check.py's rules (spend = max(Mio value, revenue) + TME amounts; TME purchases; cancelled)", () => {
  const v = valueFrom({ mio_customer_value: "4676.42", total_revenue: "1030", tme_anniv_amount: "1000", tme_partners: "Purchase", tme_2019: "No", tme_count: "3", mio_subscription_status: "active" }, META);
  assert.equal(Math.round(v.spend), 5676);
  assert.equal(v.tme, 1000);
  assert.deepEqual(v.tmeFlags.map((f) => [f.label, f.kind]), [["50. Mechanical - TME Partners - May 2025", "bought"]]); // "No" isn't a flag; a count isn't an amount
  assert.equal(v.level, "high");
  assert.ok(v.caution);
  assert.match(v.reasons.join(" "), /High lifetime spend \(\$5,676\)/);
  const low = valueFrom({ mio_customer_value: "300", mio_subscription_status: "non_renewing" }, META);
  assert.equal(low.level, null);
  assert.match(low.reasons.join(" "), /non_renewing: churn or refund exposure/);
  assert.ok(!valueFrom({ mio_customer_value: "300", mio_subscription_status: "active" }, META).caution);
});

test("TME fields count only when they say bought or partner; registrations and opt-outs are leads", () => {
  const meta = [
    { name: "ws", label: "30. History - TME Workshop - Evergreen", type: "enumeration" },
    { name: "seq", label: "50. Mechanical - TME Mastermind - Outreach Sequence", type: "enumeration" },
    { name: "opt", label: "Opted out of email: TME Partner Communications", type: "enumeration" },
    { name: "y23", label: "50. Mechanical - TME 2023", type: "enumeration" },
    { name: "all", label: "50. Mechanical - TME - All Buyers", type: "enumeration" },
    { name: "jv", label: "50. Mechanical - TME 2022", type: "enumeration" },
  ];
  const lead = valueFrom({ ws: "Registered", seq: "Enrolled", opt: "true" }, meta);
  assert.ok(!lead.caution, lead.reasons.join(" "));
  assert.match(lead.notes.join(" "), /TME contact without a purchase on these: TME Workshop - Evergreen = Registered; TME Mastermind - Outreach Sequence = Enrolled/);
  assert.deepEqual(lead.flagsShort, []);
  const buyer = valueFrom({ y23: "Early Bird;Super Early Bird", all: "Yes" }, meta);
  assert.ok(buyer.caution);
  assert.match(buyer.reasons.join(" "), /TME buyer \(\$0 in recorded amounts; bought 2 programme\(s\): TME 2023 = Early Bird;Super Early Bird; TME - All Buyers = Yes\)/);
  const jv = valueFrom({ jv: "Past JV" }, meta);
  assert.ok(jv.caution);
  assert.deepEqual(jv.flagsShort, ["TME partner/affiliate"]);
});

// A fake HubSpot: contacts by email, their properties, their tickets.
function fakeHs({ contacts, tickets = {} }) {
  const byId = Object.fromEntries(Object.values(contacts).map((c) => [c.id, c]));
  return {
    calls: [],
    async call(p, body) {
      this.calls.push(p);
      if (p === "/crm/v3/properties/contacts") return { results: META };
      if (p === "/crm/v3/objects/contacts/search") { const c = contacts[body.filterGroups[0].filters[0].value]; return { results: c && body.filterGroups[0].filters[0].propertyName === "email" ? [{ id: c.id }] : [] }; }
      if (p === "/crm/v3/objects/contacts/batch/read") return { results: [{ id: body.inputs[0].id, properties: byId[body.inputs[0].id].props }] };
      const m = /contacts\/(\d+)\/associations\/tickets/.exec(p);
      if (m) return { results: (tickets[m[1]] || []).map((t) => ({ toObjectId: Number(t.id) })) };
      if (p === "/crm/v3/objects/tickets/batch/read") { const all = Object.values(tickets).flat(); return { results: body.inputs.map((i) => { const t = all.find((x) => x.id === i.id); return { id: t.id, properties: { subject: t.subject, content: t.body, createdate: t.date } }; }) }; }
      throw new Error(`unexpected ${p}`);
    },
  };
}
const SHANA = { id: "179724798081", props: { email: "shana@beengaging.com", firstname: "Shana", mio_customer_value: "4676.42", tme_anniv_amount: "1000", tme_partners: "Purchase" } };
const MATTHIAS = { id: "500", props: { email: "m@matthiasjbarker.com", mio_customer_value: "9000" } };

test("Shana: her own caution, plus she works for Matthias Barker (VIP) from the canvas and her own ticket", async () => {
  const hs = fakeHs({ contacts: { "shana@beengaging.com": SHANA, "m@matthiasjbarker.com": MATTHIAS }, tickets: { "179724798081": [{ id: "48996840070", subject: "Matthais Barker Hub Question", body: "Does Membership.io have API access to pull data?", date: "2026-10-01T19:42:27Z" }] } });
  const a = await assess("Shana@BeEngaging.com", { hs, nova: null, teams: [], reg: REG });
  assert.ok(a.caution);
  const l = a.links.find((x) => x.client.name === "Matthias Barker");
  assert.deepEqual(l.kinds.sort(), ["named", "works-for"]);
  assert.match(l.how.join(), /canvas lists them as VA/);
  assert.equal(l.tickets[0].matched, "matthais barker");
  assert.equal(l.value.spend, 9000);
  const line = cardLine(a);
  assert.match(line, /^⚠️ \*Caution, check before replying:\* \$5\.7k lifetime · TME buyer \(1 programme\) · works for \*Matthias Barker \(VIP\)\*, \$9\.0k lifetime \(the canvas lists them as VA; their ticket from 2026-10-01 <https:\/\/app\.hubspot\.com\/contacts\/23365482\/record\/0-5\/48996840070\|Matthais Barker Hub Question>\)/);
  assert.match(promptBlock(a), /WORKS FOR Matthias Barker \(VIP\): the canvas lists them as VA; their ticket from 2026-10-01 "Matthais Barker Hub Question"/);
});

test("an unlisted assistant: on a client's Nova team, a low-value requester still gets the client's caution", async () => {
  const hs = fakeHs({ contacts: { "va@agency.co": { id: "9", props: { email: "va@agency.co", mio_customer_value: "0" } }, "m@matthiasjbarker.com": MATTHIAS } });
  const a = await assess("va@agency.co", { hs, nova: null, reg: REG, teams: [{ teamId: 66251, teamName: "Matthias Barker", ownerEmail: "m@matthiasjbarker.com", role: "Member" }, { teamId: 1, teamName: "Own", ownerEmail: "va@agency.co", role: "Owner" }] });
  assert.ok(a.caution);
  assert.equal(a.links.length, 1);
  assert.match(cardLine(a), /works for \*Matthias Barker \(VIP\)\*, \$9\.0k lifetime \(team member \(platform user, role Member\) on their membership\.io team 66251 "Matthias Barker" in Nova\)/);
  assert.doesNotMatch(cardLine(a), /\$0/);
});

test("a team owner not on the canvas: their own value decides", async () => {
  const hs = fakeHs({ contacts: { "va@agency.co": { id: "9", props: { email: "va@agency.co" } }, "boss@small.co": { id: "10", props: { email: "boss@small.co", mio_customer_value: "200" } } } });
  const a = await assess("va@agency.co", { hs, nova: null, reg: REG, teams: [{ teamId: 7, teamName: "Small Co", ownerEmail: "boss@small.co", role: "Admin" }] });
  assert.ok(!a.caution);
  assert.equal(cardLine(a), "");
  assert.match(promptBlock(a), /WORKS FOR Small Co: team member \(platform user, role Admin\) on their membership\.io team 7/);
});

test("same company domain as a client counts; an audience member (contact) of the client's hub naming them doesn't", async () => {
  const hs = fakeHs({ contacts: {
    "ops@matthiasjbarker.com": { id: "11", props: { email: "ops@matthiasjbarker.com" } },
    "fan@gmail.com": { id: "12", props: { email: "fan@gmail.com" } },
    "m@matthiasjbarker.com": MATTHIAS, "support@amyporterfield.com": { id: "13", props: {} } }, tickets: { "12": [{ id: "1", subject: "Can't log in to Amy Porterfield's course", body: "", date: "2026-09-01" }] } });
  const d = await assess("ops@matthiasjbarker.com", { hs, nova: null, teams: [], reg: REG });
  assert.match(cardLine(d), /works for \*Matthias Barker \(VIP\)\*.*same company email domain \(@matthiasjbarker\.com\)/);
  const m = await assess("fan@gmail.com", { hs, nova: async () => ({}), teams: [], audienceTeams: [{ teamId: 205, teamName: "Amy Porterfield" }], reg: REG });
  assert.ok(!m.caution);
  assert.match(cardLine(m), /^ℹ️ Audience member \(contact\) in the hubs of \*Team Porterfield \(Amy Porterfield\) \(Enterprise\)\*: named in their tickets, but they're that client's customer, not their staff/);
  assert.match(promptBlock(m), /AUDIENCE MEMBER \(contact\) in the hubs of Team Porterfield/);
});

test("HubSpot down: no crash, the error is shown, the canvas still flags them", async () => {
  const hs = { async call() { throw new Error("HubSpot 503 on /x"); } };
  const a = await assess("shana@beengaging.com", { hs, nova: null, teams: [], reg: REG });
  assert.ok(a.caution);
  assert.match(promptBlock(a), /⚠️ HubSpot (properties|value): HubSpot 503/);
  assert.match(cardLine(a), /works for \*Matthias Barker \(VIP\)\* \(the canvas lists them as VA\)/);
});
