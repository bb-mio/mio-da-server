"use strict";
// Ops events: one JSON file per event in ~/.mioda-ops/events. Anything on the
// Air (backup job, deploy script, status engine, advisor alerts, write-guard
// shims) writes here. Each app's publisher posts the events it publishes as
// replies in the event agent's thread in #mio-agent-logs, then deletes the file.
// `publisher` is the app that posts it, `agent` the thread it goes in. They
// differ only for a down/up alert, which the down app's watcher posts.
const fs = require("fs");
const path = require("path");
const { paths } = require("./paths");

const LEVELS = ["info", "fail"];
let seq = 0; // keeps same-millisecond events from one process in order
const publisherOf = (e) => e.publisher || e.agent;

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
// publisher: only the events that app posts.
function pending({ dir = paths().EVENTS_DIR, publisher = null } = {}) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort(); }
  catch { return []; }
  const out = [];
  for (const name of names) {
    const file = path.join(dir, name);
    let event;
    try { event = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { try { fs.renameSync(file, `${file}.bad`); } catch {} continue; }
    if (!publisher || publisherOf(event) === publisher) out.push({ file, event });
  }
  return out;
}

function done(file) { try { fs.unlinkSync(file); } catch {} }

module.exports = { emit, pending, done, publisherOf };

// node src/ops/events.js emit <agent> <info|fail> <text...>
// For bash callers (the write-guard shims' _alert.sh): their text carries what
// was blocked, which we didn't write, so & < > are escaped for Slack mrkdwn
// here, or a "<!channel>" in it would ping everyone. emit() itself takes text
// as given: JS callers escape what they didn't write (status.js, deploy.js,
// gitSync.js) and may send intentional links. esc is required only here, so
// loading events.js never loads status.js.
if (require.main === module) {
  const [cmd, agent, level, ...words] = process.argv.slice(2);
  if (cmd !== "emit" || !agent || !LEVELS.includes(level) || !words.length) {
    console.error("usage: node src/ops/events.js emit <agent> <info|fail> <text...>");
    process.exit(2);
  }
  const { esc } = require("./status");
  emit({ agent, level, text: esc(words.join(" ")) });
}
