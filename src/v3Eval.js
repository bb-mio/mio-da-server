// src/v3Eval.js
// Testable core of the V3 answer eval (scripts/v3-eval.js). Runs each question through
// the real worker logic with a fake Slack that just captures the answer text.

async function runEval({ questions, only = null, runV3, buildPrompt, run, knowledgeDir, now = Date.now, log = () => {} }) {
  if (only !== null && (!Number.isInteger(only) || only < 1 || only > questions.length)) {
    throw new Error(`--only must be between 1 and ${questions.length}`);
  }
  const results = [];
  for (let i = 0; i < questions.length; i++) {
    const n = i + 1;
    if (only !== null && n !== only) continue;
    const q = questions[i];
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
    results.push(res);
    log(`#${n} ${ok ? "ok" : "FAILED"} (${secs}s) ${q.q.slice(0, 60)}`);
  }
  return results;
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
