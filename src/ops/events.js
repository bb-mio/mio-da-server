"use strict";
// Ops events: one JSON file per event in ~/.mioda-ops/events. Anything on the
// Air (backup job, deploy script, advisor alerts, write-guard shims) writes
// here; the Mio Agent Ops bot is the only reader and posts each event as a
// reply in that agent's thread in #mio-agent-logs, then deletes the file.
const fs = require("fs");
const path = require("path");
const { paths } = require("./paths");

const LEVELS = ["info", "fail"];
let seq = 0; // keeps same-millisecond events from one process in order

function emit(event, { dir = paths().EVENTS_DIR, now = Date.now } = {}) {
  const e = { at: new Date(now()).toISOString(), level: "info", ...event };
  if (!e.agent || !e.text) throw new Error("event needs agent and text");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  seq += 1;
  const name = `${now()}-${process.pid}-${String(seq).padStart(9, "0")}-${Math.random().toString(36).slice(2, 8)}.json`;
  const tmp = path.join(dir, `.${name}`);
  fs.writeFileSync(tmp, JSON.stringify(e), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, name));
  return name;
}

// Oldest first. A file that won't parse is renamed *.bad so it isn't retried forever.
function pending({ dir = paths().EVENTS_DIR } = {}) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort(); }
  catch { return []; }
  const out = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try { out.push({ file, event: JSON.parse(fs.readFileSync(file, "utf8")) }); }
    catch { try { fs.renameSync(file, `${file}.bad`); } catch {} }
  }
  return out;
}

function done(file) { try { fs.unlinkSync(file); } catch {} }

module.exports = { emit, pending, done };

// node src/ops/events.js emit <agent> <info|fail> <text...>
if (require.main === module) {
  const [cmd, agent, level, ...words] = process.argv.slice(2);
  if (cmd !== "emit" || !agent || !LEVELS.includes(level) || !words.length) {
    console.error("usage: node src/ops/events.js emit <agent> <info|fail> <text...>");
    process.exit(2);
  }
  emit({ agent, level, text: words.join(" ") });
}
