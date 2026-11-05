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
