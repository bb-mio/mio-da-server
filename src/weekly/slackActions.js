// Weekly check-in Slack interactions, registered onto the LIVE server's Bolt app
// (index.js) so button clicks land on the one Socket Mode connection. The
// scheduled drafter (draftWeekly.js) only POSTS the draft; approval/resuggest
// must be handled here, in the running process.
//
//   register(boltApp, { store, log })
//
// Approve → write the approved answers file and hand off to Lattice via
// WEEKLY_SUBMIT_CMD (the main Mac holds the authed Lattice session). The command
// may contain {FILE}, replaced with the approved answers path.
const fs = require("fs");
const path = require("path");
const { exec, spawn } = require("child_process");

const DATA_DIR = path.join(__dirname, "..", "..", "data", "weekly");

function register(boltApp, { store, log }) {
  const say = (...a) => (log ? log("[weekly]", ...a) : console.log("[weekly]", ...a));

  // Feeling select — no-op ack; its value is read from message state on Approve.
  boltApp.action("weekly_feeling", async ({ ack }) => { await ack(); });

  boltApp.action("weekly_approve", async ({ ack, body, client }) => {
    await ack();
    try {
      const wid = body.actions[0].value;
      const channel = body.channel && body.channel.id;
      const msgTs = body.message && body.message.ts;
      const raw = store.getMeta && store.getMeta(`weekly:${wid}`);
      if (!raw) {
        await client.chat.postEphemeral({ channel, user: body.user.id, text: "That draft expired. Re-run the weekly drafter to regenerate it." }).catch(() => {});
        return;
      }
      const record = JSON.parse(raw);

      // Feeling (1–5) is required for the Lattice sentiment.
      let feeling = null;
      try { feeling = Number(body.state.values.weekly_feeling_block.weekly_feeling.selected_option.value); } catch {}
      if (!feeling) {
        await client.chat.postEphemeral({ channel, user: body.user.id, text: "Pick your 1–5 feeling first, then Approve & submit." }).catch(() => {});
        return;
      }

      fs.mkdirSync(DATA_DIR, { recursive: true });
      const file = path.join(DATA_DIR, `approved-${wid}.json`);
      fs.writeFileSync(file, JSON.stringify({
        answers: record.answers, sentiment_score: feeling, sentiment_answer: null, public: false,
      }, null, 2));
      say(`approved week ${wid} (feeling ${feeling}) by ${body.user.id}`);

      const cmd = process.env.WEEKLY_SUBMIT_CMD;
      if (!cmd) {
        // Transport not wired yet: save + tell Brandon the manual one-liner.
        await client.chat.update({
          channel, ts: msgTs, text: "Approved (submit not wired yet)",
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: `✅ *Approved* (feeling ${feeling}). Answers saved on the Air.` } },
            { type: "context", elements: [{ type: "mrkdwn", text: `Submit transport not configured. Run on the main Mac:\n\`\`\`cd ~/Documents/Projects/TicketSummary && python3 src/lattice_submit.py --answers <copy of ${path.basename(file)}> --submit\`\`\`` }] },
          ],
        }).catch(() => {});
        return;
      }

      await client.chat.update({ channel, ts: msgTs, text: "Submitting…",
        blocks: [{ type: "section", text: { type: "mrkdwn", text: `⏳ *Submitting to Lattice* (feeling ${feeling})…` } }] }).catch(() => {});

      const full = cmd.replace(/\{FILE\}/g, file);
      exec(full, { timeout: 5 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 }, async (err, stdout, stderr) => {
        const tail = String(stdout + "\n" + stderr).trim().split("\n").slice(-4).join("\n").slice(0, 800);
        if (err) {
          say(`submit failed for ${wid}: ${err.message}`);
          await client.chat.update({ channel, ts: msgTs, text: "Submit failed",
            blocks: [{ type: "section", text: { type: "mrkdwn", text: `❌ *Submit failed* for week ${wid}.\n\`\`\`${tail || err.message}\`\`\`` } }] }).catch(() => {});
          return;
        }
        say(`submitted week ${wid}`);
        await client.chat.update({ channel, ts: msgTs, text: "Submitted to Lattice",
          blocks: [{ type: "section", text: { type: "mrkdwn", text: `✅ *Submitted to Lattice* (feeling ${feeling}).` } },
                   ...(tail ? [{ type: "context", elements: [{ type: "mrkdwn", text: tail }] }] : [])] }).catch(() => {});
      });
    } catch (e) { say("approve handler error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
  });

  boltApp.action("weekly_resuggest", async ({ ack, body, client }) => {
    await ack();
    try {
      const wid = body.actions[0].value;
      await client.views.open({
        trigger_id: body.trigger_id,
        view: {
          type: "modal", callback_id: "weekly_resuggest_modal",
          private_metadata: JSON.stringify({ wid, channel: body.channel && body.channel.id, ts: body.message && body.message.ts }),
          title: { type: "plain_text", text: "Revise draft" },
          submit: { type: "plain_text", text: "Regenerate" },
          blocks: [{
            type: "input", block_id: "fb",
            label: { type: "plain_text", text: "What should change?" },
            element: { type: "plain_text_input", multiline: true, action_id: "fb_input",
              placeholder: { type: "plain_text", text: "e.g. drop the internal tool names, lead with the enterprise wins, shorten challenges…" } },
          }],
        },
      });
    } catch (e) { say("resuggest open error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
  });

  boltApp.view("weekly_resuggest_modal", async ({ ack, view, body, client }) => {
    await ack();
    try {
      const meta = JSON.parse(view.private_metadata || "{}");
      const feedback = view.state.values.fb.fb_input.value || "";
      say(`resuggest week ${meta.wid}: ${feedback.slice(0, 120)}`);
      if (meta.channel) {
        await client.chat.postMessage({ channel: meta.channel, text: "🔁 Revising the draft with your notes…" }).catch(() => {});
      }
      const child = spawn(process.execPath,
        [path.join(__dirname, "draftWeekly.js"), "--resuggest", "--week", meta.wid, "--feedback", feedback],
        { cwd: path.join(__dirname, "..", ".."), env: process.env, stdio: "inherit", detached: true });
      child.unref();
    } catch (e) { say("resuggest submit error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
  });

  say("weekly check-in handlers registered");
}

module.exports = { register };
