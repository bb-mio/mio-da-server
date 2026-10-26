// procTree — stop a process and everything it started. A DA run is a tree: the worker, the claude
// CLI it spawns, and whatever claude starts (node scripts, MCP servers, headless browsers).
// child.kill() alone stops only the top one and leaves the rest running (the Cancel button,
// 2026-10-26). The whole tree is listed BEFORE anything is signalled, so children re-parented
// to launchd when their parent dies are still caught.
const { execFileSync } = require("child_process");

// A process's direct children (pgrep exits 1 when there are none).
function childrenOf(pid, { exec = execFileSync } = {}) {
  try {
    return String(exec("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))
      .split(/\s+/).filter(Boolean).map(Number).filter((n) => n > 1);
  } catch { return []; }
}

// Every descendant, parents before their children.
function descendants(pid, opts = {}) {
  const out = [];
  const walk = (p) => { for (const c of childrenOf(p, opts)) if (!out.includes(c) && c !== pid) { out.push(c); walk(c); } };
  walk(pid);
  return out;
}

const alive = (pid, kill = process.kill) => { try { kill(pid, 0); return true; } catch { return false; } };

// SIGTERM the deepest first (a parent can't restart a child it no longer has), the root last,
// then SIGKILL whatever is still alive after graceMs. Returns the pids it signalled.
function killTree(pid, { graceMs = 3000, kill = process.kill, exec, later = setTimeout } = {}) {
  if (!pid) return [];
  const pids = [...descendants(pid, { exec }).reverse(), pid];
  for (const p of pids) { try { kill(p, "SIGTERM"); } catch {} }
  const t = later(() => { for (const p of pids) if (alive(p, kill)) { try { kill(p, "SIGKILL"); } catch {} } }, graceMs);
  if (t && t.unref) t.unref();
  return pids;
}

module.exports = { childrenOf, descendants, killTree };
