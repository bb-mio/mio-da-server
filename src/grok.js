// grok — xAI's Grok, run LOCKED DOWN on Brandon's subscription (Grok Build CLI, `grok -p`),
// for what Claude on this box can't do: live web and X search (Brandon, 2026-10-27: "supplement
// the DA"; Cloudflare watcher; gap checks).
//
// Signed in once with `GROK_HOME=~/.mioda-grok grok login --device-auth` (brandon.b@membership.io).
// No API key; usage counts against the plan.
//
// LOCKED (canary-tested 2026-10-27: a planted secret never reached it):
//   --tools web_search,web_fetch   every other tool removed: no shell, no file reads, no edits
//   --sandbox strict               reads only its empty working folder and system paths
//   --deny "WebFetch(file:*)"      it DID try to read the secret with web_fetch file:///…; only the
//   --allow "WebFetch(https://*)"  missing approval stopped it, so file: is denied outright
//   --no-subagents, --max-turns, an empty temp cwd, a bare env, telemetry and auto-update off
//   NEVER --always-approve. Everything sent is secrets-redacted first. Only what the caller puts
//   in the prompt leaves the box; never put customer data in a search.
//
// One run at a time (data/grok.lock): sign-ins with rotating refresh tokens break when two runs
// refresh at once. Each run is logged to data/grok.jsonl (purpose, seconds, ok), which is the
// usage record against the plan.
//
//   node src/grok.js search "<question>"   a live web/X answer with sources (the DA's tool)
require("./env");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const GROK_BIN = process.env.GROK_BIN || "/Users/brandon/.local/node/bin/grok";
const GROK_HOME = process.env.MIODA_GROK_HOME || path.join(os.homedir(), ".mioda-grok");
const LOG = () => process.env.GROK_LOG || path.join(ROOT, "data", "grok.jsonl");
const lockPath = () => process.env.GROK_LOCK || path.join(ROOT, "data", "grok.lock");

// The locked command line. Pure, so the lockdown is tested.
function lockedArgs({ cwd, promptFile, maxTurns = 6, model, effort } = {}) {
  return [
    "--prompt-file", promptFile,
    "--cwd", cwd,
    "--tools", "web_search,web_fetch",
    "--sandbox", "strict",
    "--allow", "WebFetch(https://*)",
    "--deny", "WebFetch(file:*)",
    "--no-subagents",
    "--max-turns", String(maxTurns),
    "--output-format", "json",
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--reasoning-effort", effort] : []),
  ];
}

// The bare environment: nothing of the DA's (.env tokens, cookies) is inherited.
function lockedEnv() {
  return {
    PATH: `${path.dirname(GROK_BIN)}:/usr/bin:/bin`,
    HOME: os.homedir(),
    GROK_HOME,
    LANG: "en_US.UTF-8",
    GROK_TELEMETRY_ENABLED: "false",
    GROK_TELEMETRY_MIXPANEL_ENABLED: "false",
    GROK_TELEMETRY_TRACE_UPLOAD: "false",
    GROK_TELEMETRY_EVENTS_URL: "",
  };
}

// grok's JSON result → { text, stop }. Anything else (an error line) → { error }.
function parseOutput(out) {
  const s = String(out || "").trim();
  const start = s.indexOf("{");
  if (start >= 0) {
    try {
      const j = JSON.parse(s.slice(start));
      const text = String(j.text || j.result || "").trim();
      if (j.stopReason === "cancelled" && !text) return { error: `cancelled: ${s.slice(0, start).trim().slice(0, 200) || "a tool needed approval"}` };
      return { text, stop: j.stopReason || null };
    } catch {}
  }
  return { error: s.split("\n").filter(Boolean).pop() || "no output" };
}

async function withLock(fn, { waitMs = 120000, staleMs = 600000 } = {}) {
  const p = lockPath();
  const start = Date.now();
  for (;;) {
    try { const fd = fs.openSync(p, "wx"); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { if (Date.now() - fs.statSync(p).mtimeMs > staleMs) { fs.rmSync(p, { force: true }); continue; } } catch {}
      if (Date.now() - start > waitMs) return { error: "another Grok run held the lock too long" };
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  try { return await fn(); } finally { try { fs.rmSync(p, { force: true }); } catch {} }
}

function run(args, { timeoutMs, cwd } = {}) {
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    const child = spawn(GROK_BIN, args, { env: lockedEnv(), stdio: ["ignore", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { require("./procTree").killTree(child.pid, { graceMs: 1000 }); } catch {} finish({ code: -1, out, err, timedOut: true }); }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => finish({ code: -1, out, err: `${err}${e.message}` }));
    child.on("close", (code) => finish({ code, out, err }));
  });
}

// Renew the sign-in before each run, OUTSIDE the sandbox. Grok's access token lasts ~6 hours and the
// CLI renews it by writing auth.json(.lock) in GROK_HOME, which `--sandbox strict` forbids: from
// 2026-10-27 18:34 every run 401'd, retried silently for 3 minutes and timed out (152 runs, no
// alert; Brandon: "Grok is still timing out after 3 minutes"). `grok models` makes no model call
// and runs no tools; it only refreshes the token. → null when signed in, else the reason.
// Near expiry it prints "Not authenticated." and THEN renews the token, which succeeds a moment later:
// every renewal from 2026-11-06 to 11-10 (12 of 12) cost that review its Grok half. So "not signed in"
// is checked once more, against the renewed token, before it's believed.
async function refreshSignIn({ runImpl = run } = {}) {
  const check = async () => {
    const r = await runImpl(["models"], { timeoutMs: 30000, cwd: os.tmpdir() });
    const out = `${r.out || ""}\n${r.err || ""}`;
    if (r.timedOut) return "the sign-in check timed out";
    if (/not authenticated|log ?in required|please log ?in/i.test(out) && !/logged in with/i.test(out)) return "not signed in";
    return null;
  };
  const first = await check();
  return first === "not signed in" ? check() : first;
}
// Did this run fail on the sign-in? Grok's own log says so even when stdout is silent.
function signInFailedRecently(sinceMs) {
  try {
    const p = path.join(GROK_HOME, "logs", "unified.jsonl");
    const st = fs.statSync(p);
    const fd = fs.openSync(p, "r");
    const len = Math.min(st.size, 200000);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    return buf.toString("utf8").split("\n").some((l) => {
      const ts = Date.parse((l.match(/"ts":"([^"]+)"/) || [])[1]);
      return ts >= sinceMs && /auth 401|auth refresh failed|Invalid or expired credentials/.test(l);
    });
  } catch { return false; }
}

// Ask Grok one thing. → { text } or { error }. purpose names the caller in the usage log.
async function ask(prompt, { purpose = "ask", maxTurns = 6, timeoutMs = 150000, model, effort } = {}) {
  const t0 = Date.now();
  const { redactSecrets } = require("./secrets");
  const r = await withLock(async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "grok-run-"));
    const promptFile = path.join(cwd, "prompt.txt"); // in its own folder: it has no tool that reads files
    try {
      fs.writeFileSync(promptFile, redactSecrets(String(prompt)), { mode: 0o600 });
      const signIn = await refreshSignIn();
      if (signIn) return { error: `Grok isn't signed in on the Air (${signIn}): GROK_HOME=~/.mioda-grok grok login --device-auth` };
      const started = Date.now();
      const res = await run(lockedArgs({ cwd, promptFile, maxTurns, model, effort }), { timeoutMs });
      if (res.timedOut) {
        if (signInFailedRecently(started)) return { error: "Grok isn't signed in on the Air (its token was refused): GROK_HOME=~/.mioda-grok grok login --device-auth" };
        return { error: `timed out after ${Math.round(timeoutMs / 1000)}s` };
      }
      const p = parseOutput(res.out || res.err);
      if (p.error && /not authenticated|log ?in|sign ?in/i.test(`${p.error} ${res.err}`)) return { error: "Grok isn't signed in on the Air (GROK_HOME=~/.mioda-grok grok login --device-auth)" };
      return p.error ? { error: p.error } : { text: p.text };
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
  try { fs.appendFileSync(LOG(), JSON.stringify({ at: new Date().toISOString(), purpose, secs: Math.round((Date.now() - t0) / 1000), ok: !r.error, error: r.error || undefined, chars: r.text ? r.text.length : 0 }) + "\n"); } catch {}
  return r;
}

// The DA's live search: current facts from the web and X, with links, never a guess.
const SEARCH_RULES = [
  "You answer one question for a support assistant at membership.io, using web search (X/Twitter posts included) for CURRENT information.",
  "Search before answering. Give the answer in 2 to 5 sentences, then a 'Sources:' list of the links you used, with dates.",
  "If the sources disagree or are old, say so. If you can't find anything, say 'Nothing found' rather than guessing.",
].join(" ");
const search = (question, opts = {}) => ask(`${SEARCH_RULES}\n\nQuestion: ${question}`, { purpose: "search", ...opts });

module.exports = { ask, search, lockedArgs, lockedEnv, parseOutput, refreshSignIn, GROK_HOME };

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const q = rest.join(" ").trim();
  if (cmd !== "search" || !q) { console.error('usage: node src/grok.js search "<question>"'); process.exit(2); }
  search(q).then((r) => {
    if (r.error) { console.error(`grok: ${r.error}`); process.exit(1); }
    console.log(r.text); process.exit(0);
  });
}
