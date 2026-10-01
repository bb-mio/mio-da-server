const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { findVideoSources, pickFrames, parseSrt, formatTranscript, parseTime, fmtTime, assertSafeUrl, slackFileId } = require("./watchVideo");

test("sources: Slack-wrapped Loom, hosted links, direct files; not ordinary links", () => {
  const text = "Forwarded from Brittani: need help segmenting <https://www.loom.com/share/07f82f80b09f400dbfc17d5d1587d6f1|loom.com/share/…> "
    + "also https://youtu.be/abc123. and https://drive.google.com/file/d/1AbC/view?usp=sharing "
    + "see https://help.membership.io/segments and https://hub-x.membership.io/page/AbC "
    + "and https://cdn.example.com/rec.mov?sig=1";
  assert.deepEqual(findVideoSources(text, { max: 10 }), [
    "https://www.loom.com/share/07f82f80b09f400dbfc17d5d1587d6f1",
    "https://youtu.be/abc123",
    "https://drive.google.com/file/d/1AbC/view?usp=sharing",
    "https://cdn.example.com/rec.mov?sig=1",
  ]);
  assert.deepEqual(findVideoSources("watch [this](https://www.loom.com/share/abc-def-0123) please"), ["https://www.loom.com/share/abc-def-0123"]);
  assert.deepEqual(findVideoSources("no video here https://vidyard.com/pricing"), []);
  assert.equal(findVideoSources("a b c https://www.loom.com/share/1 https://www.loom.com/share/2 https://www.loom.com/share/3 https://www.loom.com/share/4").length, 3);
});

test("sources: local video files only from the temp dir", () => {
  const f = path.join(os.tmpdir(), `hs-1-2-${process.pid}.mov`);
  fs.writeFileSync(f, "x");
  try {
    assert.deepEqual(findVideoSources(`== ATTACHMENTS ==\nscreen.mov: ${f}\n`), [f]);
    assert.deepEqual(findVideoSources("look at /Users/brandon/.ssh/id.mp4 and /etc/x.mov"), []);
  } finally { fs.unlinkSync(f); }
});

test("slack files: id from slack:F…, files.slack.com, and permalinks", () => {
  assert.equal(slackFileId("slack:F0ABCDEF12"), "F0ABCDEF12");
  assert.equal(slackFileId("https://files.slack.com/files-pri/T0J5WJFQT-F0ABCDEF12/screen.mov"), "F0ABCDEF12");
  assert.equal(slackFileId("https://northresults.slack.com/files/U07EHN238HZ/F0ABCDEF12/screen.mov"), "F0ABCDEF12");
  assert.equal(slackFileId("https://www.loom.com/share/abc"), null);
});

test("urls: private network refused, public allowed", () => {
  for (const u of ["http://localhost:8795/x.mp4", "http://127.0.0.1/a.mp4", "http://10.0.0.5/a.mp4", "http://192.168.1.2/a.mp4", "http://100.80.206.78:8795/a.mp4", "http://169.254.169.254/latest", "http://mio-air.ts.net/a.mp4", "http://[::1]/a.mp4", "file:///etc/passwd"]) {
    assert.throws(() => assertSafeUrl(u), u);
  }
  assert.ok(assertSafeUrl("https://www.loom.com/share/abc"));
  assert.ok(assertSafeUrl("https://8.8.8.8/a.mp4"));
});

test("time: parse and format", () => {
  assert.equal(parseTime("65"), 65);
  assert.equal(parseTime("1:05"), 65);
  assert.equal(parseTime("0:01:05.5"), 65.5);
  assert.throws(() => parseTime("1m5s"));
  assert.equal(fmtTime(65), "01:05");
  assert.equal(fmtTime(3725), "1:02:05");
});

// Synthetic 160x90 thumbnails replaying the change profile measured on Brittani's Loom:
// idle, a page change with a 2-step load, typing, a cursor, and a final change.
const W = 160 * 90;
const shade = (v) => Buffer.alloc(W, v);
const paint = (base, from, count, v = 255) => { const b = Buffer.from(base); for (let k = from; k < from + count; k++) b[k] = v; return b; };

test("frames: idle collapses, page loads settle, typing kept, cursor ignored, last state kept", () => {
  const A = shade(20), B = shade(150), C = shade(230);
  const thumbs = [];
  for (let i = 0; i < 10; i++) thumbs.push(A);           // 0-9 idle
  thumbs.push(shade(70), shade(110), B);                 // 10-12 page loading in steps
  thumbs.push(paint(B, 5000, 4), paint(B, 7000, 4));     // 13-14 cursor moving (4 px)
  for (let i = 0; i < 3; i++) thumbs.push(B);            // 15-17 idle
  thumbs.push(paint(B, 0, 60), paint(B, 0, 120));        // 18-19 typing into a field (0.4%, 0.8%)
  for (let i = 0; i < 5; i++) thumbs.push(paint(B, 0, 120));
  thumbs.push(C);                                        // 25 final page
  const picks = pickFrames(thumbs, { interval: 1, maxFrames: 24 });
  assert.deepEqual(picks.map((p) => p.t), [0, 12, 19, 25]);
});

test("frames: a webcam bubble that never stops moving is masked out", () => {
  const base = shade(200);
  const thumbs = [];
  for (let i = 0; i < 40; i++) {
    let f = paint(base, 13000, 600, i % 2 ? 40 : 120);   // bubble region flickers every sample (4%)
    if (i >= 20) f = paint(f, 0, 300, 0);                // one real change at 20 (a toast, 2%)
    thumbs.push(f);
  }
  assert.deepEqual(pickFrames(thumbs, { interval: 1 }).map((p) => p.t), [0, 20]);
});

test("frames: cap keeps first, last, and the biggest changes", () => {
  const thumbs = [];
  let f = shade(30);
  for (let i = 0; i < 30; i++) { f = paint(f, i * 450, 200 + 5 * i); thumbs.push(f); } // a new region every sample, growing
  const picks = pickFrames(thumbs, { interval: 1, maxFrames: 6 });
  assert.equal(picks.length, 6);
  assert.equal(picks[0].t, 0);
  assert.equal(picks[picks.length - 1].t, 29);
  assert.deepEqual(picks.map((p) => p.t), [...picks.map((p) => p.t)].sort((a, b) => a - b));
});

test("frames: a static screen with talking gives one frame", () => {
  const thumbs = Array.from({ length: 120 }, () => shade(50));
  assert.deepEqual(pickFrames(thumbs, { interval: 1 }).map((p) => p.t), [0]);
});

test("transcript: whisper SRT, non-speech markers dropped, rolling captions deduped", () => {
  const srt = "1\n00:00:00,000 --> 00:00:06,800\n Hi there, we're having a little issue\n\n2\n00:00:06,800 --> 00:00:12,640\n[BLANK_AUDIO]\n\n3\n00:00:12,640 --> 00:00:18,880\n in here all segmented\n";
  assert.deepEqual(parseSrt(srt).map((s) => [s.start, s.text]), [[0, "Hi there, we're having a little issue"], [12.64, "in here all segmented"]]);
  const rolling = "1\n00:00:01,000 --> 00:00:03,000\nfirst line\n\n2\n00:00:03,000 --> 00:00:05,000\nfirst line\nsecond line\n\n3\n00:01:05,000 --> 00:01:07,000\nsecond line\nthird line\n";
  const segs = parseSrt(rolling);
  assert.deepEqual(segs.map((s) => s.text), ["first line", "second line", "third line"]);
  assert.equal(formatTranscript(segs), "[00:01] first line second line\n[01:05] third line");
});
