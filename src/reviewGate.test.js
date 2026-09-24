// The gate decides which first-invoke answers get a Codex second opinion. Fixtures
// are real DA answers that went wrong: the hub Terms of Service denial (Jess Weiss,
// 2026-09-07) and the upload guess that never looked at the account (Gail Williams,
// 2026-09-21). Both must be raised; a plain, evidenced how-to must not.
const test = require("node:test");
const assert = require("node:assert");
const { scoreForReview, countPointers } = require("./reviewGate");

const keys = (r) => r.signals.map((s) => s.key);

test("a confident 'that feature doesn't exist' answer is raised (the T&C miss)", () => {
  const r = scoreForReview({
    question: "Customer wants to add a terms and conditions contract that members need to sign during the sign-up process using the native Hub registration feature.",
    answer: "_Root cause:_ Not a bug, feature gap. The native Hub Registration page has no built-in \"require T&C acceptance\" checkbox; the capability doesn't exist.",
  }, { threshold: 40 });
  assert.ok(keys(r).includes("negative_capability"));
  assert.ok(keys(r).includes("high_stakes"));
  assert.strictEqual(r.shouldReview, true);
});

test("an unconfirmed root cause on a launch-deadline ticket is raised (the upload miss)", () => {
  const r = scoreForReview({
    question: "I am launching on Tuesday Sept 22. I cannot seem to upload the video from my downloads.",
    answer: "_Root cause:_ Not yet confirmed. Leading hypothesis: a browser or file-side problem on her computer.",
  }, { threshold: 40 });
  assert.ok(keys(r).includes("unconfirmed"));
  assert.ok(keys(r).includes("high_stakes"));
  assert.strictEqual(r.shouldReview, true);
});

test("a plain how-to with a help link is not raised", () => {
  const r = scoreForReview({
    question: "How do I add a new page to my hub?",
    answer: "Open your hub, click Customize, then Add Page and pick a template. Full steps: https://help.membership.io/add-pages",
  }, { threshold: 40 });
  assert.deepStrictEqual(r.signals, []);
  assert.strictEqual(r.shouldReview, false);
});

test("an evidenced, confident answer on a high-stakes topic is not raised on topic alone", () => {
  const r = scoreForReview({
    question: "Why was I charged twice? I want a refund.",
    answer: "Root cause: a SyncSubscription race created a second charge (SRCH-7575). Evidence: https://app.membership.io/nova/resources/teams/123 and https://app.chargebee.com/d/subscriptions/abc. Confidence: high.",
  }, { threshold: 40 });
  assert.deepStrictEqual(keys(r), ["high_stakes"]);
  assert.strictEqual(r.shouldReview, false);
});

test("an answer from the backup model is always raised", () => {
  const r = scoreForReview({ question: "Can members pause?", answer: "Yes, members can pause.", fallbackTier: "gemini" }, { threshold: 40 });
  assert.ok(keys(r).includes("backup_llm"));
  assert.strictEqual(r.shouldReview, true);
});

test("a root cause asserted without evidence pointers is flagged as thin", () => {
  const r = scoreForReview({ question: "Webhooks stopped", answer: "Root cause: the webhook secret was rotated. Confidence: high." });
  assert.ok(keys(r).includes("thin_evidence"));
});

test("an answer from very few tool calls is flagged as from memory", () => {
  const r = scoreForReview({ question: "Why is the video blank?", answer: "It is a caching issue.", toolCount: 1 });
  assert.ok(keys(r).includes("from_memory"));
});

test("score is capped at 100 and the threshold is configurable", () => {
  const r = scoreForReview({
    question: "urgent refund",
    answer: "Root cause: not possible. Not yet confirmed. Probably likely possibly maybe.",
    toolCount: 0, fallbackTier: "ollama",
  }, { threshold: 95 });
  assert.strictEqual(r.score, 100);
  assert.strictEqual(r.threshold, 95);
  assert.strictEqual(r.shouldReview, true);
});

test("evidence pointers are counted once each", () => {
  assert.strictEqual(countPointers("see https://a.io/x and https://a.io/x plus app/Foo.php:42 and SRCH-1 and SEARCHIE-5Y6"), 4);
});
