"use strict";
// Runtime files for the ops tooling (backup job, deploy script, Ops bot).
// OPS_HOME is read on every call so tests can point it at a temp dir.
const fs = require("fs");
const os = require("os");
const path = require("path");

function paths() {
  const home = process.env.OPS_HOME || path.join(process.env.HOME || os.homedir(), ".mioda-ops");
  return {
    OPS_HOME: home,
    EVENTS_DIR: path.join(home, "events"),
    REPOS_STATE: path.join(home, "repos-state.json"),
    OPS_STATE: path.join(home, "ops-state.json"),
    DEPLOYS: path.join(home, "deploys.json"),
    OFFSITE: path.join(home, "offsite.json"),
    DEPLOY_LOCK: path.join(home, "deploy.lock"),
    BACKUP_LOCK: path.join(home, "git-backup.lock"),
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

// Atomic (temp file + rename) and owner-only.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

module.exports = { paths, readJson, writeJson };
