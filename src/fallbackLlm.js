// Backup LLM chain for when the Anthropic API is unavailable.
//
// Claude going down used to mean the bot simply failed the request. This gives it
// three descending tiers to fall through, so a support answer still lands:
//
//   1. gemini CLI, run right here in MIOVA_DIR. Agentic — it can read agent.md and
//      run the api()/sapi() helpers, so it keeps most of Mio DA's real capability.
//      Needs the internet, but NOT the M1 Pro (that was the whole point of moving
//      it off the laptop: no Remote Login, no "is Brandon's Mac awake at 2am").
//   2. ollama qwen2.5:14b on the M1 Pro over the LAN. Text-only. Off unless
//      FALLBACK_OLLAMA_HOST is set (needs Remote Login / a LAN-bound ollama).
//   3. ollama qwen2.5:3b on this Air. Text-only, ~8.4 tok/s measured, always on.
//      Last resort for "the internet is also down".
//
// Tiers 2 and 3 have NO tools and no agent.md, so they get the raw user ask
// instead of the Claude-Code-shaped prompt, which would only confuse a 3B.
// Every fallback answer is banner-labelled — we never silently swap the model out.

const { spawn } = require("child_process");

const ENABLED = process.env.FALLBACK_ENABLED !== "0";
const MIOVA_DIR = process.env.MIOVA_DIR || ".";
const GEMINI_KEY = process.env.GEMINI_API_KEY || "";
// Flash, not pro: the pro models return nothing on this API key's tier (verified
// 2026-08-04 — 3.6-flash and 2.5-flash answer, 3.1-pro-preview and 2.5-pro do not).
//
// A LIST, because the key is on the free tier and its quota is metered PER MODEL
// (observed: "Quota exceeded for metric: generate_content_free_tier_requests,
// limit: 20, model: gemini-3.5-flash"). When one model's daily 20 is spent, the
// next still answers — so rotating multiplies the fallback's daily headroom
// instead of losing tier 1 for the rest of the day.
const GEMINI_MODELS = (process.env.FALLBACK_GEMINI_MODELS
  || process.env.FALLBACK_GEMINI_MODEL
  || "gemini-3.6-flash,gemini-2.5-flash,gemini-2.0-flash")
  .split(",").map((s) => s.trim()).filter(Boolean);
// Per MODEL. A working gemini answer lands in ~30s, so 3 minutes was pure dead
// air when a model hung: observed 2026-08-11, 3.6-flash and 2.5-flash BOTH timed
// out at 3 min each = 6 minutes of silence before the chain even reached ollama.
const GEMINI_TIMEOUT = Number(process.env.FALLBACK_GEMINI_TIMEOUT_MS || 90 * 1000);
// Hard ceiling across ALL gemini models. One hung model usually means the next
// is hung too, and the caller has its own window to respect.
const GEMINI_TIER_BUDGET = Number(process.env.FALLBACK_GEMINI_BUDGET_MS || 3 * 60 * 1000);
// Remote ollama (M1 Pro). Empty = tier skipped.
const REMOTE_OLLAMA = process.env.FALLBACK_OLLAMA_HOST || "";
const REMOTE_MODEL = process.env.FALLBACK_OLLAMA_MODEL || "qwen2.5:14b";
// Local ollama on the Air. 3B is what fits alongside the server in 8GB.
const LOCAL_OLLAMA = process.env.FALLBACK_LOCAL_OLLAMA_HOST || "127.0.0.1:11434";
const LOCAL_MODEL = process.env.FALLBACK_LOCAL_MODEL || "qwen2.5:3b";
// A 3B at ~8 tok/s needs real headroom for a support-length reply.
const OLLAMA_TIMEOUT = Number(process.env.FALLBACK_OLLAMA_TIMEOUT_MS || 8 * 60 * 1000);

// Does this Claude failure mean "Anthropic is unavailable"?
//
// Deliberately narrow. A stall is almost always a hung tool call or a bad prompt,
// and the backup would hang on exactly the same thing — falling back there just
// burns another 8 minutes to produce the same failure. Tool/permission errors are
// our bug, not an outage, and must stay loud rather than get papered over by a
// weaker model quietly answering instead.
const API_DOWN = [
  "overloaded", "rate limit", "rate_limit", "429", "500 ", "502", "503", "529",
  "internal server error", "service unavailable", "bad gateway",
  "authentication", "invalid api key", "invalid_api_key", "unauthorized", "401",
  "credit balance", "usage limit", "quota",
  "connection error", "fetch failed", "network error", "socket hang up",
  "enotfound", "econnrefused", "econnreset", "etimedout", "eai_again",
];

function isApiOutage(err) {
  if (!err) return false;
  if (err.usageLimit) return true;             // limit hit, detected in the RESULT
  if (err.stalled) return false;               // hung tool call, not an outage
  const msg = String(err.message || err).toLowerCase();
  if (msg.includes("timed out")) return false; // it was working, just slow
  return API_DOWN.some((m) => msg.includes(m));
}

// A hit usage limit does NOT come back as an error. `claude` exits 0 and returns
// the limit notice as its RESULT — observed live 2026-08-04:
//   "You've hit your weekly limit · resets 2am (America/Toronto)"
// which sailed through as a successful answer ("finished — 0 steps · 2s") and was
// then handed to the agent as the suggested customer reply. So the result text
// has to be sniffed too; the error path alone never fires for this.
const LIMIT_PATTERNS = [
  /you'?ve (hit|reached) your (weekly|5-?hour|session|usage) limit/i,
  /claude (ai )?usage limit reached/i,
  /(weekly|5-?hour|session|usage) limit (reached|exceeded)/i,
  /limit[^.\n]{0,40}resets? +\d{1,2}\s*(am|pm)/i,
  /upgrade to claude (max|pro)\b/i,
];

// Guarded by length: a genuine support answer that merely *discusses* limits (upload
// hours, plan quotas) runs long, while the CLI's limit notice is a short standalone
// line. Requiring a short whole-result match keeps real answers from being discarded.
function looksLikeUsageLimit(text) {
  const s = String(text || "").trim();
  if (!s || s.length > 400) return false;
  return LIMIT_PATTERNS.some((re) => re.test(s));
}

// The banner is not decoration. A fallback answer is produced by a weaker model
// that in tiers 2-3 could not touch the database, Stripe, Jira or the internal
// API — so anyone reading it needs to know not to trust it the way they'd trust
// a normal Mio DA answer.
// Stable first line. Downstream cleaners (cleanDraft slices from "Verdict:",
// extractReply from "Suggested reply:") would happily eat the banner and hand
// Slack an unlabelled backup answer, so they split on this marker first.
const BANNER_MARK = ":warning: *Claude is unavailable";

function banner(tier) {
  const head = `${BANNER_MARK} — this is a backup answer.*`;
  // (BANNER_MARK stays constant so downstream cleaners can still split on it.)
  if (tier.name === "gemini") {
    return `${head}\nAnswered by \`${tier.model}\` (fallback tier 1). It has file and command access, but it is not Claude and has not been through the same checks. Verify anything you act on.`;
  }
  return `${head}\nAnswered by \`${tier.model}\` running locally on ${tier.where} (fallback tier ${tier.n}). *No tool access* — no database, Stripe, Jira or internal API. This is reasoning from the message text alone, so treat every specific as unverified.`;
}

// --- tier 1: gemini CLI ------------------------------------------------------

// True when the failure is "this model has no quota left today" — retrying it is
// pointless, but a DIFFERENT model has its own bucket, so move on immediately
// rather than letting the CLI grind through its own backoff.
function isQuotaExhausted(msg) {
  const s = String(msg || "").toLowerCase();
  return s.includes("terminalquotaerror")
    || s.includes("exhausted your daily quota")
    || s.includes("quota exceeded for metric")
    || (s.includes("429") && s.includes("quota"));
}

// A usage limit is NOT an outage. Calling it one sends whoever reads the thread
// hunting for a service incident (or blaming a power cut) when the real answer is
// "the plan's weekly cap is spent, it resets at 2am".
function causeLabel(cause) {
  if (cause === "limit") return "Claude weekly limit reached";
  return "Claude is unavailable";
}

function runGemini(prompt, GEMINI_MODEL, { onProgress, log }) {
  return new Promise((resolve, reject) => {
    // --skip-trust: headless runs are not "interactively trusted" folders, and
    // without it the CLI refuses to start in MIOVA_DIR at all.
    // The CLI shells out to /usr/sbin/sysctl on startup to detect the arch, so a
    // worker with a trimmed PATH kills tier 1 with a confusing "spawnSync sysctl
    // ENOENT". Guarantee the system dirs regardless of what we inherited.
    const sysPath = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    const curPath = (process.env.PATH || "").split(":").filter(Boolean);
    const PATH = [...curPath, ...sysPath.filter((p) => !curPath.includes(p))].join(":");
    const child = spawn("gemini", ["--skip-trust", "-m", GEMINI_MODEL, "-p", prompt], {
      cwd: MIOVA_DIR,
      env: require("./billingEnv").scrubBillingEnv({ ...process.env, PATH, GEMINI_API_KEY: GEMINI_KEY, GEMINI_CLI_TRUST_WORKSPACE: "true" }), // no billing keys (2026-11-24)
    });
    let out = "", err = "", done = false;
    const finish = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill("SIGKILL"); } catch {}
      fn(arg);
    };
    const timer = setTimeout(() => finish(reject, new Error("gemini fallback timed out")), GEMINI_TIMEOUT);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => finish(reject, e));
    child.on("close", (code) => {
      // The CLI prints harmless startup noise ("Hook registry initialized…") to
      // stdout before the answer, and colour escapes that would land in Slack as
      // literal garbage; drop both.
      const text = out
        .replace(/\x1b\[[0-9;]*m/g, "")
        .replace(/^Hook registry initialized[^\n]*\n?/gm, "")
        .replace(/^Warning: \d+-color support not detected[^\n]*\n?/gm, "")
        .replace(/^Ripgrep is not available[^\n]*\n?/gm, "")
        .trim();
      if (text) return finish(resolve, text);
      // stderr opens with terminal-capability warnings; reporting those as "the
      // error" hides the real cause (quota, auth) in the logs.
      const meaningful = err
        .replace(/\x1b\[[0-9;]*m/g, "")
        .split("\n")
        .filter((l) => l.trim() && !/^(Warning:|Ripgrep is not available|Hook registry)/.test(l.trim()))
        .join(" ")
        .trim();
      const detail = meaningful || err.trim() || `gemini exited ${code} with no output`;
      const e = new Error(detail);
      if (isQuotaExhausted(detail)) e.quotaExhausted = true;
      finish(reject, e);
    });
    if (onProgress) { try { onProgress(`🔁 ${causeLabel(cause)} — retrying on Gemini…`); } catch {} }
    if (log) log(`[fallback] gemini (${GEMINI_MODEL}) in ${MIOVA_DIR}`);
  });
}

// --- tiers 2 & 3: ollama over HTTP ------------------------------------------

async function runOllama(host, model, prompt, { onProgress, log, where }) {
  if (onProgress) { try { onProgress(`🔁 Retrying on ${model} (${where})…`); } catch {} }
  if (log) log(`[fallback] ollama ${model} at ${host}`);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), OLLAMA_TIMEOUT);
  try {
    const res = await fetch(`http://${host}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: { num_predict: 700, temperature: 0.3 },
      }),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`ollama ${host} returned ${res.status}`);
    const data = await res.json();
    const text = String(data.response || "").trim();
    if (!text) throw new Error(`ollama ${host} returned an empty response`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

// A 3B has no idea what CLAUDE.md is and cannot read agent.md. Hand it the plain
// question with just enough persona to keep the reply in the right register.
function plainPrompt(text) {
  return [
    "You are Mio DA, the support assistant for membership.io (a membership/course platform).",
    "You have NO access to any tools, database, or API right now — answer only from the message below and general knowledge.",
    "If answering properly would need data you cannot see, say so plainly instead of guessing.",
    "Be brief and concrete. Never invent IDs, prices, account details, or ticket numbers.",
    "",
    `Question: ${text}`,
  ].join("\n");
}

// Try each tier in turn. Returns { text, tier, banner } or throws if all fail.
async function runFallback(agenticPrompt, rawText, { onProgress, log, cause } = {}) {
  if (!ENABLED) throw new Error("fallback disabled (FALLBACK_ENABLED=0)");
  const errors = [];
  const plain = plainPrompt(rawText || agenticPrompt);
  const tierStart = Date.now();

  if (GEMINI_KEY) {
    // Each model has its own daily free-tier bucket, so an exhausted one is a
    // reason to try the next model, not to abandon tier 1.
    for (const model of GEMINI_MODELS) {
      if (Date.now() - tierStart > GEMINI_TIER_BUDGET) {
        errors.push(`gemini: tier budget spent, skipped ${model}`);
        if (log) log(`[fallback] gemini tier budget spent — skipping remaining model(s)`);
        break;
      }
      const tier = { n: 1, name: "gemini", model, where: "mio-air" };
      try {
        const text = await runGemini(agenticPrompt, model, { onProgress, log });
        return { text, tier, banner: banner(tier) };
      } catch (e) {
        errors.push(`gemini/${model}: ${e.message.slice(0, 120)}`);
        if (log) log(`[fallback] gemini ${model} failed${e.quotaExhausted ? " (daily quota spent)" : ""} — ${e.message.slice(0, 160)}`);
      }
    }
  }

  if (REMOTE_OLLAMA) {
    const tier = { n: 2, name: "ollama-remote", model: REMOTE_MODEL, where: "the M1 Pro" };
    try {
      const text = await runOllama(REMOTE_OLLAMA, REMOTE_MODEL, plain, { onProgress, log, where: "M1 Pro" });
      return { text, tier, banner: banner(tier) };
    } catch (e) {
      errors.push(`ollama@${REMOTE_OLLAMA}: ${e.message}`);
      if (log) log(`[fallback] remote ollama failed — ${e.message}`);
    }
  }

  if (LOCAL_OLLAMA) {
    const tier = { n: 3, name: "ollama-local", model: LOCAL_MODEL, where: "this server" };
    try {
      const text = await runOllama(LOCAL_OLLAMA, LOCAL_MODEL, plain, { onProgress, log, where: "this server" });
      return { text, tier, banner: banner(tier) };
    } catch (e) {
      errors.push(`ollama@${LOCAL_OLLAMA}: ${e.message}`);
      if (log) log(`[fallback] local ollama failed — ${e.message}`);
    }
  }

  const e = new Error(`all fallback tiers failed — ${errors.join(" | ")}`);
  e.allTiersFailed = true;
  throw e;
}

// Split a possibly-bannered answer into { banner, body } so callers can run their
// normal cleaners over the body and re-attach the banner afterwards.
function splitBanner(text) {
  const s = String(text || "");
  if (!s.startsWith(BANNER_MARK)) return { banner: "", body: s };
  const i = s.indexOf("\n\n");
  if (i < 0) return { banner: s.trim(), body: "" };
  return { banner: s.slice(0, i).trim(), body: s.slice(i + 2).trim() };
}

module.exports = { runFallback, isApiOutage, looksLikeUsageLimit, banner, plainPrompt, splitBanner, BANNER_MARK, ENABLED };
