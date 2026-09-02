const test = require("node:test");
const assert = require("node:assert");
const { isDfyInquiry, extractInquiryText } = require("./successMatch");

test("matches a Zapier DFY inquiry by text", () => {
  const ev = { text: "New DFY Inquiry\nName: Traci Penrod\nEmail: traci@artsyalbums.com", bot_id: "B123", subtype: "bot_message" };
  assert.equal(isDfyInquiry(ev), true);
});

test("ignores a human chat message", () => {
  assert.equal(isDfyInquiry({ text: "hey team what's up", user: "U1" }), false);
});

test("ignores our own button card", () => {
  assert.equal(isDfyInquiry({ text: "🎯 Generate a response?", bot_id: "B_SELF", subtype: "bot_message" }), false);
});

test("extractInquiryText returns the raw inquiry body", () => {
  const ev = { text: "New DFY Inquiry\nName: Traci" };
  assert.match(extractInquiryText(ev), /Name: Traci/);
});
