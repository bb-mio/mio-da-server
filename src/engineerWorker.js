// Standalone worker: run the /engineer investigation in its own process (so the
// heavy claude stream never starves the server loop) and post the findings into
// the Slack thread. Read-only — it never mutates a production system.
//   node engineerWorker.js <channel> <thread_ts> <input> [statusTs]
require("./env");
require("./runControl").workerInit(); // the Cancel button stops this run cleanly (src/runControl.js)
const shots = require("./shots");
shots.startRun(); // this run's screenshot folder, handed to the DA's tools (src/shots.js)
process.on("exit", () => shots.finish());
const files = require("./files");
files.startRun(); // this run's files folder (a CSV report), posted in the thread with the findings (src/files.js)
process.on("exit", () => files.finish());

const { createSlackClient } = require("./slackClient");
const { runEngineer } = require("./engineerRunner");
const { createEvidenceLog } = require("./evidence");
const { runReviewLoop } = require("./reviewLoop");
const { slackifyLinks } = require("./format");
const { escalateButton } = require("./escalate");
const usage = require("./usage");

const usageId = Number(process.env.MIODA_USAGE_ID || 0) || null;
const usageStart = Date.now();

const log = (...a) => console.log(new Date().toISOString(), "[engineer-worker]", ...a);

(async () => {
  const channel = process.argv[2];
  const thread_ts = process.argv[3] || null;
  const input = process.argv[4] || "";
  const preStatusTs = process.argv[5] || null; // a pre-posted status msg to morph
  if (!channel || !input) { log("usage: engineerWorker.js <channel> <thread_ts> <input> [statusTs]"); process.exit(1); }

  const slack = createSlackClient({ channel });
  const steps = [];
  const start = Date.now();
  const secs = () => Math.round((Date.now() - start) / 1000);
  const render = () => `🔎 *Mio DA is investigating…* _(${secs()}s)_\n${steps.slice(-4).map((x) => `• ${x}`).join("\n") || "• 🧠 Resolving identifiers and pulling the trace…"}`;

  let statusTs = preStatusTs, lastEdit = 0;
  try {
    if (statusTs) { require("./runControl").reportStatus(statusTs); await slack.update({ ts: statusTs, text: render() }).catch(() => {}); }
    else { const s = await slack.post({ text: render(), thread_ts }); statusTs = s.ts; require("./runControl").reportStatus(statusTs); }
  } catch (e) { log("status post failed: " + (e.data ? e.data.error : e.message)); }

  const onProgress = (msg) => {
    // Collapse consecutive identical lines — the card only shows the last few,
    // and repeats of one label crowd out the actions worth seeing.
    if (msg === steps[steps.length - 1]) return;
    steps.push(msg);
    const now = Date.now();
    if (statusTs && now - lastEdit > 2000) { lastEdit = now; slack.update({ ts: statusTs, text: render() }).catch(() => {}); }
  };

  try {
    let usedTier = null;
    const toolTally = {};
    const onTool = (n) => { toolTally[n] = (toolTally[n] || 0) + 1; };
    const onFallback = (t) => { usedTier = t; };
    const evidence = createEvidenceLog();
    // Videos uploaded into the thread itself (links in the text are found by the runner).
    const videoFiles = await require("./watchVideo").slackThreadVideos(channel, thread_ts).catch((e) => { log("thread video lookup failed: " + e.message); return []; });
    let videoSeen = ""; // the reviewer gets the transcript too
    // A timeout posts partial findings with a disclaimer (timeoutPartial.js), not "couldn't finish".
    let timedOut = null;
    const firstFindings = await runEngineer(input, { onProgress, onTool, onFallback, onEvidence: evidence.onEvidence, videoFiles, onVideo: (b) => { videoSeen = b; }, partialOnTimeout: true, onTimedOut: (i) => { timedOut = i; } });
    // Codex second opinion: always reviewed on this path when CODEX_REVIEW=1. If it
    // disagrees, re-run the investigation ONCE with its critique, then re-review. Never
    // blocks: a Codex failure just posts the findings flagged as unreviewed. Partial
    // findings skip it: they're labelled unverified, and a revision would re-run the
    // whole investigation that just ran out of time.
    const reviewed = timedOut ? { answer: firstFindings, review: null, block: "", revised: false } : await runReviewLoop({
      mode: "deep",
      question: input + videoSeen,
      answer: firstFindings,
      evidence: evidence.render(),
      toolCount: evidence.count(),
      fallbackTier: usedTier ? String(usedTier.model || usedTier.n) : null,
      onStatus: onProgress,
      log,
      context: { surface: "engineer", usageId, thread_ts },
      rerun: async (critique) => {
        const ev2 = createEvidenceLog();
        const again = await runEngineer(input, { onProgress, onTool, onFallback, onEvidence: ev2.onEvidence, critique, videoFiles });
        return { answer: again, evidence: ev2.render() };
      },
    });
    const findings = reviewed.answer;
    usage.finish(usageId, {
      status: timedOut ? "partial" : "ok",
      duration_ms: Date.now() - usageStart,
      model: usedTier ? usedTier.model : (process.env.ENGINEER_MODEL || "sonnet"),
      fallback_tier: usedTier ? usedTier.n : null,
      ...(timedOut ? { error: `timed out; partial findings posted (${timedOut.source})` } : {}),
    });
    // Backstop: even with the concise-output instructions, hard-cap the Slack post so a
    // verbose run can never dump a wall of text into the channel.
    if (usageId && Object.keys(toolTally).length) { try { const { createStore } = require("./store"); const p2 = require("path"); const s = createStore(process.env.STORE_PATH || p2.join(__dirname, "..", "data", "state.db")); s.setMeta("tools:uid:" + usageId, JSON.stringify(toolTally)); s.close(); } catch (e) { log("tools store failed: " + e.message); } }
    // A deep Loki/GitHub investigation is worth reading in FULL — never chop a real
    // code-level root cause to a stub. Post a readable preview in-thread; if it's long,
    // stash the FULL findings and add a "Show full findings" button that opens them in a
    // modal (Slack has no inline accordion — a click-to-open modal is the reliable one).
    const PREVIEW_CHARS = Number(process.env.ENGINEER_PREVIEW_CHARS || 2600);
    const body = slackifyLinks(files.strip(shots.strip(findings || "(no findings returned)")));
    const key = thread_ts || statusTs || String(Date.now());
    try { const { createStore } = require("./store"); const p3 = require("path"); const s3 = createStore(process.env.STORE_PATH || p3.join(__dirname, "..", "data", "state.db")); s3.setMeta("findings:" + key, body); s3.close(); } catch (e) { log("findings store failed: " + e.message); }
    if (statusTs) await slack.update({ ts: statusTs, text: timedOut ? `⏱️ *Mio DA timed out, partial findings below* _(${secs()}s)_` : `🔎 *Mio DA — findings* _(${secs()}s)_` }).catch(() => {});
    const escTs = thread_ts || statusTs;
    if (body.length <= PREVIEW_CHARS) {
      await slack.post({ text: body, thread_ts: escTs, blocks: [
        { type: "markdown", text: body },
        { type: "actions", elements: [escalateButton(escTs)] },
      ] });
    } else {
      let cut = body.lastIndexOf("\n", PREVIEW_CHARS); if (cut < PREVIEW_CHARS * 0.5) cut = PREVIEW_CHARS;
      const preview = body.slice(0, cut).trim() + "\n\n_…truncated for the thread — tap Show full findings for the rest._";
      await slack.post({ text: preview, thread_ts: escTs, blocks: [
        { type: "section", text: { type: "mrkdwn", text: preview } },
        { type: "actions", elements: [
          { type: "button", text: { type: "plain_text", text: "📄 Show full findings", emoji: true }, action_id: "show_findings", value: key },
          escalateButton(escTs),
        ] },
      ] });
    }
    // The Codex verdict posts as its own message, so a long-findings preview can never
    // truncate it away.
    if (reviewed.block) {
      await slack.post({ text: reviewed.block, thread_ts: escTs, blocks: [{ type: "section", text: { type: "mrkdwn", text: reviewed.block.slice(0, 2900) } }] })
        .catch((e) => log("review post failed: " + (e.data ? e.data.error : e.message)));
    }
    // Screenshots the DA took during the investigation: one standard message (src/shots.js).
    if (process.env.MIOVA_SCREENSHOTS !== "0") await shots.post(slack, escTs, shots.collect(findings), log);
    // Files the DA made (a CSV report): in this thread too (src/files.js).
    await files.post(slack, escTs, files.collect(findings), log);
    // Refresh the thread context the Draft/Replicate buttons read. These findings
    // SUPERSEDE the earlier answer — without this the buttons keep re-asserting
    // whatever the first pass said, including anything just disproved.
    if (thread_ts && findings) {
      try {
        const { createStore } = require("./store");
        const p3 = require("path");
        const st = createStore(process.env.STORE_PATH || p3.join(__dirname, "..", "data", "state.db"));
        let ctx = {};
        try { ctx = JSON.parse(st.getMeta(`draftctx:${thread_ts}`) || "{}"); } catch { ctx = {}; }
        const prior = String(ctx.prompt || "").split("\n--- LATER INVESTIGATION")[0];
        const merged = [
          prior,
          "",
          "--- LATER INVESTIGATION — this SUPERSEDES anything above it that conflicts. If it corrects or retracts an earlier claim (a wrong Sentry issue, a wrong endpoint, a wrong cause), the correction WINS: do not repeat the retracted claim. ---",
          findings,
          // An open Codex dispute travels with the findings, so a later draft doesn't
          // present a contested conclusion as settled.
          ...(reviewed.review && reviewed.review.status === "ok" && !reviewed.review.passed ? ["", reviewed.block] : []),
        ].join("\n").slice(0, 12000);
        st.setMeta(`draftctx:${thread_ts}`, JSON.stringify({ prompt: merged, channel, resume: ctx.resume || null }));
        st.close();
        log("draftctx refreshed with findings");
      } catch (e) { log("draftctx refresh failed: " + e.message); }
    }
    const rv = reviewed.review;
    log(`${timedOut ? `timed out, partial findings posted (${timedOut.source})` : "done"} in ${secs()}s (${(findings || "").length} chars)${rv ? ` · codex: ${rv.status === "ok" ? (rv.passed ? "pass" : "disputed") : rv.status}${reviewed.revised ? " (revised)" : ""}` : ""}`);
  } catch (e) {
    usage.finish(usageId, { status: "error", duration_ms: Date.now() - usageStart, error: e.message });
    log("engineer run failed: " + e.message);
    const note = /not configured/.test(e.message)
      ? "Deeper investigation isn't enabled on this server yet (ENGINEER_DIR unset)."
      : `The investigation didn't complete: ${e.message}`;
    if (statusTs) await slack.update({ ts: statusTs, text: `🔎 Mio DA couldn't finish the investigation. ${note}` }).catch(() => {});
    else await slack.post({ text: `🔎 Mio DA couldn't finish the investigation. ${note}`, thread_ts }).catch(() => {});
  }
  process.exit(0);
})();
