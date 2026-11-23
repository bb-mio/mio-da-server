"use strict";
// v3AdminMapFix: the V3 admin map fixes itself (launchd com.mioda.v3-adminmap-fix, every 15 min).
//   node src/v3AdminMapFix.js                 check Production; fix, commit, refresh and post if broken
//   node src/v3AdminMapFix.js --dry [--base <rev>]   fix in a worktree (from <rev>) and print the diff only
//
// Brandon, 2026-11-23: mio-platform keeps reshaping the files the admin map reads (MIO-7873
// t('key'), #1091 labelKey), and each reshape fails the hourly knowledge refresh until someone
// patches src/v3AdminMap.js. "Auto-fix and commit": when the map stops building on a new
// Production commit, claude patches the parser and its test in a throwaway worktree. It is
// committed only if THIS job's own checks pass: only those two files changed, every existing
// test kept, a test added, the V3 tests pass, the map builds from live Production and no label
// is a raw message key. Then the refresh reruns and the result is posted in the DA's thread in
// #mio-agent-logs. Otherwise the code is left alone and the reason is posted once.
require("./env");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawn } = require("child_process");
const am = require("./v3AdminMap");

const REPO_DIR = path.join(__dirname, "..");
const STATE = () => process.env.V3_FIX_STATE || path.join(REPO_DIR, "data", "v3-adminmap-fix.json");
const GEN_DIR = () => path.join(require("./v3Prompt").V3_DIR, "generated");
const REFRESH_LOG = () => path.join(REPO_DIR, "data", "v3-knowledge.log");
const TARGETS = ["src/v3AdminMap.js", "src/v3AdminMap.test.js"];
const TESTS = ["src/v3AdminMap.test.js", "src/v3Refresh.test.js", "src/v3Releases.test.js"];
const TEST_CMD = "node --test src/v3AdminMap.test.js";
const CTX = ".v3fix"; // upstream files for claude, inside the worktree, never committed
const MAX_ROUNDS = 2; // claude tries per fix; the 2nd is told why the 1st was rejected
const MAX_TRIES_PER_SHA = 2; // fixes per Production commit (a 2nd reshape on the same deploy)
const MODEL = () => process.env.V3_FIX_MODEL || "opus";
const CLAUDE_TIMEOUT_MS = 20 * 60 * 1000;
const REFRESH_WAIT_MS = 12 * 60 * 1000;

const short = (s) => String(s || "").slice(0, 9);
const tail = (s, n = 600) => { const t = String(s || "").trim(); return t.length > n ? "…" + t.slice(-n) : t; };
const noDash = (s) => String(s).replace(/\s*[—–]\s*/g, ", ");
const readOr = (f, d = "") => { try { return fs.readFileSync(f, "utf8"); } catch { return d; } };
const git = (args, opts = {}) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

// parser = the map can't read a file's new shape; moved = a file it reads is gone at that commit.
// Both are code fixes. transient = GitHub or the network; the next run tries again.
function classify(err) {
  const msg = String((err && err.message) || err);
  if (/^admin map:/.test(msg)) return "parser";
  if (err && err.status === 404 && /\/contents\/src\//.test(msg)) return "moved";
  return "transient";
}

function failingFile(msg) {
  const m = String(msg).match(/(?:admin map: |\/contents\/)(src\/[\w./-]+?\.(?:tsx?|json))\b/) || String(msg).match(/\b(src\/[\w./-]+?\.(?:tsx?|json))\b/);
  return m ? m[1] : null;
}

function decide(state, p) {
  if (p.ok) return "ok";
  if (p.kind === "transient") return "skip";
  const tries = (state.tries && state.tries[p.sha]) || [];
  if (tries.length >= MAX_TRIES_PER_SHA || tries.some((t) => t.error === p.error)) return "skip";
  return "fix";
}

function record(state, sha, entry, keep = 10) {
  const tries = { ...(state.tries || {}) };
  tries[sha] = [...(tries[sha] || []), entry];
  const shas = Object.keys(tries);
  for (const s of shas.slice(0, Math.max(0, shas.length - keep))) delete tries[s];
  return { ...state, tries };
}

function testNames(src) {
  return [...String(src).matchAll(/^\s*test\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/gm)].map((m) => m[2]);
}

function checkChanges({ changed, oldTests, newTests }) {
  const extra = changed.filter((f) => !TARGETS.includes(f));
  if (extra.length) return `it changed files it must not touch: ${extra.join(", ")}`;
  if (!changed.includes("src/v3AdminMap.js")) return "it didn't change src/v3AdminMap.js";
  const before = testNames(oldTests), after = new Set(testNames(newTests));
  const gone = before.filter((n) => !after.has(n));
  if (gone.length) return `it removed or renamed existing tests: ${gone.slice(0, 3).join("; ")}`;
  if (after.size <= new Set(before).size) return "it added no test";
  return null;
}

// Labels in the rendered map that look like "hubSettings.nav.email": a key that wasn't resolved.
function keyLikeLabels(md) {
  const out = [];
  for (const line of String(md).split("\n")) {
    const bullet = line.match(/^- (.+?) \(`/);
    const cells = bullet ? [bullet[1]] : line.startsWith("|") ? line.split("|").slice(1, -1).map((c) => c.trim().replace(/^Account → /, "")) : [];
    for (const c of cells) if (/^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)+$/.test(c)) out.push(c);
  }
  return out;
}

function parseSummary(out) {
  const all = [...String(out).matchAll(/^SUMMARY:\s*(.+)$/gm)];
  return all.length ? noDash(all[all.length - 1][1].trim()).slice(0, 300) : "";
}

const commitsLine = (ctx) => (ctx && ctx.commits && ctx.commits.length
  ? ctx.commits.slice(0, 2).map((c) => `mio-platform ${c.sha} "${c.subject}" (${c.date})`).join("; ")
  : "no matching mio-platform commit found");

function buildPrompt({ sha, goodSha, error, ctx, feedback }) {
  const L = [
    "You are fixing the V3 admin map parser in this checkout of mio-da-server (your working directory).",
    "",
    `The hourly V3 knowledge refresh builds v3desk/generated/admin-map.md from Searchie-Inc/mio-platform at the Production deployment commit. It fails on Production commit ${short(sha)} with:`,
    "",
    `  ${error}`,
    "",
    `The upstream files at that commit are in ${CTX}/upstream/, at their mio-platform paths (${[...Object.values(am.FILES), am.MESSAGES].join(", ")}).`,
  ];
  if (ctx.hasChanges) L.push(`What changed in them since ${short(goodSha)} (the last commit the map built from) is in ${CTX}/CHANGES.diff.`);
  if (ctx.missing && ctx.missing.length) L.push(`Missing at that commit: ${ctx.missing.join(", ")} (moved or deleted; look for renames in ${CTX}/CHANGES.diff and the other upstream files).`);
  if (ctx.commits && ctx.commits.length) L.push(`Recent mio-platform commits to ${ctx.file}: ${ctx.commits.map((c) => `${c.sha} ${c.date} "${c.subject}"`).join("; ")}.`);
  L.push(
    "",
    "Task: change src/v3AdminMap.js so the map builds from these files again, and add a test for it to src/v3AdminMap.test.js.",
    "",
    "Rules:",
    `- Edit only src/v3AdminMap.js and src/v3AdminMap.test.js. Don't create or change anything else. The only command you may run is: ${TEST_CMD}`,
    "- Read the parser first. A label can already be a literal, t('key') or <field>Key: 'key', with keys looked up in en.json. Support the new shape the same way, generally (so the other files can use it too), not by special-casing one value.",
    "- It must keep failing loudly: anything it still can't read throws an \"admin map: ...\" error. Never fall back to a guess, a message key or an empty list.",
    "- Keep every existing test, unchanged. Add at least one test that uses the real upstream block (copied from the upstream file) and asserts the exact English labels from en.json, like the \"(#1091)\" and \"(MIO-7873)\" tests.",
    "- Add a short comment naming the upstream change this handles (commit and date).",
    "- If a file moved, update FILES and anything else that names the old path.",
    `- Run ${TEST_CMD} until it passes.`,
    "- If it can't be fixed safely, change nothing and say why.",
  );
  if (feedback) {
    L.push("", `Your previous attempt was rejected: ${feedback.reason}`);
    if (feedback.output) L.push("", tail(feedback.output, 1500));
    L.push("", "Fix that. The checkout still has your previous edits.");
  }
  L.push("", "End your reply with one line: SUMMARY: <one plain sentence: what changed upstream and what you changed. No em dashes.>");
  return L.join("\n");
}

// ---- outside effects (each replaceable in tests) ----

async function probe({ gh, sha, build = am.buildAdminMap }) {
  const out = path.join(os.tmpdir(), `v3am-probe-${process.pid}.md`);
  try {
    await build({ gh, outFile: out });
    return { sha, ok: true };
  } catch (e) {
    return { sha, ok: false, kind: classify(e), error: String((e && e.message) || e).slice(0, 400) };
  } finally {
    fs.rmSync(out, { force: true });
  }
}

function readState() { try { return JSON.parse(fs.readFileSync(STATE(), "utf8")); } catch { return {}; } }
function writeState(s) {
  fs.mkdirSync(path.dirname(STATE()), { recursive: true });
  fs.writeFileSync(`${STATE()}.tmp`, JSON.stringify(s, null, 2) + "\n");
  fs.renameSync(`${STATE()}.tmp`, STATE());
}
function goodSha(state) {
  if (state.okSha) return state.okSha;
  const m = readOr(path.join(GEN_DIR(), "admin-map.md")).match(/ @ ([0-9a-f]{7,40}) /);
  return m ? m[1] : null;
}

async function gatherContext({ gh, sha, goodSha: good, error, dir }) {
  const files = [...Object.values(am.FILES), am.MESSAGES];
  const up = path.join(dir, "upstream");
  const missing = [];
  for (const f of files) {
    try {
      const t = await gh(`/repos/${am.REPO}/contents/${f}?ref=${sha}`, { raw: true });
      fs.mkdirSync(path.dirname(path.join(up, f)), { recursive: true });
      fs.writeFileSync(path.join(up, f), t);
    } catch (e) {
      if (e.status === 404) missing.push(f); else throw e;
    }
  }
  let changes = "";
  if (good) {
    try {
      const cmp = await gh(`/repos/${am.REPO}/compare/${good}...${sha}`);
      const want = new Set(files);
      changes = (cmp.files || []).filter((x) => want.has(x.filename) || want.has(x.previous_filename))
        .map((x) => `### ${x.status} ${x.previous_filename ? `${x.previous_filename} -> ` : ""}${x.filename}\n${x.patch || "(no patch: too large)"}`).join("\n\n");
    } catch (e) {
      changes = `(compare ${short(good)}...${short(sha)} failed: ${e.message})`;
    }
  }
  if (changes) fs.writeFileSync(path.join(dir, "CHANGES.diff"), changes.slice(0, 200000));
  const file = failingFile(error);
  let commits = [];
  if (file) {
    try {
      const cs = await gh(`/repos/${am.REPO}/commits?path=${file}&sha=${sha}&per_page=3`);
      commits = (Array.isArray(cs) ? cs : []).map((c) => ({ sha: short(c.sha), date: String(c.commit.author.date).slice(0, 10), subject: c.commit.message.split("\n")[0].slice(0, 100) }));
    } catch {}
  }
  return { file, commits, missing, hasChanges: Boolean(changes) };
}

function makeWorktree({ repo = REPO_DIR, dir, rev = "HEAD" }) {
  git(["-C", repo, "worktree", "add", "--detach", dir, rev]);
  const nm = path.join(repo, "node_modules");
  if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(dir, "node_modules"));
  return git(["-C", dir, "rev-parse", "HEAD"]).trim();
}

function removeWorktree({ repo = REPO_DIR, dir }) {
  try { git(["-C", repo, "worktree", "remove", "--force", dir]); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
  try { git(["-C", repo, "worktree", "prune"]); } catch {}
}

// Build the map with the worktree's code, in a child process (it loads the edited parser).
function buildIn({ wt, env = process.env, timeoutMs = 3 * 60 * 1000 }) {
  const out = path.join(path.dirname(wt), "admin-map.md");
  const mod = JSON.stringify(path.join(wt, "src", "v3AdminMap.js"));
  const script = `const am=require(${mod});am.buildAdminMap({gh:am.makeGh(),outFile:${JSON.stringify(out)}}).then((r)=>console.log(JSON.stringify({ok:true,r})),(e)=>console.log(JSON.stringify({ok:false,error:String((e&&e.message)||e),status:(e&&e.status)||null})))`;
  let res;
  try {
    const raw = execFileSync(process.execPath, ["-e", script], { cwd: wt, env, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] });
    res = JSON.parse(raw.trim().split("\n").pop());
  } catch (e) {
    return { ok: false, kind: "parser", error: `admin map: the build crashed: ${tail(e.stderr || e.message, 300)}` };
  }
  if (!res.ok) return { ok: false, kind: classify({ message: res.error, status: res.status }), error: res.error.slice(0, 400) };
  return { ok: true, counts: res.r, md: readOr(out) };
}

function changedFiles(wt) {
  return git(["-C", wt, "status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean)
    .map((l) => l.slice(3).replace(/^.* -> /, "").replace(/^"|"$/g, ""))
    .filter((f) => !f.startsWith(`${CTX}/`) && f !== "node_modules");
}

function runTests(wt, env = process.env) {
  const files = TESTS.filter((f) => fs.existsSync(path.join(wt, f)));
  try {
    execFileSync(process.execPath, ["--test", ...files], { cwd: wt, env, encoding: "utf8", timeout: 5 * 60 * 1000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true };
  } catch (e) {
    const lines = `${e.stdout || ""}\n${e.stderr || ""}`.split("\n").filter((l) => /^\s*not ok|Error|expected|actual|^# (pass|fail)/i.test(l));
    return { ok: false, output: tail(lines.join("\n") || e.message, 1500) };
  }
}

function validate({ wt, oldTests, env = process.env, tests = runTests, build = buildIn }) {
  const bad = checkChanges({ changed: changedFiles(wt), oldTests, newTests: readOr(path.join(wt, "src", "v3AdminMap.test.js")) });
  if (bad) return { ok: false, reason: bad };
  const t = tests(wt, env);
  if (!t.ok) return { ok: false, reason: "the tests fail", output: t.output };
  const b = build({ wt, env });
  if (!b.ok) return { ok: false, reason: "the map still doesn't build from live Production", output: b.error };
  const keys = keyLikeLabels(b.md);
  if (keys.length) return { ok: false, reason: `labels came out as message keys: ${keys.slice(0, 3).join(", ")}` };
  return { ok: true, counts: b.counts };
}

function diff(wt) { return git(["-C", wt, "diff", "--", ...TARGETS]); }

// Commit in the worktree, then fast-forward the Air's checkout to it. The merge refuses (and
// changes nothing) if main moved meanwhile or someone has uncommitted edits to these files.
function commitFix({ repo = REPO_DIR, wt, baseSha, message }) {
  if (git(["-C", repo, "rev-parse", "HEAD"]).trim() !== baseSha) return { error: "the DA's code got a new commit while fixing, so nothing was committed" };
  if (git(["-C", repo, "status", "--porcelain", "--", ...TARGETS]).trim()) return { error: `someone has uncommitted edits to ${TARGETS.join(" or ")} on the Air, so nothing was committed` };
  try {
    git(["-C", wt, "add", "--", ...TARGETS]);
    git(["-C", wt, "commit", "-q", "-m", message]);
    const sha = git(["-C", wt, "rev-parse", "HEAD"]).trim();
    git(["-C", repo, "merge", "-q", "--ff-only", sha]);
    return { sha: short(sha).slice(0, 7) };
  } catch (e) {
    return { error: `commit failed, nothing changed: ${tail(e.stderr || e.message, 200)}` };
  }
}

// Rerun the knowledge refresh and wait for its verdict in the log.
async function rerunRefresh({ sha, kick = () => execFileSync("launchctl", ["kickstart", `gui/${process.getuid()}/com.mioda.v3-knowledge`]), waitMs = REFRESH_WAIT_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now }) {
  const logFile = REFRESH_LOG();
  let from = 0;
  try { from = fs.statSync(logFile).size; } catch {}
  kick();
  for (const end = now() + waitMs; now() < end;) {
    await sleep(10000);
    let added = "";
    try { const fd = fs.openSync(logFile, "r"); const n = fs.fstatSync(fd).size - from; if (n > 0) { const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, from); added = b.toString("utf8"); } fs.closeSync(fd); } catch {}
    if (/\[v3-refresh\] done$/m.test(added)) return readOr(path.join(GEN_DIR(), "admin-map.md")).includes(` @ ${short(sha)} `);
    if (/\[v3-refresh\] (failed|skipped)/m.test(added)) return false;
  }
  return false;
}

function post(level, text) { require("./v3Refresh").opsAlert(require("./ops/events").emit)(level, text); }

function claudeEnv() {
  return require("./mioVaRunner").buildSpawnEnv({ envAllow: require("./v3Prompt").V3_ENV_ALLOW });
}

// claude can edit files only inside the worktree (acceptEdits; anything else would need an
// approval nobody can give in -p) and run only the admin-map test file. No MCP servers.
function runClaude({ prompt, cwd, env = claudeEnv(), timeoutMs = CLAUDE_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const args = ["-p", "--model", MODEL(), "--permission-mode", "acceptEdits", "--tools", "Read,Edit,Write,Grep,Glob,Bash",
      "--allowedTools", `Bash(${TEST_CMD})`, "--strict-mcp-config", "--output-format", "text"];
    const child = spawn("claude", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`claude timed out after ${Math.round(timeoutMs / 60000)} min`)); }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`claude exited ${code}: ${tail(err || out, 200)}`));
      if (/OAuth|Failed to authenticate|usage limit/i.test(out) && out.length < 400) return reject(new Error(`claude didn't run: ${tail(out, 150)}`));
      resolve(out);
    });
    child.stdin.end(prompt);
  });
}

const DEPS = { prodSha: am.prodSha, probe, readState, writeState, goodSha, makeWorktree, removeWorktree, readTests: (wt) => readOr(path.join(wt, "src", "v3AdminMap.test.js")), buildIn, gatherContext, runClaude, validate, diff, commitFix, rerunRefresh, post };

async function run({ gh, deps = {}, dry = false, baseRev = null, log = () => {} }) {
  const d = { ...DEPS, ...deps };
  const state = d.readState();
  let sha;
  try {
    sha = await d.prodSha(gh);
  } catch (e) {
    log(`Production commit unavailable: ${e.message}`);
    return { action: "skip", why: "prodSha" };
  }
  if (!baseRev) {
    if (sha === state.okSha) return { action: "unchanged" };
    const p = await d.probe({ gh, sha });
    const act = decide(state, p);
    if (act === "ok") { if (!dry) d.writeState({ ...state, okSha: sha, okAt: new Date().toISOString() }); return { action: "ok", sha: short(sha) }; }
    if (act === "skip") return { action: "skip", why: p.kind === "transient" ? `transient: ${p.error}` : "already tried this error on this commit" };
  }

  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "v3fix-"));
  const wt = path.join(parent, "wt");
  let res, error = null, ctx = null, summary = "";
  try {
    const baseSha = d.makeWorktree({ dir: wt, rev: baseRev || "HEAD" });
    // Reproduce with the worktree's code: this is the failure claude must fix.
    const repro = d.buildIn({ wt });
    if (repro.ok) {
      if (!dry && !baseRev) d.writeState({ ...state, okSha: sha, okAt: new Date().toISOString() });
      return { action: "ok", sha: short(sha), note: "builds with the current code" };
    }
    if (repro.kind === "transient") return { action: "skip", why: `transient: ${repro.error}` };
    error = repro.error;
    log(`map fails on ${short(sha)}: ${error}`);
    ctx = await d.gatherContext({ gh, sha, goodSha: d.goodSha(state), error, dir: path.join(wt, CTX) });
    const oldTests = d.readTests(wt);
    let v = null, feedback = null;
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      let out;
      try {
        out = await d.runClaude({ prompt: buildPrompt({ sha, goodSha: d.goodSha(state), error, ctx, feedback }), cwd: wt });
      } catch (e) {
        v = { ok: false, reason: `claude didn't finish: ${e.message}` };
        break;
      }
      summary = parseSummary(out) || summary;
      v = d.validate({ wt, oldTests });
      log(`round ${round}: ${v.ok ? "passed every check" : `rejected: ${v.reason}`}`);
      if (v.ok) break;
      feedback = v;
    }
    if (!v.ok) res = { action: "failed", reason: v.reason };
    else if (dry) res = { action: "dry-ok", summary, diff: d.diff(wt) };
    else {
      const message = [
        `fix(V3 admin map, auto): ${summary || "read the reshaped upstream file"}`.slice(0, 200), "",
        `The V3 knowledge refresh failed on mio-platform ${short(sha)}: ${error}`,
        `Upstream: ${commitsLine(ctx)}.`, "",
        `Fixed by the auto-fix job (src/v3AdminMapFix.js, claude ${MODEL()}). Checked by the job: only the parser and its test changed, every existing test kept, a test added, the V3 tests pass, the map builds from live Production and no label is a message key.`,
      ].join("\n");
      const c = d.commitFix({ wt, baseSha, message });
      if (c.error) res = { action: "failed", reason: c.error };
      else res = { action: "fixed", commit: c.sha, refreshed: await d.rerunRefresh({ sha }), summary };
    }
  } finally {
    d.removeWorktree({ dir: wt });
    fs.rmSync(parent, { recursive: true, force: true });
  }

  if (dry || baseRev) return res;
  const upstream = commitsLine(ctx);
  if (res.action === "fixed") {
    d.post("info", noDash(`[V3] Admin map fixed itself: ${res.summary || "the parser reads the reshaped file"} Upstream: ${upstream}. Commit ${res.commit} on the DA server; ${res.refreshed ? `refresh ran OK on ${short(sha)}` : "the refresh picks it up on its next hourly run"}.`));
  } else {
    d.post("fail", noDash(`[V3] Admin map auto-fix couldn't fix this one, so the code is unchanged and the refresh keeps the previous pack. Why: ${res.reason}. Upstream: ${upstream}. Error: ${error}`));
  }
  d.writeState(record(d.readState(), sha, { error, at: new Date().toISOString(), result: res.action === "fixed" ? `fixed ${res.commit}` : `failed: ${res.reason}` }));
  return res;
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry");
  const bi = args.indexOf("--base");
  const baseRev = bi >= 0 ? args[bi + 1] : null;
  if (baseRev && !dry) { console.error("--base works only with --dry"); process.exit(2); }
  const log = (...a) => console.log(new Date().toISOString(), "[v3-adminmap-fix]", ...a);
  try {
    const r = await run({ gh: am.makeGh(), dry, baseRev, log });
    if (dry && r && r.diff) { console.log(r.diff); delete r.diff; }
    if (r.action !== "unchanged") log(JSON.stringify(r));
    process.exit(0);
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 300);
    log("crashed: " + msg);
    if (!dry) {
      const s = readState();
      if (s.lastCrash !== msg) { post("fail", `[V3] admin map auto-fix crashed: ${msg}`); writeState({ ...s, lastCrash: msg }); }
    }
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = { classify, failingFile, decide, record, testNames, checkChanges, keyLikeLabels, parseSummary, buildPrompt, run, probe, validate, commitFix, buildIn, TARGETS };
