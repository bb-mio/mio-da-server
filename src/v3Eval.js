// src/v3Eval.js
// Testable core of the V3 answer eval (scripts/v3-eval.js). Runs each question through
// the real worker logic with a fake Slack that just captures the answer text.

// concurrency: how many questions run at once (each is its own claude run). Results keep question order.
async function runEval({ questions, only = null, runV3, buildPrompt, run, knowledgeDir, now = Date.now, log = () => {}, concurrency = 1 }) {
  if (only !== null && (!Number.isInteger(only) || only < 1 || only > questions.length)) {
    throw new Error(`--only must be between 1 and ${questions.length}`);
  }
  const todo = questions.map((q, i) => ({ q, n: i + 1 })).filter((x) => only === null || x.n === only);
  const results = new Array(todo.length);
  let next = 0;
  const lane = async () => { while (next < todo.length) { const k = next++; results[k] = await one(todo[k]); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, todo.length)) }, lane));
  return results;

  async function one({ q, n }) {
    let posted = "";
    const fakeSlack = {
      post: async (m) => {
        const md = (m.blocks || []).find((b) => b.type === "markdown");
        posted = md ? md.text : m.text || "";
      },
      update: async () => {},
    };
    const start = now();
    const r = await runV3({
      channel: "eval", rootTs: `eval-${n}`, prompt: buildPrompt({ ask: q.q }),
      deps: { slack: fakeSlack, run, store: { setMeta() {}, getMeta() {} }, usage: { finish() {} }, knowledgeDir },
    });
    const secs = Math.round((now() - start) / 1000);
    const ok = !!(r && r.ok);
    const res = { n, q: q.q, expect: q.expect || [], ok, error: ok ? null : (r && r.error) || "unknown error", answer: ok ? (r.text || posted) : posted, secs };
    log(`#${n} ${ok ? "ok" : "FAILED"} (${secs}s) ${q.q.slice(0, 60)}`);
    return res;
  }
}

function renderReport(results, generatedAt) {
  const iso = new Date(generatedAt).toISOString();
  const parts = [`# V3 eval ${iso}`];
  for (const r of results) {
    parts.push(
      `## ${r.n}. ${r.q}`,
      `**Expected:** ${r.expect.join(" · ")}`,
      `**Answer** (${r.secs}s${r.ok ? "" : `, FAILED: ${r.error}`}):`,
      r.answer || "_(no answer)_",
    );
  }
  return parts.join("\n\n") + "\n";
}

module.exports = { runEval, renderReport };
