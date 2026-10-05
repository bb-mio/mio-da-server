const test = require("node:test");
const assert = require("node:assert");
const { renderBlocks, fitUrl, dueNote } = require("./weeklyDm");

const FORM = "1FAIpQLSdunTToE7DNvpZvOLVEr7WzUseR-RXeS5R_0QX9GTwnLYaAug";
const questions = [
  { entryId: "14735404", text: "😊 How are you feeling this week?", type: 2, choices: ["😄 Great", "🙂 Good", "😐 Okay", "🙁 A little challenging", "😞 Tough week"], required: true },
  { entryId: "1478101281", text: "🎉 What's one positive from your week?", type: 1, choices: null, required: false },
  { entryId: "54435907", text: "💻 What did you work on this week?", type: 1, choices: null, required: true },
  { entryId: "160992025", text: "💬 Is there anything else you'd like your lead to know?", type: 1, choices: null, required: false },
];
const record = (over = {}) => ({ weekId: "202641", monFri: ["2026-10-05", "", "", "", "2026-10-09"], formId: FORM, questions,
  answers: { 14735404: "🙂 Good", 1478101281: "Karen's placement quiz Zap worked end to end.", 54435907: "Shipped the deploy watch.", 160992025: "" }, ...over });

test("draft DM: each answer, the feeling picker preset, Approve opens the prefilled form", () => {
  const b = renderBlocks(record());
  const feeling = b.find((x) => x.block_id === "weekly_feeling_block");
  assert.equal(feeling.accessory.initial_option.value, "🙂 Good");
  assert.equal(feeling.accessory.options.length, 5);
  assert.ok(b.some((x) => x.text && /What did you work on this week\?\*\nShipped the deploy watch\./.test(x.text.text)));
  assert.ok(b.some((x) => x.text && /anything else.*_\(optional\)_\n_\(left blank\)_/.test(x.text.text)));
  const actions = b.find((x) => x.block_id === "weekly_controls").elements;
  assert.deepEqual(actions.map((e) => e.action_id), ["weekly_approve", "weekly_resuggest"]);
  const url = new URL(actions[0].url);
  assert.equal(url.searchParams.get("entry.14735404"), "🙂 Good");
  assert.equal(url.searchParams.get("entry.54435907"), "Shipped the deploy watch.");
  assert.ok(actions[0].url.length <= 3000);
});

test("draft DM: no feeling guess means no preset; approved swaps Approve for a reopen link", () => {
  const b = renderBlocks(record({ answers: { 54435907: "x" } }));
  assert.equal(b.find((x) => x.block_id === "weekly_feeling_block").accessory.initial_option, undefined);
  const done = renderBlocks(record({ approvedAt: "2026-10-09T17:05:00Z" }));
  const els = done.find((x) => x.block_id === "weekly_controls").elements;
  assert.deepEqual(els.map((e) => e.action_id), ["weekly_reopen"]);
  assert.ok(done.some((x) => x.type === "context" && /tap \*Submit\*/.test(x.elements[0].text)));
});

test("a link that would be too long loses whole sentences from the longest answer, and says so", () => {
  const long = Array.from({ length: 60 }, (_, i) => `Item ${i} went out to the customer today.`).join(" ");
  const fit = fitUrl(FORM, { 54435907: long, 1478101281: "Short one." }, 1200);
  assert.ok(fit.url.length <= 1200);
  assert.equal(fit.trimmed["54435907"], long);
  assert.match(fit.answers["54435907"], /^Item 0 went out to the customer today\..*today\.$/);
  assert.equal(fit.answers["1478101281"], "Short one.");
  const b = renderBlocks(record({ answers: { 54435907: long.repeat(2), 14735404: "🙂 Good" } }));
  assert.ok(b.some((x) => x.type === "context" && /paste it over the short one/.test(x.elements[0].text)));
  assert.ok(b.find((x) => x.block_id === "weekly_controls").elements[0].url.length <= 3000);
});

test("due note: today on the Friday, the date otherwise", () => {
  assert.equal(dueNote("2026-10-09", "2026-10-09"), "due today 3:00 PM");
  assert.equal(dueNote("2026-10-02", "2026-10-05"), "was due Fri, Oct 2, 3:00 PM");
  assert.equal(dueNote("2026-10-09", "2026-10-05"), "due Fri, Oct 9, 3:00 PM");
});
