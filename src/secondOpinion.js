// secondOpinion — the on-demand "🧪 Second opinion" button on DA answers. It forces
// a Codex review of an answer the gate let through unreviewed (reviewLoop mode
// "forced"), with the same one revision round as the automatic loop: on a dispute
// the DA's own claude session is resumed with the critique, the corrected answer is
// posted, and Codex re-checks it. A disagreement that survives is shown, not hidden.
//
// register() is the only piece that lives in the server process (one line in
// index.js). The review runs in secondOpinionWorker.js, a child process like every
// other DA run, because a revision spawns claude.
const path = require("path");
const reviewContext = require("./reviewContext");

const REVISION_ASK = "Then give your complete, corrected answer to the original question (the whole answer, not just what changed).";

// Core flow, injected for tests. post/update talk to the thread; runAsk is runMioVaAsk.
async function runSecondOpinion({
  ctx, post, update, runAsk, newEvidence, slackify = (s) => s, extraButtons = [],
  reviewLoop = require("./reviewLoop").runReviewLoop, rememberSession = () => {}, log = () => {},
}) {
  const t0 = Date.now();
  const status = await post({ text: "🧪 Codex is reviewing this answer…" });
  const setStatus = (t) => update(status && status.ts, t).catch(() => {});
  let session = ctx.session || null;

  const rerun = async (critique) => {
    const ev2 = newEvidence();
    const run = (resume) => runAsk(resume ? `${critique}\n\n${REVISION_ASK}` : `${ctx.question}\n\n${critique}\n\n${REVISION_ASK}`, {
      mode: ctx.mode || "answer", resume: resume || undefined, onEvidence: ev2.onEvidence,
      onProgress: (a) => setStatus(`🧪 ${a}`), onSessionId: (sid) => { session = sid; },
    });
    let again, resumed = !!session;
    try {
      again = await run(session);
    } catch (e) {
      // The session can be gone (e.g. it ran on the backup account). Revise from scratch.
      if (!session) throw e;
      log(`second opinion: resume failed (${e.message}); revising without the session`);
      resumed = false;
      again = await run(null);
    }
    const evidence = resumed ? [ctx.evidence, ev2.render()].filter(Boolean).join("\n\n--- checks made during the revision ---\n\n") : ev2.render();
    return { answer: again, evidence };
  };

  const r = await reviewLoop({
    mode: "forced", question: ctx.question, answer: ctx.answer, evidence: ctx.evidence || "",
    toolCount: ctx.toolCount ?? null, onStatus: setStatus, log, rerun,
    context: { surface: `button:${ctx.mode || "answer"}`, thread_ts: ctx.thread_ts },
  });

  if (r.skipped === "disabled") {
    await setStatus("🧪 The Codex reviewer is switched off, so nothing was reviewed.");
    return { ...r, outcome: "disabled" };
  }
  if (r.revised) {
    rememberSession(session);
    await post({ text: "Mio DA (revised)", blocks: [
      { type: "section", text: { type: "mrkdwn", text: "🔁 *Revised after the Codex review:*" } },
      { type: "markdown", text: slackify(r.answer).slice(0, 11000) },
      ...(extraButtons.length ? [{ type: "actions", elements: extraButtons }] : []),
    ] });
  }
  if (r.block) await post({ text: r.block, blocks: [{ type: "section", text: { type: "mrkdwn", text: r.block.slice(0, 2900) } }] });
  await setStatus(`🧪 *Codex second opinion done* — ${Math.round((Date.now() - t0) / 1000)}s`);
  return { ...r, outcome: r.review ? r.review.status : "none", session };
}

// Server side: the click handler. Registered from index.js.
function register(boltApp, { log = () => {}, usage = null, scheduleWorker = null } = {}) {
  reviewContext.markHandlerRegistered();
  const running = new Set();
  boltApp.action("da_second_opinion", async ({ ack, body, client }) => {
    await ack();
    const id = body.actions && body.actions[0] && body.actions[0].value;
    const channel = body.channel && body.channel.id;
    const thread_ts = (body.message && (body.message.thread_ts || body.message.ts)) || "";
    const tell = (text) => client.chat.postEphemeral({ channel, user: body.user.id, thread_ts, text }).catch(() => {});
    try {
      if (!require("./reviewLoop").enabled()) return tell("The Codex reviewer is switched off on this server (CODEX_REVIEW=0).");
      if (!reviewContext.load(id)) return tell("I no longer have what I checked for that answer (kept 7 days), so I can't review it. Ask again to get a fresh answer.");
      if (running.has(id)) return tell("A second opinion on that answer is already running.");
      running.add(id);
      const usageId = usage ? usage.record({ source: "button", action: "second_opinion", user_id: body.user.id, user_name: body.user.name, channel, mode: "review", prompt: `second opinion ${id}`, thread_ts }) : null;
      const start = (done) => {
        const { spawn } = require("child_process");
        log(`spawning second-opinion worker for ${id} in ${channel}…`);
        const child = spawn(process.execPath, [path.join(__dirname, "secondOpinionWorker.js"), id, channel, thread_ts], {
          cwd: path.join(__dirname, ".."), env: { ...process.env, MIODA_USAGE_ID: usageId ? String(usageId) : "" }, stdio: "inherit",
        });
        const end = (why) => { running.delete(id); log(`second-opinion worker ${why}`); done(); };
        child.on("exit", (code) => { if (usage && usageId && code !== 0) usage.finish(usageId, { status: "error", error: `worker exited ${code}` }); end(`exited (${code})`); });
        child.on("error", (e) => { if (usage && usageId) usage.finish(usageId, { status: "error", error: e.message }); end(`spawn error: ${e.message}`); });
      };
      if (scheduleWorker) scheduleWorker(false, start); else start(() => {});
    } catch (e) {
      running.delete(id);
      log("da_second_opinion error: " + (e.data ? JSON.stringify(e.data) : e.message));
    }
  });
}

module.exports = { register, runSecondOpinion, REVISION_ASK };
