const test = require("node:test");
const assert = require("node:assert");
const { highValueOf, messageFor, mode } = require("./escalationWatch");

const assess = (self, links = []) => ({ email: "shana@beengaging.com", self, links, caution: true });

test("high value: very high / high / current Mastermind / works for a canvas client; DFY or medium alone isn't", () => {
  assert.equal(highValueOf(assess({ found: true, level: "very_high", name: "Seth Perler" })).high, true);
  assert.equal(highValueOf(assess({ found: true, level: "medium", mastermind: { state: "current" } })).high, true);
  assert.equal(highValueOf(assess({ found: true, level: "low", dfy: "DFY app" })).high, false);
  assert.equal(highValueOf(assess({ found: true, level: "medium" })).high, false);
  const shana = highValueOf(assess({ found: true, level: "medium", name: "Shana" }, [{ caution: true, kinds: ["works-for"], client: { name: "Matthias Barker", tier: "VIP" } }]));
  assert.deepEqual([shana.high, shana.label], [true, "Shana, for Matthias Barker (VIP)"]);
  assert.equal(highValueOf(assess({ found: true, level: "high", name: "x" }, [{ caution: true, kinds: ["account"], client: { name: "CG Pro", tier: "Enterprise" } }])).label, "CG Pro (Enterprise)");
  assert.equal(highValueOf(null), null);
});

test("suggestion: mention, value, quote ≤ 400, Escalate button and the Why not needed? dropdown", () => {
  const m = messageFor({ kind: "suggest", who: { label: "Matthias Barker (VIP)", valueBit: "🔴 very high value" }, quote: "still broken ".repeat(60), episodeId: "e1" }, { mention: "<@U1>", threadTs: "171.1", ref: "t:42" });
  assert.match(m.text, /^🚨 \*Escalation suggested\* <@U1>: \*Matthias Barker \(VIP\)\*, 🔴 very high value\. We've replied twice/);
  assert.ok(m.text.split("\n> ")[1].length <= 402);
  const [btn, sel] = m.blocks[1].elements;
  assert.deepEqual([btn.action_id, btn.value], ["escalate", "171.1"]);
  assert.equal(sel.action_id, "esc_why");
  assert.deepEqual(sel.options.map((o) => o.value.split("|")[0]), ["already", "satisfied", "new_topic", "auto_reply", "handled", "other"]);
  assert.equal(sel.options[0].value, "already|t:42|e1");
  assert.ok(sel.options.every((o) => o.value.length <= 150 && o.text.text.length <= 75));
});

test("unassigned: no mention; a failed search says so; the reminder names the place and asks to close", () => {
  const s = messageFor({ kind: "suggest", who: { label: "X", valueBit: "" }, quote: "q", episodeId: "e", unchecked: true }, { threadTs: "1", ref: "t:1" });
  assert.match(s.text, /^🚨 \*Escalation suggested\*: \*X\*\. /);
  assert.match(s.text, /couldn't check for an existing escalation/);
  const r = messageFor({ kind: "reminder", who: { label: "Matthias Barker (VIP)" }, escalation: { where: "<#C069EHJBV8W>", link: "https://p" } }, { mention: "<@U1>" });
  assert.equal(r.text, "📌 <@U1>: *Matthias Barker (VIP)* wrote a third time on a ticket that's already escalated in <#C069EHJBV8W> (<https://p|view>). Check that thread for updates, or close the ticket if it's resolved.");
  assert.match(messageFor({ kind: "reminder", who: { label: "CG Pro (Enterprise)" }, escalation: { where: "<#C1>" } }, { ticket: false }).text, /on a conversation that's already escalated in <#C1>\. Check that thread for updates\.$/);
});

test("ESCALATION_WATCH: off unless dry or on", () => {
  assert.equal(mode({}), "off");
  assert.equal(mode({ ESCALATION_WATCH: "DRY" }), "dry");
  assert.equal(mode({ ESCALATION_WATCH: "yes" }), "off");
});
