// src/v3Mention.test.js
const test = require("node:test");
const assert = require("node:assert");
const m = require("./v3Mention");

test("parseMention: strips mentions, roots on the thread, ignores bots and edits", () => {
  const r = m.parseMention({ text: "<@U0V3> where is Zoom?", channel: "C1", ts: "2.0", thread_ts: "1.0", user: "U9" });
  assert.deepStrictEqual(r, { ask: "where is Zoom?", channel: "C1", rootTs: "1.0", user: "U9", inThread: true });
  assert.equal(m.parseMention({ text: "x", bot_id: "B1", channel: "C1", ts: "1" }), null);
  assert.equal(m.parseMention({ text: "x", subtype: "message_changed", channel: "C1", ts: "1" }), null);
  assert.equal(m.parseMention({ text: "<@U0V3> hi", channel: "C1", ts: "5.0" }).rootTs, "5.0");
});

test("parseMention: a bare forwarded message becomes the ask", () => {
  const r = m.parseMention({ text: "<@U0V3>", channel: "C1", ts: "1", attachments: [{ author_name: "Ann", text: "My Zoom import is stuck" }] });
  assert.equal(r.ask, "Ann — My Zoom import is stuck");
});

test("threadText: who: text lines, skips our status + the mention, caps length", () => {
  const msgs = [
    { ts: "1", user: "U1", text: "Customer: <@U0V3> can't find Domain settings" },
    { ts: "2", user: "U0V3BOT", text: "⏳ Checking V3…" },
    { ts: "3", user: "U2", text: "the mention itself" },
  ];
  assert.equal(m.threadText(msgs, { skipTs: ["2", "3"] }), "<@U1>: Customer: can't find Domain settings");
  assert.equal(m.threadText([{ ts: "1", user: "U1", text: "x".repeat(9000) }]).length, 6000);
});

test("sessionKey is V3's own — never the DA's chatsession:", () => {
  assert.equal(m.sessionKey("1.0"), "v3session:1.0");
});

test("correction box: modal shape, text read back, alert escapes the text", () => {
  const v = m.correctionModal({ channel: "C1", answerTs: "9.0", threadTs: "1.0" });
  assert.equal(v.callback_id, "v3_correction");
  assert.deepStrictEqual(JSON.parse(v.private_metadata), { channel: "C1", answerTs: "9.0", threadTs: "1.0" });
  const view = { state: { values: { fix: { fix_text: { value: "  It's under Account → Integrations  " } } } } };
  assert.equal(m.correctionText(view), "It's under Account → Integrations");
  const a = m.correctionAlert({ user: "U9", link: "https://x/p1", text: "a <b> & c" });
  assert.match(a, /^\[V3\] 👎 correction from <@U9> on <https:\/\/x\/p1\|this answer>: "a &lt;b&gt; &amp; c"$/);
});

test("parseMention: accepts file_share and thread_broadcast, still drops edits and deletions", () => {
  const f = m.parseMention({ text: "<@U0V3> see screenshot", subtype: "file_share", channel: "C1", ts: "3.0", user: "U9" });
  assert.equal(f.ask, "see screenshot");
  const b = m.parseMention({ text: "<@U0V3> any update?", subtype: "thread_broadcast", channel: "C1", ts: "4.0", thread_ts: "1.0", user: "U9" });
  assert.equal(b.rootTs, "1.0");
  assert.equal(m.parseMention({ text: "x", subtype: "message_changed", channel: "C1", ts: "1" }), null);
  assert.equal(m.parseMention({ text: "x", subtype: "message_deleted", channel: "C1", ts: "1" }), null);
});
