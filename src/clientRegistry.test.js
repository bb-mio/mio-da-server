process.env.CLIENT_REGISTRY_FILE = require("path").join(require("os").tmpdir(), `cr-reg-${process.pid}.json`);
const test = require("node:test");
const assert = require("node:assert");
const { parseCanvasHtml, mentions, byEmail, byDomain, ensureFresh } = require("./clientRegistry");

const HTML = `<h1>Untitled</h1><h1>Enterprise Customers</h1><table data-header="row"><tr><th><p>Customer</p></th><th><p>Account holder emails</p></th><th><p>Plan (Chargebee)</p></th></tr>
<tr><td><p>Hyper Martial Arts (Roland Osborne, Jordan)</p></td><td><p>roland@hypermartialarts.com, jordan@hypermartialarts.com</p></td><td><p>Scale yearly</p></td></tr></table><p>No longer enterprise: hello@saasacademy.com</p>
<h1>VIP Clients</h1><table><tr><th>Customer</th><th>Emails</th></tr>
<tr><td>Matthias Barker</td><td>m@matthiasjbarker.com, matthiasjbarker@gmail.com, shana@beengaging.com (VA)</td></tr>
<tr><td>Matt Diamante (Hey Tony)</td><td>matt@heytony.ca</td></tr>
<tr><td>Dr. Charlie Fagenholz</td><td>contact@drcharliedc.com</td></tr>
<tr><td>Village Impact (Amy and Stu McLaren)</td><td>amy@villageimpact.com</td></tr></table>
<h1>Mastermind Members</h1><table><tr><th>Customer Name</th><th>Emails</th><th>HubSpot tag</th></tr><tr><td>Andrea Brown (same business as Shanna)</td><td>andrea@brbgoatmilksoap.com</td><td>Partner</td></tr></table>`;
const reg = { clients: parseCanvasHtml(HTML) };

test("canvas: each h1 is a tier, each row a client; emails with their role; company domains only", () => {
  assert.deepEqual(reg.clients.map((c) => `${c.tier}:${c.name}`), ["Enterprise:Hyper Martial Arts (Roland Osborne, Jordan)", "VIP:Matthias Barker", "VIP:Matt Diamante (Hey Tony)", "VIP:Dr. Charlie Fagenholz", "VIP:Village Impact (Amy and Stu McLaren)", "Mastermind:Andrea Brown (same business as Shanna)"]);
  const mb = reg.clients[1];
  assert.deepEqual(mb.emails.find((e) => e.email === "shana@beengaging.com"), { email: "shana@beengaging.com", role: "VA" });
  assert.deepEqual(mb.domains, ["matthiasjbarker.com"]); // the VA's own domain isn't Matthias's
  assert.deepEqual(reg.clients[0].aliases, ["Hyper Martial Arts", "Roland Osborne"]); // "Jordan" alone is too common
  assert.deepEqual(reg.clients[5].aliases, ["Andrea Brown"]);
  assert.deepEqual(reg.clients[3].aliases, ["Charlie Fagenholz"]);
  assert.ok(!reg.clients.some((c) => c.aliases.some((a) => /^stu mclaren$/i.test(a)))); // Stu is TME's founder: never an alias on his own
});

test("who: listed email (with role), else a shared company domain; gmail never matches by domain", () => {
  assert.equal(byEmail("Shana@BeEngaging.com", reg).role, "VA");
  assert.equal(byDomain("new.assistant@matthiasjbarker.com", reg)[0].name, "Matthias Barker");
  assert.deepEqual(byDomain("someone@gmail.com", reg), []);
});

test("mentions: names with a typo, domains, listed emails; a greeting-named business only mid-sentence", () => {
  const names = (t) => mentions(t, reg).map((m) => m.client.name);
  assert.deepEqual(names("Matthais Barker Hub Question"), ["Matthias Barker"]);
  assert.deepEqual(names("Matthias Barker's hub"), ["Matthias Barker"]);
  assert.deepEqual(names("members of hub.matthiasjbarker.com can't log in"), ["Matthias Barker"]);
  assert.deepEqual(names("Matt Barker"), []);
  assert.deepEqual(names("Hey Tony, quick question"), []);
  assert.deepEqual(names("I run support for the Hey Tony hub"), ["Matt Diamante (Hey Tony)"]);
  assert.deepEqual(names("Hi Roland Osborne here"), ["Hyper Martial Arts (Roland Osborne, Jordan)"]);
  assert.deepEqual(names("Stu McLaren's TME workshop"), []);
});

test("refresh: a failed download keeps the last copy", async () => {
  let calls = 0;
  const ok = await ensureFresh({ force: true, downloadImpl: async () => { calls++; return HTML; } });
  assert.equal(ok.clients.length, 6);
  const bad = await ensureFresh({ force: true, downloadImpl: async () => { throw new Error("canvas files.info: not_authed"); } });
  assert.equal(bad.clients.length, 6);
  assert.match(bad.error, /not_authed/);
});

const { enterpriseChannels, clientChannelIds } = require("./clientRegistry");

test("each row's Slack channel; Enterprise rows with a channel are watched; every listed channel is a client channel", () => {
  const html = `<h1>Enterprise Customers</h1><table><tr><th>Customer</th><th>Emails</th><th>Slack channel</th></tr>
<tr><td>CG Pro</td><td>a@becomecgpro.com</td><td>#C080TT2SHJ4</td></tr><tr><td>No Channel Co</td><td>b@nochan.com</td><td></td></tr></table>
<h1>VIP Clients</h1><table><tr><th>Customer</th><th>Emails</th><th>Slack channel</th></tr><tr><td>Vip Person</td><td>v@vip.com</td><td>#C0AAAAAAAAA</td></tr></table>`;
  const r = { clients: parseCanvasHtml(html) };
  assert.equal(r.clients[0].slackChannel, "C080TT2SHJ4");
  assert.deepEqual(enterpriseChannels(r).map((x) => [x.channel, x.client.name]), [["C080TT2SHJ4", "CG Pro"]]);
  assert.deepEqual(clientChannelIds(r).sort(), ["C080TT2SHJ4", "C0AAAAAAAAA"]);
});

test("a registry copy saved before the column was parsed: the channel comes from the note", () => {
  const old = { clients: [{ name: "Wayne Stiles", tier: "Enterprise", emails: [], note: "Nova user: 12642 · Slack channel: #C0ADLPJNGCC · Notes: Also Mastermind" }] };
  assert.deepEqual(enterpriseChannels(old).map((x) => x.channel), ["C0ADLPJNGCC"]);
});
