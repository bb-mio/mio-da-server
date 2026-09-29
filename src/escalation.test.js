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
