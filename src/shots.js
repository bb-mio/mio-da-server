// shots — screenshots the DA takes itself, always posted to the thread in one standard
// message (Brandon, 2026-10-06: "Screenshots should always be a standard so it's something
// we can share with others").
//
// Each worker run (ask, draft, engineer) gets its own folder, handed to the DA's tools as
// MIODA_SHOT_DIR. impersonate-view.mjs drops a copy of every screenshot there with a
// <image>.json saying what it shows (page, viewed as, click, time). After the answer the
// worker posts everything in the folder as one numbered message, then deletes the folder:
// nothing depends on the DA remembering to list an image. A `SHOT: <path> | <caption>`
// line in the answer adds a caption saying what the image shows (and can post an image
// saved elsewhere under the shots root). Only PNG/JPG files under the root are ever posted.
const fs = require("fs");
const path = require("path");

const ROOT = () => process.env.MIODA_SHOT_ROOT || "/tmp/mioda-shots";
const IMG = /\.(png|jpe?g)$/i;
const SHOT_LINE = /^\s*SHOT:\s*(\S+\.(?:png|jpe?g))\s*(?:\|\s*(.+?))?\s*$/gim;
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return {}; } };
const clean = (s) => String(s || "").replace(/[`*]/g, "").trim().slice(0, 200);

// Before the DA runs: this run's folder, exported to its tools. Runs older than a day
// (a crashed worker) are cleared, since they hold customers' screens.
function startRun({ env = process.env, now = Date.now() } = {}) {
  const root = ROOT();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(root)) {
    const p = path.join(root, name);
    try { if (now - fs.statSync(p).mtimeMs > 864e5) fs.rmSync(p, { recursive: true, force: true }); } catch {}
  }
  const dir = path.join(root, `run-${process.pid}-${now}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  env.MIODA_SHOT_DIR = dir;
  return dir;
}

// After the answer: every image this run took, in the order taken, with its details.
function collect(text, { dir = process.env.MIODA_SHOT_DIR, max = 8 } = {}) {
  const root = real(ROOT()), runDir = dir && real(dir);
  if (!root || !runDir) return [];
  const captions = new Map();
  for (const m of String(text || "").matchAll(SHOT_LINE)) {
    const p = real(m[1]);
    if (p && p.startsWith(root + path.sep) && IMG.test(p)) captions.set(p, clean(m[2]));
  }
  const files = fs.readdirSync(runDir).filter((f) => IMG.test(f)).map((f) => path.join(runDir, f))
    .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
  const out = [], used = new Set();
  for (const f of files) {
    const meta = readJson(f + ".json");
    const orig = meta.out ? real(meta.out) : null;
    used.add(f); if (orig) used.add(orig);
    out.push({ path: f, caption: captions.get(f) || (orig && captions.get(orig)) || "", meta });
  }
  for (const [p, caption] of captions) if (!used.has(p)) out.push({ path: p, caption, meta: readJson(p + ".json") });
  return out.slice(0, max);
}

const strip = (text) => String(text || "").replace(/^\s*SHOT:.*$\n?/gim, "").replace(/\n{3,}/g, "\n\n");

const timeET = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
};
const hostPath = (u) => { try { const x = new URL(u); return x.host + x.pathname.replace(/\/$/, ""); } catch { return u; } };

// The standard post: one message, each image numbered with what it shows, the page, who
// it was viewed as, any click, and when.
function describe(s) {
  const m = s.meta || {};
  const parts = [s.caption || m.title || "Screenshot"];
  if (m.page) parts.push(`<${m.page}|${hostPath(m.page)}>`);
  if (m.as) parts.push(`viewed as ${m.as}${m.ua && m.ua !== "desktop" ? ` (${m.ua})` : ""}`);
  if (m.click) parts.push(`clicked "${m.click}"${m.landedUrl ? ` → ${m.landedUrl}` : ""}`);
  if (m.at) parts.push(timeET(m.at));
  return parts.join(" · ");
}
function message(shots) {
  return [`📸 *Screenshots* (${shots.length}, read-only)`, ...shots.map((s, i) => `${i + 1}. ${describe(s)}`)].join("\n");
}

async function post(slack, thread_ts, shots, log = () => {}) {
  if (!shots.length) return;
  try {
    await slack.uploadImages({ thread_ts, comment: message(shots), files: shots.map((s, i) => ({ path: s.path, title: `${i + 1}. ${s.caption || (s.meta && s.meta.title) || "Screenshot"}` })) });
    log(`screenshots posted: ${shots.length}`);
  } catch (e) {
    log(`screenshots failed: ${e.data ? e.data.error : e.message}`);
    await slack.post({ thread_ts, text: `📸 ${shots.length} screenshot(s) were taken but couldn't be posted (${String(e.data ? e.data.error : e.message).slice(0, 80)}).` }).catch(() => {});
  }
}

// After posting (or on exit): delete this run's folder.
function finish(dir = process.env.MIODA_SHOT_DIR) {
  if (dir && real(dir) && real(dir).startsWith((real(ROOT()) || "\0") + path.sep)) fs.rmSync(dir, { recursive: true, force: true });
}

module.exports = { startRun, collect, strip, describe, message, post, finish, ROOT };
