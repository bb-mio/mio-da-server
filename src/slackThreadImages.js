// slackThreadImages — download the images people post or forward in Slack so a DA run can see them
// (Brandon, 2026-10-23: "The DA fails at getting screenshots when I forward Slack threads").
// Before this, a thread's images reached the prompt as a file name at most ("[files: image.png]"),
// and the @mention thread's own images not at all.
//
// TOKENS: the bot token (files:read) opens files in channels the app is in, which covers the DA
// channels. Files in other channels, private channels and group DMs need the USER token, and that
// needs the files:read user scope; until it's granted those come back as "couldn't open" with the
// reason, so the DA says so instead of answering as if there were no screenshot.
const fs = require("fs");
const os = require("os");
const path = require("path");

const IMAGE = /^image\/(png|jpe?g|gif|webp)$/i;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

// Pure: the image files in Slack messages, newest message first, de-duplicated by file id. Covers
// files posted on a message and files inside a forwarded/shared message (attachments[].files).
function imageFiles(messages, { max = 8 } = {}) {
  const out = [];
  const seen = new Set();
  const sorted = [...(messages || [])].sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  for (const m of sorted) {
    const files = [...(m.files || []), ...(m.attachments || []).flatMap((a) => a.files || [])];
    for (const f of files) {
      if (!f || !f.id || seen.has(f.id) || !IMAGE.test(f.mimetype || "")) continue;
      seen.add(f.id);
      out.push({ id: f.id, name: f.name || f.title || f.id, mimetype: f.mimetype, size: f.size || 0, url: f.url_private_download || f.url_private, ts: m.ts, user: m.user || m.username || "" });
      if (out.length >= max) return out;
    }
  }
  return out;
}

const extOf = (f) => ((f.mimetype || "").split("/")[1] || "png").replace("jpeg", "jpg");
const destOf = (dir, f) => path.join(dir, `slack-${f.id}.${extOf(f)}`);

// Download each image with the first token that returns real image bytes (a token without access
// gets a 200/403 HTML login page, so the content type is checked, not just the status).
// → { saved: [{ id, path, name, ts, user }], failed: [{ id, name, reason }] }
async function download(files, { tokens = [], dir = path.join(os.tmpdir(), "mioda-slack-img"), fetchImpl = fetch, write = fs.writeFileSync, mkdir = fs.mkdirSync, exists = fs.existsSync, log = () => {} } = {}) {
  const saved = [], failed = [];
  if (!files.length) return { saved, failed };
  try { mkdir(dir, { recursive: true }); } catch {}
  for (const f of files) {
    const dest = destOf(dir, f);
    if (exists(dest)) { saved.push({ id: f.id, path: dest, name: f.name, ts: f.ts, user: f.user }); continue; }
    if (f.size > MAX_FILE_BYTES) { failed.push({ id: f.id, name: f.name, reason: `too large (${Math.round(f.size / 1e6)} MB)` }); continue; }
    if (!f.url) { failed.push({ id: f.id, name: f.name, reason: "no download link on the message" }); continue; }
    let ok = false;
    for (const token of tokens.filter(Boolean)) {
      try {
        const r = await fetchImpl(f.url, { headers: { Authorization: `Bearer ${token}` } });
        if (r.status !== 200 || !/^image\//i.test(r.headers.get("content-type") || "")) continue;
        write(dest, Buffer.from(await r.arrayBuffer()));
        saved.push({ id: f.id, path: dest, name: f.name, ts: f.ts, user: f.user });
        ok = true;
        break;
      } catch (e) { log(`slack image ${f.id}: ${e.message}`); }
    }
    if (!ok) failed.push({ id: f.id, name: f.name, reason: "the DA's Slack access can't open files in that conversation (the user token needs the files:read scope, or the app must be in the channel)" });
  }
  return { saved, failed };
}

const stamp = (ts) => { try { return new Date(Number(ts) * 1000).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET"; } catch { return "?"; } };

// The prompt section. The runner attaches every listed path as an image (src/images.js).
function block({ saved = [], failed = [] } = {}, label = "this Slack thread") {
  const lines = [];
  if (saved.length) {
    lines.push(`== IMAGES POSTED IN ${label.toUpperCase()} (attached below as images; look at each one, they are often the evidence: a statement, an error, the exact screen) ==`);
    for (const s of saved) lines.push(`${s.path}  (${s.name}, posted ${stamp(s.ts)}${s.user ? ` by <@${s.user}>` : ""})`);
  }
  if (failed.length) {
    lines.push(`== ${failed.length} IMAGE(S) IN ${label.toUpperCase()} COULD NOT BE OPENED: say so in your answer and ask for them to be pasted into this thread; do not answer as if they weren't there ==`);
    for (const x of failed) lines.push(`${x.name}: ${x.reason}`);
  }
  return lines.join("\n");
}

module.exports = { imageFiles, download, block, destOf };
