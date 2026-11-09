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

const { currentEpisode, atTurnThree } = require("./turns");
const D = 864e5, HR = 3600e3;
// "cuc" → client, us, client, one hour apart.
const seq = (sides) => toTurns(sides.split("").map((s, i) => ({ id: `m${i}`, side: s === "c" ? "client" : "us", ts: (i + 1) * HR, text: "" })));

test("trigger exactly on the client's 3rd turn after two of ours, never the 2nd or 4th, never after our reply", () => {
  assert.equal(atTurnThree(currentEpisode(seq("cuc"))), false);
  assert.equal(atTurnThree(currentEpisode(seq("cucuc"))), true);
  assert.equal(atTurnThree(currentEpisode(seq("cucucu"))), false);
  assert.equal(atTurnThree(currentEpisode(seq("cucucuc"))), false);
  assert.equal(atTurnThree(currentEpisode(seq("ucucuc"))), true, "an opening message from us doesn't count");
});

test("bursts count once: client x3, us, client, us x2, client = turn 3", () => {
  assert.equal(atTurnThree(currentEpisode(seq("cccucuuc"))), true);
});

test("episode resets: a close between turns, 14+ days of quiet, a new-topic mark", () => {
  const t = seq("cucuc");
  const closed = currentEpisode(t, { resets: [t[3].lastTs + 1] });
  assert.equal(closed.id, t[4].id, "closed after our 2nd reply: their next message is turn 1");
  assert.equal(atTurnThree(closed), false);
  const quiet = toTurns([...seq("cucu").flatMap((x) => x.msgs), { id: "late", side: "client", ts: 4 * HR + 15 * D }]);
  assert.equal(currentEpisode(quiet).id, "late");
  const marked = currentEpisode(t, { restartIds: [t[2].id] });
  assert.equal(marked.id, t[2].id);
  assert.equal(atTurnThree(marked), false);
});

test("a reset between the client's turn and our reply applies at their next turn", () => {
  const t = seq("cucuc");
  assert.equal(currentEpisode(t, { resets: [t[2].lastTs + 1] }).id, t[4].id);
});

test("no client turn → no episode", () => {
  assert.equal(currentEpisode(seq("uu")), null);
  assert.equal(atTurnThree(null), false);
});

const { fromTurnThree, ordinal } = require("./turns");
test("from turn 3 on: the client's latest turn is their 3rd or later, with nothing from us since", () => {
  assert.equal(fromTurnThree(currentEpisode(seq("cuc"))), false);
  assert.equal(fromTurnThree(currentEpisode(seq("cucuc"))), true);
  assert.equal(fromTurnThree(currentEpisode(seq("cucucuc"))), true);
  assert.equal(fromTurnThree(currentEpisode(seq("cucucu"))), false);
});

test("ordinal: third, fourth, 11th, 21st, 22nd", () => {
  assert.deepEqual([3, 4, 10, 11, 12, 21, 22, 23].map(ordinal), ["third", "fourth", "tenth", "11th", "12th", "21st", "22nd", "23rd"]);
});
