"use strict";
// launchd jobs in brandon's GUI domain (gui/502). No sudo needed for any of these.
const path = require("path");
const { run } = require("./sh");

const LC = "/bin/launchctl";
const domain = () => `gui/${process.getuid()}`;
const plistPath = (label) => path.join(process.env.HOME, "Library", "LaunchAgents", `${label}.plist`);

function parsePrint(text) {
  const get = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
  return {
    loaded: true,
    state: get(/^\s*state = (\S+)/m),
    pid: Number(get(/^\s*pid = (\d+)/m)) || null,
    lastExit: get(/^\s*last exit code = (.+)$/m),
    stdoutPath: get(/^\s*stdout path = (.+)$/m),
  };
}

function parseDisabled(text) {
  const set = new Set();
  for (const m of String(text).matchAll(/"([^"]+)" => (disabled|true)\b/g)) set.add(m[1]);
  return set;
}

// Reads answer in milliseconds; a hung launchctl must not freeze the Ops bot's loop.
const READ_TIMEOUT_MS = 5000;
function print(label) {
  const r = run(LC, ["print", `${domain()}/${label}`], { timeoutMs: READ_TIMEOUT_MS });
  return r.code === 0 ? parsePrint(r.out) : { loaded: false };
}
const disabledSet = () => parseDisabled(run(LC, ["print-disabled", domain()], { timeoutMs: READ_TIMEOUT_MS }).out);
const isDisabled = (label) => disabledSet().has(label);
const kickstart = (label) => run(LC, ["kickstart", "-k", `${domain()}/${label}`]).code === 0;

// Stop and stay stopped across reboots: disable, then unload.
function stop(label) {
  run(LC, ["disable", `${domain()}/${label}`]);
  run(LC, ["bootout", `${domain()}/${label}`]);
  return !print(label).loaded;
}
function start(label) {
  run(LC, ["enable", `${domain()}/${label}`]);
  run(LC, ["bootstrap", domain(), plistPath(label)]);
  return print(label).loaded;
}

module.exports = { parsePrint, parseDisabled, print, disabledSet, isDisabled, kickstart, stop, start };
