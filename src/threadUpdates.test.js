const test = require("node:test");
const assert = require("node:assert");
const tu = require("./threadUpdates");

// Melissa Fairhurst's thread (HS 51918636155), trimmed: the DA's 12:21 draft, a done ping,
// then an escalation status and her refund plea, then Brandon's "Reply with that…".
const ROOT = "1795799622.573299";
const thread = [
  { ts: ROOT, bot_id: "B1", text: "", attachments: [{ title: "Support Form - Ticket from Melissa Fairhurst" }] },
  { ts: "1796059040.172759", user: "U07EHN238HZ", text: "<@U0AV0N4KMJR> Check if the customer initiated the cancellation." },
  { ts: "1796059040.722809", bot_id: "B1", text: ":white_check_mark: *Mio DA finished* — 201s" },
  { ts: "1796059267.960839", bot_id: "B1", text: ":writing_hand: *Draft customer reply* — Hi Melissa, …" },
  { ts: "1796059268.152089", bot_id: "B1", text: ":white_check_mark: <@U07EHN238HZ> Mio DA finished" },
  { ts: "1796066760.375979", bot_id: "B1", text: ":rotating_light: Success escalation ESC-MX3NTOYN68CA: :large_yellow_circle: *Pending review*" },
  { ts: "1796066894.681699", bot_id: "B1", text: ":speech_balloon: *Customer replied* <@U07EHN238HZ>\n*Mon, Nov 30, 2:25 PM ET*\n> is there any remote chance I could get a refund for the renewal payment" },
  { ts: "1796068859.146949", user: "U07EHN238HZ", text: "<@U0AV0N4KMJR> Reply with that we are reviewing the request." },
  { ts: "1796068859.672929", bot_id: "B1", text: "🔎 Mio DA is working on this…" },
];

test("legacy session (no stamp): everything after the last done ping, minus status lines and the ask", () => {
  const got = tu.newMessages(thread, { rootTs: ROOT, skipTs: ["1796068859.146949", "1796068859.672929"] });
  assert.deepStrictEqual(got.map((m) => m.ts), ["1796066760.375979", "1796066894.681699"]);
  assert.ok(tu.hasCustomerReply(got));
});

test("a stamp wins over the done ping", () => {
  const got = tu.newMessages(thread, { rootTs: ROOT, sinceTs: "1796066800.000000", skipTs: ["1796068859.146949"] });
  assert.deepStrictEqual(got.map((m) => m.ts), ["1796066894.681699"]);
});

test("nothing new after the stamp → empty, and the prompt is just the ask", () => {
  const got = tu.newMessages(thread, { rootTs: ROOT, sinceTs: "1796069000.000000" });
  assert.deepStrictEqual(got, []);
  assert.strictEqual(tu.resumePrompt({ ask: "shorter please", updates: tu.render(got) }), "shorter please");
});

test("no stamp and no done ping → nothing is treated as new", () => {
  assert.deepStrictEqual(tu.newMessages([{ ts: "2.0", user: "U1", text: "hi" }], { rootTs: "1.0" }), []);
});

test("status lines are never content", () => {
  for (const s of ["✅ *Mio DA finished* — 7s", ":white_check_mark: <@U1> Mio DA finished", "⏱️ *Mio DA timed out, partial findings below*", "⏳ Requesting Mio DA…", ":writing_hand: <@U1> — drafting the customer reply…"]) {
    assert.ok(tu.STATUS_RE.test(s), s);
  }
  assert.ok(!tu.STATUS_RE.test(":speech_balloon: *Customer replied* <@U1>"));
});

test("render labels who posted and keeps the customer's words", () => {
  const out = tu.render(tu.newMessages(thread, { rootTs: ROOT, skipTs: ["1796068859.146949"] }));
  assert.match(out, /Mio DA bot card: :speech_balloon: \*Customer replied\*/);
  assert.match(out, /refund for the renewal payment/);
  assert.match(out, /ET\]/);
});

test("resumePrompt puts the ask first, then the new messages and the re-read ticket", () => {
  const p = tu.resumePrompt({ ask: "Reply with that we are reviewing the request.", updates: "X", ticketWhole: "--- HUBSPOT TICKET 1 ---" });
  assert.ok(p.startsWith("Reply with that we are reviewing the request."));
  assert.ok(p.indexOf("NEW IN THIS THREAD") < p.indexOf("--- HUBSPOT TICKET 1 ---"));
});

test("seenKey never collides with the session key", () => {
  assert.strictEqual(tu.seenKey(ROOT), `chatseen:${ROOT}`);
  assert.match(tu.nowTs(1796069025897), /^1796069025\.897000$/);
});
