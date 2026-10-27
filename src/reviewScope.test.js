// The default review scope (Brandon, 2026-10-27): feasibility/implementation questions are always
// reviewed; customer success work and everything else are not (the Second opinion button still is).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");
process.env.CODEX_REVIEW_LOG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rs-")), "r.jsonl");
process.env.CODEX_OPENAI_API_KEY = "sk-test-000000000000000000";
process.env.CODEX_REVIEW = "1";
delete process.env.REVIEW_SCOPE; delete process.env.CODEX_REVIEW_DEEP;
const { runReviewLoop } = require("./reviewLoop");
const pass = { status: "ok", verdict: "pass", passed: true, score: 90, summary: "", issues: [], missed_hypotheses: [], unanswered: [] };
const stub = () => { const f = async () => pass; f.n = 0; const g = async (a) => { g.n++; return f(a); }; g.n = 0; return g; };

test("a feasibility question is reviewed even when the risk check sees nothing risky (Amy's case)", async () => {
  const reviewer = stub();
  const r = await runReviewLoop({ mode: "quick", question: "Is there a way to add existing content to another playlist?", answer: "Customize, then Import from Library. https://help.membership.io/x", reviewer });
  assert.strictEqual(reviewer.n, 1);
  assert.ok(!r.skipped);
});

test("customer success work and plain support asks skip the review; the button still forces one", async () => {
  const reviewer = stub();
  const cs = await runReviewLoop({ mode: "quick", question: "Can I downgrade to the Start plan?", answer: "Root cause: feature gap, the capability doesn't exist.", reviewer });
  assert.strictEqual(cs.skipped, "customer-success");
  const plainAsk = await runReviewLoop({ mode: "quick", question: "Read the latest email", answer: "Root cause: feature gap, the capability doesn't exist.", reviewer });
  assert.strictEqual(plainAsk.skipped, "not-feasibility");
  assert.strictEqual(reviewer.n, 0);
  await runReviewLoop({ mode: "forced", question: "Read the latest email", answer: "x", reviewer });
  assert.strictEqual(reviewer.n, 1);
});

test("a ticket Jev typed feasibility is reviewed; Investigate deeper is still always reviewed", async () => {
  const reviewer = stub();
  await runReviewLoop({ mode: "quick", question: "Hi Erika, quick one about menus", answer: "x", reviewer, context: { ticketType: "feasibility" } });
  await runReviewLoop({ mode: "deep", question: "Members get an error", answer: "x", reviewer });
  assert.strictEqual(reviewer.n, 2);
});
