const test = require("node:test");
const assert = require("node:assert");
const { pingDone } = require("./donePing");

test("pings the person who started the run, in its thread, once it finished", async () => {
  const sent = [];
  const post = async (m) => { sent.push(m); };
  assert.equal(await pingDone({ userId: "U252RG108", channel: "C0BER0XHD2S", thread_ts: "1.2", code: 0 }, { post }), true);
  assert.deepStrictEqual(sent, [{ channel: "C0BER0XHD2S", thread_ts: "1.2", text: "✅ <@U252RG108> Mio DA finished: findings above." }]);
});

test("no ping for automatic runs, private answers, DMs, failed or cancelled runs, or without a thread", async () => {
  let n = 0;
  const post = async () => { n++; };
  const base = { userId: "U252RG108", channel: "C0BER0XHD2S", thread_ts: "1.2", code: 0 };
  for (const over of [{ userId: null }, { userId: "brandon.b" }, { ephemeral: true }, { channel: "D0123" }, { code: 1 }, { cancelled: "brandon" }, { thread_ts: "" }]) {
    assert.equal(await pingDone({ ...base, ...over }, { post }), false, JSON.stringify(over));
  }
  assert.equal(n, 0);
});

test("a Slack error is logged, never thrown", async () => {
  const logs = [];
  const ok = await pingDone({ userId: "U1", channel: "C1", thread_ts: "1.2", code: 0 }, { post: async () => { throw new Error("not_in_channel"); }, log: (m) => logs.push(m) });
  assert.equal(ok, false);
  assert.match(logs[0], /not_in_channel/);
});
