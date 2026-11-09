const test = require("node:test");
const assert = require("node:assert");
const { replayConversation, renderReport } = require("./escalationReplay");
const H = 3600e3;
const m = (i, side, text) => ({ id: `m${i}`, ts: (i + 1) * H, side, text });
const deps = (over = {}) => () => ({ valueOf: async () => ({ high: true, label: "Matthias Barker (VIP)", valueBit: "" }), read: async () => ({ label: "unresolved", why: "x" }), findEscalation: async () => null, ...over });

test("replays message by message: the warning lands on the turn-3 message, once; after a quiet turn 3, an unresolved turn 4 warns", async () => {
  const conv = [m(0, "client", "a"), m(1, "us", "b"), m(2, "client", "c"), m(3, "us", "d"), m(4, "client", "e"), m(5, "client", "e2"), m(6, "us", "f"), m(7, "client", "g")];
  const r = await replayConversation({ messages: conv, deps: deps() });
  assert.deepEqual(r.events.filter((e) => e.type === "warning").map((e) => e.at), [5 * H]);
  const q = await replayConversation({ messages: conv, deps: deps({ read: async () => ({ label: "will_try", why: "y" }) }) });
  assert.deepEqual(q.events.map((e) => [e.type, e.why]), [["quiet", "will_try"]], "one verdict per episode, the latest");
  let n = 0;
  const later = await replayConversation({ messages: conv, deps: deps({ read: async () => (++n <= 2 ? { label: "will_try" } : { label: "unresolved", why: "z" }) }) });
  assert.deepEqual(later.events.map((e) => [e.type, e.at]), [["warning", 8 * H]], "turn 4 warns; the episode's quiet turn 3 drops off the list");
});

test("closes only count once they happened; messages before the window are context only", async () => {
  const conv = [m(0, "client", "a"), m(1, "us", "b"), m(2, "client", "c"), m(3, "us", "d"), m(4, "client", "e")];
  const closed = await replayConversation({ messages: conv, resets: [4 * H + 1], deps: deps() });
  assert.equal(closed.events.length, 0);
  const windowed = await replayConversation({ messages: conv, from: 6 * H, deps: deps() });
  assert.equal(windowed.events.length, 0);
});

test("the report lists warnings first, then quiet turns and Enterprise posts; no em dashes", () => {
  const md = renderReport({ days: 60, from: Date.parse("2026-09-06T00:00:00Z"), to: Date.parse("2026-11-05T00:00:00Z"),
    warnings: [{ at: Date.parse("2026-10-14T14:42:00Z"), where: "HubSpot [Login loop](https://hs/1)", owner: "Erika", action: { kind: "suggest", who: { label: "Matthias Barker (VIP)", valueBit: "🔴 very high value" }, quote: "Still can't log in — please", read: { label: "unresolved", why: "still blocked" } } }],
    quiet: [{ at: Date.parse("2026-10-15T14:00:00Z"), where: "HubSpot [Upload](https://hs/2)", who: "Seth Perler", why: "will_try" }],
    cards: [{ at: Date.parse("2026-10-16T14:00:00Z"), client: "CG Pro", kind: "new", quote: "Buffering" }, { at: Date.parse("2026-10-17T14:00:00Z"), client: "CG Pro", kind: "followup", quote: "Still", note: true }],
    stats: { tickets: 900, aiReads: 12 } });
  assert.match(md, /^# Escalation watch: 60-day dry replay/);
  assert.ok(md.indexOf("Matthias Barker") < md.indexOf("Seth Perler"));
  assert.match(md, /Nothing was posted/);
  assert.match(md, /\*\*CG Pro\*\*: 1 card \(1 new conversation, 0 follow-ups\), 1 note in the card's thread/);
  assert.ok(!md.includes("—"));
});
