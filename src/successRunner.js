// Standalone worker for the Success Bot: runs the /mio-success DFY / sales-outreach
// flow for ONE inquiry in its own process (so the heavy claude stream never starves
// the server loop). Posts a live status message into the inquiry thread, runs claude
// on the SUCCESS surface, then replies in-thread with the staged HubSpot ticket link
// — or the draft inline if the ticket link couldn't be confirmed. A faithful
// adaptation of askWorker.js (status + 12s heartbeat + usage + fallback).
//   node successRunner.js <channel> <sourceTs> <inquiryText> <clickerUserId> [preStatusTs]
require("./env");

const { createSlackClient } = require("./slackClient");
const { runSuccess } = require("./mioVaRunner");
const { extractTicketUrl } = require("./successParse");
const { slackifyLinks } = require("./format");
const usage = require("./usage");

// index.js opens the usage row and hands us its id, because only this process
// knows how the run actually ended (and whether the backup LLM had to step in).
const usageId = Number(process.env.MIODA_USAGE_ID || 0) || null;
const usageStart = Date.now();

const log = (...a) => console.log(new Date().toISOString(), "[success-worker]", ...a);

async function main() {
  const channel = process.argv[2];
  const sourceTs = process.argv[3] || null;
  const inquiryText = process.argv[4] || "";
  const clickerUserId = process.argv[5] || null;
  const preStatusTs = process.argv[6] || null; // pre-posted status msg to morph
  if (!channel || !sourceTs || !inquiryText) { log("usage: successRunner.js <channel> <sourceTs> <inquiryText> <clickerUserId> [preStatusTs]"); process.exit(1); }

  // Spawned by the standalone Success app → post under ITS identity, not the DA's.
  // Unset (the Zapier button path) falls back to SLACK_BOT_TOKEN as before.
  const slack = createSlackClient({
    channel,
    token: process.env.SUCCESS_AS_BOT === "1" ? process.env.SLACK_SUCCESS_BOT_TOKEN : undefined,
  });
  const steps = [];
  const start = Date.now();
  const secs = () => Math.round((Date.now() - start) / 1000);
  const render = () => `🧾 *Success Bot is working…* _(${secs()}s)_\n${steps.slice(-4).map((x) => `• ${x}`).join("\n") || "• 🧾 Verifying the plan in Chargebee…"}`;

  let statusTs = null, heartbeat = null;
  // Post a live status into the thread; if an entry point pre-posted a status
  // message, morph THAT one (no duplicate). If the bot can't post at all, keep
  // going headless — the run still records usage and we retry the reply at the end.
  try {
    if (preStatusTs) {
      statusTs = preStatusTs;
      await slack.update({ ts: statusTs, text: render() }).catch(() => {});
    } else {
      const s = await slack.post({ text: "🧾 Success Bot is working on this…", thread_ts: sourceTs });
      statusTs = s.ts;
    }
    heartbeat = setInterval(() => slack.update({ ts: statusTs, text: render() }).catch(() => {}), 12000);
  } catch (e) {
    log("cannot post status: " + (e.data ? e.data.error : e.message));
  }

  // Guard the mention: a missing/empty clicker id must not post a literal
  // "<@null>" — degrade to an unaddressed "your draft's ready" instead.
  const mention = clickerUserId ? `<@${clickerUserId}> ` : "";
  // Once the run finished OK we've already recorded usage(ok); a later Slack post
  // failure must NOT re-run usage.finish(error) or post a "couldn't finish" note
  // over a genuine success.
  let finishedOk = false;

  try {
    let usedTier = null;
    const toolTally = {};
    const answer = await runSuccess(inquiryText, {
      onProgress: (a) => { if (a !== steps[steps.length - 1]) steps.push(a); },
      onFallback: (t) => { usedTier = t; },
      onTool: (n) => { toolTally[n] = (toolTally[n] || 0) + 1; },
    });
    usage.finish(usageId, {
      status: "ok",
      duration_ms: Date.now() - usageStart,
      model: usedTier ? usedTier.model : (process.env.MIOVA_SUCCESS_MODEL || process.env.MIOVA_MODEL || "sonnet"),
      fallback_tier: usedTier ? usedTier.n : null,
    });
    finishedOk = true;
    if (usageId && Object.keys(toolTally).length) {
      try { const { createStore } = require("./store"); const path = require("path"); const s = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db")); s.setMeta("tools:uid:" + usageId, JSON.stringify(toolTally)); s.close(); }
      catch (e) { log("tools store failed: " + e.message); }
    }
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }

    const url = extractTicketUrl(answer);
    if (statusTs) await slack.update({ ts: statusTs, text: `✅ *Draft ready* — ${secs()}s` }).catch(() => {});
    if (url) {
      await slack.post({ thread_ts: sourceTs, text: `${mention}your draft's ready 👉 ${url}` }).catch(() => {});
      log("draft ready — ticket url posted: " + url);
    } else {
      // No confirmed ticket link (couldn't create it, or a tool-less backup drafted
      // it) — post the draft inline so the work isn't lost.
      const md = slackifyLinks(String(answer))
        .replace(/^\s*TICKET_URL=.*$/gim, "")
        .replace(/\n{3,}/g, "\n\n").trim().slice(0, 11000);
      await slack.post({ thread_ts: sourceTs, text: `${mention}your draft's ready, but I couldn't confirm the HubSpot ticket link — here it is inline:` }).catch(() => {});
      await slack.post({ thread_ts: sourceTs, text: md || "(no draft produced)", blocks: [{ type: "markdown", text: md || "(no draft produced)" }] }).catch(() => {});
      log("draft ready — no ticket url, posted inline");
    }
  } catch (e) {
    if (heartbeat) clearInterval(heartbeat);
    // If the run already finished OK, this can only be a post-success slip
    // (e.g. a Slack call) — never overwrite the success with an error row/message.
    if (finishedOk) { log("post-success step failed (ignored): " + e.message); process.exit(0); }
    usage.finish(usageId, { status: "error", duration_ms: Date.now() - usageStart, error: e.message });
    log("success run failed: " + e.message);
    const msg = `⚠️ Success Bot couldn't finish (${String(e.message).slice(0, 120)}).`;
    if (statusTs) await slack.update({ ts: statusTs, text: msg }).catch(() => {});
    else await slack.post({ thread_ts: sourceTs, text: msg }).catch(() => {});
  }
  process.exit(0);
}

// Only run the worker when invoked directly (node successRunner.js …). A bare
// require (module-load checks / tests) just loads the exports without spawning.
if (require.main === module) {
  main().catch((e) => { log("worker error:", e.message); process.exit(1); });
}

module.exports = { main };
