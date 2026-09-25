const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "so-test-"));
process.env.REVIEWCTX_DIR = path.join(tmp, "reviewctx");
process.env.CODEX_REVIEW_LOG = path.join(tmp, "codex-review.jsonl");
const reviewContext = require("./reviewContext");
const { runSecondOpinion, register } = require("./secondOpinion");
const { runReviewLoop } = require("./reviewLoop");

const verdict = (passed, extra = {}) => ({
  status: "ok", verdict: passed ? "pass" : "fail", passed, score: passed ? 90 : 20, summary: passed ? "Holds up." : "Unsupported claim.",
  issues: passed ? [] : [{ severity: "high", claim: "Creator Lab is unrelated", problem: "It is the AI workshop library", evidence_needed: "run access" }],
  missed_hypotheses: [], unanswered: [], model: "gpt-6-luna", ...extra,
});
const CTX = { question: "is kay tagged for all access?", answer: "Creator Lab is unrelated.", evidence: "$ creatorlab tags kay → Owns Workshop Hook Lab", toolCount: 1, session: "sess-1", mode: "answer", channel: "C1", thread_ts: "111.222" };

function harness({ reviews, askImpl }) {
  const posts = [], updates = [], asks = [], sessions = [];
  let n = 0;
  const reviewer = async () => reviews[Math.min(n++, reviews.length - 1)];
  return {
    posts, updates, asks, sessions,
    run: (ctx = CTX) => runSecondOpinion({
      ctx,
      post: async (m) => { posts.push(m); return { ts: `ts${posts.length}` }; },
      update: async (ts, text) => { updates.push([ts, text]); },
      runAsk: async (prompt, opts) => { asks.push({ prompt, opts }); return askImpl(prompt, opts); },
      newEvidence: () => ({ onEvidence: () => {}, render: () => "$ creatorlab access kay → bundle missing" }),
      extraButtons: [{ type: "button", action_id: "escalate" }],
      reviewLoop: (o) => runReviewLoop({ ...o, reviewer }),
      rememberSession: (s) => sessions.push(s),
    }),
  };
}

test("reviewContext: private files, strict ids, prune, handler check", () => {
  const id = reviewContext.save({ question: "q", answer: "a" });
  assert.ok(reviewContext.validId(id));
  const file = path.join(process.env.REVIEWCTX_DIR, `${id}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(reviewContext.load(id).answer, "a");
  assert.equal(reviewContext.load("../../.env"), null);
  assert.equal(reviewContext.load("abc"), null);
  assert.ok(reviewContext.update(id, { answer: "b" }));
  assert.equal(reviewContext.load(id).answer, "b");
  const old = Date.now() - reviewContext.KEEP_MS - 1000;
  fs.utimesSync(file, old / 1000, old / 1000);
  assert.equal(reviewContext.prune(), 1);
  assert.equal(reviewContext.load(id), null);
  reviewContext.markHandlerRegistered(4242);
  assert.equal(reviewContext.handlerRegistered(4242), true);
  assert.equal(reviewContext.handlerRegistered(1), false);
});

test("agreeing review: posts the verdict, never re-runs the DA", async () => {
  process.env.CODEX_REVIEW = "1"; process.env.CODEX_REVIEW_BACKEND = "cli";
  const h = harness({ reviews: [verdict(true)], askImpl: () => assert.fail("no revision expected") });
  const r = await h.run();
  assert.equal(r.revised, false);
  assert.equal(h.asks.length, 0);
  assert.equal(h.posts[0].text, "🧪 Codex is reviewing this answer…");
  assert.match(h.posts[1].text, /Codex second opinion:\* ✅ agrees \(90\/100\)/);
  assert.match(h.updates.at(-1)[1], /Codex second opinion done/);
  const logged = fs.readFileSync(process.env.CODEX_REVIEW_LOG, "utf8").trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(logged.mode, "forced");
  assert.equal(logged.surface, "button:answer");
});

test("dispute: resumes the DA's session with the critique, posts the revision, re-reviews", async () => {
  process.env.CODEX_REVIEW = "1";
  const h = harness({ reviews: [verdict(false), verdict(true)], askImpl: (p, o) => { o.onSessionId("sess-2"); return "Not tagged for all access: only Hook Lab."; } });
  const r = await h.run();
  assert.equal(r.revised, true);
  assert.equal(h.asks.length, 1);
  assert.equal(h.asks[0].opts.resume, "sess-1");
  assert.match(h.asks[0].prompt, /Creator Lab is unrelated/);
  assert.doesNotMatch(h.asks[0].prompt, /is kay tagged/); // resumed: the question is already in the session
  const revised = h.posts.find((p) => p.text === "Mio DA (revised)");
  assert.ok(revised);
  assert.match(revised.blocks[1].text, /only Hook Lab/);
  assert.equal(revised.blocks[2].elements[0].action_id, "escalate");
  assert.match(h.posts.at(-1).text, /agrees after one revision \(20 → 90\/100\)/);
  assert.deepEqual(h.sessions, ["sess-2"]);
});

test("a lost session falls back to a fresh revision with the original question", async () => {
  process.env.CODEX_REVIEW = "1";
  let calls = 0;
  const h = harness({ reviews: [verdict(false), verdict(false)], askImpl: (p, o) => { calls++; if (o.resume) throw new Error("No conversation found"); return "still unsure"; } });
  const r = await h.run();
  assert.equal(calls, 2);
  assert.equal(h.asks[1].opts.resume, undefined);
  assert.match(h.asks[1].prompt, /^is kay tagged for all access\?/);
  assert.equal(r.revised, true);
  assert.match(h.posts.at(-1).text, /disagrees even after one revision/);
});

test("reviewer switched off: says so and reviews nothing", async () => {
  process.env.CODEX_REVIEW = "0";
  const h = harness({ reviews: [verdict(true)], askImpl: () => assert.fail("no run") });
  const r = await h.run();
  assert.equal(r.outcome, "disabled");
  assert.equal(h.posts.length, 1);
  assert.match(h.updates.at(-1)[1], /switched off/);
});

test("click handler: refuses when off / expired / already running, else schedules one worker", async () => {
  let handler;
  const app = { action: (id, fn) => { assert.equal(id, "da_second_opinion"); handler = fn; } };
  const scheduled = [], recorded = [];
  register(app, { usage: { record: (r) => { recorded.push(r); return 7; }, finish: () => {} }, scheduleWorker: (isBuild, start) => scheduled.push({ isBuild, start }) });
  assert.equal(reviewContext.handlerRegistered(process.pid), true);
  const said = [];
  const click = (value) => handler({ ack: async () => {}, body: { actions: [{ value }], channel: { id: "C1" }, message: { ts: "111.222" }, user: { id: "U1", name: "b" } }, client: { chat: { postEphemeral: async (m) => said.push(m.text) } } });

  process.env.CODEX_REVIEW = "0";
  await click("0123456789ab");
  assert.match(said.at(-1), /switched off/);
  process.env.CODEX_REVIEW = "1";
  await click("0123456789ab");
  assert.match(said.at(-1), /kept 7 days/);
  const id = reviewContext.save(CTX);
  await click(id);
  await click(id);
  assert.match(said.at(-1), /already running/);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].isBuild, false);
  assert.equal(recorded[0].action, "second_opinion");
});
