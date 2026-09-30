const test = require("node:test");
const assert = require("node:assert");
const { quoteSections } = require("./format");

const texts = (blocks) => blocks.map((b) => b.text.text);

test("a short reply is one quote section", () => {
  assert.deepEqual(quoteSections("Hi Mandy,\n\nAll fixed."), [{ type: "section", text: { type: "mrkdwn", text: "> Hi Mandy,\n> \n> All fixed." } }]);
});

test("a long reply is split at line breaks into sections under Slack's 3000-char cap, nothing lost", () => {
  const reply = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}: ${"words ".repeat(14).trim()}.`).join("\n\n");
  const blocks = quoteSections(reply);
  assert.ok(blocks.length > 1);
  for (const t of texts(blocks)) {
    assert.ok(t.length <= 2900, `section of ${t.length} chars`);
    for (const line of t.split("\n")) assert.match(line, /^> /);
  }
  assert.equal(texts(blocks).join("\n"), reply.split("\n").map((l) => "> " + l).join("\n")); // every character kept
  assert.match(texts(blocks).at(-1), /Paragraph 60: .*\.$/); // the ending survives
});

test("one line longer than a section is broken at a space, not mid-word", () => {
  const words = Array.from({ length: 700 }, (_, i) => `w${i}`);
  const blocks = quoteSections(words.join(" "));
  const lines = texts(blocks).join("\n").split("\n");
  for (const t of texts(blocks)) assert.ok(t.length <= 2900);
  for (const l of lines) assert.match(l, /^> /);
  assert.deepEqual(lines.map((l) => l.slice(2)).join(" ").split(" "), words);
});
