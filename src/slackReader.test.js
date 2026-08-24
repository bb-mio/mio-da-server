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
