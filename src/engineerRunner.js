// Runs the /engineer agent headless (claude -p) against a production issue and
// returns the findings text. Mirrors mioVaRunner's spawn + stream-json parsing,
// but points claude at the ENGINEER context dir (engineer/CLAUDE.md = read-only
// investigator instructions) instead of the mio-da persona. The prompt is piped
// via stdin. Read-only: this NEVER mutates a production system (the context
// enforces it); it investigates Sentry / GitHub source / HubSpot / internal API
// and writes a report.

const fallback = require("./fallbackLlm");
const timeoutPartial = require("./timeoutPartial"); // a timed-out run still posts what it found
const { createEvidenceLog } = require("./evidence");

const ENGINEER_DIR = process.env.ENGINEER_DIR || "";
const MODEL = process.env.ENGINEER_MODEL || "sonnet";
const TIMEOUT_MS = Number(process.env.ENGINEER_TIMEOUT_MS || 12 * 60 * 1000);
const STALL_MS = Number(process.env.ENGINEER_STALL_MS || 90 * 1000);
const MAX_THINKING = Number(process.env.ENGINEER_MAX_THINKING || 6000);
const MAX_ATTEMPTS = Number(process.env.ENGINEER_ATTEMPTS || 2);
// Same working file-credential config dir as the main draft path (launchd cannot
// reach the Keychain-based default ~/.claude). Strip any leaked ambient OAuth token.
const CLAUDE_CONFIG_DIR_ENG = process.env.ENGINEER_CLAUDE_CONFIG_DIR || process.env.MIOVA_CLAUDE_CONFIG_DIR || "";

const log = (...a) => console.log(new Date().toISOString(), "[engineer]", ...a);

// Friendly one-liners for the live Slack status, from the tool the model calls.
function describeTool(c) {
  const name = c.name || "";
  const inp = c.input || {};
  if (name === "Bash") {
    const cmd = String(inp.command || "");
    if (/sentry\.io/.test(cmd)) return "🐛 Checking Sentry…";
    if (/api\.github\.com|raw\.githubusercontent/.test(cmd)) return "📂 Reading source on GitHub…";
    if (/api\.hubapi\.com/.test(cmd)) return "🎫 Pulling the HubSpot ticket…";
    if (/membership\.io\/api|app\.membership\.io/.test(cmd)) return "🔎 Querying the internal API…";
    if (/horizon/.test(cmd)) return "⚙️ Looking at Horizon jobs…";
    return "💻 Running a check…";
  }
  if (name === "Read") return `📄 Reading ${(inp.file_path || "a file").split("/").slice(-1)[0]}…`;
  if (name === "Grep") return `🔍 Searching for \`${String(inp.pattern || "").slice(0, 40)}\`…`;
  if (name === "Glob") return "🗂️ Locating files…";
  return "🧰 Working…";
}

// One claude spawn. Rejects with a `.stalled` error if no output for stallMs, and a
// `.timedOut` one at timeoutMs. resume + extraArgs are for the timed-out write-up.
function spawnOnce(promptString, { onProgress, onTool, onEvidence, onSessionId, resume, extraArgs = [], timeoutMs = TIMEOUT_MS, stallMs = STALL_MS, thinkTokens = MAX_THINKING } = {}) {
  const { spawn } = require("child_process");
  return new Promise((resolve, reject) => {
    log(`spawn (model=${MODEL}${CLAUDE_CONFIG_DIR_ENG ? ` cfg=${CLAUDE_CONFIG_DIR_ENG}` : ""} MAX_THINKING_TOKENS=${thinkTokens}${resume ? ` resume=${String(resume).slice(0, 8)}…` : ""})`);
    const resumeArgs = resume ? ["--resume", String(resume)] : []; // must come right after -p
    const child = spawn(
      "claude",
      ["-p", ...resumeArgs, "--dangerously-skip-permissions", "--model", MODEL, "--output-format", "stream-json", "--verbose", "--include-partial-messages", ...extraArgs],
      { cwd: ENGINEER_DIR, shell: true, env: (() => { const e = { ...process.env, MAX_THINKING_TOKENS: String(thinkTokens), ...(CLAUDE_CONFIG_DIR_ENG ? { CLAUDE_CONFIG_DIR: CLAUDE_CONFIG_DIR_ENG } : {}) }; require("./claudeAuthEnv")(e, { configDir: CLAUDE_CONFIG_DIR_ENG }); e.HOME = process.env.MIODA_CLAUDE_HOME || "/Users/brandon/.mioda-home"; e.PATH = "/Users/brandon/nova-tools/da-shims:" + (e.PATH || process.env.PATH || ""); require("../egress-proxy/egress-env")(e); require("./billingEnv").scrubBillingEnv(e); return e; })() }
    );

    let buf = "", err = "", result = null, curTool = null, done = false, sessionSeen = false;
    let lastProgress = Date.now();
    const emit = (m) => { if (onProgress) { try { onProgress(m); } catch {} } }; const evid = (x) => { if (onEvidence) { try { onEvidence(x); } catch {} } }; const seenTools = new Set(); const tool = (id, name) => { if (!name) return; if (id) { if (seenTools.has(id)) return; seenTools.add(id); } if (onTool) { try { onTool(String(name)); } catch {} } };
    const finish = (fn, arg) => { if (done) return; done = true; clearTimeout(timer); clearInterval(stall); try { child.kill("SIGKILL"); } catch {} fn(arg); };
    const timer = setTimeout(() => { const e = new Error("engineer run timed out"); e.timedOut = true; e.limitMs = timeoutMs; finish(reject, e); }, timeoutMs);
    const stall = setInterval(() => {
      if (result == null && Date.now() - lastProgress > stallMs) {
        log("stall watchdog fired — killing claude (silent " + Math.round((Date.now() - lastProgress) / 1000) + "s)");
        const e = new Error("model stalled (no output)"); e.stalled = true; finish(reject, e);
      }
    }, 10000);

    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (!sessionSeen && ev && ev.session_id) { sessionSeen = true; if (onSessionId) { try { onSessionId(String(ev.session_id)); } catch {} } }
        if (ev.type === "stream_event" && ev.event) {
          const e = ev.event;
          if (e.type === "content_block_start") {
            lastProgress = Date.now();
            const cb = e.content_block || {};
            if (cb.type === "thinking") emit("🧠 Thinking through the trace…");
            else if (cb.type === "text") emit("✍️ Writing up the findings…");
            else if (cb.type === "tool_use") curTool = { id: cb.id, name: cb.name, json: "" };
          } else if (e.type === "content_block_delta") {
            lastProgress = Date.now();
            if (curTool && e.delta && e.delta.type === "input_json_delta") curTool.json += e.delta.partial_json || "";
          } else if (e.type === "content_block_stop" && curTool) {
            let input = {}; try { input = JSON.parse(curTool.json || "{}"); } catch {}
            emit(describeTool({ name: curTool.name, input })); tool(curTool.id, curTool.name);
            evid({ kind: "call", id: curTool.id, name: curTool.name, input });
            curTool = null;
          }
        } else if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
          for (const c of ev.message.content) if (c.type === "tool_use") { lastProgress = Date.now(); emit(describeTool(c)); tool(c.id, c.name); evid({ kind: "call", id: c.id, name: c.name, input: c.input }); }
        } else if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
          // Tool results: the evidence the Codex reviewer checks the findings against.
          for (const c of ev.message.content) if (c && c.type === "tool_result") evid({ kind: "result", id: c.tool_use_id, content: c.content, isError: !!c.is_error });
        } else if (ev.type === "result") {
          lastProgress = Date.now();
          result = typeof ev.result === "string" ? ev.result : result;
        }
      }
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => finish(reject, e));
    child.on("close", (code) => {
      if (result != null) finish(resolve, result);
      else finish(reject, new Error(err.trim() || `claude exited ${code} without a result`));
    });
    child.stdin.write(promptString);
    child.stdin.end();
  });
}

// The run hit its time limit: write up what it found (timeoutPartial.js) and return that,
// disclaimer first, as the findings. Same cwd, account and env as the run; the resume keeps
// the tools list but gets one turn, the fresh write-up gets no tools.
async function partialAfterTimeout(err, opts, seen, sid) {
  const limitMs = err.limitMs || TIMEOUT_MS;
  log(`timed out after ${timeoutPartial.limitText(limitMs)} (${seen.count()} tool calls) — writing up partial findings`);
  const base = { onProgress: opts.onProgress };
  const spawn = {
    resume: (s, p, t) => spawnOnce(p, { ...base, ...t, resume: s, thinkTokens: 2000, extraArgs: ["--max-turns", "1"] }),
    fresh: (p, t) => spawnOnce(p, { ...base, ...t, thinkTokens: 0, extraArgs: ["--tools", '""', "--strict-mcp-config"] }),
  };
  const r = await timeoutPartial.recoverPartial({
    limitMs, sessionId: sid, question: opts.fallbackText, entries: seen.entries(), spawn, log, onProgress: opts.onProgress,
    isBad: (t) => fallback.looksLikeUsageLimit(t),
  });
  log(`partial findings ready (${r.source})`);
  if (typeof opts.onTimedOut === "function") { try { opts.onTimedOut({ limitMs, source: r.source, steps: seen.count() }); } catch {} }
  return r.text;
}

// Retry a stalled first response (the hang is almost always the initial request).
async function spawnWithRetry(promptString, opts = {}) {
  // partialOnTimeout (the first Investigate deeper run): keep the run's evidence and
  // session id so a timeout can still post what it found.
  let seen = null, sid = null;
  if (opts.partialOnTimeout) {
    seen = createEvidenceLog();
    const ev = opts.onEvidence;
    opts = { ...opts, onEvidence: (x) => { seen.onEvidence(x); if (ev) ev(x); }, onSessionId: (s) => { sid = s; } };
  }
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const out = await spawnOnce(promptString, opts);
      // Same trap as mioVaRunner: a hit usage limit comes back as a successful
      // result, not an error, and would be posted as the investigation findings.
      if (fallback.looksLikeUsageLimit(out)) {
        lastErr = new Error(`claude usage limit — ${String(out).trim().replace(/\s+/g, " ").slice(0, 120)}`);
        lastErr.usageLimit = true;
        log(`usage limit hit — ${lastErr.message}`);
        break;
      }
      return out;
    }
    catch (e) { lastErr = e; if (!e.stalled || attempt === MAX_ATTEMPTS) break; log(`stalled — retry ${attempt + 1}/${MAX_ATTEMPTS}`); }
  }

  if (seen && timeoutPartial.isTimeout(lastErr)) return partialAfterTimeout(lastErr, opts, seen, sid);

  // Anthropic down: fall through to the backup chain rather than losing the
  // investigation entirely. Tier 1 (gemini) can still read source and hit Sentry
  // and GitHub, so an engineer report from it is genuinely useful; the tool-less
  // tiers can only reason about the symptom, which the banner makes explicit.
  if (opts.noFallback !== true && fallback.isApiOutage(lastErr)) {
    log(`claude unavailable (${lastErr.message}) — trying backup LLM`);
    try {
      const r = await fallback.runFallback(promptString, opts.fallbackText || "", { onProgress: opts.onProgress, log, cause: lastErr && lastErr.usageLimit ? "limit" : "outage" });
      if (typeof opts.onFallback === "function") { try { opts.onFallback(r.tier); } catch {} }
      return `${r.banner}\n\n${r.text}`;
    } catch (fe) {
      log(`backup LLM also failed — ${fe.message}`);
    }
  }
  throw lastErr;
}

function buildPrompt(input, { critique } = {}) {
  // A Codex review round: its critique gets its own section after the issue, so the
  // 8000-char issue cap below can never cut it off.
  const review = critique
    ? [``, `--- SECOND-REVIEWER CRITIQUE OF YOUR PREVIOUS REPORT (re-verify every point with a real check, then write the report again) ---`, String(critique).slice(0, 6000)]
    : [];
  return [
    `You are Mio DA, using your deeper engineering-investigation capability. Your instructions (Step 0 identifier resolution, Sentry / GitHub-source / HubSpot / internal-API playbooks, and the READ-ONLY safety rules) are ALREADY LOADED from CLAUDE.md — follow them exactly.`,
    `This is a HEADLESS, READ-ONLY investigation running unattended on the Air. Investigate the issue below, verify with real checks (for a searchie-<uuid>, Laravel's own log of it in Loki; the Sentry issue + stack trace; the exact source file:line on GitHub; ticket context) rather than guessing, and produce the concise Slack report defined in your instructions (Root cause / Evidence / Suggested fix / Confidence).`,
    `You CANNOT run raw SQL from this box, BUT you CAN read production server logs READ-ONLY via Loki (/usr/local/bin/node /Users/brandon/nova-tools/loki-ro.mjs, Step 1c of your instructions; run it yourself) and production data cross-team, READ-ONLY, via Nova (the admin DB over every team). Run: /usr/local/bin/node /Users/brandon/nova-tools/nova-ro.mjs "/nova-api/<path>". Resolve an account from an email with users?search=<email>, then teams?viaResource=users&viaResourceId={userId}&viaRelationship=teams, then hubs?viaResource=teams&viaResourceId={teamId}&viaRelationship=hubs, then audiences / subscriptions / prices. USE Nova to resolve the concrete records (audience/hub/team/subscription IDs, statuses, flags) BEFORE concluding, and put them in your Evidence. Never hand off a DB read that Nova can serve; defer to a human only if it genuinely needs raw SQL. NEVER mutate anything via nova-ro (GET-only, code-enforced).`,
    `CROSS-TEAM MEMBER VIEW (the one write-class exception, sanctioned): to SEE a customer's member's logged-in view that reads can't reach (a member-only page, a client-side rendering bug, member-specific stats), run \`/usr/local/bin/node /Users/brandon/nova-tools/impersonate-view.mjs --owner <ownerUserId> --member <memberEmail> --hub <hubHash> [--path /x] [--click "Label"] --out /tmp/shot.png --i-am-authorized\`. It impersonates the hub OWNER via Nova (so the member becomes visible), mints the member magic link, screenshots AS the member, and ALWAYS reverts (verified). Resolve the OWNER user id + hub hash + member email via Nova first (the owner is the account holder, NOT the member). READ-ONLY: never trigger any write while impersonated; if it prints a 🔴 LEAVE-FAILED, the Nova session is polluted — say so loudly. See ~/nova-tools/NOVA-GUARDRAILS.md §2.`,
    `FILES — when the agent wants data as a file (a CSV report), build it yourself: save it in "$MIODA_FILES_DIR" (python3's csv module) and add a line \`FILE: <path> | <what it holds: hub, period, rows>\`. It is posted in this thread after your answer. Check first that it can be done without the database: capabilities.md → "CSV reports" (owner-read.mjs, loki-ro count); if it can't, say so in one line and offer the closest file you can make. Watch time per video is the export pipeline's job, not yours.`,
    ``,
    `--- ISSUE TO INVESTIGATE ---`,
    String(input || "").slice(0, 8000),
    ...review,
  ].join("\n");
}

// Lessons loop (docs/lessons-loop.md): prepend active engineer-scope lessons. Lazy,
// cached store; best-effort — any failure yields no block and the run is unchanged.
let _lessonStore = null;
function withLessons(prompt) {
  try {
    if (!_lessonStore) {
      const { createStore } = require("./store");
      _lessonStore = createStore(process.env.STORE_PATH || require("path").join(__dirname, "..", "data", "state.db"));
    }
    const rows = _lessonStore.activeLessons("engineer", 30);
    const block = require("./lessons").renderBlock(rows);
    if (!block) return prompt;
    try { rows.forEach((r) => _lessonStore.bumpLessonApplied(r.id)); } catch {}
    return `${block}\n\n${prompt}`;
  } catch { return prompt; }
}

// Public: investigate an issue string, return the findings report text.
// onEvidence receives the run's tool calls/results (for the Codex reviewer); critique
// is a reviewer critique to answer on a revision round. onFallback used to be dropped
// here, so callers never learned a backup model had answered; it now passes through.
async function runEngineer(input, { onProgress, onTool, onEvidence, onFallback, critique, videoFiles, onVideo, partialOnTimeout, onTimedOut } = {}) {
  if (!ENGINEER_DIR) throw new Error("ENGINEER_DIR not set — engineer is not configured on this server");
  // The investigation type and first lookups (src/prefetch.js), alongside the video watch.
  const prefetchP = critique ? null : require("./prefetch").prefetch(input, { log }).catch(() => null);
  // Watch any customer video in the issue first (watchVideo.js), same as the desk; a
  // video the desk run already watched comes straight from the cache.
  let video = "";
  try {
    video = await require("./watchVideo").videoContext(input, { files: videoFiles || [], onProgress, log });
    if (video && onVideo) onVideo(video);
  } catch (e) { log("video watch skipped: " + e.message); }
  const pre = prefetchP ? await prefetchP : null;
  if (pre && onProgress) { const s = require("./prefetch").statusLine(pre); if (s) onProgress(s); }
  const raw = await spawnWithRetry(withLessons(buildPrompt(input, { critique }) + (pre ? pre.block : "") + video), { onProgress, onTool, onEvidence, onFallback, partialOnTimeout, onTimedOut, fallbackText: String(input || "").slice(0, 4000) });
  return String(raw || "").trim();
}

module.exports = { runEngineer, spawnWithRetry }; // spawnWithRetry: for the timeout-partial test
