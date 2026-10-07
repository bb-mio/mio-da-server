"use strict";
// One deploy at a time on the Air (backup job, ~/bin/deploy and the Deploy
// button all take this lock); the backup job also keeps its own runs apart
// with a second lock file. A lock is stale, and taken over, when its process
// is gone or it was taken before the Air last booted (pids repeat after a reboot).
const fs = require("fs");
const os = require("os");
const path = require("path");
const { paths } = require("./paths");

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false; // 0 and -1 would signal a whole group
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
const bootedAt = () => Date.now() - os.uptime() * 1000;
const stale = (held) => !held || !alive(held.pid) || Date.parse(held.at) < bootedAt() - 60000;

// Move away the lock whose contents were judged stale. Only one rename of the
// file can win; if what was moved isn't what was judged (another taker got
// there first and took the lock), put it back. True if the stale lock is gone.
function takeOver(file, seen) {
  const aside = `${file}.stale.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try { fs.renameSync(file, aside); } catch (e) { if (e.code === "ENOENT") return true; throw e; }
  let moved = null;
  try { moved = fs.readFileSync(aside, "utf8"); } catch {}
  if (moved !== seen) { try { fs.linkSync(aside, file); } catch {} }
  try { fs.unlinkSync(aside); } catch {}
  return moved === seen;
}

function acquire(what, { file = paths().DEPLOY_LOCK } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ pid: process.pid, what, at: new Date().toISOString() });
  // Written whole, then linked into place: a lock is never seen half-written.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.linkSync(tmp, file);
        const release = () => { try { if (fs.readFileSync(file, "utf8") === body) fs.unlinkSync(file); } catch {} };
        return { ok: true, release };
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        let seen = null;
        try { seen = fs.readFileSync(file, "utf8"); } catch { continue; } // released meanwhile
        let held = null;
        try { held = JSON.parse(seen); } catch {}
        if (!stale(held)) return { ok: false, heldBy: held };
        takeOver(file, seen);
      }
    }
    return { ok: false, heldBy: null };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// Who holds the lock right now, or null when it's free, unreadable or stale
// (the same judgement acquire makes before taking a lock over).
function liveHolder(file = paths().DEPLOY_LOCK) {
  let held = null;
  try { held = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  return stale(held) ? null : held;
}

module.exports = { acquire, takeOver, liveHolder };
