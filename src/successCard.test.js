const test = require("node:test");
const assert = require("node:assert");
const { buildCard } = require("./successCard");

test("card has a Generate Response button carrying the source ts", () => {
  const c = buildCard("1788358934.001");
  const btn = c.blocks.flatMap(b => b.elements || []).find(e => e.action_id === "gen_success_response");
  assert.ok(btn, "button present");
  assert.equal(btn.value, "1788358934.001");
  assert.match(c.text, /Generate a response/i);
});

test("card text stays in sync with the matcher's self-reject", () => {
  // successMatch.isDfyInquiry rejects our own card via /Generate a response\?/i
  const { isDfyInquiry } = require("./successMatch");
  const c = buildCard("1.1");
  assert.equal(isDfyInquiry({ text: c.text }), false);
});
