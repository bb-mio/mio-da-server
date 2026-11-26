"use strict";
// successMode: whether Success escalations are live ("on") or in test mode ("test"). Brandon, 2026-11-26: "I should
// not have to access the Air to turn escalations on" ... "mio-agent-logs, a good place to put the switch on there".
// The switch is a button on the DA's status message in #mio-agent-logs (src/ops/status.js draws it, the handler is
// in successEscalation.register). It writes this file; everything that asks reads it each time, so a change takes
// effect at once, without a restart. No file: the SUCCESS_ESCALATION setting in .env decides, else test mode.
const fs = require("fs");
const path = require("path");

const FILE = () => process.env.SUCCESS_MODE_FILE || path.join(__dirname, "..", "data", "success-escalation.json");

function read() {
  try { return JSON.parse(fs.readFileSync(FILE(), "utf8")); } catch { return null; }
}
function mode() {
  const r = read();
  if (r && (r.mode === "on" || r.mode === "test")) return r.mode;
  return String(process.env.SUCCESS_ESCALATION || "test").toLowerCase() === "on" ? "on" : "test";
}
function set(to, by) {
  const value = { mode: to === "on" ? "on" : "test", by: String(by || "someone"), at: new Date().toISOString() };
  const file = FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
  return value;
}

module.exports = { mode, read, set, FILE };
