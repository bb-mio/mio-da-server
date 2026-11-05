// src/ticketNote.test.js
const test = require("node:test");
const assert = require("node:assert");
const { buildBody, mdToHtml, MAX } = require("./ticketNote");

const draft = "*Summary:* She signed up by mistake. Cancel the $0 trial.\n\n*What we found:*\n• Trial is `in_trial`\n• Nova: https://app.membership.io/nova/resources/users/1\n\n*Suggested reply:*\nHi Bracha,\n\nThanks for flagging this.";

test("heading, caution first, sections, reply marked for review, Slack link", () => {
  const html = buildBody({ draft, trigger: "after the customer's reply on Nov 5, 9:41 PM ET", by: null, caution: "🟠 High value, check before replying: $10.5k spent", review: "Codex: agrees (91)", slackUrl: "https://northresults.slack.com/archives/C1/p123", shots: 2 });
  assert.match(html, /^<p><b>Mio DA · after the customer's reply on Nov 5, 9:41 PM ET · automatic \(after hours\)<\/b><\/p>/);
  assert.ok(html.indexOf("High value") < html.indexOf("Summary"), "caution line comes first");
  assert.match(html, /<b>Suggested reply \(review before sending\):<\/b>/);
  assert.match(html, /<a href="https:\/\/app\.membership\.io\/nova\/resources\/users\/1">/);
  assert.match(html, /Second opinion: Codex: agrees \(91\)/);
  assert.match(html, /2 screenshots attached/);
  assert.match(html, /<a href="https:\/\/northresults\.slack\.com\/archives\/C1\/p123">Slack thread<\/a>/);
});

test("a manual run says who ran it; a timed-out run says so and has no reply section", () => {
  assert.match(buildBody({ draft, trigger: "new ticket", by: "erika" }), /Mio DA · new ticket · run by erika/);
  const t = buildBody({ draft: "*Root cause:* not yet confirmed", trigger: "new ticket", timedOut: true });
  assert.match(t, /Timed out: partial findings/);
  assert.doesNotMatch(t, /Suggested reply \(review/);
});

test("HTML is escaped; long answers are cut with a pointer to Slack", () => {
  assert.equal(mdToHtml("a <b>&"), "<p>a &lt;b&gt;&amp;</p>");
  const long = buildBody({ draft: "x".repeat(MAX * 2), trigger: "new ticket", slackUrl: "https://s/p1" });
  assert.ok(long.length <= MAX);
  assert.match(long, /full answer in the <a href="https:\/\/s\/p1">Slack thread<\/a>/);
});

const { write } = require("./ticketNote");
const fakeHs = (over = {}) => ({ uploads: [], notes: [], async uploadPrivateFile(f) { this.uploads.push(f.path); return `f${this.uploads.length}`; }, async createNote(n) { this.notes.push(n); return { id: "N1" }; }, ...over });

test("uploads screenshots privately, then one note with them attached", async () => {
  const hs = fakeHs();
  const r = await write({ hubspot: hs, ticket: { id: "9", senderEmail: "" }, draft: "*Summary:* x", trigger: "new ticket", images: [{ path: "/tmp/a.png" }, { path: "/tmp/b.png" }], env: {} });
  assert.deepEqual(hs.uploads, ["/tmp/a.png", "/tmp/b.png"]);
  assert.deepEqual(hs.notes[0].attachmentIds, ["f1", "f2"]);
  assert.equal(hs.notes[0].ticketId, "9");
  assert.deepEqual(r, { ok: true, noteId: "N1", attached: 2, failedUploads: 0 });
});

test("a failed upload still writes the note and says so; a failed note is reported, not thrown", async () => {
  const hs = fakeHs({ async uploadPrivateFile() { throw new Error("HubSpot file upload 403"); } });
  const r = await write({ hubspot: hs, ticket: { id: "9" }, draft: "x", trigger: "new ticket", images: [{ path: "/tmp/a.png" }], env: {} });
  assert.equal(r.ok, true);
  assert.match(hs.notes[0].body, /screenshots in the Slack thread/);
  const bad = await write({ hubspot: fakeHs({ async createNote() { throw new Error("HubSpot 500"); } }), ticket: { id: "9" }, draft: "x", trigger: "new ticket", env: {} });
  assert.deepEqual(bad, { ok: false, error: "HubSpot 500" });
});

test("AUTO_DA=dry and DA_TICKET_NOTES=0 write nothing", async () => {
  const hs = fakeHs();
  assert.equal((await write({ hubspot: hs, ticket: { id: "9" }, draft: "x", trigger: "new ticket", env: { AUTO_DA: "dry" } })).dry, true);
  assert.equal((await write({ hubspot: hs, ticket: { id: "9" }, draft: "x", trigger: "new ticket", env: { DA_TICKET_NOTES: "0" } })).skipped, true);
  assert.equal(hs.notes.length + hs.uploads.length, 0);
});

const { plainReview } = require("./ticketNote");

test("the poller's on-shift draft is labelled automatic; the reviewer's Slack block becomes plain text", () => {
  assert.match(buildBody({ draft, trigger: "new ticket", auto: "automatic" }), /<b>Mio DA · new ticket · automatic<\/b>/);
  const block = "🧪 *Codex second opinion:* ✅ agrees (91/100)\nThe trial state is `in_trial`, as claimed.";
  assert.equal(plainReview(block), "Codex: ✅ agrees (91/100)\nThe trial state is `in_trial`, as claimed.");
  assert.match(buildBody({ draft, trigger: "new ticket", review: plainReview(block) }), /Second opinion: Codex: ✅ agrees \(91\/100\)<br>The trial state/);
  assert.equal(plainReview("🧪 _Codex second opinion unavailable (timeout). The answer above is unreviewed._"), "Codex second opinion unavailable (timeout). The answer above is unreviewed.");
  assert.equal(plainReview("• _Not ruled out:_ a cached login"), "• Not ruled out: a cached login");
  assert.equal(plainReview(""), "");
});
