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

const { tick } = require("./enterpriseWatch");
const OUR = "T0J5WJFQT";
const memStore = () => { const m = new Map(); return { getMeta: (k) => m.get(k), setMeta: (k, v) => m.set(k, v), m }; };
const REG = { clients: [
  { name: "CG Pro", tier: "Enterprise", slackChannel: "C080TT2SHJ4", emails: [{ email: "a@becomecgpro.com" }], aliases: ["CG Pro"] },
  { name: "Jenn Pike", tier: "Enterprise", slackChannel: "C0CB90XSM39", emails: [{ email: "jenn@jennpike.com" }], aliases: ["Jenn Pike"] },
] };
const USERS = { U_BRANDON: { team_id: OUR, real_name: "Brandon" }, U_JENN: { team_id: OUR, is_restricted: true, real_name: "Jenn" }, U_CG: { team_id: "T02R8087QAZ", real_name: "Jordan" } };

function fakeSlack() {
  const threads = { C080TT2SHJ4: {}, C0CB90XSM39: {} }; // channel → rootTs → [messages]
  const calls = []; let n = 0;
  const say = (ch, root, ts, user, text, extra = {}) => {
    const m = { ts, user, text, ...(user === "U_CG" ? { user_team: "T02R8087QAZ" } : {}), ...extra };
    if (root && root !== ts) m.thread_ts = root;
    (threads[ch][root || ts] = threads[ch][root || ts] || []).push(m);
    return m;
  };
  const call = async (as, method, p) => {
    calls.push({ as, method, channel: p.channel || p.channel_id, p });
    if (method === "users.info") return { ok: true, user: USERS[p.user] || {} };
    if (method === "conversations.history") {
      const roots = Object.values(threads[p.channel] || {}).map((ms) => ({ ...ms[0], reply_count: ms.length - 1, latest_reply: ms.length > 1 ? ms[ms.length - 1].ts : undefined }));
      return { ok: true, messages: roots.filter((m) => Number(m.ts) >= Number(p.oldest)).reverse() };
    }
    if (method === "conversations.replies") return { ok: true, messages: p.channel === DA ? [] : threads[p.channel][p.ts] || [] };
    if (method === "chat.postMessage") return { ok: true, ts: `9${String(++n).padStart(3, "0")}.000000`, channel: p.channel };
    throw new Error(`unexpected ${method}`);
  };
  return { say, call, calls, threads };
}
const base = (slack, store, nowSec, over = {}) => ({
  call: slack.call, store, reg: REG, daChannel: DA, now: new Date(nowSec * 1000), env: { ESCALATION_WATCH: "on" }, log: () => {},
  read: async () => ({ label: "unresolved", why: "x" }), findEscalation: async () => null, valueLine: async () => "", ...over,
});
const writes = (calls) => calls.filter((c) => !READS.has(c.method));

test("new conversations and follow-ups become cards in the DA channel; the client's turn 3 gets the warning in the card's thread", async () => {
  const s = fakeSlack(), store = memStore();
  s.say("C0CB90XSM39", null, "1000.000001", "U_JENN", "Old question");
  s.say("C0CB90XSM39", "1000.000001", "1000.000002", "U_BRANDON", "Old answer");
  await tick(base(s, store, 2000)); // first pass: init only
  assert.equal(writes(s.calls).length, 0);

  s.say("C080TT2SHJ4", null, "2100.000001", "U_CG", "Our hub videos are buffering for every member");
  s.say("C0CB90XSM39", "1000.000001", "2100.000002", "U_JENN", "That fix didn't hold, it's back");
  await tick(base(s, store, 2200));
  let w = writes(s.calls);
  assert.equal(w.length, 2);
  assert.ok(w.every((c) => c.as === "bot" && c.channel === DA && !c.p.thread_ts), "two cards, roots in the DA channel");
  assert.match(w[0].p.text, /^🏢 \*CG Pro\* \(Enterprise\) in <#C080TT2SHJ4>: new conversation/);
  assert.match(w[1].p.text, /^🏢 \*Jenn Pike\* \(Enterprise\) in <#C0CB90XSM39>: follow-up after Brandon replied/);
  assert.equal(w[0].p.blocks[1].elements[0].action_id, "ent_run_da");
  assert.match(w[0].p.blocks[1].elements[0].value, /^https:\/\/northresults\.slack\.com\/archives\/C080TT2SHJ4\/p2100000001$/);
  const cardTs = JSON.parse(store.getMeta("ent:C080TT2SHJ4:2100.000001")).card;

  s.say("C080TT2SHJ4", "2100.000001", "2200.000001", "U_BRANDON", "Looking into it");
  s.say("C080TT2SHJ4", "2100.000001", "2300.000001", "U_CG", "Still buffering today");
  s.say("C080TT2SHJ4", "2100.000001", "2400.000001", "U_BRANDON", "Can you send a member email?");
  s.say("C080TT2SHJ4", "2100.000001", "2500.000001", "U_CG", "Sent. Third time asking, members are cancelling.");
  s.calls.length = 0;
  await tick(base(s, store, 2600));
  w = writes(s.calls);
  assert.ok(w.every((c) => c.p.thread_ts === cardTs && c.channel === DA), "later turns and the warning go in the card's thread");
  assert.equal(w.length, 3, "turn 2 note, turn 3 note, the warning");
  assert.match(w[2].p.text, /^🚨 \*Escalation suggested\*: \*CG Pro \(Enterprise\)\*\. /);
  assert.equal(w[2].p.blocks[1].elements[1].options[0].value, "already|s:C080TT2SHJ4:2100.000001|2100.000001");

  s.calls.length = 0;
  await tick(base(s, store, 2700));
  assert.equal(writes(s.calls).length, 0, "nothing new, nothing posted");
});

test("a ✅ from us resets the count; dry mode posts nothing; every write in every scenario went to the DA channel", async () => {
  const s = fakeSlack(), store = memStore();
  await tick(base(s, store, 2000));
  s.say("C080TT2SHJ4", null, "2100.000001", "U_CG", "Q1");
  s.say("C080TT2SHJ4", "2100.000001", "2200.000001", "U_BRANDON", "A1");
  s.say("C080TT2SHJ4", "2100.000001", "2300.000001", "U_CG", "Q2", { reactions: [{ name: "white_check_mark", users: ["U_BRANDON"] }] });
  s.say("C080TT2SHJ4", "2100.000001", "2400.000001", "U_BRANDON", "A2");
  s.say("C080TT2SHJ4", "2100.000001", "2500.000001", "U_CG", "Q3, a new thing");
  await tick(base(s, store, 2600));
  assert.ok(!writes(s.calls).some((c) => /Escalation suggested/.test(c.p.text)), "resolved after Q2: Q3 is turn 1");

  const d = fakeSlack(), dstore = memStore(), logs = [];
  await tick(base(d, dstore, 2000, { env: { ESCALATION_WATCH: "dry" } }));
  d.say("C080TT2SHJ4", null, "2100.000001", "U_CG", "Q1");
  await tick(base(d, dstore, 2200, { env: { ESCALATION_WATCH: "dry" }, log: (x) => logs.push(x) }));
  assert.equal(writes(d.calls).length, 0);
  assert.ok(logs.some((l) => /^\[dry\] enterprise card: 🏢 \*CG Pro\*/.test(l)), logs.join("\n"));

  for (const c of [...s.calls, ...d.calls]) {
    if (READS.has(c.method)) continue;
    assert.equal(c.channel, DA);
    assert.ok(!REG.clients.some((x) => x.slackChannel === c.channel));
  }
});

test("off: no Slack calls at all; a channel we can't read is noted once", async () => {
  const s = fakeSlack();
  await tick(base(s, memStore(), 2000, { env: {} }));
  assert.equal(s.calls.length, 0);
  const store = memStore(); const posts = [];
  const call = async (as, method, p) => {
    if (method === "conversations.history") { const e = new Error("Slack conversations.history: channel_not_found"); e.slackError = "channel_not_found"; throw e; }
    if (method === "chat.postMessage") { posts.push(p); return { ok: true, ts: "1.1" }; }
    return { ok: true, messages: [] };
  };
  store.setMeta("ent:init:C080TT2SHJ4", "1"); store.setMeta("ent:init:C0CB90XSM39", "1");
  await tick(base({ call }, store, 2000));
  await tick(base({ call }, store, 2300));
  assert.equal(posts.length, 2, "one note per unreadable channel, not one per pass");
  assert.match(posts[0].text, /can't read <#C080TT2SHJ4>/);
});

test("thank-yous with nothing to answer get no card or note; a thank-you with a question gets a note; the AI read knows it's Slack", async () => {
  const s = fakeSlack(), store = memStore(), reads = [];
  const opts = { read: async (input) => { reads.push(input); return { label: "will_try", why: "x" }; } };
  await tick(base(s, store, 2000, opts));
  s.say("C080TT2SHJ4", null, "2100.000001", "U_CG", "Thank you <@U252RG108123> Hello to you all!");
  await tick(base(s, store, 2200, opts));
  assert.equal(writes(s.calls).length, 0, "a thank-you top-level post isn't a new conversation");
  s.say("C080TT2SHJ4", null, "2300.000001", "U_CG", "Videos won't load for members");
  s.say("C080TT2SHJ4", "2300.000001", "2400.000001", "U_BRANDON", "Fixed, try now");
  s.say("C080TT2SHJ4", "2300.000001", "2500.000001", "U_CG", "<@U_BRANDON> thank you!");
  s.say("C080TT2SHJ4", "2300.000001", "2600.000001", "U_BRANDON", "Anytime");
  s.say("C080TT2SHJ4", "2300.000001", "2700.000001", "U_CG", "Thanks! Will that also fix the mobile app?");
  s.calls.length = 0;
  await tick(base(s, store, 2800, opts));
  const w = writes(s.calls);
  assert.deepEqual(w.map((c) => (c.p.thread_ts ? "note" : "card")), ["card", "note"]);
  assert.match(w[1].p.text, /mobile app/);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].slack, true);
});

test("test mode: cards and warnings go to the DM (own state, a test line, no Escalate button); quotes never @-mention anyone", async () => {
  const DM = "D0TESTDM01";
  const s = fakeSlack(), store = memStore();
  const t = (now) => base(s, store, now, { env: { ESCALATION_WATCH: "test" }, daChannel: DM });
  await tick(t(2000));
  assert.ok(store.getMeta("enttest:init:C080TT2SHJ4") && !store.getMeta("ent:init:C080TT2SHJ4"));
  s.say("C080TT2SHJ4", null, "2100.000001", "U_CG", "<@U_BRANDON> our videos are buffering");
  s.say("C080TT2SHJ4", "2100.000001", "2200.000001", "U_BRANDON", "Looking");
  s.say("C080TT2SHJ4", "2100.000001", "2300.000001", "U_CG", "Still buffering");
  s.say("C080TT2SHJ4", "2100.000001", "2400.000001", "U_BRANDON", "Try now");
  s.say("C080TT2SHJ4", "2100.000001", "2500.000001", "U_CG", "<@U_BRANDON> still broken, third time");
  await tick(t(2600));
  const w = writes(s.calls);
  assert.ok(w.length >= 2 && w.every((c) => c.channel === DM));
  assert.match(w[0].p.text, /^🧪 _Test: would post in the DA channel_\n🏢 \*CG Pro\*/);
  assert.ok(w.every((c) => !/<@/.test(c.p.text)), "mentions shown as plain names");
  assert.match(w[0].p.text, /@Brandon our videos are buffering/);
  const warn = w.find((c) => /Escalation suggested/.test(c.p.text));
  assert.deepEqual(warn.p.blocks.find((b) => b.type === "actions").elements.map((e) => e.action_id), ["esc_why"]);
  assert.match(JSON.stringify(warn.p.blocks), /already\|st:C080TT2SHJ4:2100\.000001/);
  assert.ok(store.getMeta("enttest:C080TT2SHJ4:2100.000001") && !store.getMeta("ent:C080TT2SHJ4:2100.000001"));
});
