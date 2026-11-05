const test = require("node:test");
const assert = require("node:assert");
const { sideOfEmail, sideOfSlack, toTurns } = require("./turns");

test("email sides: outbound us, inbound client; our team on CC, auto-replies and forwards skipped", () => {
  assert.equal(sideOfEmail({ direction: "EMAIL", from: "brandon.b@membership.io" }), "us");
  assert.equal(sideOfEmail({ direction: "INCOMING_EMAIL", from: "matt@client.com", text: "Still broken" }), "client");
  assert.equal(sideOfEmail({ direction: "INCOMING_EMAIL", from: "erika@membership.io", text: "adding Erika" }), "skip");
  assert.equal(sideOfEmail({ direction: "INCOMING_EMAIL", from: "matt@client.com", subject: "Automatic reply: Your ticket", text: "x" }), "skip");
  assert.equal(sideOfEmail({ direction: "INCOMING_EMAIL", from: "matt@client.com", subject: "Re: help", text: "I'm currently out of the office until Monday." }), "skip");
  assert.equal(sideOfEmail({ direction: "INCOMING_EMAIL", from: "matt@client.com", subject: "Re: help", text: "Sorry, I was out of office last week. It still fails." }), "client");
  assert.equal(sideOfEmail({ direction: "FORWARDED_EMAIL", from: "x@y.com" }), "skip");
});

test("Slack sides: another workspace = client, our staff = us, our guests = client, bots and joins skipped", () => {
  const isStaff = (u) => u === "U_STAFF";
  assert.equal(sideOfSlack({ user: "U1", user_team: "T02R8087QAZ", text: "hi" }, { isStaff }), "client");
  assert.equal(sideOfSlack({ user: "U_STAFF", text: "on it" }, { isStaff }), "us");
  assert.equal(sideOfSlack({ user: "U_GUEST", text: "hi" }, { isStaff }), "client");
  assert.equal(sideOfSlack({ user: "U_STAFF", subtype: "thread_broadcast", text: "x" }, { isStaff }), "us");
  assert.equal(sideOfSlack({ bot_id: "B1", user: "U9", text: "radar" }, { isStaff }), "skip");
  assert.equal(sideOfSlack({ user: "U1", subtype: "channel_join" }, { isStaff }), "skip");
  assert.equal(sideOfSlack({ subtype: "tombstone" }, { isStaff }), "skip");
});

test("bursts collapse: three client emails before we answer are one turn; two replies from us are one turn; skips don't split a turn", () => {
  const m = (id, side, ts) => ({ id, side, ts, text: id });
  const turns = toTurns([m("a", "client", 1), m("b", "client", 2), m("ooo", "skip", 3), m("c", "client", 4), m("d", "us", 5), m("e", "us", 6), m("f", "client", 7)]);
  assert.deepEqual(turns.map((t) => [t.side, t.id, t.msgs.length]), [["client", "a", 3], ["us", "d", 2], ["client", "f", 1]]);
  assert.equal(turns[0].firstTs, 1);
  assert.equal(turns[0].lastTs, 4);
});
