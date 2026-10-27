const test = require("node:test");
const assert = require("node:assert");
const { excerpt } = require("./format");
const { wellFormed } = require("./slackClient");

const lone = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

test("excerpt never cuts an emoji in half (Slack rejects the card with internal_error)", () => {
  const body = "x".repeat(9) + "🎧🎧 and more text";
  for (let max = 8; max <= 14; max++) assert.ok(!lone(excerpt(body, max)), `max ${max}: ${JSON.stringify(excerpt(body, max))}`);
  assert.equal(excerpt("x".repeat(9) + "🎧 tail", 10), "x".repeat(9) + "…");
});

test("everything sent to Slack loses half-emoji, keeps whole ones", () => {
  const msg = { attachments: [{ fallback: "ok 🎧", blocks: [{ type: "section", text: { type: "mrkdwn", text: "earbuds 🎧 \ud83d" } }] }], n: 3, flag: true, none: null };
  const out = wellFormed(msg);
  assert.equal(out.attachments[0].blocks[0].text.text, "earbuds 🎧 ");
  assert.equal(out.attachments[0].fallback, "ok 🎧");
  assert.equal(out.n, 3); assert.equal(out.flag, true); assert.equal(out.none, null);
  assert.equal(wellFormed("a\udc00b"), "ab");
});
