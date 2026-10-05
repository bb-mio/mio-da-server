const test = require("node:test");
const assert = require("node:assert");
const { register, weekOf } = require("./slackActions");

function fakeBolt() {
  const actions = {}, views = {};
  return { actions, views, action: (id, fn) => { actions[id] = fn; }, view: (id, fn) => { views[id] = fn; } };
}
const rec = () => ({ weekId: "202641", monFri: ["2026-10-05", "", "", "", "2026-10-09"], formId: "1FAIpQLSdunTToE7DNvpZvOLVEr7WzUseR-RXeS5R_0QX9GTwnLYaAug",
  questions: [{ entryId: "14735404", text: "😊 How are you feeling this week?", type: 2, choices: ["😄 Great", "🙂 Good", "😐 Okay"], required: true },
              { entryId: "54435907", text: "💻 What did you work on this week?", type: 1, choices: null, required: true }],
  answers: { 14735404: "🙂 Good", 54435907: "Shipped the deploy watch." } });

function setup() {
  const meta = { "weekly:202641": JSON.stringify(rec()) };
  const store = { getMeta: (k) => meta[k], setMeta: (k, v) => { meta[k] = v; } };
  const bolt = fakeBolt();
  register(bolt, { store, log: () => {} });
  const updates = [];
  const client = { chat: { update: async (m) => { updates.push(m); }, postMessage: async () => ({}) }, views: { open: async () => {} } };
  const body = (actions) => ({ actions, channel: { id: "D1" }, message: { ts: "1.1", blocks: [{ block_id: "weekly_controls", elements: [{ value: "202641" }] }] } });
  return { meta, bolt, client, updates, body };
}

test("feeling pick rebuilds the Approve link with the new choice", async () => {
  const { meta, bolt, client, updates, body } = setup();
  await bolt.actions.weekly_feeling({ ack: async () => {}, client, body: body([{ action_id: "weekly_feeling", selected_option: { value: "😄 Great" } }]) });
  assert.equal(JSON.parse(meta["weekly:202641"]).answers["14735404"], "😄 Great");
  const approve = updates[0].blocks.find((b) => b.block_id === "weekly_controls").elements[0];
  assert.equal(new URL(approve.url).searchParams.get("entry.14735404"), "😄 Great");
});

test("approve marks the week approved and leaves a reopen link (the form itself is submitted by Brandon)", async () => {
  const { meta, bolt, client, updates, body } = setup();
  await bolt.actions.weekly_approve({ ack: async () => {}, client, body: body([{ action_id: "weekly_approve", value: "202641" }]) });
  assert.ok(JSON.parse(meta["weekly:202641"]).approvedAt);
  assert.deepEqual(updates[0].blocks.find((b) => b.block_id === "weekly_controls").elements.map((e) => e.action_id), ["weekly_reopen"]);
  assert.equal(weekOf({ actions: [{ value: "202641" }] }), "202641");
});
