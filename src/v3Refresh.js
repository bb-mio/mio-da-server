// v3Refresh: the nightly V3 knowledge refresh (launchd com.mioda.v3-knowledge, 03:30).
//   node src/v3Refresh.js
// Builds the docs mirror, the prod admin map and the release notes into a temp folder,
// then swaps it in as v3desk/generated/. Any failure keeps the previous pack and posts ONE
// alert in the DA's thread in #mio-agent-logs. Success is silent: answers carry a
// staleness note if the pack gets old, which also catches a job that stops running.
require("./env");
const fs = require("fs");
const path = require("path");
const { V3_DIR } = require("./v3Prompt");

const LOCK_MAX_AGE_MS = 2 * 3600 * 1000;
const MAX_ERR = 300;

function swapIn(tmp, gen) {
  const old = `${gen}.old`;
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(gen)) fs.renameSync(gen, old);
  fs.renameSync(tmp, gen);
  fs.rmSync(old, { recursive: true, force: true });
}

// Take the lock; false when a younger lock (another run) holds it.
function acquireLock(lock) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}\n`, { flag: "wx" });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (age < LOCK_MAX_AGE_MS) return false;
      fs.rmSync(lock, { force: true });
    }
  }
  return false;
}

// Remove leftovers of a crashed run. If it died between the two renames, restore the old pack.
function cleanLeftovers(root, gen) {
  const old = `${gen}.old`;
  if (!fs.existsSync(gen) && fs.existsSync(old)) fs.renameSync(old, gen);
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith("generated.tmp-") || name === "generated.old") {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    }
  }
}

async function refresh({ root = V3_DIR, steps, now = Date.now, alert = () => {}, log = () => {} }) {
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(root, ".refresh.lock");
  if (!acquireLock(lock)) {
    log("another refresh holds the lock, skipping");
    return { ok: false, skipped: true };
  }
  const gen = path.join(root, "generated");
  const tmp = `${gen}.tmp-${process.pid}`;
  const results = {};
  let current = "setup";
  try {
    cleanLeftovers(root, gen);
    fs.mkdirSync(tmp, { recursive: true });
    for (const [name, step] of Object.entries(steps)) {
      current = name;
      results[name] = await step(tmp);
      log(`${name}: ${JSON.stringify(results[name])}`);
    }
    current = "swap";
    fs.writeFileSync(path.join(tmp, "REFRESHED_AT"), new Date(now()).toISOString() + "\n");
    swapIn(tmp, gen);
    return { ok: true, results };
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    const msg = String((e && e.message) || e).slice(0, MAX_ERR);
    const text = `[V3] knowledge refresh failed, keeping the previous pack. ${current}: ${msg}`;
    try { log(text); } catch {}
    try { alert("fail", text); } catch {}
    return { ok: false, error: msg };
  } finally {
    try { fs.rmSync(lock, { force: true }); } catch {}
  }
}

function defaultSteps() {
  const { refreshDocs, fetchText } = require("./v3Knowledge");
  const { buildAdminMap, makeGh } = require("./v3AdminMap");
  const { buildReleases } = require("./v3Releases");
  return {
    docs: (dir) => refreshDocs({ fetchText, outDir: path.join(dir, "docs") }),
    adminMap: (dir) => buildAdminMap({ gh: makeGh(), outFile: path.join(dir, "admin-map.md") }),
    releases: (dir) => buildReleases({ gh: makeGh(), outFile: path.join(dir, "releases.md") }),
  };
}

async function main() {
  const log = (...a) => console.log(new Date().toISOString(), "[v3-refresh]", ...a);
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const alert = (level, text) => { try { require("./ops/events").emit({ agent: "da", level, text: esc(text) }); } catch (e) { log("alert not written: " + e.message); } };
  const r = await refresh({ steps: defaultSteps(), log, alert });
  if (r.skipped) { log("skipped (lock held)"); process.exit(0); }
  log(r.ok ? "done" : "failed");
  process.exit(r.ok ? 0 : 1);
}

if (require.main === module) main();

module.exports = { refresh, swapIn };
