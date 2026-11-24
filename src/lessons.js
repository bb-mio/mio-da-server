// Lessons loop — distill in-thread corrections into one-sentence standing guidance,
// render them for injection into future prompts, and build the Keep/Edit/Discard card.
// See docs/lessons-loop.md. Everything here is best-effort: a distiller failure just
// means no lesson is proposed — it never blocks the correction's re-run.

const { spawn } = require("child_process");

// Distill on the fast/cheap tier — this is a one-shot classification, not an
// investigation. Same account plumbing as the runners (config dir + no ambient OAuth).
const MODEL = process.env.LESSONS_MODEL || process.env.MIOVA_HAIKU_MODEL || "haiku";
const CONFIG_DIR = process.env.MIOVA_CLAUDE_CONFIG_DIR;
const TIMEOUT_MS = Number(process.env.LESSONS_TIMEOUT_MS || 60000);

const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

function distillPrompt(original, correction) {
  return [
    'You maintain a support team\'s "standing lessons" — general rules the assistant should',
    "remember, learned from corrections a human made on a support ticket.",
    "",
    "ORIGINAL REQUEST / DRAFT:",
    clip(original, 1200) || "(none)",
    "",
    "THE HUMAN'S CORRECTION:",
    clip(correction, 1200),
    "",
    "Turn this into ONE reusable lesson. Rules:",
    "- One imperative sentence. General — NO customer names, emails, IDs, hub hashes, or ticket specifics.",
    "- It must be useful on a FUTURE, different ticket. If it is too specific to generalize, skip it.",
    "- scope: 'desk' (support replies/how-to), 'engineer' (bug/root-cause investigation), or 'both'.",
    "",
    'Reply with ONLY a JSON object, nothing else: {"lesson":"...","tags":["...","..."],"scope":"desk"}',
    'If it cannot be generalized into a reusable rule, reply exactly: {"skip":true}',
  ].join("\n");
}

// Returns {lesson, tags, scope} | {skip:true} | null(error). Best-effort.
function distill(original, correction) {
  return new Promise((resolve) => {
    let out = "", done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      const env = { ...process.env, ...(CONFIG_DIR ? { CLAUDE_CONFIG_DIR: CONFIG_DIR } : {}) };
      require("./claudeAuthEnv")(env, { configDir: CONFIG_DIR });
      env.HOME = process.env.MIODA_CLAUDE_HOME || "/Users/brandon/.mioda-home"; // skip the login keychain (unreachable in the launchd daemon) → use the file cred
      require("../egress-proxy/egress-env")(env); // route tools through the egress guard + node write-guard (Nova writes blocked)
      require("./billingEnv").scrubBillingEnv(env); // billing keys never reach the agent (2026-11-24)
      child = spawn("claude", ["-p", "--dangerously-skip-permissions", "--model", MODEL], { shell: true, env });
    } catch (e) { return finish(null); }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} finish(null); }, TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); finish(null); });
    child.on("close", () => {
      clearTimeout(timer);
      resolve_from_text(out, finish);
    });
    try { child.stdin.write(distillPrompt(original, correction)); child.stdin.end(); } catch { clearTimeout(timer); finish(null); }
  });
}

function resolve_from_text(text, finish) {
  // A weekly-limit reply is plain prose, not JSON — treat as no-op.
  if (/usage limit reached|weekly limit/i.test(text)) return finish(null);
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return finish(null);
  let obj; try { obj = JSON.parse(m[0]); } catch { return finish(null); }
  if (obj.skip) return finish({ skip: true });
  const lesson = clip(obj.lesson, 240);
  if (!lesson) return finish(null);
  const scope = ["desk", "engineer", "both"].includes(obj.scope) ? obj.scope : "desk";
  const tags = Array.isArray(obj.tags) ? obj.tags.map((t) => clip(t, 30)).filter(Boolean).slice(0, 6) : [];
  finish({ lesson, tags, scope });
}

// The block injected into future prompts. `rows` = store.activeLessons(scope). Empty
// string when there are none, so callers can concatenate unconditionally.
function renderBlock(rows) {
  if (!rows || !rows.length) return "";
  const lines = rows.map((r) => `- ${r.lesson}${r.tags ? `  [${r.tags}]` : ""}`);
  return [
    "STANDING LESSONS (learned from past corrections — apply when relevant; if one conflicts with the ticket facts, trust the facts):",
    ...lines,
  ].join("\n");
}

// Slack card for the human Keep-gate. value carries the lesson id.
function proposalBlocks(row) {
  const tagStr = row.tags ? ` · _${row.tags}_` : "";
  return [
    { type: "section", text: { type: "mrkdwn", text: `📚 *New lesson proposed* (scope: \`${row.scope}\`)${tagStr}\n>${row.lesson}` } },
    { type: "context", elements: [{ type: "mrkdwn", text: `via ${row.source || "correction"}${row.author ? " · " + row.author : ""} · Keep to make it standing guidance` }] },
    { type: "actions", block_id: `lesson:${row.id}`, elements: [
      { type: "button", style: "primary", text: { type: "plain_text", text: "Keep" }, action_id: "lesson_keep", value: String(row.id) },
      { type: "button", text: { type: "plain_text", text: "Edit" }, action_id: "lesson_edit", value: String(row.id) },
      { type: "button", style: "danger", text: { type: "plain_text", text: "Discard" }, action_id: "lesson_discard", value: String(row.id) },
    ] },
  ];
}

module.exports = { distill, renderBlock, proposalBlocks, MODEL };
