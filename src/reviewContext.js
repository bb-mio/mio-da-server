// reviewContext — what the on-demand "🧪 Second opinion" button needs to review an
// answer after the run that produced it has exited: the question, the answer, the
// evidence the DA gathered (tool calls + results) and its claude session id, so a
// disputed answer can be revised with everything it already checked in context.
//
// One JSON file per answer under data/reviewctx/ (mode 600: it holds customer ticket
// text), keyed by a random id carried in the button's value, so several answers in one
// thread each review their own content. Pruned after 7 days.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DIR = () => process.env.REVIEWCTX_DIR || path.join(__dirname, "..", "data", "reviewctx");
const KEEP_MS = 7 * 24 * 3600 * 1000;
const HANDLER = ".handler-pid";
const validId = (id) => /^[0-9a-f]{12}$/.test(String(id || ""));

function prune(now = Date.now()) {
  let n = 0;
  try {
    for (const f of fs.readdirSync(DIR())) {
      if (!f.endsWith(".json")) continue;
      const p = path.join(DIR(), f);
      try { if (now - fs.statSync(p).mtimeMs > KEEP_MS) { fs.unlinkSync(p); n++; } } catch {}
    }
  } catch {}
  return n;
}

function save(ctx) {
  fs.mkdirSync(DIR(), { recursive: true, mode: 0o700 });
  const id = crypto.randomBytes(6).toString("hex");
  fs.writeFileSync(path.join(DIR(), `${id}.json`), JSON.stringify({ ...ctx, savedAt: new Date().toISOString() }), { mode: 0o600 });
  prune();
  return id;
}

function load(id) {
  if (!validId(id)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(DIR(), `${id}.json`), "utf8")); } catch { return null; }
}

function update(id, patch) {
  const cur = load(id);
  if (!cur) return false;
  fs.writeFileSync(path.join(DIR(), `${id}.json`), JSON.stringify({ ...cur, ...patch }), { mode: 0o600 });
  return true;
}

// The button's click handler lives in the server process (index.js registers it via
// secondOpinion.register). Workers are its children, so a worker only offers the
// button when the server that spawned it actually registered the handler. If a future
// index.js edit drops the registration, the button disappears instead of going dead.
function markHandlerRegistered(pid = process.pid) {
  try { fs.mkdirSync(DIR(), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(DIR(), HANDLER), String(pid)); } catch {}
}
function handlerRegistered(parentPid = process.ppid) {
  try { return fs.readFileSync(path.join(DIR(), HANDLER), "utf8").trim() === String(parentPid); } catch { return false; }
}

const button = (id) => ({ type: "button", text: { type: "plain_text", text: "🧪 Second opinion", emoji: true }, action_id: "da_second_opinion", value: id });

module.exports = { save, load, update, prune, button, markHandlerRegistered, handlerRegistered, validId, KEEP_MS };
