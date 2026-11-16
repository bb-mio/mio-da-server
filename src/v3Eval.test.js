const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { runEval, renderReport } = require("./v3Eval");

const questions = [
  { q: "first?", expect: ["a", "b"] },
  { q: "second?", expect: ["c"] },
  { q: "third?", expect: ["d"] },
];
const buildPrompt = ({ ask }) => `PROMPT:${ask}`;
const okV3 = async ({ rootTs, prompt, deps }) => {
  await deps.slack.post({ thread_ts: rootTs, text: `ans ${prompt}`, blocks: [{ type: "markdown", text: `md ${prompt}` }, { type: "actions" }] });
  return { ok: true, text: `md ${prompt}` };
};

test("runs only the selected 1-based question", async () => {
  const seen = [];
  const r = await runEval({ questions, only: 2, buildPrompt, runV3: async (a) => { seen.push(a.rootTs); return okV3(a); } });
  assert.deepStrictEqual(seen, ["eval-2"]);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].n, 2);
  assert.strictEqual(r[0].answer, "md PROMPT:second?");
});

test("runs all when only is null; out-of-range throws", async () => {
  const r = await runEval({ questions, buildPrompt, runV3: okV3 });
  assert.strictEqual(r.length, 3);
  await assert.rejects(() => runEval({ questions, only: 4, buildPrompt, runV3: okV3 }), /--only/);
  await assert.rejects(() => runEval({ questions, only: 0, buildPrompt, runV3: okV3 }), /--only/);
});

test("report shape and FAILED rendering", async () => {
  const r = await runEval({
    questions: questions.slice(0, 2), buildPrompt,
    runV3: async (a) => (a.rootTs === "eval-1" ? okV3(a) : { ok: false, error: "timed out" }),
  });
  const md = renderReport(r, Date.UTC(2026, 9, 23));
  assert.match(md, /^# V3 eval 2026-10-23T00:00:00\.000Z/);
  assert.match(md, /## 1\. first\?/);
  assert.match(md, /\*\*Expected:\*\* a · b/);
  assert.match(md, /\*\*Answer\*\* \(0s\):/);
  assert.match(md, /\*\*Answer\*\* \(0s, FAILED: timed out\):/);
});

test("questions.json is well formed", () => {
  const qs = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "v3desk", "eval", "questions.json"), "utf8"));
  assert.ok(qs.length >= 1);
  for (const q of qs) {
    assert.ok(typeof q.q === "string" && q.q.trim());
    assert.ok(Array.isArray(q.expect) && q.expect.length >= 1);
  }
});

test("runs questions in parallel lanes and keeps question order in the results", async () => {
  const questions = [{ q: "a" }, { q: "b" }, { q: "c" }, { q: "d" }];
  let live = 0, peak = 0;
  const runV3 = async ({ rootTs }) => {
    live++; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, rootTs === "eval-1" ? 30 : 5)); // #1 finishes last
    live--;
    return { ok: true, text: `answer ${rootTs}` };
  };
  const res = await runEval({ questions, runV3, buildPrompt: ({ ask }) => ask, run: null, knowledgeDir: "x", concurrency: 2 });
  assert.equal(peak, 2);
  assert.deepStrictEqual(res.map((r) => r.n), [1, 2, 3, 4]);
  assert.equal(res[0].answer, "answer eval-1");
});
