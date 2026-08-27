// Standalone worker: run the /engineer investigation in its own process (so the
// heavy claude stream never starves the server loop) and post the findings into
// the Slack thread. Read-only — it never mutates a production system.
//   node engineerWorker.js <channel> <thread_ts> <input> [statusTs]
require("./env");

const { createSlackClient } = require("./slackClient");
const { runEngineer } = require("./engineerRunner");
const { slackifyLinks } = require("./format");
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
    if (statusTs) await slack.update({ ts: statusTs, text: render() }).catch(() => {});
    else { const s = await slack.post({ text: render(), thread_ts }); statusTs = s.ts; }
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
    const findings = await runEngineer(input, { onProgress, onTool: (n) => { toolTally[n] = (toolTally[n] || 0) + 1; }, onFallback: (t) => { usedTier = t; } });
    usage.finish(usageId, {
      status: "ok",
      duration_ms: Date.now() - usageStart,
      model: usedTier ? usedTier.model : (process.env.ENGINEER_MODEL || "sonnet"),
      fallback_tier: usedTier ? usedTier.n : null,
    });
    // Backstop: even with the concise-output instructions, hard-cap the Slack post so a
    // verbose run can never dump a wall of text into the channel.
    if (usageId && Object.keys(toolTally).length) { try { const { createStore } = require("./store"); const p2 = require("path"); const s = createStore(process.env.STORE_PATH || p2.join(__dirname, "..", "data", "state.db")); s.setMeta("tools:uid:" + usageId, JSON.stringify(toolTally)); s.close(); } catch (e) { log("tools store failed: " + e.message); } }
    // A deep Loki/GitHub investigation is worth reading in FULL — don't chop a real
    // code-level root cause to a stub. Post the whole thing, SPLIT into readable Slack
    // messages on line boundaries; only guard against a truly runaway wall of text.
    const PART_CHARS = Number(process.env.ENGINEER_PART_CHARS || 3800); // per Slack message
    const MAX_PARTS = Number(process.env.ENGINEER_MAX_PARTS || 3);      // ~11k chars total ceiling
    const body = slackifyLinks(findings || "(no findings returned)");
    const chunk = (text, size) => {
      const parts = []; let cur = "";
      for (const line of text.split("\n")) {
        if (line.length > size) { if (cur) { parts.push(cur); cur = ""; } for (let i = 0; i < line.length; i += size) parts.push(line.slice(i, i + size)); continue; }
        if (cur.length + line.length + 1 > size && cur) { parts.push(cur); cur = ""; }
        cur += (cur ? "\n" : "") + line;
      }
      if (cur) parts.push(cur);
      return parts;
    };
    let parts = chunk(body, PART_CHARS);
    if (parts.length > MAX_PARTS) { parts = parts.slice(0, MAX_PARTS); parts[MAX_PARTS - 1] += "\n\n_…this investigation ran long; ask if you want the rest._"; }
    // Replace the status message with the report header, then post the findings.
    if (statusTs) await slack.update({ ts: statusTs, text: `🔎 *Mio DA — findings* _(${secs()}s)_${parts.length > 1 ? ` · ${parts.length} parts` : ""}` }).catch(() => {});
    for (const part of parts) await slack.post({ text: part, thread_ts: thread_ts || statusTs });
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
        ].join("\n").slice(0, 12000);
        st.setMeta(`draftctx:${thread_ts}`, JSON.stringify({ prompt: merged, channel, resume: ctx.resume || null }));
        st.close();
        log("draftctx refreshed with findings");
      } catch (e) { log("draftctx refresh failed: " + e.message); }
    }
    log(`done in ${secs()}s (${(findings || "").length} chars)`);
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
