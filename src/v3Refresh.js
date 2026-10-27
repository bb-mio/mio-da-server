// v3Refresh: the hourly V3 knowledge refresh (launchd com.mioda.v3-knowledge, every hour).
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

function swapIn(tmp, gen, fsx = fs) {
  const old = `${gen}.old`;
  fsx.rmSync(old, { recursive: true, force: true });
  if (fsx.existsSync(gen)) fsx.renameSync(gen, old);
  try {
    fsx.renameSync(tmp, gen);
  } catch (e) {
    // put yesterday's pack back before giving up
    if (fsx.existsSync(old) && !fsx.existsSync(gen)) fsx.renameSync(old, gen);
    throw e;
  }
  fsx.rmSync(old, { recursive: true, force: true });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; }
}

function lockPid(lock) {
  try { return parseInt(fs.readFileSync(lock, "utf8"), 10); } catch { return NaN; }
}

// Take the lock; false when a live, younger run holds it. Stale = older than 2h or owner pid gone.
function acquireLock(lock, now) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, `${process.pid} ${new Date().toISOString()}\n`, { flag: "wx" });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let age;
      try { age = now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      const pid = lockPid(lock);
      const dead = Number.isInteger(pid) && !pidAlive(pid);
      if (age < LOCK_MAX_AGE_MS && !dead) return false;
      fs.rmSync(lock, { force: true });
    }
  }
  return false;
}

function releaseLock(lock) {
  try {
    if (fs.readFileSync(lock, "utf8").startsWith(`${process.pid} `)) fs.rmSync(lock, { force: true });
  } catch {}
}

// Remove leftovers of a crashed run. If it died between the two renames, restore the old pack.
// Another live run's temp folder is left alone.
function cleanLeftovers(root, gen) {
  const old = `${gen}.old`;
  if (!fs.existsSync(gen) && fs.existsSync(old)) fs.renameSync(old, gen);
  for (const name of fs.readdirSync(root)) {
    let remove = name === "generated.old";
    if (name.startsWith("generated.tmp-")) {
      const pid = parseInt(name.slice("generated.tmp-".length), 10);
      remove = pid === process.pid || !pidAlive(pid);
    }
    if (remove) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  }
}

// steps: an object of {name: async (dir) => result}, or a function returning one (called inside
// the guarded region as step "setup", so e.g. a missing token fails before any crawling).
async function refresh({ root = V3_DIR, steps, now = Date.now, alert = () => {}, log = () => {} }) {
  const lock = path.join(root, ".refresh.lock");
  const gen = path.join(root, "generated");
  const tmp = `${gen}.tmp-${process.pid}`;
  const results = {};
  let current = "setup";
  let locked = false;
  try {
    fs.mkdirSync(root, { recursive: true });
    locked = acquireLock(lock, now);
    if (!locked) {
      log("another refresh holds the lock, skipping");
      return { ok: false, skipped: true };
    }
    cleanLeftovers(root, gen);
    const stepMap = typeof steps === "function" ? steps() : steps;
    fs.mkdirSync(tmp, { recursive: true });
    for (const [name, step] of Object.entries(stepMap)) {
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
    if (locked) releaseLock(lock);
  }
}

const DOCS_MAX_AGE_MS = 6 * 3600 * 1000;

// The job runs hourly. The admin map and release notes are rebuilt every run; the docs mirror
// (~760 pages) only when it's over 6 hours old, otherwise the current one is carried over.
async function docsStep({ dir, gen, now = Date.now, maxAgeMs = DOCS_MAX_AGE_MS, crawl }) {
  const out = path.join(dir, "docs");
  let at = NaN;
  try { at = Date.parse(fs.readFileSync(path.join(gen, "DOCS_AT"), "utf8").trim()); } catch {}
  if (Number.isFinite(at) && now() - at < maxAgeMs && fs.existsSync(path.join(gen, "docs"))) {
    fs.cpSync(path.join(gen, "docs"), out, { recursive: true });
    fs.writeFileSync(path.join(dir, "DOCS_AT"), new Date(at).toISOString() + "\n");
    return { carried: true, from: new Date(at).toISOString() };
  }
  const r = await crawl(out);
  fs.writeFileSync(path.join(dir, "DOCS_AT"), new Date(now()).toISOString() + "\n");
  return r;
}

function defaultSteps({ gh, root = V3_DIR }) {
  const { refreshDocs, fetchText } = require("./v3Knowledge");
  const { buildAdminMap } = require("./v3AdminMap");
  const { buildReleases } = require("./v3Releases");
  return {
    docs: (dir) => docsStep({ dir, gen: path.join(root, "generated"), crawl: (outDir) => refreshDocs({ fetchText, outDir }) }),
    adminMap: (dir) => buildAdminMap({ gh, outFile: path.join(dir, "admin-map.md") }),
    releases: (dir) => buildReleases({ gh, outFile: path.join(dir, "releases.md") }),
  };
}

// Ops alert writer: escapes Slack mrkdwn specials and never throws.
function opsAlert(emit) {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return (level, text) => { try { emit({ agent: "da", level, text: esc(text) }); } catch {} };
}

async function main() {
  const log = (...a) => console.log(new Date().toISOString(), "[v3-refresh]", ...a);
  const alert = (level, text) => {
    try { opsAlert(require("./ops/events").emit)(level, text); } catch (e) { log("alert not written: " + e.message); }
  };
  try {
    const steps = () => defaultSteps({ gh: require("./v3AdminMap").makeGh() });
    const r = await refresh({ steps, log, alert });
    if (r.skipped) { log("skipped (lock held)"); process.exit(0); }
    log(r.ok ? "done" : "failed");
    // Keep the curated notes in step with what just shipped (src/v3Curate.js).
    if (r.ok) {
      try {
        const c = await require("./v3Curate").curate({ run: require("./mioVaRunner").runMioVaRaw, alert, log });
        if (c.changed) log(`curate: ${c.applied || 0} edit(s)${c.sha ? `, committed ${c.sha}` : ""}`);
      } catch (e) { log("curate crashed: " + e.message); }
    }
    process.exit(r.ok ? 0 : 1);
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, MAX_ERR);
    log("crashed: " + msg);
    alert("fail", "[V3] knowledge refresh crashed: " + msg);
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { refresh, docsStep, swapIn, opsAlert };
