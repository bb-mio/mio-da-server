const test = require("node:test");
const assert = require("node:assert");
const { buildTicketBlocks } = require("./ticket");
const { caseFor } = require("./commonCases");

const texts = (blocks) => blocks.filter((b) => b.type === "context").flatMap((b) => b.elements.map((e) => e.text));
const ticket = { id: "1", subject: "Please cancel", body: "I'd like to cancel my plan.", _case: caseFor({ caseId: "cancel", caseConfidence: 0.92 }) };

test("card: a common case Jev matched shows what to check first; not on a spam card or without a case", () => {
  const note = texts(buildTicketBlocks(ticket, { spam: { spam: false, reasons: [] } })).find((t) => t.startsWith("📋"));
  assert.match(note, /Common case:\* Cancel subscription or trial \(Jev 92%\)\. Check first: Chargebee/);
  assert.ok(!texts(buildTicketBlocks(ticket, { spam: { spam: true, reasons: ["x"] } })).some((t) => t.startsWith("📋")));
  assert.ok(!texts(buildTicketBlocks({ ...ticket, _case: null }, { spam: { spam: false, reasons: [] } })).some((t) => t.startsWith("📋")));
});
