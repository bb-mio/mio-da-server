const test = require("node:test");
const assert = require("node:assert");
const { buildCommunityBlocks, handleCommunityEvent } = require("./community");
const watch = require("./communityWatch");

const base = { id: "9KP2ayMJO0", title: "Where does Hub welcome email send?", author: "Ginny Gane", body: "Where does the automatic welcome email send the new member?", spaceName: "🖥️ Your Questions", url: "https://community.membership.io/discussions/9KP2ayMJO0/x" };
const actions = (blocks) => (blocks.find((b) => b.type === "actions") || {}).elements || [];
const contexts = (blocks) => blocks.filter((b) => b.type === "context").map((b) => b.elements.map((e) => e.text).join(" ")).join("\n");

test("card carries a Full message button bound to the post hash", () => {
  const b = buildCommunityBlocks(base);
  const btn = actions(b).find((e) => e.action_id === "show_post_body");
  assert.ok(btn, "expected a show_post_body button");
  assert.strictEqual(btn.value, "9KP2ayMJO0");
  // the existing buttons must survive
  assert.ok(actions(b).some((e) => e.action_id === "ask_da"));
  assert.ok(actions(b).some((e) => e.url === base.url));
});

test("card shows the member's email when we could resolve one", () => {
  assert.match(contexts(buildCommunityBlocks({ ...base, authorEmail: "ginnygane@gmail.com" })), /📧 ginnygane@gmail.com/);
});

test("card omits the email line entirely when there is none", () => {
  const text = contexts(buildCommunityBlocks(base));
  assert.ok(!/📧/.test(text), "should not render an empty email line");
  assert.match(text, /👤 Ginny Gane/);
});

test("alert text includes the replier's email for escalation", () => {
  const alert = { kind: "reply", slackId: "U1", actorName: "Ginny Gane", actorEmail: "ginnygane@gmail.com", body: "thanks!", postHash: "p", slug: "s", commentHash: "c", replyHash: "r" };
  assert.match(watch.alertText(alert), /📧 ginnygane@gmail.com/);
  delete alert.actorEmail;
  assert.ok(!/📧/.test(watch.alertText(alert)));
});

test("posting a card stashes the full body for the modal and resolves the email", async () => {
  const meta = new Map(), threads = new Map();
  const store = {
    get: (s, id) => threads.get(`${s}:${id}`), set: (s, id, ts) => threads.set(`${s}:${id}`, ts),
    getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v), mark: () => {}, has: () => false,
  };
  let sentBlocks = null;
  const slack = { post: async (m) => { sentBlocks = m.attachments[0].blocks; return { ts: "T1" }; } };
  const directory = { emailFor: async (h) => (h === "GINNYHASH" ? "ginnygane@gmail.com" : null) };
  await handleCommunityEvent({ type: "post", ...base, authorHash: "GINNYHASH" }, { slack, store, directory });
  assert.strictEqual(meta.get("cbody:9KP2ayMJO0"), base.body);
  assert.match(contexts(sentBlocks), /📧 ginnygane@gmail.com/);
});

test("Space colours: each listed Space gets its bar, others stay white", () => {
  const { spaceColor } = require("./community");
  assert.strictEqual(spaceColor(24313), "#7C3AED"); // What's Happening — purple
  assert.strictEqual(spaceColor(170), "#14B8A6");   // Product Updates  — teal
  assert.strictEqual(spaceColor(171), "#EAB308");   // Feedback         — yellow
  assert.strictEqual(spaceColor(26571), "#F97316"); // Affiliate        — orange
  assert.strictEqual(spaceColor(36584), "#3B82F6"); // Bootcamp         — blue
  assert.strictEqual(spaceColor(169), "#FFFFFF");   // Your Questions   — unchanged
  assert.strictEqual(spaceColor(32227), "#FFFFFF"); // VIP Room         — unlisted
  assert.strictEqual(spaceColor(undefined), "#FFFFFF");
});

test("a silently-watched person is mirrored but never @mentioned", () => {
  const MAP = { "351632270": "U07EHN238HZ", "347189653": "" }; // Brandon pings, Karleigh silent
  const reply = { hash: "r1", audienceId: "999", authorName: "Ginny Gane", bodyText: "thanks!", createdAt: "2026-08-05T12:00:00Z" };

  const silent = watch.classifyReply(reply, { hash: "c1", audienceId: "347189653", authorName: "Karleigh @ Membership.io" }, MAP);
  assert.ok(silent, "a silently-watched comment should still produce an alert");
  assert.strictEqual(silent.slackId, "");
  const text = watch.alertText(silent);
  assert.ok(!/<@/.test(text), `should not @mention anyone: ${text}`);
  assert.match(text, /Ginny Gane\* replied to Karleigh @ Membership\.io's comment/);
  assert.match(text, /thanks!/); // the contents still come through

  const pinged = watch.classifyReply(reply, { hash: "c2", audienceId: "351632270", authorName: "Brandon" }, MAP);
  assert.match(watch.alertText(pinged), /<@U07EHN238HZ> — \*Ginny Gane\* replied to your comment/);
});

test("someone not in the watch map at all is still ignored", () => {
  const MAP = { "347189653": "" };
  assert.strictEqual(watch.classifyReply(
    { hash: "r1", audienceId: "999", authorName: "X", bodyText: "hi", createdAt: "2026-08-05T12:00:00Z" },
    { hash: "c1", audienceId: "555555", authorName: "Nobody" }, MAP), null);
});
