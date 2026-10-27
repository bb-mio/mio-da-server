const test = require("node:test");
const assert = require("node:assert");
const { kindOf } = require("./requestKind");

test("feasibility and implementation questions are recognised, in the customers' own words", () => {
  for (const q of [
    "Is there a way to add existing content to another playlist?",            // Amy
    "Can I hide specific pages from search while keeping them in playlists?", // Amy
    "How do I set up a free trial for my hub?",
    "Is it possible to drip content by completion?",
    "What's the best way to restrict a course to one tier?",
    "We want to build a members-only directory, does the platform support that?",
  ]) assert.strictEqual(kindOf(q).feasibility, true, q);
});

test("bug reports and plain support asks are not feasibility; building words in a bug report don't count", () => {
  for (const q of [
    "I set up my playlist and the video is broken, it won't load",
    "Members get an error when they log in",
    "Check Loki for activity on Diana's tests",
    "Read the latest email",
  ]) assert.strictEqual(kindOf(q).feasibility, false, q);
  assert.strictEqual(kindOf("Members get an error. Is there a way to stop it?").feasibility, true, "asked outright counts even beside a bug");
});

test("a ticket Jev typed as feasibility or feature counts whatever the wording", () => {
  assert.strictEqual(kindOf("Hi Erika, menu items question", { ticketType: "feasibility" }).feasibility, true);
  assert.strictEqual(kindOf("Hi Erika", { ticketType: "feature" }).feasibility, true);
  assert.strictEqual(kindOf("Hi Erika", { ticketType: "bug" }).feasibility, false);
});

test("customer success work wins over feasibility, with the topics to look up", () => {
  const k = kindOf("Can I downgrade to the Start plan? Also how much would a mobile app cost to build?");
  assert.deepStrictEqual([k.success, k.feasibility], [true, false]);
  assert.deepStrictEqual(k.topics.map((t) => t.query), ["downgrade", "\"mobile app\""]);
  assert.deepStrictEqual(kindOf("She wants to cancel her subscription").topics.map((t) => t.topic), ["cancelling"]);
  assert.deepStrictEqual(kindOf("They're thinking about moving to Kajabi").topics.map((t) => t.query), ["kajabi"]);
  assert.strictEqual(kindOf("I cancelled the upload by mistake").success, false, "cancelling an upload isn't customer success");
  assert.strictEqual(kindOf("The mobile app crashes on login").success, false, "app support isn't a sale");
});
