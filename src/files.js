// files — files the DA makes for an answer (a CSV report), posted in the thread where it was asked
// (Brandon, 2026-10-20: "the DA needs to send files"; never as a DM, never in a client's channel).
//
// Each worker run gets its own folder, handed to the DA as MIODA_FILES_DIR. Whatever report-type
// file the DA saves there is posted after the answer in one message; a `FILE: <path> | <caption>`
// line in the answer adds a caption (and can post a file saved elsewhere under the files root).
// The folder is deleted when the worker exits: reports hold customers' data.
const fs = require("fs");
const path = require("path");

const ROOT = () => process.env.MIODA_FILES_ROOT || "/tmp/mioda-files";
const KINDS = /\.(csv|tsv|xlsx|txt|md|json|pdf|mp4)$/i; // mp4: phone-flow screen recordings (2026-11-02)
const FILE_LINE = /^\s*FILE:\s*(\S+)\s*(?:\|\s*(.+?))?\s*$/gim;
const MAX_BYTES = 50e6, MAX_FILES = 10;
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const clean = (s) => String(s || "").replace(/[`*]/g, "").trim().slice(0, 200);

// Before the DA runs: this run's folder, exported to its tools. Older runs (a crashed worker) go.
function startRun({ env = process.env, now = Date.now() } = {}) {
  const root = ROOT();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(root)) {
    const p = path.join(root, name);
    try { if (now - fs.statSync(p).mtimeMs > 864e5) fs.rmSync(p, { recursive: true, force: true }); } catch {}
  }
  const dir = path.join(root, `run-${process.pid}-${now}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  env.MIODA_FILES_DIR = dir;
  return dir;
}

// After the answer: the files to post, each with its caption.
function collect(text, { dir = process.env.MIODA_FILES_DIR } = {}) {
  const root = real(ROOT()), runDir = dir && real(dir);
  if (!root || !runDir) return [];
  const captions = new Map(), extra = [];
  for (const m of String(text || "").matchAll(FILE_LINE)) {
    const p = real(m[1]);
    if (!p || !p.startsWith(root + path.sep)) continue;
    captions.set(p, clean(m[2]));
    if (!p.startsWith(runDir + path.sep)) extra.push(p);
  }
  const inDir = fs.readdirSync(runDir).map((n) => path.join(runDir, n));
  const ok = (p) => { try { const st = fs.statSync(p); return st.isFile() && KINDS.test(p) && st.size > 0 && st.size <= MAX_BYTES; } catch { return false; } };
  return [...new Set([...inDir.sort(), ...extra])].filter(ok).slice(0, MAX_FILES).map((p) => ({ path: p, caption: captions.get(p) || "" }));
}

// The answer as shown: FILE lines are for the worker, not the reader.
const strip = (text) => String(text || "").replace(/^[ \t]*FILE:[^\n]*(?:\n|$)/gim, "").replace(/\n{3,}/g, "\n\n").trim();

function message(list) {
  const one = list.length === 1;
  return `📎 *${one ? "File" : "Files"} from this answer*\n` + list.map((f, i) => `${one ? "" : `${i + 1}. `}\`${path.basename(f.path)}\`${f.caption ? `: ${f.caption}` : ""}`).join("\n");
}
async function post(slack, thread_ts, list, log = () => {}) {
  if (!list.length) return;
  try {
    await slack.uploadImages({ files: list.map((f) => ({ path: f.path, title: path.basename(f.path) })), thread_ts, comment: message(list) });
    log(`files posted: ${list.map((f) => path.basename(f.path)).join(", ")}`);
  } catch (e) { log(`files post failed: ${e.message}`); }
}
// In a client's channel (a private reply): say where to get them instead.
const elsewhereNote = (list) => `📎 I made ${list.length === 1 ? "a file" : `${list.length} files`} for this (${list.map((f) => path.basename(f.path)).join(", ")}), but files are never posted in a client's channel. Ask me in #mio-digital-assistant to get ${list.length === 1 ? "it" : "them"}.`;

function finish(dir = process.env.MIODA_FILES_DIR) { if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } }

module.exports = { startRun, collect, strip, message, post, elsewhereNote, finish, ROOT };
