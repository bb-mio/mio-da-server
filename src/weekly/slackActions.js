// Weekly update buttons, registered onto the LIVE server's Bolt app (index.js) so the
// clicks land on its one Socket Mode connection. The Friday drafter (draftWeekly.js)
// only posts the DM; everything a click does happens here.
//
//   register(boltApp, { store, log })
//
// Approve is a link button: Slack opens the prefilled Google Form in Brandon's own
// signed-in browser and he submits it there (the form records his Google sign-in, so
// nothing here submits). The click also marks the draft approved. The feeling picker
// rebuilds that link; Give feedback redrafts the DM in place.
const path = require("path");
const { spawn } = require("child_process");
const { renderBlocks } = require("./weeklyDm");

const weekOf = (body) => {
  const a = body.actions && body.actions[0];
  if (a && a.value && /^\d{6}$/.test(a.value)) return a.value;
  const ctl = ((body.message && body.message.blocks) || []).find((b) => b.block_id === "weekly_controls");
  return ctl && ctl.elements && ctl.elements[0] && ctl.elements[0].value;
};

function register(boltApp, { store, log }) {
  const say = (...a) => (log ? log("[weekly]", ...a) : console.log("[weekly]", ...a));
  const load = (wid) => { try { return JSON.parse(store.getMeta(`weekly:${wid}`) || "null"); } catch { return null; } };
  const save = (wid, rec) => store.setMeta(`weekly:${wid}`, JSON.stringify(rec));
  const redraw = (client, body, rec) => client.chat.update({ channel: body.channel.id, ts: body.message.ts, text: "Weekly update draft", blocks: renderBlocks(rec) });

  boltApp.action("weekly_feeling", async ({ ack, body, client }) => {
    await ack();
    try {
      const wid = weekOf(body), rec = load(wid);
      if (!rec) return;
      const q = rec.questions.find((x) => x.choices);
      rec.answers[q.entryId] = body.actions[0].selected_option.value;
      save(wid, rec);
      await redraw(client, body, rec); // the Approve link now carries the new feeling
    } catch (e) { say("feeling error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
  });

  boltApp.action("weekly_approve", async ({ ack, body, client }) => {
    await ack(); // Slack has already opened the prefilled form
    try {
      const wid = weekOf(body), rec = load(wid);
      if (!rec) return;
      rec.approvedAt = new Date().toISOString();
      save(wid, rec);
      await redraw(client, body, rec);
      say(`approved week ${wid}`);
    } catch (e) { say("approve error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
  });

  boltApp.action("weekly_reopen", async ({ ack }) => { await ack(); });

  boltApp.action("weekly_resuggest", async ({ ack, body, client }) => {
    await ack();
    try {
      await client.views.open({
        trigger_id: body.trigger_id,
        view: {
          type: "modal", callback_id: "weekly_resuggest_modal",
          private_metadata: JSON.stringify({ wid: weekOf(body), channel: body.channel && body.channel.id }),
          title: { type: "plain_text", text: "Feedback on the draft" },
          submit: { type: "plain_text", text: "Redraft" },
          blocks: [{
            type: "input", block_id: "fb",
            label: { type: "plain_text", text: "What should change?" },
            element: { type: "plain_text_input", multiline: true, action_id: "fb_input",
              placeholder: { type: "plain_text", text: "e.g. lead with Karen's quiz build, drop the internal tool names, add that I'm off Monday" } },
          }],
        },
      });
    } catch (e) { say("feedback open error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
  });

  boltApp.view("weekly_resuggest_modal", async ({ ack, view, client }) => {
    await ack();
    try {
      const meta = JSON.parse(view.private_metadata || "{}");
      const feedback = view.state.values.fb.fb_input.value || "";
      say(`redraft week ${meta.wid}: ${feedback.slice(0, 120)}`);
      if (meta.channel) await client.chat.postMessage({ channel: meta.channel, text: "🔁 Redrafting with your notes. The draft above updates in a minute or two." }).catch(() => {});
      const child = spawn(process.execPath, [path.join(__dirname, "draftWeekly.js"), "--resuggest", "--week", meta.wid, "--feedback", feedback],
        { cwd: path.join(__dirname, "..", ".."), env: process.env, stdio: "ignore", detached: true });
      child.unref();
    } catch (e) { say("redraft error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
  });

  say("weekly update handlers registered");
}

module.exports = { register, weekOf };
