const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vj = require("./v3Jira");

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "v3j-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const issue = (key, status, extra = {}) => ({ key, fields: { summary: `Summary of ${key}`, status: { name: status }, updated: "2026-10-23T10:00:00.000+0000", created: "2026-10-20T10:00:00.000+0000", issuetype: { name: "Bug" }, ...extra } });
const noSleep = async () => {};

test("citedKeys finds every MIO ticket in the curated notes, with file and line; CLAUDE.md examples don't count", (t) => {
  const d = tmp(t);
  fs.writeFileSync(path.join(d, "v3-facts.md"), "line one\nno switch yet [MIO-5966], see also MIO-5967\n");
  fs.writeFileSync(path.join(d, "known-gaps.md"), "| MIO-5966 | Zoom |\n");
  fs.writeFileSync(path.join(d, "CLAUDE.md"), "example: MIO-1234 is now Deployed\n");
  fs.writeFileSync(path.join(d, "unrelated.md"), "MIO-1\n");
  const cited = vj.citedKeys(d);
  assert.deepStrictEqual([...cited.keys()].sort(), ["MIO-5966", "MIO-5967"]);
  assert.deepStrictEqual(cited.get("MIO-5966").map((c) => `${c.file}:${c.line}`), ["v3-facts.md:2", "known-gaps.md:1"]);
});

test("stage maps Jira statuses; coarse ignores In Progress / In QA bounces", () => {
  assert.equal(vj.stage("Deployed"), "shipped");
  assert.equal(vj.stage("Done"), "shipped");
  assert.equal(vj.stage("Merged"), "merged");
  assert.equal(vj.stage("In QA"), "qa");
  assert.equal(vj.stage("To Do"), "open");
  assert.equal(vj.stage("Won't Do"), "closed");
  assert.equal(vj.stage("Duplicate"), "closed");
  assert.equal(vj.coarse("In Progress"), vj.coarse("In QA"));
  assert.notEqual(vj.coarse("In QA"), vj.coarse("Merged"));
});

test("render: cited tickets first, unknown rows keep the last known status, then what moved", () => {
  const cited = new Map([["MIO-5966", [{ file: "v3-facts.md", line: 46 }]], ["MIO-9999", [{ file: "known-gaps.md", line: 2 }]], ["MIO-7000", [{ file: "v3-facts.md", line: 9 }]]]);
  const md = vj.render({
    cited,
    citedIssues: [issue("MIO-5966", "To Do")],
    missing: ["MIO-9999"],
    errored: { "MIO-7000": "Merged" },
    recent: [issue("MIO-6001", "Deployed"), issue("MIO-6002", "Merged"), issue("MIO-6003", "In QA"), issue("MIO-6004", "To Do", { created: "2026-10-22T10:00:00.000+0000" }), issue("MIO-6005", "Won't Do")],
    truncated: true,
    now: Date.parse("2026-10-23T12:00:00Z"), days: 14,
  });
  assert.match(md, /^# V3 Jira status \(live\)/);
  assert.match(md, /beats any status written in/);
  assert.match(md, /\| MIO-5966 \| To Do \| 2026-10-23 \| Summary of MIO-5966 \| v3-facts\.md:46 \|/);
  assert.match(md, /\| MIO-9999 \| not found in Jira \|/);
  assert.match(md, /\| MIO-7000 \| unknown \(Jira error; last known: Merged\) \|/);
  assert.match(md, /only the most recently updated are listed/);
  assert.match(md, /### Shipped \(Deployed \/ Done\)\n\n- MIO-6001/);
  assert.match(md, /### Merged[^\n]*\n\n- MIO-6002/);
  assert.match(md, /### In QA\n\n- MIO-6003/);
  assert.match(md, /### Closed without shipping[^\n]*\n\n- MIO-6005/);
  assert.match(md, /### New tickets[^\n]*\n\n- MIO-6004/);
});

test("changes: only a coarse stage move alerts; first sight is silent", () => {
  const cited = new Map([["MIO-1", [{ file: "v3-facts.md", line: 3 }]], ["MIO-2", [{ file: "known-gaps.md", line: 9 }]], ["MIO-3", []]]);
  assert.deepStrictEqual(vj.changes({}, { "MIO-1": "Deployed" }, cited), []);
  const ch = vj.changes({ "MIO-1": "To Do", "MIO-2": "In Progress", "MIO-3": "Merged" }, { "MIO-1": "Deployed", "MIO-2": "In QA", "MIO-3": "Deployed" }, cited, { "MIO-1": "Zoom switch" });
  assert.equal(ch.length, 2);
  assert.match(ch[0], /MIO-1 moved To Do → Deployed: "Zoom switch"\. The V3 notes cite it at v3-facts\.md:3/);
  assert.match(ch[1], /MIO-3 moved Merged → Deployed/);
});

test("errorKey: the same failure on different tickets or paths is one problem", () => {
  assert.equal(vj.errorKey("Jira 503 /issue/MIO-5966"), vj.errorKey("Jira 503 /search/jql"));
  assert.notEqual(vj.errorKey("Jira 503 /issue/MIO-1"), vj.errorKey("Jira 401 /issue/MIO-1"));
});

function harness(t) {
  const d = tmp(t);
  const state = path.join(d, "state.json");
  fs.writeFileSync(path.join(d, "v3-facts.md"), "Zoom off switch: MIO-5966\nmissing MIO-9999\nflaky MIO-7000\nrecent MIO-6001\n");
  const h = { d, state, status: "To Do", fail: null, flaky: null, gets: [], alerts: [] };
  h.get = async (p) => {
    h.gets.push(p.split("?")[0]);
    if (h.fail) throw Object.assign(new Error(h.fail.msg + " " + p.split("?")[0]), { status: h.fail.status });
    if (p.startsWith("/search/jql")) return { issues: [issue("MIO-6001", "Deployed")], isLast: true };
    if (p.startsWith("/issue/MIO-5966")) return issue("MIO-5966", h.status);
    if (p.startsWith("/issue/MIO-9999")) throw Object.assign(new Error("Jira 404"), { status: 404 });
    if (p.startsWith("/issue/MIO-7000")) { if (h.flaky) throw Object.assign(new Error("Jira 503"), { status: 503 }); return issue("MIO-7000", "Merged"); }
    throw new Error("unexpected " + p);
  };
  h.opts = { dir: d, statePath: state, get: h.get, sleep: noSleep, alert: (level, text) => h.alerts.push([level, text]), now: () => Date.parse("2026-10-23T12:00:00Z") };
  h.file = () => fs.readFileSync(path.join(d, "live", "jira.md"), "utf8");
  return h;
}

test("run: writes live/jira.md, reuses recent results, first run silent, alerts on a stage change", async (t) => {
  const h = harness(t);
  assert.equal((await vj.run(h.opts)).ok, true);
  assert.match(h.file(), /MIO-5966 \| To Do/);
  assert.match(h.file(), /MIO-9999 \| not found in Jira/);
  assert.match(h.file(), /MIO-6001 \| Deployed/);
  assert.ok(!h.gets.includes("/issue/MIO-6001"), "a cited ticket found by the recent search isn't fetched again");
  assert.deepStrictEqual(fs.readdirSync(path.join(h.d, "live")), ["jira.md"]);
  assert.equal(h.alerts.length, 0, "first run is silent");

  h.status = "In Progress";
  await vj.run(h.opts);
  assert.equal(h.alerts.length, 0, "To Do -> In Progress doesn't change the notes' wording");
  h.status = "Deployed";
  await vj.run(h.opts);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0][1], /MIO-5966 moved In Progress → Deployed/);
});

test("run: one ticket erroring doesn't sink the refresh; its last status carries forward", async (t) => {
  const h = harness(t);
  await vj.run(h.opts);
  h.flaky = true;
  const r = await vj.run(h.opts);
  assert.equal(r.ok, true);
  assert.equal(r.errored, 1);
  assert.match(h.file(), /MIO-7000 \| unknown \(Jira error; last known: Merged\)/);
  assert.equal(JSON.parse(fs.readFileSync(h.state, "utf8")).status["MIO-7000"], "Merged");
  assert.equal(h.gets.filter((g) => g === "/issue/MIO-7000").length, 1 + 3, "retried 3 times in the flaky run");
  assert.equal(h.alerts.length, 0);
});

test("run: an auth error fails the run; repeated failures alert once, after two in a row; recovery is announced", async (t) => {
  const h = harness(t);
  await vj.run(h.opts);
  h.fail = { msg: "Jira 401", status: 401 };
  assert.equal((await vj.run(h.opts)).ok, false);
  assert.equal(h.alerts.length, 0, "one failure is not alerted");
  await vj.run(h.opts);
  await vj.run(h.opts);
  assert.equal(h.alerts.filter((a) => a[0] === "fail").length, 1, "alerted once after the second failure");
  assert.match(h.alerts[0][1], /failed 2 runs in a row/);
  assert.match(h.file(), /MIO-5966 \| To Do/, "a failed run keeps the last good file");
  h.fail = null;
  await vj.run(h.opts);
  assert.ok(h.alerts.some((a) => /working again/.test(a[1])), "recovery is announced");
});

test("searchRecent follows nextPageToken, stops at the page cap and flags truncation", async () => {
  const calls = [];
  const get = async (p) => {
    calls.push(p);
    return { issues: [issue(`MIO-${calls.length}`, "Done")], nextPageToken: `tok${calls.length}`, isLast: false };
  };
  const out = await vj.searchRecent({ get, days: 14, maxPages: 3 });
  assert.equal(out.length, 3);
  assert.equal(out.truncated, true);
  assert.match(calls[1], /nextPageToken=tok1/);
  const done = await vj.searchRecent({ get: async () => ({ issues: [issue("MIO-1", "Done")], isLast: true }), days: 14 });
  assert.equal(done.truncated, false);
});

test("run: stage changes go to onChanges; if it throws, they fall back to plain alerts", async (t) => {
  const h = harness(t);
  await vj.run(h.opts);
  h.status = "Deployed";
  const seen = [];
  await vj.run({ ...h.opts, onChanges: async (list) => { seen.push(...list); } });
  assert.equal(seen.length, 1);
  assert.deepStrictEqual({ key: seen[0].key, before: seen[0].before, after: seen[0].after, updated: seen[0].updated }, { key: "MIO-5966", before: "To Do", after: "Deployed", updated: "2026-10-23" });
  assert.deepStrictEqual(seen[0].refs, [{ file: "v3-facts.md", line: 1 }]);
  assert.equal(h.alerts.length, 0, "a handled change isn't also alerted");
  h.status = "Won't Do";
  await vj.run({ ...h.opts, onChanges: async () => { throw new Error("slack down"); } });
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0][1], /MIO-5966 moved Deployed → Won't Do/);
});

test("changeList: Done -> Merged (a workflow step back) is not news; a reopen still is", () => {
  const cited = new Map([["MIO-1", [{ file: "v3-facts.md", line: 1 }]], ["MIO-2", [{ file: "v3-facts.md", line: 2 }]]]);
  const list = vj.changeList({ "MIO-1": "Done", "MIO-2": "Done" }, { "MIO-1": "Merged", "MIO-2": "In Progress" }, cited);
  assert.deepStrictEqual(list.map((c) => c.key), ["MIO-2"]);
});
