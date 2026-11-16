// v3Curate: keeps the curated V3 notes (v3-facts.md, known-gaps.md) current with what ships.
// After each knowledge refresh (v3Refresh.js), if a new admin or portal release appeared in
// generated/releases.md, or the production admin's menus changed in generated/admin-map.md,
// claude reads those changes against the notes and returns line edits. They are validated
// (exact anchor line, one line each, same table shape, no em dashes), applied and committed.
// No review step (Brandon, 2026-10-27: the assistant must be up to date at all times); a
// batch that can't be applied is retried on the next two runs, then alerted once.
const fs = require("fs");
const path = require("path");
const { V3_DIR, V3_CLAUDE_ARGS, V3_ENV_ALLOW } = require("./v3Prompt");
const { commitNotes } = require("./v3Drafts");

const FILES = ["v3-facts.md", "known-gaps.md", "parity.md", "admin-guide.md", "migration.md"]; // a missing file is skipped
const STATE = () => process.env.V3_CURATE_STATE || path.join(__dirname, "..", "data", "v3-curate-state.json");
const MAX_OPS = 20, MAX_DELETES = 6, MAX_INSERT_LINES = 8, MAX_LINE = 800, GIVE_UP_AFTER = 3;

const noEmDash = (s) => String(s).replace(/\s*—\s*/g, ", ");
const cells = (s) => (String(s).trim().startsWith("|") ? (String(s).match(/\|/g) || []).length : null);
const HEAD = /^### (Admin v|Hub portal )\S+ \(\d{4}-\d{2}-\d{2}\)$/;

// What we compare between runs: the release headings, and the admin map without its timestamp.
function snapshot(releases, adminMap) {
  return {
    heads: String(releases).split("\n").filter((l) => HEAD.test(l)),
    map: String(adminMap).split("\n").filter((l) => !/^Generated /.test(l)).join("\n"),
  };
}

// The text of each release section whose heading is new.
function newReleaseText(releases, heads) {
  const want = new Set(heads);
  const out = [];
  let cur = null;
  for (const line of String(releases).split("\n")) {
    if (HEAD.test(line)) { cur = want.has(line) ? [line] : null; if (cur) out.push(cur); continue; }
    if (/^## /.test(line)) { cur = null; continue; }
    if (cur) cur.push(line);
  }
  return out.map((s) => s.join("\n").trim()).join("\n\n");
}

// A tiny line diff (added lines with +, removed with -), enough for menu changes.
function lineDiff(a, b) {
  const A = String(a).split("\n"), B = String(b).split("\n");
  const sa = new Set(A), sb = new Set(B);
  return [...A.filter((l) => l.trim() && !sb.has(l)).map((l) => `- ${l}`), ...B.filter((l) => l.trim() && !sa.has(l)).map((l) => `+ ${l}`)].join("\n");
}

const numbered = (lines) => lines.map((l, i) => `${i + 1}: ${l}`).join("\n");

function buildPrompt({ releaseText, mapDiff, files }) {
  return [
    "New V3 releases or changes to the production admin just landed. Update the support notes so they stay correct. The notes are what a support assistant reads to answer questions about Mio V3.", "",
    "Rules:",
    "- Change only what these releases or menu changes make wrong or incomplete for SUPPORT: where things are, what works, what's live, and known gaps that are now fixed. Skip internal work, refactors, tests and small accessibility fixes unless they change what users see.",
    "- Keep the notes' style: short plain sentences, bullets, and a source in brackets such as [PL 1.35.0], [HUB v0.144.0] or [MIO-1234]. No em dashes.",
    "- A feature behind a switch that is off in prod (see the admin map's raw flags) is NOT live. Don't describe it as available.",
    "- Don't invent behaviour the release notes don't state.",
    "- Prefer editing an existing line to adding one. Add new bullets under the right section heading. Table rows keep the same number of | cells.",
    "- If a known-gaps.md row's problem is now fixed, delete that row.",
    "- In parity.md never delete a row: update its V3 status (same, moved, partial, missing, planned or unclear), where-in-V3 and ticket cells.",
    "- admin-guide.md is the click-path map of the admin. When a release adds, renames, moves or removes a screen, tab, button or label, fix the matching bullet, or add one under the right screen heading. Each bullet stays one line starting with `- **<task>:**`, with exact labels in bold and → between them.", "",
    "Return ONLY a JSON object, no prose and no code fence:",
    '{"ops":[{"file":"v3-facts.md","op":"replace","line":12,"old":"<exact current line>","new":"<new line>"},{"file":"v3-facts.md","op":"insert_after","line":20,"old":"<exact current line 20>","lines":["- new bullet"]},{"file":"known-gaps.md","op":"delete","line":9,"old":"<exact current line>"}],"note":"<one sentence on what changed>"}',
    'If nothing needs changing, return {"ops":[],"note":"<why>"}.', "",
    "=== New release notes ===", releaseText || "(none)", "",
    "=== Production admin menu changes (- removed, + added) ===", mapDiff || "(none)", "",
    ...FILES.filter((f) => files[f]).flatMap((f) => [`=== ${f} (line numbers are for reference; don't include them in old/new) ===`, numbered(files[f]), ""]),
  ].join("\n");
}

// Validate claude's ops against the files as they are now. Bad ops are dropped, never trusted.
function parseOps(text, files) {
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("the update had no JSON");
  let obj;
  try { obj = JSON.parse(s.slice(a, b + 1)); } catch { throw new Error("the update's JSON didn't parse"); }
  const raw = Array.isArray(obj.ops) ? obj.ops.slice(0, MAX_OPS) : [];
  const ops = [];
  let deletes = 0;
  const oneLine = (x) => { const v = noEmDash(String(x || "")).trimEnd(); return v && !v.includes("\n") && v.length <= MAX_LINE ? v : null; };
  for (const o of raw) {
    const lines = o && files[o.file];
    if (!lines) continue;
    const n = Number(o.line);
    if (!Number.isInteger(n) || n < 1 || n > lines.length || String(o.old).trimEnd() !== lines[n - 1].trimEnd()) continue;
    const anchor = lines[n - 1];
    if (o.op === "replace") {
      const v = oneLine(o.new);
      if (!v || v === anchor.trimEnd() || (cells(anchor) !== null && cells(v) !== cells(anchor))) continue;
      ops.push({ file: o.file, op: "replace", line: n, old: anchor, new: v });
    } else if (o.op === "insert_after") {
      const vs = Array.isArray(o.lines) ? o.lines.map(oneLine) : [];
      if (!vs.length || vs.length > MAX_INSERT_LINES || vs.some((v) => !v)) continue;
      if (cells(anchor) !== null && vs.some((v) => cells(v) !== cells(anchor))) continue;
      ops.push({ file: o.file, op: "insert_after", line: n, old: anchor, lines: vs });
    } else if (o.op === "delete") {
      if (o.file === "parity.md") continue; // parity rows are updated, never dropped
      if (++deletes > MAX_DELETES) continue;
      ops.push({ file: o.file, op: "delete", line: n, old: anchor });
    }
  }
  // Two ops on the same line would fight; keep the first.
  const seen = new Set();
  const unique = ops.filter((o) => { const k = `${o.file}:${o.line}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const dropped = raw.length - unique.length;
  if (raw.length && !unique.length) throw new Error(`none of the update's ${raw.length} edits matched the notes`);
  return { ops: unique, note: noEmDash(String(obj.note || "")).slice(0, 300), dropped };
}

// Apply bottom-up, so earlier line numbers stay true.
function applyOps(lines, ops) {
  const out = lines.slice();
  for (const o of ops.slice().sort((x, y) => y.line - x.line)) {
    const i = o.line - 1;
    if (out[i] !== o.old) throw new Error(`line ${o.line} changed under the update`);
    if (o.op === "replace") out[i] = o.new;
    else if (o.op === "insert_after") out.splice(i + 1, 0, ...o.lines);
    else if (o.op === "delete") out.splice(i, 1);
  }
  return out;
}

function readState(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { return null; } }
function writeState(file, s) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(s)); fs.renameSync(`${file}.tmp`, file); }

async function curate({ dir = V3_DIR, repo = path.join(__dirname, ".."), statePath = STATE(), run, git, alert = () => {}, log = () => {} }) {
  const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
  const snap = snapshot(read("generated/releases.md"), read("generated/admin-map.md"));
  const state = readState(statePath);
  if (!state) { writeState(statePath, { heads: snap.heads, map: snap.map, failures: 0 }); return { ok: true, first: true }; }
  const newHeads = snap.heads.filter((h) => !(state.heads || []).includes(h));
  const mapDiff = state.map === snap.map ? "" : lineDiff(state.map || "", snap.map);
  if (!newHeads.length && !mapDiff) return { ok: true, changed: false };
  const done = (extra = {}) => { writeState(statePath, { heads: snap.heads, map: snap.map, failures: 0 }); return { ok: true, changed: true, ...extra }; };
  try {
    const files = Object.fromEntries(FILES.filter((f) => fs.existsSync(path.join(dir, f))).map((f) => [f, read(f).split("\n")]));
    const answer = await run(buildPrompt({ releaseText: newReleaseText(read("generated/releases.md"), newHeads), mapDiff, files }), {
      cwd: dir, model: process.env.V3_CURATE_MODEL || "sonnet",
      extraArgs: V3_CLAUDE_ARGS, envAllow: V3_ENV_ALLOW, llmFallback: false, timeoutMs: 6 * 60 * 1000, fallbackText: "curate",
    });
    const { ops, note, dropped } = parseOps(answer, files);
    if (!ops.length) { log(`curate: no change needed (${note})`); return done({ applied: 0, note }); }
    const touched = [];
    for (const f of FILES) {
      const mine = ops.filter((o) => o.file === f);
      if (!mine.length) continue;
      const next = applyOps(files[f], mine).join("\n");
      fs.writeFileSync(path.join(dir, `${f}.tmp`), next);
      fs.renameSync(path.join(dir, `${f}.tmp`), path.join(dir, f));
      touched.push(f);
    }
    const label = [...newHeads.map((h) => h.replace(/^### /, "").replace(/ \(.*$/, "")), ...(mapDiff ? ["admin menus"] : [])].join(", ");
    const c = commitNotes({ repo, dir, files: touched, message: `v3 notes (auto): ${label}\n\n${note}`, git });
    log(`curate: ${ops.length} edit(s) for ${label}${dropped ? ` (${dropped} dropped)` : ""}${c.sha ? `, committed ${c.sha}` : ""}`);
    if (c.commitError) alert("info", `[V3] Notes updated for ${label} but not committed: ${c.commitError}`);
    return done({ applied: ops.length, note, ...c });
  } catch (e) {
    const failures = (state.failures || 0) + 1;
    log(`curate failed (${failures}/${GIVE_UP_AFTER}): ${e.message}`);
    if (failures >= GIVE_UP_AFTER) {
      try { alert("fail", `[V3] The assistant couldn't update the V3 notes for the latest releases after ${failures} tries: ${String(e.message).slice(0, 160)}. Answers still use the fresh admin map, releases and live Jira.`); } catch {}
      return done({ applied: 0, gaveUp: true });
    }
    writeState(statePath, { ...state, failures });
    return { ok: false, error: e.message };
  }
}

module.exports = { snapshot, newReleaseText, lineDiff, buildPrompt, parseOps, applyOps, curate };
