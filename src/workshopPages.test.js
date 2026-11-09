const test = require("node:test");
const assert = require("node:assert");
const { keyLines, faqAnswers, pickCapture, coversProduct } = require("./workshopPages");

// Wording from workshopforai.com/join, captured 2026-10-28.
const JOIN = [
  "Become a founding member · $297/yr",
  "Founding member rate, locked in while you stay subscribed. Renews yearly, cancel anytime. No refunds (why?).",
  "Every workshop moves one of three things in your business",
  "Is this a subscription? Will my card be charged again?",
  "Yes, and that's what makes the founding member rate work. It's $297 a year, locked in at the founding rate.",
  "Why no refunds?",
  "Listen. The AI Creator Lab is a real commitment, and we want members who are in.",
  "We're investing a lot in the live builds, the team support, and the templates.",
  "Are the workshops really live, or just pre-recorded?",
  "Yes, live.",
].join("\n");

test("key lines are the terms and the prices, in page order, nothing else", () => {
  const k = keyLines(JOIN);
  assert.deepStrictEqual(k.map((x) => [x.kind, x.text.slice(0, 22)]), [
    ["price", "Become a founding memb"], ["terms", "Founding member rate, "], ["price", "Yes, and that's what m"], ["terms", "Why no refunds?"],
  ]);
  assert.match(k[1].text, /No refunds/);
  assert.ok(!k.some((x) => /three things/.test(x.text)));
});

test("FAQ answers about money are kept, including one that never says 'refund' in the answer", () => {
  const f = faqAnswers(JOIN);
  assert.deepStrictEqual(f.map((x) => x.q), ["Is this a subscription? Will my card be charged again?", "Why no refunds?"]);
  assert.match(f[1].a, /^Listen\. The AI Creator Lab is a real commitment.*templates\.$/);
});

test("the capture for a purchase is the latest on or before that day; otherwise the earliest, flagged", () => {
  assert.deepStrictEqual(pickCapture(["2026-05-01", "2026-06-01", "2026-10-28"], "2026-06-11"), { date: "2026-06-01", after: false });
  assert.deepStrictEqual(pickCapture(["2026-10-28"], "2026-06-11"), { date: "2026-10-28", after: true });
  assert.deepStrictEqual(pickCapture(["2026-10-28"], null), { date: "2026-10-28", after: false });
  assert.strictEqual(pickCapture([], "2026-06-11"), null);
});

test("a page is only used for the products it was tagged with: never guessed", () => {
  const membership = { slug: "workshopforai-com-join", products: ["AI Creator Lab"] };
  const content = { slug: "workshopforai-com-content", products: ["Workshop 2: Content Multiplier", "Content Multiplier"] };
  assert.ok(coversProduct(content, "Workshop 2: Content Multiplier"));
  assert.ok(coversProduct(content, "AI Workshop 2: Content Multiplier")); // the receipt's wording
  assert.ok(!coversProduct(membership, "Workshop 2: Content Multiplier")); // "No refunds" must never land on a $47 refund-promise workshop
  assert.ok(coversProduct(membership, "AI Creator Lab founding membership"));
  assert.ok(!coversProduct({ slug: "untagged", products: [] }, "AI Creator Lab"));
});
