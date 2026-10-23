const test = require("node:test");
const assert = require("node:assert");
const { parsePermalinks, formatThread } = require("./slackReader");

test("parses a plain permalink into channel + ts", () => {
  const [l] = parsePermalinks("https://northresults.slack.com/archives/CMDJGUG6B/p1784219706739779");
  assert.equal(l.channel, "CMDJGUG6B");
  assert.equal(l.ts, "1784219706.739779");
  assert.equal(l.threadTs, "1784219706.739779");
  assert.equal(l.workspace, "northresults");
});

test("a link to a reply reads the PARENT thread", () => {
  const [l] = parsePermalinks(
    "https://northresults.slack.com/archives/CMDJGUG6B/p1784999999123456?thread_ts=1784219706.739779&cid=CMDJGUG6B"
  );
  assert.equal(l.ts, "1784999999.123456");
  assert.equal(l.threadTs, "1784219706.739779", "should climb to the thread root");
});

test("handles Slack's <url|label> wrapping without swallowing the label", () => {
  const [l] = parsePermalinks("see <https://x.slack.com/archives/C123ABC/p1770908125050419|this thread>");
  assert.equal(l.channel, "C123ABC");
  assert.equal(l.ts, "1770908125.050419");
});

test("dedupes links that resolve to the same thread", () => {
  const links = parsePermalinks(`
    https://x.slack.com/archives/C1/p1784219706739779
    https://x.slack.com/archives/C1/p1784219706739779
    https://x.slack.com/archives/C1/p1784999999123456?thread_ts=1784219706.739779
  `);
  assert.equal(links.length, 1);
});

test("finds multiple distinct threads", () => {
  const links = parsePermalinks("a https://x.slack.com/archives/C1/p1111111111111111 b https://x.slack.com/archives/C2/p2222222222222222");
  assert.equal(links.length, 2);
  assert.deepEqual(links.map((l) => l.channel), ["C1", "C2"]);
});

test("ignores non-permalink slack urls", () => {
  assert.equal(parsePermalinks("https://northresults.slack.com/archives/CMDJGUG6B").length, 0);
  assert.equal(parsePermalinks("https://api.slack.com/methods/conversations.replies").length, 0);
});

test("formatThread renders author, time and files, and truncates", () => {
  const thread = { messages: [
    { at: "2026-07-16 12:35", who: "Sylvia Kerali", text: "hello there", files: [] },
    { at: "2026-07-16 12:58", who: "Brandon B", text: "hi", files: ["shot.png"] },
  ] };
  const out = formatThread(thread);
  assert.match(out, /\[2026-07-16 12:35\] Sylvia Kerali: hello there/);
  assert.match(out, /\[files: shot\.png\]/);
  assert.match(formatThread(thread, { maxChars: 20 }), /… \(truncated\)$/);
});

const { messageText } = require("./slackReader");

test("messageText reads a rich CARD body, not just the one-line header", () => {
  // Shape of a DA findings post: header in text, real content in blocks.
  const m = {
    text: ":mag: *Mio DA — findings*",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "*Root cause:* unguarded row lookup" } },
      { type: "context", elements: [{ type: "mrkdwn", text: "Confidence: High" }] },
    ],
  };
  const out = messageText(m);
  assert.match(out, /Root cause/);
  assert.match(out, /Confidence: High/);
});

test("messageText reads a forwarded message's attachment", () => {
  const m = { text: "<@U0AV0N4KMJR>", attachments: [{ author_name: "Kelsey Moss", text: "only 25 contacts at a time" }] };
  const out = messageText(m);
  assert.match(out, /Kelsey Moss/);
  assert.match(out, /25 contacts/);
});

test("messageText dedupes the attachment text vs blocks overlap", () => {
  const body = "Hi team, bulk edit is capped at 25";
  const m = { text: "", attachments: [{ text: body, blocks: [{ type: "section", text: { type: "mrkdwn", text: body } }] }] };
  assert.equal(messageText(m).split(body).length - 1, 1, "body should appear exactly once");
});

test("messageText survives empty/odd messages", () => {
  assert.equal(messageText({}), "");
  assert.equal(messageText({ text: "", blocks: [], attachments: [] }), "");
  assert.equal(messageText({ text: "plain" }), "plain");
});

test("a forwarded thread's screenshots come along: downloaded, listed, or reported as unreadable", async () => {
  const { fetchLinkedSlackThreads } = require("./slackReader");
  const raw = [{ ts: "1792779729.682449", user: "U1", text: "cant locate his account", files: [{ id: "F0CBR211JJE", name: "image.png", mimetype: "image/png" }] }];
  const reader = {
    fetchThread: async ({ channel, threadTs }) => ({ channel, threadTs, raw, messages: [{ ts: raw[0].ts, at: "2026-10-23 14:22", who: "Rashid", text: raw[0].text, files: ["image.png"] }] }),
    downloadImages: async (msgs) => ({ saved: [{ id: "F0CBR211JJE", path: "/tmp/mioda-slack-img/slack-F0CBR211JJE.png", name: "image.png", ts: msgs[0].ts, user: "U1" }], failed: [] }),
  };
  const out = await fetchLinkedSlackThreads("see https://northresults.slack.com/archives/C09PUA2AK6G/p1792779729682449", reader, () => {});
  assert.match(out, /cant locate his account/);
  assert.match(out, /IMAGES POSTED IN THE FORWARDED THREAD/);
  assert.match(out, /\/tmp\/mioda-slack-img\/slack-F0CBR211JJE\.png/);

  reader.downloadImages = async () => ({ saved: [], failed: [{ id: "F0CBR211JJE", name: "image.png", reason: "needs files:read" }] });
  const out2 = await fetchLinkedSlackThreads("https://northresults.slack.com/archives/C09PUA2AK6G/p1792779729682449", reader, () => {});
  assert.match(out2, /1 IMAGE\(S\) IN THE FORWARDED THREAD COULD NOT BE OPENED/);

  delete reader.downloadImages; // an old reader without the method still works
  const out3 = await fetchLinkedSlackThreads("https://northresults.slack.com/archives/C09PUA2AK6G/p1792779729682449", reader, () => {});
  assert.doesNotMatch(out3, /IMAGES/);
});
