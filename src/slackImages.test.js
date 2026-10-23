// src/slackImages.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");
const { EventEmitter } = require("events");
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
    const old = path.join(dir, "v3img-old.png");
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
    assert.deepStrictEqual(out.map((p) => path.basename(p)), ["v3img-F1.png", "v3img-evil.png"]);
    assert.ok(out.every((p) => path.dirname(p) === dir));
    assert.equal(fs.existsSync(old), false);
    assert.ok(calls.every(([, t]) => t === "xoxb-test"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("imageFilesFrom: only png/jpeg/gif/webp", () => {
  const f = (id, mimetype) => img(id, { mimetype });
  const ids = si.imageFilesFrom([{ files: [f("A", "image/heic"), f("B", "image/svg+xml"), f("C", "image/bmp"), f("D", "image/jpeg"), f("E", "image/webp"), f("G", "image/gif")] }]).map((x) => x.id);
  assert.deepStrictEqual(ids, ["D", "E", "G"]);
});

test("downloadImages: prunes only old v3img- files, leaves other files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3img-"));
  try {
    const past = (Date.now() - 2 * 864e5) / 1000;
    for (const n of ["v3img-x.png", "notes.md"]) {
      fs.writeFileSync(path.join(dir, n), "x");
      fs.utimesSync(path.join(dir, n), past, past);
    }
    await si.downloadImages([img("F1")].map((f) => ({ ...f, url: "u" })), { token: "t", dir, download: async (u, t, d) => fs.writeFileSync(d, "p") });
    assert.equal(fs.existsSync(path.join(dir, "v3img-x.png")), false);
    assert.equal(fs.existsSync(path.join(dir, "notes.md")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("downloadImages: same sanitized name is downloaded and listed once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3img-"));
  try {
    let n = 0;
    const files = [img("evil"), img("../evil")].map((f) => ({ ...f, url: "u" }));
    const out = await si.downloadImages(files, { token: "t", dir, download: async (u, t, d) => { n++; fs.writeFileSync(d, "p"); } });
    assert.equal(n, 1);
    assert.equal(out.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeGet(status, headers, onRes) {
  return (url, opts, cb) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = (e) => req.emit("error", e);
    const r = new PassThrough();
    r.statusCode = status;
    r.headers = headers;
    setImmediate(() => { cb(r); onRes(r); });
    return req;
  };
}

async function dl(get) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3img-"));
  const dest = path.join(dir, "v3img-a.png");
  try {
    const result = await si.httpsDownload("https://files/a", "tok", dest, { get }).then(() => "ok", (e) => e.message);
    return { result, exists: fs.existsSync(dest), body: fs.existsSync(dest) ? fs.readFileSync(dest, "utf8") : null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("httpsDownload: 200 image/png writes the file", async () => {
  const r = await dl(fakeGet(200, { "content-type": "image/png" }, (res) => res.end("PNGDATA")));
  assert.equal(r.result, "ok");
  assert.equal(r.body, "PNGDATA");
});

test("httpsDownload: 302 rejects and leaves no file", async () => {
  const r = await dl(fakeGet(302, { "content-type": "image/png", location: "x" }, (res) => res.end()));
  assert.notEqual(r.result, "ok");
  assert.equal(r.exists, false);
});

test("httpsDownload: 200 text/html rejects and leaves no file", async () => {
  const r = await dl(fakeGet(200, { "content-type": "text/html" }, (res) => res.end("<html>sign in</html>")));
  assert.notEqual(r.result, "ok");
  assert.equal(r.exists, false);
});

test("httpsDownload: a stream error rejects and leaves no file", async () => {
  const r = await dl(fakeGet(200, { "content-type": "image/png" }, (res) => { res.write("PART"); setImmediate(() => res.destroy(new Error("boom"))); }));
  assert.equal(r.result, "boom");
  assert.equal(r.exists, false);
});
