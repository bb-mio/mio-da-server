const test = require("node:test");
const assert = require("node:assert");
const { imageFiles, download, block } = require("./slackThreadImages");

const msgs = [
  { ts: "1792779729.682449", user: "U1", text: "here's the ticket" },
  { ts: "1792781644.854249", user: "U252RG108", files: [{ id: "F0CBR211JJE", name: "image.png", mimetype: "image/png", size: 217500, url_private_download: "https://files.slack.com/F0CBR211JJE/download/image.png" }] },
  // a forwarded message carries its files inside attachments[]
  { ts: "1792782080.006849", user: "U01J778FHR9", attachments: [{ is_share: true, files: [{ id: "F0CCKLCJN56", name: "image.png", mimetype: "image/png", size: 141300, url_private_download: "https://files.slack.com/F0CCKLCJN56/download/image.png" }] }] },
  { ts: "1792781000.000001", user: "U1", files: [{ id: "F0PDF", name: "invoice.pdf", mimetype: "application/pdf" }, { id: "F0CBR211JJE", name: "dupe.png", mimetype: "image/png" }] },
];

test("images come from posted and forwarded messages, newest first, once each; other files are ignored", () => {
  const f = imageFiles(msgs);
  assert.deepEqual(f.map((x) => x.id), ["F0CCKLCJN56", "F0CBR211JJE"]);
  assert.equal(f[0].user, "U01J778FHR9");
  assert.equal(imageFiles(msgs, { max: 1 }).length, 1);
  assert.deepEqual(imageFiles([]), []);
});

const res = (status, type, body = "x") => ({ status, headers: { get: () => type }, arrayBuffer: async () => Buffer.from(body) });

test("the first token that returns real image bytes wins; an HTML login page is not an image", async () => {
  const written = {};
  const seen = [];
  const fetchImpl = async (url, { headers }) => { seen.push(headers.Authorization); return headers.Authorization === "Bearer bot" ? res(200, "text/html; charset=utf-8", "<html>") : res(200, "image/png", "PNG"); };
  const got = await download(imageFiles(msgs, { max: 1 }), { tokens: ["bot", "user"], dir: "/tmp/x", fetchImpl, write: (p, b) => (written[p] = String(b)), mkdir: () => {}, exists: () => false });
  assert.deepEqual(seen, ["Bearer bot", "Bearer user"]);
  assert.equal(got.saved.length, 1);
  assert.equal(got.saved[0].id, "F0CCKLCJN56");
  assert.equal(written["/tmp/x/slack-F0CCKLCJN56.png"], "PNG");
});

test("a file no token can open is reported with the reason, so the DA says so instead of ignoring it", async () => {
  const got = await download(imageFiles(msgs), { tokens: ["bot", "user"], dir: "/tmp/x", fetchImpl: async () => res(403, "text/html"), write: () => { throw new Error("must not write"); }, mkdir: () => {}, exists: () => false });
  assert.equal(got.saved.length, 0);
  assert.equal(got.failed.length, 2);
  assert.match(got.failed[0].reason, /files:read/);
  const b = block(got, "the forwarded thread");
  assert.match(b, /2 IMAGE\(S\) IN THE FORWARDED THREAD COULD NOT BE OPENED/);
  assert.match(b, /ask for them to be pasted/);
});

test("an image already downloaded is reused without another request", async () => {
  const got = await download(imageFiles(msgs, { max: 1 }), { tokens: ["bot"], dir: "/tmp/x", fetchImpl: async () => { throw new Error("no fetch"); }, mkdir: () => {}, exists: () => true });
  assert.equal(got.saved[0].path, "/tmp/x/slack-F0CCKLCJN56.png");
});

test("the prompt block lists each saved image's path (the runner attaches those) with who and when", () => {
  const b = block({ saved: [{ id: "F1", path: "/tmp/x/slack-F1.png", name: "statement.png", ts: "1792781644.854249", user: "U252RG108" }] });
  assert.match(b, /IMAGES POSTED IN THIS SLACK THREAD \(attached below as images/);
  assert.match(b, /\/tmp\/x\/slack-F1\.png {2}\(statement\.png, posted Oct 23, 2:54 PM ET by <@U252RG108>\)/);
  assert.equal(block({}), "");
});
