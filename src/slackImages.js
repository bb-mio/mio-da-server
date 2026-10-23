// slackImages: images attached to a V3 question (the mention or its thread), saved
// locally so claude can Read them ("where is this button?"). Needs files:read on the
// V3 bot token. Files older than a day are pruned on each run.
const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");

const MAX_IMAGES = 4;
const MAX_BYTES = 10e6;
const PREFIX = "v3img-";
const DIR = () => process.env.V3_IMAGE_DIR || path.join(os.tmpdir(), "mioda-v3-images");

function imageFilesFrom(messages) {
  const seen = new Set();
  const out = [];
  for (const msg of messages || []) {
    for (const f of (msg && msg.files) || []) {
      if (!f || seen.has(f.id) || !/^image\/(png|jpeg|gif|webp)$/i.test(f.mimetype || "")) continue;
      const url = f.url_private_download || f.url_private;
      if (!url || (f.size && f.size > MAX_BYTES)) continue;
      seen.add(f.id);
      out.push({ id: f.id, name: f.name || f.id, url, filetype: f.filetype || "png" });
    }
  }
  return out.slice(-MAX_IMAGES);
}

// Adapted from escalate.js download(): only a 2xx image body is accepted.
// Slack answers 200 with an HTML sign-in page when files:read is missing, so the
// content type is checked too. Redirects are not followed.
function httpsDownload(url, token, dest, { get = https.get } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let file = null;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      if (!file) return reject(e);
      file.once("close", () => fs.unlink(dest, () => reject(e)));
      file.destroy();
    };
    const req = get(url, { headers: { Authorization: `Bearer ${token}` } }, (r) => {
      const type = String((r.headers && r.headers["content-type"]) || "");
      if (!(r.statusCode >= 200 && r.statusCode < 300) || !/^image\//i.test(type)) {
        r.resume();
        return fail(new Error(`download ${r.statusCode} ${type}`.trim()));
      }
      file = fs.createWriteStream(dest);
      file.on("error", fail);
      r.on("error", fail);
      r.pipe(file);
      file.on("finish", () => file.close(() => {
        if (settled) return;
        settled = true;
        resolve(dest);
      }));
    });
    req.on("error", fail);
    req.setTimeout(15000, () => req.destroy(new Error("download timeout")));
  });
}

async function downloadImages(files, { token, dir = DIR(), download = httpsDownload, now = Date.now() } = {}) {
  if (!files || !files.length) return [];
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (!name.startsWith(PREFIX)) continue;
    try { if (now - fs.statSync(p).mtimeMs > 864e5) fs.rmSync(p, { force: true }); } catch {}
  }
  const out = [];
  const seenDest = new Set();
  for (const f of files) {
    const base = String(f.id).replace(/[^A-Za-z0-9]/g, "") || "image";
    const ext = String(f.filetype || "png").replace(/[^a-z0-9]/gi, "").slice(0, 5) || "png";
    const dest = path.join(dir, `${PREFIX}${base}.${ext}`);
    if (seenDest.has(dest)) continue;
    seenDest.add(dest);
    try { await download(f.url, token, dest); out.push(dest); } catch {}
  }
  return out;
}

module.exports = { imageFilesFrom, downloadImages, httpsDownload, MAX_IMAGES };
