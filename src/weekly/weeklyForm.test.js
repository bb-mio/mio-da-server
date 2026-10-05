const test = require("node:test");
const assert = require("node:assert");
const { findFormId, parseForm, prefillUrl, firstJsonObject, MAX_URL } = require("./weeklyForm");

const FORM = "1FAIpQLSdunTToE7DNvpZvOLVEr7WzUseR-RXeS5R_0QX9GTwnLYaAug";

test("form link: newest published link wins; editor links don't count", () => {
  const msgs = [ // newest first, as conversations.history returns them
    { ts: "3", text: "Hey <!channel> just a reminder of upcoming stat holidays" },
    { ts: "2", text: `Hey <!channel> time to complete your weekly update :nr-logo:\n:writing_hand: <https://docs.google.com/forms/d/e/${FORM}/viewform?pli=1&pli=1|Google form here (New)> :writing_hand:` },
    { ts: "1", text: "<https://docs.google.com/forms/d/e/1FAIpQLSdEBKG-1POtUUKOCJ64co1q95yo_ZKgzcvw524udF2xoQmNrw/viewform?pli=1|Google form here>" },
  ];
  assert.deepEqual(findFormId(msgs), { formId: FORM, ts: "2" });
  assert.equal(findFormId([{ ts: "1", text: "<https://docs.google.com/forms/d/1jY2u1PgDNH_qb68m7ITE62ukmaGHL-DZjPrj_qHAacE/edit|Google form here (New)>" }]), null);
  // Workflow posts can carry the link only in blocks.
  assert.equal(findFormId([{ ts: "9", text: "", blocks: [{ type: "rich_text", elements: [{ type: "link", url: `https://docs.google.com/forms/d/e/${FORM}/viewform?pli=1` }] }] }]).formId, FORM);
});

// Trimmed from the live form's FB_PUBLIC_LOAD_DATA_ (2026-10-05).
const LOAD = [null, ["Hi! Please take a couple of minutes to complete your weekly update.", [
  [484183680, "😊 How are you feeling this week?", null, 2, [[14735404, [["😄 Great"], ["🙂 Good"], ["😐 Okay"], ["🙁 A little challenging"], ["😞 Tough week"]], 1]]],
  [1042581268, "🎉 What's one positive from your week?", "This could be a work win, something you learned...", 1, [[1478101281, null, 0]]],
  [761727930, "💻 What did you work on this week?", "Share the projects, tasks, meetings, or accomplishments you worked on.", 1, [[54435907, null, 1]]],
  [999, "Section header", null, 8, null],
]]];
const HTML = `<html><script>var FB_PUBLIC_LOAD_DATA_ = ${JSON.stringify(LOAD)};</script></html>`;

test("form questions: entry ids, required, and the feeling question's choices", () => {
  const f = parseForm(HTML);
  assert.equal(f.questions.length, 3);
  assert.deepEqual(f.questions[0], { entryId: "14735404", text: "😊 How are you feeling this week?", help: "", type: 2, choices: ["😄 Great", "🙂 Good", "😐 Okay", "🙁 A little challenging", "😞 Tough week"], required: true });
  assert.deepEqual([f.questions[1].required, f.questions[1].choices, f.questions[2].required], [false, null, true]);
  assert.throws(() => parseForm("<html>Sign in</html>"), /require sign-in/);
});

test("prefill link: entry params, + for spaces, blanks left out", () => {
  const url = prefillUrl(FORM, { 14735404: "🙂 Good", 54435907: "Shipped the deploy watch, and fixed a filter.", 160992025: "  " });
  assert.ok(url.startsWith(`https://docs.google.com/forms/d/e/${FORM}/viewform?usp=pp_url&entry.14735404=`));
  assert.match(url, /entry\.54435907=Shipped\+the\+deploy\+watch%2C\+and/);
  assert.ok(!url.includes("160992025"));
  assert.equal(new URL(url).searchParams.get("entry.14735404"), "🙂 Good");
  assert.equal(MAX_URL, 3000);
});

test("model output: the first complete JSON object, even with text after it (Oct 2 failure)", () => {
  const oct2 = '{"q2":"The Team Johnson issue was a good one, it had a } in it."}\n{"happy":"placeholder"}\n\nApologies, here is the single JSON object:';
  assert.deepEqual(firstJsonObject(oct2), { q2: "The Team Johnson issue was a good one, it had a } in it." });
  assert.deepEqual(firstJsonObject('Sure! Here it is:\n```json\n{"a":{"b":1}}\n```'), { a: { b: 1 } });
  assert.throws(() => firstJsonObject("no json here"), /no JSON object/);
});
