const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vj = require("./v3Jira");

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "v3j-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const issue = (key, status, extra = {}) => ({ key, fields: { summary: `Summary of ${key}`, status: { name: status }, updated: "2026-10-23T10:00:00.000+0000", created: "2026-10-20T10:00:00.000+0000", issuetype: { name: "Bug" }, ...extra } });

test("citedKeys finds every MIO ticket in the curated notes, with file and line", (t) => {
  const d = tmp(t);
  fs.writeFileSync(path.join(d, "v3-facts.md"), "line one\nno switch yet [MIO-5966], see also MIO-5967\n");
  fs.writeFileSync(path.join(d, "known-gaps.md"), "| MIO-5966 | Zoom |\n");
  fs.writeFileSync(path.join(d, "unrelated.md"), "MIO-1\n");
  const cited = vj.citedKeys(d);
  assert.deepStrictEqual([...cited.keys()].sort(), ["MIO-5966", "MIO-5967"]);
  assert.deepStrictEqual(cited.get("MIO-5966").map((c) => `${c.file}:${c.line}`), ["v3-facts.md:2", "known-gaps.md:1"]);
});

test("stage maps Jira statuses to shipped / merged / qa / open", () => {
  assert.equal(vj.stage("Deployed"), "shipped");
  assert.equal(vj.stage("Done"), "shipped");
  assert.equal(vj.stage("Closed"), "shipped");
  assert.equal(vj.stage("Merged"), "merged");
  assert.equal(vj.stage("In QA"), "qa");
  assert.equal(vj.stage("In Progress"), "open");
  assert.equal(vj.stage("To Do"), "open");
});

test("render: cited tickets first with where they're cited, then what moved", () => {
  const cited = new Map([["MIO-5966", [{ file: "v3-facts.md", line: 46 }]], ["MIO-9999", [{ file: "known-gaps.md", line: 2 }]]]);
  const md = vj.render({
    cited,
    citedIssues: [issue("MIO-5966", "To Do")],
    missing: ["MIO-9999"],
    recent: [issue("MIO-6001", "Deployed"), issue("MIO-6002", "Merged"), issue("MIO-6003", "In QA"), issue("MIO-6004", "To Do", { created: "2026-10-22T10:00:00.000+0000" })],
    now: Date.parse("2026-10-23T12:00:00Z"), days: 14,
  });
  assert.match(md, /^# V3 Jira status \(live\)/);
  assert.match(md, /beats any status written in/);
  assert.match(md, /\| MIO-5966 \| To Do \| 2026-10-23 \| Summary of MIO-5966 \| v3-facts\.md:46 \|/);
  assert.match(md, /MIO-9999.*not found/);
  assert.match(md, /### Shipped \(Deployed \/ Done\)\n\n- MIO-6001/);
  assert.match(md, /### Merged[^\n]*\n\n- MIO-6002/);
  assert.match(md, /### In QA\n\n- MIO-6003/);
  assert.match(md, /### New tickets[^\n]*\n\n- MIO-6004/);
});

test("changes: only cited tickets whose status moved; first run is silent", () => {
  const cited = new Map([["MIO-1", [{ file: "v3-facts.md", line: 3 }]], ["MIO-2", [{ file: "known-gaps.md", line: 9 }]]]);
  const now = [issue("MIO-1", "Deployed"), issue("MIO-2", "To Do")];
  assert.deepStrictEqual(vj.changes({}, now, cited), []);
  const ch = vj.changes({ "MIO-1": "To Do", "MIO-2": "To Do", "MIO-3": "Done" }, now, cited);
  assert.equal(ch.length, 1);
  assert.match(ch[0], /MIO-1 moved To Do → Deployed/);
  assert.match(ch[0], /v3-facts\.md:3/);
});

test("run: writes live/jira.md atomically, saves state, alerts on a cited change, alerts an error once", async (t) => {
  const d = tmp(t);
  const state = path.join(d, "state.json");
  fs.writeFileSync(path.join(d, "v3-facts.md"), "Zoom off switch: MIO-5966\nmissing MIO-9999\n");
  let status = "To Do";
  let fail = null;
  const get = async (p) => {
    if (fail) throw new Error(fail);
    if (p.startsWith("/issue/MIO-5966")) return issue("MIO-5966", status);
    if (p.startsWith("/issue/MIO-9999")) { const e = new Error("404"); e.status = 404; throw e; }
    if (p.startsWith("/search/jql")) return { issues: [issue("MIO-6001", "Deployed")], isLast: true };
    throw new Error("unexpected " + p);
  };
  const alerts = [];
  const opts = { dir: d, statePath: state, get, alert: (level, text) => alerts.push([level, text]), now: () => Date.parse("2026-10-23T12:00:00Z") };

  assert.equal((await vj.run(opts)).ok, true);
  const out = fs.readFileSync(path.join(d, "live", "jira.md"), "utf8");
  assert.match(out, /MIO-5966 \| To Do/);
  assert.match(out, /MIO-9999.*not found/);
  assert.equal(alerts.length, 0, "first run is silent");
  assert.deepStrictEqual(fs.readdirSync(path.join(d, "live")), ["jira.md"]);

  status = "Deployed";
  await vj.run(opts);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /MIO-5966 moved To Do → Deployed/);

  fail = "Jira 401";
  assert.equal((await vj.run(opts)).ok, false);
  await vj.run(opts);
  assert.equal(alerts.filter((a) => a[0] === "fail").length, 1, "the same error alerts once");
  assert.match(fs.readFileSync(path.join(d, "live", "jira.md"), "utf8"), /MIO-5966 \| Deployed/, "a failed run keeps the last good file");

  fail = null;
  await vj.run(opts);
  assert.ok(alerts.some((a) => /working again/.test(a[1])), "recovery is announced");
});

test("searchRecent follows nextPageToken and stops at the page cap", async () => {
  const calls = [];
  const get = async (p) => {
    calls.push(p);
    const page = calls.length;
    return { issues: [issue(`MIO-${page}`, "Done")], nextPageToken: `tok${page}`, isLast: false };
  };
  const out = await vj.searchRecent({ get, days: 14, maxPages: 3 });
  assert.equal(out.length, 3);
  assert.equal(calls.length, 3);
  assert.match(calls[1], /nextPageToken=tok1/);
});
