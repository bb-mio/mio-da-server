// images — hand the screenshots a DA run was given to the model AS IMAGES, not as file paths.
//
// Ticket screenshots (hs-<ticket>-<file>.png, hubspotClient.fetchTicketExtras) and Slack images
// (slack-<fileId>.png, slackThreadImages.js) used to be listed in the prompt as paths with "READ each of
// these". Over 14 days the DA opened 81 of 152 such images and in 14 of 47 runs it opened none
// (audit 2026-10-23, after a refund case where it never saw the customer's invoice screenshots).
// `claude -p --input-format stream-json` takes image blocks in the user message, so the runner
// attaches every listed image it can find on disk and the model sees them without choosing to.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const MAX = Number(process.env.DA_MAX_IMAGES || 10);
const MAX_BYTES = 3.5 * 1024 * 1024; // the API takes ~5 MB base64 per image; shrink well before that
const MEDIA = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
// Only the names our own downloaders write, so a path the model or a customer quoted is never attached.
const OURS = /\/[^\s"'`<>|]*?\/((?:hs-\d+-\d+|slack-F[A-Z0-9]+)\.(?:png|jpe?g|gif|webp))(?=[\s"'`<>|,;)]|$)/gi;

// Pure: the image paths in a prompt that our downloaders wrote, first mention first, de-duplicated.
function pathsIn(prompt, { exists = fs.existsSync, max = MAX } = {}) {
  const out = [];
  for (const m of String(prompt || "").matchAll(OURS)) {
    const p = m[0];
    if (!out.includes(p) && exists(p)) out.push(p);
    if (out.length >= max) break;
  }
  return out;
}

// One image as an API content block; big or huge-dimension screenshots are shrunk with macOS sips.
function block(p, { read = fs.readFileSync, size = (f) => fs.statSync(f).size, shrink = shrinkWithSips } = {}) {
  let file = p;
  let ext = path.extname(p).slice(1).toLowerCase();
  if (size(p) > MAX_BYTES) { file = shrink(p); ext = "jpg"; }
  return { type: "image", source: { type: "base64", media_type: MEDIA[ext] || "image/png", data: read(file).toString("base64") } };
}

function shrinkWithSips(p) {
  const out = p.replace(/\.[a-z]+$/i, "") + ".da.jpg";
  execFileSync("/usr/bin/sips", ["-Z", "1800", "-s", "format", "jpeg", "-s", "formatOptions", "75", p, "--out", out], { stdio: "ignore", timeout: 20000 });
  return out;
}

// The stream-json stdin line for one user turn: the prompt, then each image labelled with its file
// name so the model can tie it to the line that listed it. Images that fail to load are skipped.
function userMessage(prompt, paths, opts = {}) {
  const content = [{ type: "text", text: String(prompt) }];
  let n = 0;
  for (const p of paths) {
    try {
      const img = block(p, opts);
      n++;
      content.push({ type: "text", text: `Image ${n}: ${path.basename(p)}` }, img);
    } catch {}
  }
  return { line: JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n", attached: n };
}

module.exports = { pathsIn, block, userMessage, MAX };
