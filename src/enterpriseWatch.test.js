const test = require("node:test");
const assert = require("node:assert");
const { guard, READS } = require("./enterpriseWatch");

const DA = "C0BER0XHD2S";
// The 11 Enterprise channels on the canvas (2026-11-05), plus a VIP one.
const CLIENT_CHANNELS = new Set(["C080TT2SHJ4", "C0CB90XSM39", "C0C7W25ACSG", "C0BU38PADDL", "C0ADLPJNGCC", "C08GH6ZNFR9", "C07L13V86PN", "C097C8X6B61", "C065LCTSV5X", "CMDJGUG6B", "C051WHA0QSG", "C0AAAAAAAAA"]);
const WRITES = ["chat.postMessage", "chat.update", "chat.postEphemeral", "chat.delete", "chat.scheduleMessage", "chat.meMessage", "reactions.add", "reactions.remove", "files.upload", "files.completeUploadExternal", "conversations.join", "conversations.invite", "conversations.mark", "pins.add", "bookmarks.add"];

test("no client channel id can reach a Slack write call, from either token", async () => {
  const calls = [];
  const call = guard(async (as, method, params) => { calls.push([as, method, params.channel || params.channel_id]); return { ok: true }; }, { daChannel: DA, clientChannels: CLIENT_CHANNELS });
  for (const ch of CLIENT_CHANNELS) {
    for (const method of WRITES) {
      for (const as of ["bot", "user"]) {
        await assert.rejects(call(as, method, { channel: ch }), /blocked/);
        await assert.rejects(call(as, method, { channel_id: ch }), /blocked/);
      }
    }
  }
  assert.equal(calls.length, 0, "nothing got through");
});

test("the user token never writes, even to the DA channel; the bot writes only there; reads pass", async () => {
  const calls = [];
  const call = guard(async (as, method, params) => { calls.push([as, method, params.channel]); return { ok: true }; }, { daChannel: DA, clientChannels: CLIENT_CHANNELS });
  await assert.rejects(call("user", "chat.postMessage", { channel: DA }), /blocked/);
  await assert.rejects(call("bot", "chat.postMessage", { channel: "C01HZ86F0D6" }), /blocked/, "not even an internal channel");
  await assert.rejects(call("bot", "chat.postMessage", {}), /blocked/, "no channel = blocked");
  await call("bot", "chat.postMessage", { channel: DA });
  await call("user", "conversations.history", { channel: "C080TT2SHJ4" });
  await call("user", "conversations.replies", { channel: "C080TT2SHJ4", ts: "1.1" });
  assert.deepEqual(calls.map((c) => c[1]), ["chat.postMessage", "conversations.history", "conversations.replies"]);
  assert.ok(!READS.has("chat.postMessage"));
});

test("the DA channel can never be a client channel", () => {
  assert.throws(() => guard(async () => {}, { daChannel: "C080TT2SHJ4", clientChannels: CLIENT_CHANNELS }), /can't be a client channel/);
  assert.throws(() => guard(async () => {}, { daChannel: "", clientChannels: CLIENT_CHANNELS }), /can't be a client channel/);
});
