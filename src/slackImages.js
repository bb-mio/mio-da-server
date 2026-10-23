// slackImages: images attached to a V3 question (the mention or its thread), saved
// locally so claude can Read them ("where is this button?"). Needs files:read on the
// V3 bot token. Files older than a day are pruned on each run.
const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");

const MAX_IMAGES = 4;
const MAX_BYTES = 10e6;
const DIR = () => process.env.V3_IMAGE_DIR || path.join(os.tmpdir(), "mioda-v3-images");

function imageFilesFrom(messages) {
  const seen = new Set();
  const out = [];
  for (const msg of messages || []) {
    for (const f of (msg && msg.files) || []) {
      if (!f || seen.has(f.id) || !/^image\//i.test(f.mimetype || "")) continue;
      const url = f.url_private_download || f.url_private;
      if (!url || (f.size && f.size > MAX_BYTES)) continue;
      seen.add(f.id);
      out.push({ id: f.id, name: f.name || f.id, url, filetype: f.filetype || "png" });
    }
  }
  return out.slice(-MAX_IMAGES);
}

// Same as escalate.js download(): Slack's private file URLs take the bot token.
function httpsDownload(url, token, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    https.get(url, { headers: { Authorization: `Bearer ${token}` } }, (r) => {
      if (r.statusCode >= 400) { file.close(); fs.unlink(dest, () => {}); return reject(new Error("download " + r.statusCode)); }
      r.pipe(file);
      file.on("finish", () => file.close(() => resolve(dest)));
    }).on("error", (e) => { file.close(); fs.unlink(dest, () => {}); reject(e); });
  });
}

async function downloadImages(files, { token, dir = DIR(), download = httpsDownload, now = Date.now() } = {}) {
  if (!files || !files.length) return [];
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    try { if (now - fs.statSync(p).mtimeMs > 864e5) fs.rmSync(p, { force: true }); } catch {}
  }
  const out = [];
  for (const f of files) {
    const base = String(f.id).replace(/[^A-Za-z0-9]/g, "") || "image";
    const ext = String(f.filetype || "png").replace(/[^a-z0-9]/gi, "").slice(0, 5) || "png";
    const dest = path.join(dir, `${base}.${ext}`);
    try { await download(f.url, token, dest); out.push(dest); } catch {}
  }
  return out;
}

module.exports = { imageFilesFrom, downloadImages, MAX_IMAGES };
