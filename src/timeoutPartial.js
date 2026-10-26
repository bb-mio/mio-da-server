// A run that hits its time limit posts what it found, with a disclaimer, instead of
// "couldn't finish" (Brandon, 2026-10-26: "Always post partial findings with a disclaimer
// that it timed out"). The trigger: an Investigate deeper run on the MazArt Community
// thread had the root cause at 9.5 of its 12 minutes, kept checking, hit the limit, and
// the thread only got "couldn't finish".
//
// The runner kills claude at the limit, then this tries three ways to get a write-up:
//   1. resume: the SAME session, one turn, told not to call tools. It has everything the
//      run thought and saw, so this is the best write-up.
//   2. evidence: a fresh tool-less run that writes up from the question plus the latest
//      tool calls and results (the evidence log). For when the session can't be resumed.
//   3. trail: no model at all, the list of checks the run made. Always works.
// Every one of them starts with the timed-out disclaimer.

const WRAPUP_MS = Number(process.env.TIMEOUT_WRAPUP_MS || 120 * 1000);
const EVIDENCE_WRAPUP_MS = Number(process.env.TIMEOUT_EVIDENCE_WRAPUP_MS || 90 * 1000);
const WRAPUP_STALL_MS = 60 * 1000;
const EVIDENCE_BUDGET = 16000; // chars of the newest tool calls handed to the fresh write-up
const TRAIL_STEPS = 12;

const RULES = [
  `Write up your findings so far for the person waiting in Slack, in under 250 words:`,
  `- What you CONFIRMED, each with the evidence you actually saw (ids, values, file:line).`,
  `- What you suspect but did not verify, labelled "unverified".`,
  `- The next check you would have run.`,
  `Do not present anything unverified as the answer, and do not write a customer reply unless the cause is confirmed. Do not repeat the time-limit notice; it is added for you.`,
].join("\n");

const WRAPUP_PROMPT = `TIME LIMIT REACHED: the run was stopped before you finished. Do NOT call any tools.\n\n${RULES}`;

function limitText(ms) {
  const n = Number(ms) || 0;
  if (n >= 60000) return `${Math.round(n / 60000)} min`;
  return `${Math.max(1, Math.round(n / 1000))}s`;
}

function disclaimer(limitMs, source) {
  const t = limitText(limitMs);
  if (source === "trail") return `⏱️ *Timed out after ${t}, and the write-up step failed too.* Below are the checks it ran before the cutoff, not a conclusion.`;
  return `⏱️ *Timed out after ${t}. These are partial findings, not a finished answer.* Treat anything not marked confirmed as unverified.`;
}

const firstLine = (s, max) => {
  const line = String(s || "").split("\n").map((x) => x.trim()).find(Boolean) || "";
  return line.length > max ? line.slice(0, max) + "…" : line;
};

// The latest calls (and their results) that fit in the budget, oldest first.
function evidenceTail(entries, budget = EVIDENCE_BUDGET) {
  const out = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    let res = e.result == null ? "(no result captured)" : e.result;
    if (res.length > 1500) res = res.slice(0, 1500) + ` ...[+${res.length - 1500} chars]`;
    const block = `[${e.n}] ${e.name}: ${e.description ? e.description + " | " : ""}${e.call}\n${e.isError ? "(ERROR) " : ""}${res}`;
    if (used + block.length > budget) break;
    out.unshift(block);
    used += block.length;
  }
  const skipped = entries.length - out.length;
  return (skipped > 0 ? `(${skipped} earlier tool call(s) not shown)\n\n` : "") + out.join("\n\n");
}

function evidencePrompt(question, entries) {
  return [
    `A support investigation was stopped at its time limit before it wrote anything up. Below are the question it was answering and the last tool calls it made, with their results. You have no tools: work only from what is below.`,
    ``,
    RULES,
    ``,
    `--- QUESTION ---`,
    String(question || "(not recorded)").slice(0, 6000),
    ``,
    `--- TOOL CALLS AND RESULTS (newest last) ---`,
    evidenceTail(entries),
  ].join("\n");
}

function trail(entries, max = TRAIL_STEPS) {
  if (!entries.length) return "_It hadn't run any checks yet._";
  const shown = entries.slice(-max);
  const lines = shown.map((e) => {
    const what = e.description || firstLine(e.call, 140);
    const got = e.result == null ? "no result yet (it was still running)" : e.isError ? `error: ${firstLine(e.result, 140)}` : firstLine(e.result, 140) || "(empty)";
    return `${e.n}. ${what} → ${got}`;
  });
  const head = entries.length > shown.length ? `*Last ${shown.length} of ${entries.length} checks:*` : `*Checks (${entries.length}):*`;
  return `${head}\n${lines.join("\n")}`;
}

// spawn.resume(sessionId, prompt, { timeoutMs, stallMs }) and spawn.fresh(prompt, { timeoutMs,
// stallMs }) are the runner's own spawn (same auth, egress guard and shims as the run).
// isBad(text) rejects a usage-limit or auth notice that came back as the "answer".
// Returns { text, source } and never throws.
async function recoverPartial({ limitMs, sessionId, question, entries = [], spawn, isBad = () => false, log = () => {}, onProgress } = {}) {
  const status = (m) => { if (onProgress) { try { onProgress(m); } catch {} } };
  const usable = (t) => Boolean(t && String(t).trim()) && !isBad(String(t));
  status("⏱️ Hit the time limit, writing up what it found so far…");
  if (sessionId && spawn && spawn.resume) {
    try {
      const t = await spawn.resume(sessionId, WRAPUP_PROMPT, { timeoutMs: WRAPUP_MS, stallMs: WRAPUP_STALL_MS });
      if (usable(t)) return { text: `${disclaimer(limitMs, "resume")}\n\n${String(t).trim()}`, source: "resume" };
      log("timeout write-up (resume) came back empty or unusable");
    } catch (e) { log(`timeout write-up (resume) failed: ${e.message}`); }
  }
  if (entries.length && spawn && spawn.fresh) {
    try {
      const t = await spawn.fresh(evidencePrompt(question, entries), { timeoutMs: EVIDENCE_WRAPUP_MS, stallMs: WRAPUP_STALL_MS });
      if (usable(t)) return { text: `${disclaimer(limitMs, "evidence")}\n\n${String(t).trim()}`, source: "evidence" };
      log("timeout write-up (evidence) came back empty or unusable");
    } catch (e) { log(`timeout write-up (evidence) failed: ${e.message}`); }
  }
  return { text: `${disclaimer(limitMs, "trail")}\n\n${trail(entries)}`, source: "trail" };
}

const isTimeout = (e) => Boolean(e && (e.timedOut || (!e.stalled && /timed out/i.test(String(e.message || "")))));

module.exports = { recoverPartial, disclaimer, trail, evidenceTail, evidencePrompt, isTimeout, WRAPUP_PROMPT, limitText };
