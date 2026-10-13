// Standalone worker for the Success Bot: runs the /mio-success DFY / sales-outreach
// flow for ONE inquiry in its own process (so the heavy claude stream never starves
// the server loop). Posts a live status message into the inquiry thread, runs claude
// on the SUCCESS surface, then posts THREE things in-thread: the explanation for the
// colleague who asked, the customer draft as a preview, and a Create Ticket button.
// Nothing reaches HubSpot until a human clicks that button, and when they do it files
// the stashed draft verbatim rather than regenerating it. A faithful adaptation of
// askWorker.js (status + 12s heartbeat + usage + fallback).
//   node successRunner.js <channel> <sourceTs> <inquiryText> <clickerUserId> [preStatusTs]
require("./env");

const { createSlackClient } = require("./slackClient");
const { runSuccess } = require("./mioVaRunner");
const { parsePreview, htmlToText, truncateForSlack } = require("./successPreview");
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

    const { explanation, draft, meta, ok } = parsePreview(answer);
    if (statusTs) await slack.update({ ts: statusTs, text: `✅ *Ready* — ${secs()}s` }).catch(() => {});

    // 1. The explanation — what the colleague actually asked about. This is the
    //    point of the run; the draft is secondary.
    const expl = slackifyLinks(explanation).replace(/\n{3,}/g, "\n\n").trim().slice(0, 11000);
    if (expl) {
      await slack.post({ thread_ts: sourceTs, text: `${mention}${expl}`, blocks: [{ type: "markdown", text: `${mention}${expl}` }] }).catch(() => {});
    }

    // No draft is a legitimate outcome (nothing to work from). Say so and stop.
    if (!ok) {
      if (!expl) await slack.post({ thread_ts: sourceTs, text: `${mention}I couldn't produce anything from that.` }).catch(() => {});
      log("explanation only — no draft produced");
      process.exit(0);
    }

    // 2. Stash first, so both buttons below have something to read.
    //    TWO keys on purpose:
    //      success:draft:<id>   the RAW HubSpot note HTML, filed verbatim, and
    //                           BURNED by the Create Ticket handler.
    //      success:preview:<id> the plain-text rendering for "Show more", kept
    //                           afterwards so the draft stays readable once filed.
    const plain = slackifyLinks(htmlToText(draft));
    const { shown, truncated } = truncateForSlack(plain);
    let stashed = false;
    if (usageId) {
      try {
        const { createStore } = require("./store");
        const path = require("path");
        const s = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
        s.setMeta("success:draft:" + usageId, JSON.stringify({ draft, meta: meta || {}, channel, sourceTs, at: Date.now() }));
        s.setMeta("success:preview:" + usageId, plain.slice(0, 40000));
        s.close();
        stashed = true;
      } catch (e) { log("draft stash failed: " + e.message); }
    }

    // 3. The draft as readable text. The skill emits HubSpot note HTML, which
    //    renders as tag soup in Slack, so this is converted for DISPLAY only —
    //    what gets filed is still the HTML stashed above.
    const previewBlocks = [
      { type: "section", text: { type: "mrkdwn", text: "*📧 Draft preview* — nothing has been written to HubSpot." } },
      { type: "markdown", text: shown },
    ];
    if (truncated && stashed) {
      previewBlocks.push({ type: "actions", elements: [
        { type: "button", text: { type: "plain_text", text: "📄 Show more" }, action_id: "success_show_draft", value: String(usageId) },
      ] });
    }
    await slack.post({ thread_ts: sourceTs, text: "📧 Draft preview", blocks: previewBlocks }).catch(() => {});

    // 4. The commit button. Without a stash there is nothing to file, so we don't
    //    offer a button that would silently do nothing.
    if (stashed) {
      const who = (meta && meta.contactEmail) || "the contact";
      await slack.post({
        thread_ts: sourceTs, text: "Create the ticket?",
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `File this as a ticket for *${who}*, with the draft above as a note?` } },
          { type: "actions", elements: [
            { type: "button", style: "primary", text: { type: "plain_text", text: "🎫 Create Ticket" }, action_id: "success_create_ticket", value: String(usageId) },
          ] },
        ],
      }).catch(() => {});
    } else {
      await slack.post({ thread_ts: sourceTs, text: "⚠️ I couldn't stash the draft, so there's no Create Ticket button. Copy it by hand if you need it filed." }).catch(() => {});
    }
    log(`preview posted (${plain.length} chars${truncated ? ", truncated" : ""}, contact ${(meta && meta.contactEmail) || "unknown"})`);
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
