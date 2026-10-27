const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dr = require("./v3Drafts");

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "v3d-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const FACTS = ["# Facts", "", "## Zoom", "- Auto-import is ON for every connection, with no per-connection off switch yet [MIO-5966].", "- Recordings land in the Library only [MIO-5967].", "", "end"].join("\n");
const GAPS = ["| Ticket | What support will see | Status | Workaround |", "|---|---|---|---|", "| MIO-5966 | No per-connection Zoom switch. | Planned | Delete unwanted recordings. |"].join("\n");

function desk(t) {
  const d = path.join(tmp(t), "v3desk");
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, "v3-facts.md"), FACTS);
  fs.writeFileSync(path.join(d, "known-gaps.md"), GAPS);
  return d;
}
const change = { key: "MIO-5966", before: "To Do", after: "Deployed", summary: "Zoom auto-import: per-connection on/off switch", updated: "2026-10-24", refs: [{ file: "v3-facts.md", line: 4 }, { file: "known-gaps.md", line: 3 }] };

test("contextFor returns the cited line with a few lines around it", (t) => {
  const d = desk(t);
  const [c] = dr.contextFor(d, [{ file: "v3-facts.md", line: 4 }], 2);
  assert.match(c.text, /no per-connection off switch yet/);
  assert.deepStrictEqual(c.before, ["", "## Zoom"]);
  assert.deepStrictEqual(c.after, ["- Recordings land in the Library only [MIO-5967].", ""]);
});

test("the prompt carries the ticket, the status move and every cited line, marked", (t) => {
  const d = desk(t);
  const p = dr.buildDraftPrompt({ ...change, contexts: dr.contextFor(d, change.refs) });
  assert.match(p, /MIO-5966 "Zoom auto-import: per-connection on\/off switch"/);
  assert.match(p, /To Do → Deployed \(updated 2026-10-24\)/);
  assert.match(p, />> - Auto-import is ON/);
  assert.match(p, />> \| MIO-5966 \|/);
  assert.match(p, /Return ONLY a JSON object/);
});

test("parseDraft keeps valid edits, fixes em dashes, drops edits that don't match the notes or break a table", (t) => {
  const d = desk(t);
  const ctx = dr.contextFor(d, change.refs);
  const factsOld = ctx[0].text, gapsOld = ctx[1].text;
  const out = dr.parseDraft("Sure!\n" + JSON.stringify({
    edits: [
      { file: "v3-facts.md", line: 4, old: factsOld, new: "- Auto-import can now be switched off per connection — shipped 2026-10-24 [MIO-5966]." },
      { file: "known-gaps.md", line: 3, old: gapsOld, new: "| MIO-5966 | Fixed. |" },
      { file: "v3-facts.md", line: 5, old: "- something else", new: "- x" },
      { file: "../etc/passwd", line: 1, old: "x", new: "y" },
    ],
    note: "The switch shipped.",
  }), ctx);
  assert.equal(out.edits.length, 1);
  assert.equal(out.edits[0].new, "- Auto-import can now be switched off per connection, shipped 2026-10-24 [MIO-5966].");
  assert.equal(out.note, "The switch shipped.");
  assert.equal(out.dropped, 3);
});

test("parseDraft: no change is fine; garbage or all-invalid edits throw", (t) => {
  const d = desk(t);
  const ctx = dr.contextFor(d, change.refs);
  assert.deepStrictEqual(dr.parseDraft('{"edits":[],"note":"Still accurate."}', ctx), { edits: [], note: "Still accurate.", dropped: 0 });
  assert.throws(() => dr.parseDraft("I can't do that", ctx), /no JSON/);
  assert.throws(() => dr.parseDraft(JSON.stringify({ edits: [{ file: "v3-facts.md", line: 4, old: "wrong", new: "x" }], note: "n" }), ctx), /none of the draft's edits/);
});

test("cardBlocks: pending shows Before/After and the three buttons; kept shows who and the commit", () => {
  const draft = { id: "d1", key: "MIO-5966", before: "To Do", after: "Deployed", summary: "a <b> & c", note: "n", status: "pending", edits: [{ file: "v3-facts.md", line: 4, old: "old <x>", new: "new & y" }] };
  const b = dr.cardBlocks(draft);
  const text = JSON.stringify(b);
  assert.match(text, /MIO-5966/);
  assert.match(text, /a &lt;b&gt; &amp; c/);
  assert.match(text, /old &lt;x&gt;/);
  assert.match(text, /new &amp; y/);
  assert.deepStrictEqual(b.find((x) => x.type === "actions").elements.map((e) => e.action_id), ["v3_draft_keep", "v3_draft_edit", "v3_draft_discard"]);
  const kept = dr.cardBlocks({ ...draft, status: "kept", by: "U9", sha: "abc1234" });
  assert.ok(!kept.some((x) => x.type === "actions"));
  assert.match(JSON.stringify(kept), /Kept by <@U9>.*abc1234/);
});

test("applyEdits replaces by exact text even if the line moved; refuses a line that changed", (t) => {
  const d = desk(t);
  const old = FACTS.split("\n")[3];
  fs.writeFileSync(path.join(d, "v3-facts.md"), "new first line\n" + FACTS);
  const files = dr.applyEdits(d, [{ file: "v3-facts.md", line: 4, old, new: "- Switch shipped [MIO-5966]." }]);
  assert.deepStrictEqual(files, ["v3-facts.md"]);
  assert.match(fs.readFileSync(path.join(d, "v3-facts.md"), "utf8"), /^- Switch shipped \[MIO-5966\]\.$/m);
  assert.throws(() => dr.applyEdits(d, [{ file: "v3-facts.md", line: 5, old: "gone", new: "x" }]), /changed since the draft/);
});

test("keepDraft applies, commits only those files, records who; it's idempotent; discard does nothing to files", (t) => {
  const d = desk(t);
  const drafts = path.join(d, "drafts");
  const old = FACTS.split("\n")[3];
  dr.saveDraft({ id: "d1", key: "MIO-5966", before: "To Do", after: "Deployed", note: "n", status: "pending", edits: [{ file: "v3-facts.md", line: 4, old, new: "- Switch shipped [MIO-5966]." }] }, drafts);
  const calls = [];
  const git = (args) => { calls.push(args.join(" ")); return args.includes("rev-parse") ? "abc1234\n" : ""; };
  const r = dr.keepDraft({ id: "d1", user: "U9", dir: d, repo: path.dirname(d), draftsDir: drafts, git, now: () => 0 });
  assert.equal(r.status, "kept");
  assert.equal(r.sha, "abc1234");
  assert.equal(r.by, "U9");
  assert.ok(calls.some((c) => /commit -m v3 notes: MIO-5966 To Do → Deployed/.test(c) && /-- v3desk\/v3-facts\.md$/.test(c)), calls.join("\n"));
  assert.equal(dr.keepDraft({ id: "d1", user: "U8", dir: d, repo: path.dirname(d), draftsDir: drafts, git }).by, "U9", "a second Keep changes nothing");

  dr.saveDraft({ id: "d2", key: "MIO-5967", before: "To Do", after: "Done", note: "n", status: "pending", edits: [{ file: "v3-facts.md", line: 5, old: "x", new: "y" }] }, drafts);
  const before = fs.readFileSync(path.join(d, "v3-facts.md"), "utf8");
  assert.equal(dr.discardDraft({ id: "d2", user: "U7", draftsDir: drafts }).status, "discarded");
  assert.equal(fs.readFileSync(path.join(d, "v3-facts.md"), "utf8"), before);
});

test("keepDraft with edited text uses the edited lines, still validated", (t) => {
  const d = desk(t);
  const drafts = path.join(d, "drafts");
  const old = FACTS.split("\n")[3];
  dr.saveDraft({ id: "d1", key: "MIO-5966", before: "To Do", after: "Deployed", note: "n", status: "pending", edits: [{ file: "v3-facts.md", line: 4, old, new: "- draft" }] }, drafts);
  const git = (args) => (args.includes("rev-parse") ? "def5678\n" : "");
  assert.throws(() => dr.keepDraft({ id: "d1", user: "U9", dir: d, repo: path.dirname(d), draftsDir: drafts, git, newTexts: ["line one\nline two"] }), /one line/);
  const r = dr.keepDraft({ id: "d1", user: "U9", dir: d, repo: path.dirname(d), draftsDir: drafts, git, newTexts: ["- my wording [MIO-5966]"] });
  assert.equal(r.edits[0].new, "- my wording [MIO-5966]");
  assert.match(fs.readFileSync(path.join(d, "v3-facts.md"), "utf8"), /^- my wording \[MIO-5966\]$/m);
});

test("draftForChange: drafts with claude, posts the card in the V3 thread, saves the draft", async (t) => {
  const d = desk(t);
  const drafts = path.join(d, "drafts");
  const threadFile = path.join(d, "thread.json");
  const ctx = dr.contextFor(d, change.refs);
  const posts = [];
  const web = { chat: { postMessage: async (m) => { posts.push(m); return { ts: `t${posts.length}` }; } } };
  let runOpts;
  const run = async (prompt, opts) => { runOpts = opts; return JSON.stringify({ edits: [{ file: "v3-facts.md", line: 4, old: ctx[0].text, new: "- Switch shipped [MIO-5966]." }], note: "Shipped." }); };
  const draft = await dr.draftForChange({ change, dir: d, run, web, channel: "C1", draftsDir: drafts, threadFile, now: () => 1000 });
  assert.equal(posts.length, 2, "thread parent + card");
  assert.equal(posts[1].thread_ts, "t1");
  assert.equal(draft.ts, "t2");
  assert.equal(draft.status, "pending");
  assert.equal(dr.loadDraft(draft.id, drafts).edits.length, 1);
  assert.deepStrictEqual(runOpts.extraArgs, ["--tools", "Read,Grep,Glob", "--strict-mcp-config"]);
  assert.equal(runOpts.llmFallback, false);
  await dr.draftForChange({ change: { ...change, key: "MIO-5967" }, dir: d, run: async () => '{"edits":[],"note":"Still right."}', web, channel: "C1", draftsDir: drafts, threadFile, now: () => 2000 });
  assert.equal(posts.length, 3, "the thread parent is reused");
  assert.match(posts[2].text, /No wording change needed/);
});

test("autoApplyChange: drafts, applies and commits with no card; a no-change answer touches nothing", async (t) => {
  const d = desk(t);
  const ctx = dr.contextFor(d, change.refs);
  const calls = [];
  const git = (args) => { calls.push(args.join(" ")); return args.includes("rev-parse") ? "fff0001\n" : ""; };
  const run = async () => JSON.stringify({ edits: [{ file: "v3-facts.md", line: 4, old: ctx[0].text, new: "- Switch shipped [MIO-5966]." }], note: "Shipped." });
  const r = await dr.autoApplyChange({ change, dir: d, repo: path.dirname(d), run, git });
  assert.equal(r.applied, 1);
  assert.equal(r.sha, "fff0001");
  assert.match(fs.readFileSync(path.join(d, "v3-facts.md"), "utf8"), /^- Switch shipped \[MIO-5966\]\.$/m);
  assert.ok(calls.some((c) => /commit -m v3 notes \(auto\): MIO-5966 To Do → Deployed/.test(c)));
  const before = fs.readFileSync(path.join(d, "known-gaps.md"), "utf8");
  const none = await dr.autoApplyChange({ change, dir: d, repo: path.dirname(d), run: async () => '{"edits":[],"note":"fine"}', git });
  assert.equal(none.applied, 0);
  assert.equal(fs.readFileSync(path.join(d, "known-gaps.md"), "utf8"), before);
});

test("commitNotes retries once on a git index.lock, then reports the error without throwing", () => {
  let n = 0;
  const git = (args) => { if (args.includes("add")) { n++; if (n === 1) throw new Error("fatal: Unable to create '/r/.git/index.lock': File exists."); } return args.includes("rev-parse") ? "aaa1111\n" : ""; };
  assert.deepStrictEqual(dr.commitNotes({ repo: "/r", dir: "/r/v3desk", files: ["v3-facts.md"], message: "m", git, wait: () => {} }), { sha: "aaa1111" });
  const bad = dr.commitNotes({ repo: "/r", dir: "/r/v3desk", files: ["v3-facts.md"], message: "m", git: () => { throw new Error("nothing to commit"); }, wait: () => {} });
  assert.match(bad.commitError, /nothing to commit/);
});
