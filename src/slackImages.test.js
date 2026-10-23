// src/slackImages.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const si = require("./slackImages");

const img = (id, extra = {}) => ({ id, name: `${id}.png`, mimetype: "image/png", filetype: "png", url_private_download: `https://files/${id}`, size: 1000, ...extra });

test("imageFilesFrom: images only, de-duplicated, at most 4 (the latest), none over 10 MB", () => {
  const msgs = [
    { files: [img("F1"), { id: "F2", mimetype: "application/pdf", url_private: "u" }] },
    { files: [img("F1"), img("F3"), img("F4"), img("F5"), img("F6"), img("BIG", { size: 20e6 })] },
  ];
  assert.deepStrictEqual(si.imageFilesFrom(msgs).map((f) => f.id), ["F3", "F4", "F5", "F6"]);
  assert.deepStrictEqual(si.imageFilesFrom([{}, null]), []);
});

test("downloadImages: safe names, skips failures, prunes day-old files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3img-"));
  try {
    const old = path.join(dir, "old.png");
    fs.writeFileSync(old, "x");
    const past = (Date.now() - 2 * 864e5) / 1000;
    fs.utimesSync(old, past, past);
    const calls = [];
    const download = async (url, token, dest) => {
      calls.push([url, token]);
      if (url.endsWith("BAD")) throw new Error("404");
      fs.writeFileSync(dest, "png");
    };
    const out = await si.downloadImages([img("F1"), img("../evil"), { ...img("BAD"), url: "https://files/BAD" }].map((f) => ({ ...f, url: f.url || f.url_private_download })), { token: "xoxb-test", dir, download });
    assert.deepStrictEqual(out.map((p) => path.basename(p)), ["F1.png", "evil.png"]);
    assert.ok(out.every((p) => path.dirname(p) === dir));
    assert.equal(fs.existsSync(old), false);
    assert.ok(calls.every(([, t]) => t === "xoxb-test"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
