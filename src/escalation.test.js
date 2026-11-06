const test = require("node:test");
const assert = require("node:assert");
const { findEscalation } = require("./escalation");

const T = { id: "48729293202", stageName: "Waiting on us", url: "https://app.hubspot.com/contacts/23365482/record/0-5/48729293202" };

test("the DA Escalate button's confirmation wins", async () => {
  const msgs = [{ text: "hi" }, { text: "🚨 Escalated to <#C069EHJBV8W> — <https://x.slack.com/p1|view the escalation>." }];
  assert.deepEqual(await findEscalation({ ticket: T, threadMessages: msgs }), { source: "da-escalate", where: "<#C069EHJBV8W>", link: "https://x.slack.com/p1" });
});

test("the dev-team HubSpot stage counts as escalated", async () => {
  const r = await findEscalation({ ticket: { ...T, stageName: "Waiting on Development Team Action" } });
  assert.equal(r.source, "stage");
});

test("Slack search: a hit outside the DA channel counts, the DA channel doesn't", async () => {
  const hits = [
    { channelId: "C0BER0XHD2S", permalink: "p-own", text: `ticket ${T.id}` },
    { channelId: "C069EHJBV8W", permalink: "p-eng", text: `see ${T.url}` },
  ];
  const r = await findEscalation({ ticket: T, searchSlack: async () => hits, ownChannel: "C0BER0XHD2S" });
  assert.deepEqual(r, { source: "slack", where: "<#C069EHJBV8W>", link: "p-eng" });
  assert.equal(await findEscalation({ ticket: T, searchSlack: async () => [hits[0]], ownChannel: "C0BER0XHD2S" }), null);
});

test("nothing found → null (and no search when none is given)", async () => {
  assert.equal(await findEscalation({ ticket: T }), null);
});

test("Slack search: only the Escalate button's channels count (bot feeds like #mio-hubspot-assist don't)", async () => {
  const hits = [
    { channelId: "C0BE9TWUAFK", permalink: "p-bot-feed", text: `ticket ${T.id}` },   // #mio-hubspot-assist (auto-posted by a bot)
    { channelId: "C069EHJBV8W", permalink: "p-eng", text: `escalating ${T.id}` },    // #8-mio-engineer-support
  ];
  const channels = new Set(["C069EHJBV8W", "C01HZ86F0D6"]);
  assert.deepEqual(await findEscalation({ ticket: T, searchSlack: async () => hits, channels }), { source: "slack", where: "<#C069EHJBV8W>", link: "p-eng" });
  assert.equal(await findEscalation({ ticket: T, searchSlack: async () => [hits[0]], channels }), null);
});

const { createSlackSearch } = require("./escalation");

test("customer search: their email or full name in an escalation channel, inside the episode", async () => {
  const since = Date.parse("2026-10-20T00:00:00Z");
  const queries = [];
  const hits = {
    '"matt@client.com"': [{ channelId: "C069EHJBV8W", permalink: "p-old", text: "matt@client.com again", ts: String(Date.parse("2026-09-01T00:00:00Z") / 1000) }],
    '"Matthias Barker"': [
      { channelId: "C0BE9TWUAFK", permalink: "p-feed", text: "Matthias Barker ticket", ts: String(since / 1000 + 60) },
      { channelId: "C069EHJBV8W", permalink: "p-eng", text: "Escalating for *Matthias  Barker*: videos", ts: String(since / 1000 + 3600) },
    ],
  };
  const searchSlack = async (q, o) => { queries.push([q, o.since]); return hits[q] || []; };
  const r = await findEscalation({ customer: { emails: ["Matt@Client.com"], names: ["Matthias Barker", "Matt"] }, searchSlack, channels: new Set(["C069EHJBV8W"]), since });
  assert.deepEqual(r, { source: "slack", where: "<#C069EHJBV8W>", link: "p-eng", via: "Matthias Barker" });
  assert.deepEqual(queries.map((q) => q[0]), ['"matt@client.com"', '"Matthias Barker"'], "single-word names aren't searched");
  assert.equal(queries[0][1], since);
});

test("a linked escalation wins; the DA's Escalate line from before the episode doesn't count; no ticket → no stage or id search", async () => {
  assert.deepEqual(await findEscalation({ linked: { where: "<#C01HZ86F0D6>", link: "p-linked" } }), { source: "linked", where: "<#C01HZ86F0D6>", link: "p-linked" });
  const old = { ts: "1700000000.000100", text: "🚨 Escalated to <#C069EHJBV8W> — <https://x/p1|view the escalation>." };
  assert.equal(await findEscalation({ threadMessages: [old], since: Date.parse("2026-10-01T00:00:00Z") }), null);
  assert.equal((await findEscalation({ threadMessages: [old] })).source, "da-escalate");
  let searched = 0;
  assert.equal(await findEscalation({ ticket: null, searchSlack: async () => { searched++; return []; }, customer: { emails: [], names: [] } }), null);
  assert.equal(searched, 0);
});

test("before: an escalation after the moment being replayed doesn't count", async () => {
  const hit = { channelId: "C069EHJBV8W", permalink: "p", text: "matt@client.com", ts: "1762300000.000000" };
  const search = async () => [hit];
  assert.equal(await findEscalation({ customer: { emails: ["matt@client.com"] }, searchSlack: search, before: 1762300000000 - 1 }), null);
  assert.equal((await findEscalation({ customer: { emails: ["matt@client.com"] }, searchSlack: search, before: 1762300000000 })).link, "p");
});

test("createSlackSearch: newest first, from the day before the episode; null without a user token", async () => {
  let args;
  class FakeWeb { constructor() { this.search = { messages: async (a) => { args = a; return { messages: { matches: [{ channel: { id: "C1" }, permalink: "p", text: "t", ts: "1.2" }] } }; } }; } }
  const s = createSlackSearch({ userToken: "user-token", WebClient: FakeWeb });
  const r = await s('"a@b.com"', { since: Date.parse("2026-10-20T12:00:00Z") });
  assert.equal(args.query, '"a@b.com" after:2026-10-19');
  assert.deepEqual([args.sort, args.sort_dir], ["timestamp", "desc"]);
  assert.deepEqual(r, [{ channelId: "C1", permalink: "p", text: "t", ts: "1.2" }]);
  assert.equal(createSlackSearch({ userToken: "" }), null);
});
