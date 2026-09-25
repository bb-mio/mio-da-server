// Worker for the "🧪 Second opinion" button (see secondOpinion.js).
//   node secondOpinionWorker.js <reviewctx id> <channel> <thread_ts>
require("./env");

const path = require("path");
const { createSlackClient } = require("./slackClient");
const { runMioVaAsk } = require("./mioVaRunner");
const { slackifyLinks } = require("./format");
const { escalateButton } = require("./escalate");
const { createEvidenceLog } = require("./evidence");
const reviewContext = require("./reviewContext");
const { runSecondOpinion } = require("./secondOpinion");
const usage = require("./usage");

const usageId = Number(process.env.MIODA_USAGE_ID || 0) || null;
const log = (...a) => console.log(new Date().toISOString(), "[second-opinion]", ...a);

(async () => {
  const [id, channel, thread_ts] = process.argv.slice(2);
  const ctx = reviewContext.load(id);
  if (!ctx || !channel) { log(`no context for ${id}`); if (usageId) usage.finish(usageId, { status: "error", error: "no review context" }); process.exit(1); }
  const slack = createSlackClient({ channel });
  const rememberSession = (sid) => {
    if (!sid || !thread_ts) return;
    try { const { createStore } = require("./store"); const s = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db")); s.setMeta(`chatsession:${thread_ts}`, sid); s.close(); } catch (e) { log("session store failed: " + e.message); }
  };
  const t0 = Date.now();
  const r = await runSecondOpinion({
    ctx,
    post: (m) => slack.post({ ...m, thread_ts }),
    update: (ts, text) => (ts ? slack.update({ ts, text }) : Promise.resolve()),
    runAsk: runMioVaAsk,
    newEvidence: createEvidenceLog,
    slackify: slackifyLinks,
    extraButtons: [escalateButton(thread_ts)],
    rememberSession,
    log,
  });
  if (r.revised) reviewContext.update(id, { answer: r.answer, session: r.session || ctx.session || null });
  if (usageId) usage.finish(usageId, { status: "ok", duration_ms: Date.now() - t0, model: r.review && r.review.model ? `codex:${r.review.model}` : null });
  log(`done for ${id}: ${r.outcome}${r.revised ? " (revised)" : ""}`);
})().catch((e) => {
  log("failed: " + e.message);
  if (usageId) try { usage.finish(usageId, { status: "error", error: e.message }); } catch {}
  process.exit(1);
});
