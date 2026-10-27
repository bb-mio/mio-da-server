const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const cu = require("./v3Curate");

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "v3c-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const FACTS = ["# Facts", "", "## 1. Admin", "- **Left rail:** Dashboard, Library [code 10-23].", "", "## 2. Apps", "- Zoom lives in Account → Integrations."].join("\n");
const GAPS = ["| Ticket | What support will see | Status | Workaround |", "|---|---|---|---|", "| MIO-1 | Old bug. | Open | None. |", "| MIO-2 | Other bug. | Open | None. |"].join("\n");
const REL = (heads) => ["# What shipped in V3 (last 30 days)", "", "## Admin (app.member.dev)", "", ...heads.map((h) => `${h}\n\n#### Features\n\n* thing for ${h}`), ""].join("\n");
const MAP = (rail) => `# V3 admin map (PROD)\n\nGenerated 2026-10-27T00:00:00Z from x @ abc.\n\n## Left rail\n\n${rail}\n`;

function desk(t) {
  const root = tmp(t);
  const d = path.join(root, "v3desk");
  fs.mkdirSync(path.join(d, "generated"), { recursive: true });
  fs.writeFileSync(path.join(d, "v3-facts.md"), FACTS);
  fs.writeFileSync(path.join(d, "known-gaps.md"), GAPS);
  return { root, d, state: path.join(root, "state.json") };
}
const gen = (d, rel, map) => { fs.writeFileSync(path.join(d, "generated", "releases.md"), rel); fs.writeFileSync(path.join(d, "generated", "admin-map.md"), map); };

test("snapshot: release headings + the admin map without its timestamp line", () => {
  const s = cu.snapshot(REL(["### Admin v1.34.0 (2026-10-27)", "### Hub portal v0.143.0 (2026-10-26)"]), MAP("| Apps |"));
  assert.deepStrictEqual(s.heads, ["### Admin v1.34.0 (2026-10-27)", "### Hub portal v0.143.0 (2026-10-26)"]);
  assert.doesNotMatch(s.map, /Generated/);
  assert.equal(cu.snapshot(REL([]), MAP("| Apps |").replace("00:00:00", "09:09:09")).map, s.map, "a new timestamp alone is not a change");
});

test("parseOps keeps valid ops, fixes em dashes, drops ops whose anchor doesn't match or that break a table", () => {
  const files = { "v3-facts.md": FACTS.split("\n"), "known-gaps.md": GAPS.split("\n") };
  const out = cu.parseOps(JSON.stringify({ ops: [
    { file: "v3-facts.md", op: "replace", line: 4, old: FACTS.split("\n")[3], new: "- **Left rail:** Dashboard, Library, Apps — new [PL 1.33.0]." },
    { file: "v3-facts.md", op: "insert_after", line: 7, old: FACTS.split("\n")[6], lines: ["- Apps → Zoom has an Import sheet [PL 1.33.0]."] },
    { file: "known-gaps.md", op: "delete", line: 3, old: GAPS.split("\n")[2] },
    { file: "known-gaps.md", op: "replace", line: 4, old: GAPS.split("\n")[3], new: "| MIO-2 | broken row |" },
    { file: "v3-facts.md", op: "replace", line: 2, old: "not this", new: "x" },
    { file: "../x", op: "delete", line: 1, old: "x" },
    { file: "v3-facts.md", op: "insert_after", line: 1, old: "# Facts", lines: ["two\nlines"] },
  ], note: "n" }), files);
  assert.equal(out.ops.length, 3);
  assert.equal(out.ops[0].new, "- **Left rail:** Dashboard, Library, Apps, new [PL 1.33.0].");
  assert.equal(out.dropped, 4);
});

test("applyOps applies bottom-up so line numbers stay true", () => {
  const lines = ["a", "b", "c", "d"];
  const out = cu.applyOps(lines, [{ op: "replace", line: 1, old: "a", new: "A" }, { op: "insert_after", line: 2, old: "b", lines: ["b2", "b3"] }, { op: "delete", line: 4, old: "d" }]);
  assert.deepStrictEqual(out, ["A", "b", "b2", "b3", "c"]);
});

test("curate: first run records silently; a new release updates the notes and commits; nothing new = no claude call", async (t) => {
  const { root, d, state } = desk(t);
  const git = (args) => (args.includes("rev-parse") ? "c0ffee1\n" : "");
  let runs = 0;
  const run = async (prompt) => {
    runs++;
    assert.match(prompt, /### Admin v1\.34\.0/);
    assert.match(prompt, /\+ \| Apps \|/);
    assert.match(prompt, /^4: - \*\*Left rail:\*\*/m);
    return JSON.stringify({ ops: [{ file: "v3-facts.md", op: "replace", line: 4, old: FACTS.split("\n")[3], new: "- **Left rail:** Dashboard, Library, Apps [PL 1.34.0]." }], note: "Apps added." });
  };
  gen(d, REL(["### Admin v1.33.0 (2026-10-27)"]), MAP("| Library |"));
  assert.deepStrictEqual(await cu.curate({ dir: d, repo: root, statePath: state, run, git }), { ok: true, first: true });
  assert.equal(runs, 0);

  gen(d, REL(["### Admin v1.34.0 (2026-10-27)", "### Admin v1.33.0 (2026-10-27)"]), MAP("| Library |\n| Apps |"));
  const r = await cu.curate({ dir: d, repo: root, statePath: state, run, git });
  assert.equal(r.applied, 1);
  assert.equal(r.sha, "c0ffee1");
  assert.match(fs.readFileSync(path.join(d, "v3-facts.md"), "utf8"), /Apps \[PL 1\.34\.0\]/);

  const again = await cu.curate({ dir: d, repo: root, statePath: state, run, git });
  assert.equal(again.changed, false);
  assert.equal(runs, 1);
});

test("curate: a failing update is retried on the next runs, then given up with one alert", async (t) => {
  const { root, d, state } = desk(t);
  const git = () => "";
  const alerts = [];
  gen(d, REL(["### Admin v1.0.0 (2026-10-01)"]), MAP("| A |"));
  await cu.curate({ dir: d, repo: root, statePath: state, run: async () => "{}", git });
  gen(d, REL(["### Admin v1.1.0 (2026-10-02)", "### Admin v1.0.0 (2026-10-01)"]), MAP("| A |"));
  const bad = async () => "not json";
  for (let i = 0; i < 3; i++) await cu.curate({ dir: d, repo: root, statePath: state, run: bad, git, alert: (l, m) => alerts.push(m) });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /couldn't update the V3 notes/);
  const r = await cu.curate({ dir: d, repo: root, statePath: state, run: bad, git, alert: (l, m) => alerts.push(m) });
  assert.equal(r.changed, false, "after giving up, that batch is recorded and not retried");
});

test("parity.md rows can be updated but never deleted, and a missing parity.md is fine", () => {
  const files = { "parity.md": ["| V2 feature | Where | V3 status | Where in V3 | Ticket |", "| Coupons | Payments | planned | not yet | MIO-1 |"] };
  const ok = cu.parseOps(JSON.stringify({ ops: [
    { file: "parity.md", op: "replace", line: 2, old: files["parity.md"][1], new: "| Coupons | Payments | same | Payments | MIO-1 |" },
    { file: "parity.md", op: "delete", line: 1, old: files["parity.md"][0] },
  ] }), files);
  assert.deepStrictEqual(ok.ops.map((o) => o.op), ["replace"]);
  assert.match(cu.buildPrompt({ releaseText: "x", mapDiff: "", files: { "v3-facts.md": ["a"], "known-gaps.md": ["b"] } }), /never delete a row/);
});
