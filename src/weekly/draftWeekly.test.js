const test = require("node:test");
const assert = require("node:assert");
const { buildPrompt, toAnswers } = require("./draftWeekly");

const questions = [
  { entryId: "14735404", text: "😊 How are you feeling this week?", help: "", type: 2, choices: ["😄 Great", "🙂 Good", "😐 Okay", "🙁 A little challenging", "😞 Tough week"], required: true },
  { entryId: "54435907", text: "💻 What did you work on this week?", help: "Share the projects, tasks, meetings, or accomplishments you worked on.", type: 1, choices: null, required: true },
  { entryId: "160992025", text: "💬 Is there anything else you'd like your lead to know?", help: "", type: 1, choices: null, required: false },
];

test("answers: keyed by entry id; feeling snapped to an exact option or dropped; dashes and curly quotes fixed", () => {
  assert.deepEqual(toAnswers({ q1: "🙂 Good", q2: "Shipped the deploy watch — it’s live.", q3: "" }, questions),
    { 14735404: "🙂 Good", 54435907: "Shipped the deploy watch , it's live.", 160992025: "" });
  assert.equal(toAnswers({ q1: "Good", q2: "x" }, questions)["14735404"], "🙂 Good");
  assert.equal(toAnswers({ q1: "a little challenging", q2: "x" }, questions)["14735404"], "🙁 A little challenging");
  assert.equal(toAnswers({ q1: "Exhausted", q2: "x" }, questions)["14735404"], "");
});

test("prompt: every question with its key, the feeling options verbatim, the length budget, feedback on a redraft", () => {
  const p = buildPrompt({ monFri: ["2026-10-05", "", "", "", "2026-10-09"], questions, context: "CTX", feedback: "lead with the deploy watch", previous: { 54435907: "old" } });
  assert.match(p, /q1: 😊 How are you feeling this week\? \[required; ONE of exactly these options, copied character for character: "😄 Great", "🙂 Good"/);
  assert.match(p, /q3: 💬 Is there anything else .* \[optional, may be an empty string; free text\]/);
  assert.match(p, /all answers together under 1800 characters/);
  assert.match(p, /BRANDON'S FEEDBACK ON THAT DRAFT \(apply it\):\nlead with the deploy watch/);
  assert.match(p, /\{"q1":"\.\.\.","q2":"\.\.\.","q3":"\.\.\."\}$/);
});
