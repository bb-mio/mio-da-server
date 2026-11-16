// src/v3Worker.js
// V3 Digital Assistant worker: answers ONE V3 question in its own process (so the claude
// stream never starves the server loop) and posts AS THE V3 BOT. Spawned by the V3 block
// in index.js. Modelled on successRunner.js. Design: docs/plans/2026-10-23-v3-assistant-design.md
//   node v3Worker.js <channel> <rootTs> <prompt> [statusTs] [resumeSession]
require("./env");
const { V3_DIR, v3ClaudeArgs, V3_ENV_ALLOW, knowledgeAgeDays, staleNote } = require("./v3Prompt");
const { sessionKey } = require("./v3Mention");
const { slackifyLinks } = require("./format");

const log = (...a) => console.log(new Date().toISOString(), "[v3-worker]", ...a);

function feedbackBlock(rootTs) {
  return {
    type: "actions",
    elements: [
      { type: "button", text: { type: "plain_text", text: "👍 Helpful" }, action_id: "v3_helpful", value: rootTs },
      { type: "button", text: { type: "plain_text", text: "👎 Wrong" }, action_id: "v3_wrong", value: rootTs },
    ],
  };
}

// The model sometimes narrates its own checks before the bold answer line ("Pulled what I need,
// composing the answer now."), despite v3desk/CLAUDE.md rule 1. Drop up to 3 short plain lines
// that come before the first bold line; anything else is left as it is.
const BOLD_START = /^\s*(?:(?:✅|❌|🧪|🗓️|⚠️)\s*)?\*\*/u;
function stripPreamble(text) {
  const lines = String(text || "").split("\n");
  const i = lines.findIndex((l) => BOLD_START.test(l));
  if (i <= 0 || i > 3) return String(text || "");
  if (lines.slice(0, i).some((l) => l.length > 300 || /^\s*(?:#|[-*•] |\d+\.|>)/.test(l))) return String(text || "");
  return lines.slice(i).join("\n");
}

// The Coordinator's "both" run waits for this to compare V2 and V3 (src/router.js).
function saveAnswer(store, rootTs, row) {
  try { store.setMeta(`v3answer:${rootTs}`, JSON.stringify(row)); } catch (e) { log(`could not store answer: ${e.message}`); }
}

async function runV3({ channel, rootTs, prompt, statusTs = null, resume = null, deps }) {
  const {
    slack, run, store, usage, usageId = null, now = Date.now, every = null,
    knowledgeDir = V3_DIR, model = process.env.V3_MODEL || "sonnet",
  } = deps;
  const start = now();
  const secs = () => Math.round((now() - start) / 1000);
  const steps = [];
  const render = () => `🔎 *Checking V3…* _(${secs()}s)_\n${steps.slice(-3).map((s) => `• ${s}`).join("\n") || "• 📚 Reading the V3 notes…"}`;
  const stopRaw = statusTs && every ? every(() => slack.update({ ts: statusTs, text: render() }).catch(() => {}), 12000) : null;
  let stopped = false;
  const stopBeat = () => { if (stopRaw && !stopped) { stopped = true; stopRaw(); } };
  let sessionId = null;
  let timedOut = null; // the run hit its limit and wrote up partial findings (timeoutPartial.js)
  const opts = {
    cwd: knowledgeDir, model,
    extraArgs: deps.claudeArgs || v3ClaudeArgs(), envAllow: V3_ENV_ALLOW, llmFallback: false,
    timeoutMs: Number(process.env.V3_TIMEOUT_MS || 6 * 60 * 1000),
    fallbackText: prompt,
    onProgress: (a) => { if (a !== steps[steps.length - 1]) steps.push(a); },
    onSessionId: (sid) => { sessionId = sid; },
    partialOnTimeout: true, onTimedOut: (i) => { timedOut = i; },
  };
  try {
    let answer;
    try {
      answer = await run(prompt, { ...opts, resume: resume || undefined });
    } catch (e) {
      // Retry fresh only for a lost session; never for a timeout, usage limit or auth failure.
      const retryable = !(e.usageLimit || e.authFail || /timed out|usage limit|authenticat/i.test(String(e.message)));
      if (!resume || !retryable) throw e;
      log(`resume failed (${e.message}); starting a fresh session`);
      store.setMeta(sessionKey(rootTs), "");
      sessionId = null;
      answer = await run(prompt, opts);
    }
    stopBeat();
    if (sessionId) {
      try { store.setMeta(sessionKey(rootTs), sessionId); } catch (e) { log(`could not store session: ${e.message}`); }
    }
    const body = (staleNote(knowledgeAgeDays(knowledgeDir, now())) + slackifyLinks(stripPreamble(answer)).trim()).slice(0, 11500);
    await slack.post({ thread_ts: rootTs, text: body.slice(0, 2900), blocks: [{ type: "markdown", text: body }, feedbackBlock(rootTs)] });
    saveAnswer(store, rootTs, { at: now(), ok: true, text: body.slice(0, 8000) });
    if (statusTs) await slack.update({ ts: statusTs, text: timedOut ? `⏱️ Timed out after ${secs()}s, partial answer below` : `✅ Answered in ${secs()}s` }).catch(() => {});
    usage.finish(usageId, { status: timedOut ? "partial" : "ok", duration_ms: now() - start, model, ...(timedOut ? { error: `timed out; partial answer posted (${timedOut.source})` } : {}) });
    return { ok: true, text: body };
  } catch (e) {
    stopBeat();
    usage.finish(usageId, { status: "error", duration_ms: now() - start, error: e.message });
    saveAnswer(store, rootTs, { at: now(), ok: false, error: String(e.message).slice(0, 200) });
    const msg = `⚠️ I couldn't answer that right now (${String(e.message).slice(0, 120)}). Try again in a few minutes.`;
    if (statusTs) await slack.update({ ts: statusTs, text: msg }).catch(() => {});
    else await slack.post({ thread_ts: rootTs, text: msg }).catch(() => {});
    return { ok: false, error: e.message };
  } finally {
    if (stopBeat) stopBeat();
  }
}

async function main() {
  const [channel, rootTs, prompt, statusTs, resume] = process.argv.slice(2);
  if (!channel || !rootTs || !prompt) { log("usage: v3Worker.js <channel> <rootTs> <prompt> [statusTs] [resume]"); process.exit(1); }
  // Never fall back to the DA's token: createSlackClient would use SLACK_BOT_TOKEN.
  if (!process.env.SLACK_V3_BOT_TOKEN) { log("SLACK_V3_BOT_TOKEN is not set"); process.exit(1); }
  // slackClient applies these DA display overrides when set; the V3 bot posts as itself.
  delete process.env.SLACK_USERNAME;
  delete process.env.SLACK_ICON_EMOJI;
  const path = require("path");
  const { createSlackClient } = require("./slackClient");
  const { createStore } = require("./store");
  const store = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
  const r = await runV3({
    channel, rootTs, prompt, statusTs: statusTs || null, resume: resume || null,
    deps: {
      slack: createSlackClient({ channel, token: process.env.SLACK_V3_BOT_TOKEN }),
      run: require("./mioVaRunner").runMioVaRaw,
      store,
      usage: require("./usage"),
      usageId: Number(process.env.MIODA_USAGE_ID || 0) || null,
      every: (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); },
    },
  });
  store.close();
  log(r.ok ? "answered" : `failed: ${r.error}`);
  process.exit(0);
}

if (require.main === module) main().catch((e) => { log("worker error:", e.message); process.exit(1); });

module.exports = { runV3, feedbackBlock, stripPreamble };
