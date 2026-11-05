// v3Drafts: when a ticket the V3 notes cite changes stage (v3Jira.js), claude drafts the exact
// line edits, the V3 bot posts them in its own thread in #mio-agent-logs with Keep / Edit /
// Discard, and Keep writes them into v3desk/ and commits (gitSync pushes it). Until someone
// keeps a draft, answers already follow live/jira.md, so a waiting draft is never stale data.
// Drafting runs in the v3Jira job; the buttons are handled by the V3 app in index.js.
const fs = require("fs");
const path = require("path");
const { V3_DIR, V3_CLAUDE_ARGS, V3_ENV_ALLOW } = require("./v3Prompt");

const CURATED = new Set(["v3-facts.md", "known-gaps.md", "migration.md", "parity.md", "admin-guide.md"]);
const DRAFTS = () => process.env.V3_DRAFTS_DIR || path.join(__dirname, "..", "data", "v3-drafts");
const THREAD = () => process.env.V3_NOTES_THREAD_FILE || path.join(__dirname, "..", "data", "v3-notes-thread.json");
const NOTES_CHANNEL = () => process.env.V3_NOTES_CHANNEL || "C0C71HWMYP7"; // #mio-agent-logs
const MAX_LINE = 800;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const noEmDash = (s) => String(s).replace(/\s*—\s*/g, ", ");
const cells = (s) => (String(s).trim().startsWith("|") ? (String(s).match(/\|/g) || []).length : null);

function contextFor(dir, refs, radius = 3) {
  return refs.map(({ file, line }) => {
    const lines = fs.readFileSync(path.join(dir, file), "utf8").split("\n");
    const i = line - 1;
    return { file, line, text: lines[i] || "", before: lines.slice(Math.max(0, i - radius), i), after: lines.slice(i + 1, i + 1 + radius) };
  });
}

function buildDraftPrompt({ key, summary, before, after, updated, contexts }) {
  const blocks = contexts.map((c) => [`${c.file}:${c.line}`, ...c.before.map((l) => `   ${l}`), `>> ${c.text}`, ...c.after.map((l) => `   ${l}`)].join("\n"));
  return [
    "A Jira ticket that the V3 support notes cite has changed status.", "",
    `Ticket: ${key} "${summary || ""}"`,
    `Status: ${before} → ${after}${updated ? ` (updated ${updated})` : ""}`, "",
    "These notes are what a support assistant reads to answer questions about Mio V3. Decide whether each cited line (marked >>) is now wrong or out of date because of this change. If it is, rewrite just that line.", "",
    "Rules:",
    "- Rewrite only the marked lines. Keep their format: a bullet stays a bullet; a table row keeps exactly the same number of | cells.",
    "- Keep the ticket key in the line and add the new status and date, e.g. \"(MIO-1234, Deployed 2026-10-24)\".",
    "- Don't invent behaviour the ticket summary doesn't support. If you can't tell what users now see, write that it shipped on the date and to check the admin.",
    "- Deployed / Done = shipped. Merged = on main; the admin or portal may not have it yet. Won't do / duplicate / cancelled = it won't happen.",
    "- Plain, short sentences. No em dashes.",
    "- Leave out any line that is still accurate.", "",
    "Return ONLY a JSON object, no prose and no code fence:",
    "{\"edits\":[{\"file\":\"v3-facts.md\",\"line\":46,\"old\":\"<the exact current line>\",\"new\":\"<the replacement line>\"}],\"note\":\"<one sentence on what changed>\"}",
    "If nothing needs rewording, return {\"edits\":[],\"note\":\"<why>\"}.", "",
    "Cited lines:", "",
    blocks.join("\n\n"),
  ].join("\n");
}

// Validate claude's JSON against the notes as they are now. Bad edits are dropped, not trusted.
function parseDraft(text, contexts) {
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("the draft had no JSON");
  let obj;
  try { obj = JSON.parse(s.slice(a, b + 1)); } catch { throw new Error("the draft's JSON didn't parse"); }
  const raw = Array.isArray(obj.edits) ? obj.edits : [];
  const edits = [];
  for (const e of raw) {
    if (!e || !CURATED.has(e.file)) continue;
    const ctx = contexts.find((c) => c.file === e.file && c.line === Number(e.line));
    if (!ctx || String(e.old).trimEnd() !== ctx.text.trimEnd()) continue;
    const next = noEmDash(String(e.new || "")).trimEnd();
    if (!next || next.includes("\n") || next.length > MAX_LINE || next === ctx.text.trimEnd()) continue;
    if (cells(ctx.text) !== null && cells(next) !== cells(ctx.text)) continue;
    edits.push({ file: e.file, line: ctx.line, old: ctx.text, new: next });
  }
  const dropped = raw.length - edits.length;
  if (raw.length && !edits.length) throw new Error(`none of the draft's edits matched the notes (${raw.length} dropped)`);
  return { edits, note: noEmDash(String(obj.note || "")).slice(0, 300), dropped };
}

function cardBlocks(d) {
  const link = `<https://northresults.atlassian.net/browse/${d.key}|${d.key}>`;
  const head = `📝 *Notes update draft* · ${link} moved *${esc(d.before)} → ${esc(d.after)}*${d.summary ? `: ${esc(d.summary)}` : ""}`;
  const blocks = [{ type: "section", text: { type: "mrkdwn", text: head.slice(0, 2900) } }];
  for (const e of d.edits || []) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${esc(e.file)}:${e.line}*\n*Before:*\n> ${esc(e.old)}\n*After:*\n> ${esc(e.new)}`.slice(0, 2900) } });
  }
  if (d.note) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: esc(d.note).slice(0, 2900) }] });
  if (d.status === "pending") {
    blocks.push({ type: "actions", elements: [
      { type: "button", style: "primary", text: { type: "plain_text", text: "✅ Keep" }, action_id: "v3_draft_keep", value: d.id },
      { type: "button", text: { type: "plain_text", text: "✏️ Edit" }, action_id: "v3_draft_edit", value: d.id },
      { type: "button", text: { type: "plain_text", text: "🗑️ Discard" }, action_id: "v3_draft_discard", value: d.id },
    ] });
  } else if (d.status === "kept") {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `✅ Kept by <@${d.by}>${d.sha ? ` · committed \`${d.sha}\`` : ""}${d.commitError ? ` · not committed: ${esc(d.commitError)}` : ""}` }] });
  } else if (d.status === "discarded") {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `🗑️ Discarded by <@${d.by}>` }] });
  }
  return blocks;
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
const draftPath = (id, dir) => {
  if (!/^[a-z0-9]+$/i.test(String(id))) throw new Error("bad draft id");
  return path.join(dir, `${id}.json`);
};
function saveDraft(d, dir = DRAFTS()) { writeAtomic(draftPath(d.id, dir), JSON.stringify(d, null, 2)); return d; }
function loadDraft(id, dir = DRAFTS()) { return JSON.parse(fs.readFileSync(draftPath(id, dir), "utf8")); }

// Replace each edit's old line, found by exact text (lines may have moved since the draft).
function applyEdits(dir, edits) {
  const byFile = new Map();
  for (const e of edits) {
    if (!CURATED.has(e.file)) throw new Error(`not a notes file: ${e.file}`);
    if (!byFile.has(e.file)) byFile.set(e.file, fs.readFileSync(path.join(dir, e.file), "utf8").split("\n"));
    const lines = byFile.get(e.file);
    let i = lines[e.line - 1] === e.old ? e.line - 1 : -1;
    if (i < 0) {
      const hits = lines.map((l, k) => (l === e.old ? k : -1)).filter((k) => k >= 0);
      if (hits.length !== 1) throw new Error(`${e.file}:${e.line} changed since the draft; edit it by hand`);
      i = hits[0];
    }
    lines[i] = e.new;
  }
  for (const [file, lines] of byFile) writeAtomic(path.join(dir, file), lines.join("\n"));
  return [...byFile.keys()];
}

const defaultGit = (args) => require("child_process").execFileSync("git", args, { encoding: "utf8" });

function keepDraft({ id, user, dir = V3_DIR, repo = path.join(__dirname, ".."), draftsDir = DRAFTS(), git = defaultGit, now = Date.now, newTexts = null }) {
  const d = loadDraft(id, draftsDir);
  if (d.status !== "pending") return d;
  let edits = d.edits;
  if (newTexts) {
    edits = d.edits.map((e, i) => {
      const next = noEmDash(String(newTexts[i] ?? e.new)).trimEnd();
      if (!next || next.includes("\n")) throw new Error("each edit must stay one line");
      if (cells(e.old) !== null && cells(next) !== cells(e.old)) throw new Error(`${e.file}:${e.line} must keep the same table columns`);
      return { ...e, new: next };
    });
  }
  const files = applyEdits(dir, edits);
  Object.assign(d, { edits, status: "kept", by: user, at: new Date(now()).toISOString() });
  Object.assign(d, commitNotes({ repo, dir, files, message: `v3 notes: ${d.key} ${d.before} → ${d.after} (kept in Slack by ${user})`, git }));
  return saveDraft(d, draftsDir);
}

// Commit just these notes files. Returns { sha } or { commitError }; the edit is already live
// in the working tree either way (gitSync flags a file left uncommitted). One retry covers a
// git index.lock held by a concurrent backup or deploy.
function commitNotes({ repo, dir, files, message, git = defaultGit, wait = () => require("child_process").execFileSync("sleep", ["2"]) }) {
  const rel = files.map((f) => path.relative(repo, path.join(dir, f)));
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      git(["-C", repo, "add", "--", ...rel]);
      git(["-C", repo, "commit", "-m", message, "--", ...rel]);
      return { sha: String(git(["-C", repo, "rev-parse", "--short", "HEAD"])).trim() };
    } catch (e) {
      const msg = String(e.message || e);
      if (attempt === 1 && /index\.lock/.test(msg)) { wait(); continue; }
      return { commitError: msg.split("\n")[0].slice(0, 160) };
    }
  }
  return { commitError: "unreachable" };
}

// A cited ticket changed stage: draft the note edits with claude and apply + commit them
// straight away (Brandon, 2026-10-27: no Keep / Edit / Discard cards; always up to date).
// Same validation as a draft: exact old line, same table shape, one line, no em dashes.
async function autoApplyChange({ change, dir = V3_DIR, repo = path.join(__dirname, ".."), run, git = defaultGit }) {
  const contexts = contextFor(dir, change.refs);
  const answer = await run(buildDraftPrompt({ ...change, contexts }), {
    cwd: dir, model: process.env.V3_DRAFT_MODEL || "sonnet",
    extraArgs: V3_CLAUDE_ARGS, envAllow: V3_ENV_ALLOW, llmFallback: false,
    timeoutMs: 4 * 60 * 1000, fallbackText: change.key,
  });
  const { edits, note } = parseDraft(answer, contexts);
  if (!edits.length) return { applied: 0, note };
  const files = applyEdits(dir, edits);
  return { applied: edits.length, note, edits, ...commitNotes({ repo, dir, files, message: `v3 notes (auto): ${change.key} ${change.before} → ${change.after}\n\n${note}`, git }) };
}

function discardDraft({ id, user, draftsDir = DRAFTS(), now = Date.now }) {
  const d = loadDraft(id, draftsDir);
  if (d.status !== "pending") return d;
  return saveDraft(Object.assign(d, { status: "discarded", by: user, at: new Date(now()).toISOString() }), draftsDir);
}

// The V3 bot's one thread in #mio-agent-logs; the parent is posted once and remembered.
async function ensureThread({ web, channel, threadFile = THREAD() }) {
  try {
    const t = JSON.parse(fs.readFileSync(threadFile, "utf8"));
    if (t.channel === channel && t.ts) return t.ts;
  } catch {}
  const r = await web.chat.postMessage({
    channel,
    text: "📝 *V3 Digital Assistant · notes updates*\nWhen a Jira ticket that the V3 notes cite changes stage, a draft rewording lands in this thread. *Keep* applies it to v3desk and commits it, *Edit* lets you change the wording first, *Discard* drops it. Answers already follow live Jira while a draft waits.",
  });
  writeAtomic(threadFile, JSON.stringify({ channel, ts: r.ts }));
  return r.ts;
}

async function draftForChange({ change, dir = V3_DIR, run, web, channel = NOTES_CHANNEL(), draftsDir = DRAFTS(), threadFile = THREAD(), now = Date.now }) {
  const contexts = contextFor(dir, change.refs);
  const answer = await run(buildDraftPrompt({ ...change, contexts }), {
    cwd: dir, model: process.env.V3_DRAFT_MODEL || "sonnet",
    extraArgs: V3_CLAUDE_ARGS, envAllow: V3_ENV_ALLOW, llmFallback: false,
    timeoutMs: 4 * 60 * 1000, fallbackText: change.key,
  });
  const { edits, note } = parseDraft(answer, contexts);
  const ts = await ensureThread({ web, channel, threadFile });
  const t = now();
  const d = { id: `d${t.toString(36)}${Math.random().toString(36).slice(2, 6)}`, key: change.key, before: change.before, after: change.after, summary: change.summary || "", edits, note, status: edits.length ? "pending" : "no-change", channel, createdAt: new Date(t).toISOString() };
  const text = edits.length
    ? `Notes update draft: ${d.key} ${d.before} → ${d.after}`
    : `ℹ️ ${d.key} moved ${d.before} → ${d.after}. No wording change needed: ${note}`;
  const r = await web.chat.postMessage({ channel, thread_ts: ts, text, ...(edits.length ? { blocks: cardBlocks(d) } : {}) });
  d.ts = r.ts;
  return saveDraft(d, draftsDir);
}

module.exports = { contextFor, buildDraftPrompt, parseDraft, cardBlocks, applyEdits, saveDraft, loadDraft, keepDraft, discardDraft, ensureThread, draftForChange, commitNotes, autoApplyChange, CURATED };
