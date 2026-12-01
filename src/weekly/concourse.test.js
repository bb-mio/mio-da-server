const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { QA_FIELD, parseOpenTsv, hallKey, testerOf, readBoard, qaEvents, githubRo, concourse, lastGoodConcourse } = require("./concourse");

const NOW = Date.parse("2026-11-23T20:00:00Z");
const ago = (ms) => new Date(NOW - ms).toISOString().replace(/\.000Z$/, "Z");
const H = 3600e3, M = 60e3, D = 864e5;

test("github-ro open TSV parses into rows, with the draft flag", () => {
  const rows = parseOpenTsv("101\t2026-11-23T19:00:00Z\t1\tfeat/MIO-7001-x\tHall\tthing\nnoise\n7\tx\t0\tbranch-only\n");
  assert.deepStrictEqual(rows, [{ number: 101, updatedAt: "2026-11-23T19:00:00Z", draft: true, branch: "feat/MIO-7001-x", title: "Hall\tthing" }]);
});

test("hall key: the branch key, else the first key in the title, else the PR itself", () => {
  assert.strictEqual(hallKey({ number: 1, branch: "feat/MIO-7047-x", title: "MIO-1 and MIO-2" }), "MIO-7047");
  assert.strictEqual(hallKey({ number: 2, branch: "chore/deps", title: "Bump for MIO-7300 and MIO-7301" }), "MIO-7300");
  assert.strictEqual(hallKey({ number: 3, branch: "fix/clock", title: "Restore clock" }), "PR #3");
});

test("the tester is the QA user's first name in capitals, or null", () => {
  assert.strictEqual(testerOf({ displayName: "Claudiu Nicula", emailAddress: "c@x", accountId: "a1" }), "CLAUDIU");
  assert.strictEqual(testerOf({ displayName: "  Shahryar  Abbas " }), "SHAHRYAR");
  assert.strictEqual(testerOf(null), null);
  assert.strictEqual(testerOf({ accountId: "a1" }), null);
});

test("githubRo runs github-ro with this node; a dry run can point it at a scratch copy", async () => {
  const calls = [];
  const run = async (bin, args) => { calls.push([bin, args]); return "ok\n"; };
  assert.strictEqual(await githubRo(["open", "mio-hub", "main"], { run }), "ok\n");
  assert.strictEqual(calls[0][0], process.execPath);
  assert.ok(calls[0][1][0].endsWith("/nova-tools/github-ro.mjs"));
  assert.deepStrictEqual(calls[0][1].slice(1), ["open", "mio-hub", "main"]);
  await githubRo(["open", "mio-cli", "main"], { run, script: "/tmp/concourse/github-ro.mjs" });
  assert.strictEqual(calls[1][1][0], "/tmp/concourse/github-ro.mjs");
});

test("board: Review only if updated in 7 days, In QA with its tester, oldest first", () => {
  const b = readBoard([
    { key: "MIO-2", fields: { summary: "R new", status: { name: "Review" }, updated: ago(1 * D) } },
    { key: "MIO-1", fields: { summary: "R old", status: { name: "Review" }, updated: ago(8 * D) } },
    { key: "MIO-3", fields: { summary: "Q", status: { name: "In QA" }, updated: ago(H), [QA_FIELD]: { displayName: "Jake Arabski" } } },
    { key: "MIO-4", fields: { summary: "Q2", status: { name: "In QA" }, updated: ago(2 * H) } },
    { key: "SRCH-9", fields: { summary: "not MIO", status: { name: "In QA" }, updated: ago(H) } },
  ], NOW);
  assert.deepStrictEqual(b.review, [{ key: "MIO-2", title: "R new", since: new Date(NOW - D).toISOString() }]);
  assert.deepStrictEqual(b.qa.map((t) => [t.key, t.tester]), [["MIO-4", null], ["MIO-3", "JAKE"]]);
});

test("leaving QA: Done, Merged, Live pass; In Progress, To Do, Review, Blocked fail; anything else is quiet", () => {
  const st = (key, name, updated = ago(M)) => ({ key, fields: { summary: `S ${key}`, status: { name }, updated } });
  const left = ["Done", "Merged", "Live", "In Progress", "To Do", "Review", "Blocked", "Won't Do", "In QA", "Gone"]
    .map((s, i) => ({ key: `MIO-${i + 1}`, title: `T${i + 1}`, tester: i === 0 ? "CLAUDIU" : null, since: ago(H) }));
  const issues = ["Done", "Merged", "Live", "In Progress", "To Do", "Review", "Blocked", "Won't Do", "In QA"].map((s, i) => st(`MIO-${i + 1}`, s));
  const r = qaEvents({ left, issues, now: NOW });
  assert.deepStrictEqual(r.events.map((e) => [e.key, e.kind]), [["MIO-1", "pass"], ["MIO-2", "pass"], ["MIO-3", "pass"],
    ["MIO-4", "fail"], ["MIO-5", "fail"], ["MIO-6", "fail"], ["MIO-7", "fail"]]);
  assert.deepStrictEqual(r.events[0], { key: "MIO-1", title: "S MIO-1", tester: "CLAUDIU", kind: "pass", at: new Date(NOW - M).toISOString() });
  assert.deepStrictEqual(r.still.map((t) => t.key), ["MIO-9"], "still In QA: the board search was cut short");
  const future = qaEvents({ left: [left[0]], issues: [st("MIO-1", "Done", new Date(NOW + H).toISOString())], now: NOW });
  assert.strictEqual(future.events[0].at, new Date(NOW).toISOString(), "a clock ahead of ours never dates an event in the future");
});

// ---- the orchestrator, its cache and its cadence ----
const OPEN = {
  "mio-hub": [
    `101\t${ago(H)}\t0\tfeat/MIO-7001-hall\tHall thing`,
    `102\t${ago(2 * H)}\t1\tfeat/MIO-7001-hub-part\tHall thing, hub part`,
    `103\t${ago(30 * H)}\t0\tfeat/MIO-6000-old\tOld one`,
    `104\t${ago(3 * H)}\t0\tfeat/MIO-7100-review\tIn review PR`].join("\n") + "\n",
  "mio-backend": [
    `2701\t${ago(30 * M)}\t1\tfix/no-key\tFix flaky test`,
    `2702\t${ago(4 * H)}\t0\tfeat/MIO-7001-api\tAPI for hall`,
    `2703\t${ago(5 * H)}\t0\tchore/deps\tBump deps for MIO-7300 and MIO-7301`].join("\n") + "\n",
  "mio-platform": `55\t${ago(6 * H)}\t0\tfeat/MIO-7200-qa\tQA thing\n`,
};
const QA_USER = (name) => ({ displayName: name, emailAddress: `${name.split(" ")[0].toLowerCase()}@example.com`, accountId: `acct-${name.length}` });
const BOARD = [
  { key: "MIO-7100", fields: { summary: "Review me", status: { name: "Review" }, updated: ago(D), [QA_FIELD]: null } },
  { key: "MIO-6500", fields: { summary: "Stale review", status: { name: "Review" }, updated: ago(10 * D) } },
  { key: "MIO-7200", fields: { summary: "QA me", status: { name: "In QA" }, updated: ago(2 * H), [QA_FIELD]: QA_USER("Claudiu Nicula") } },
  { key: "MIO-7250", fields: { summary: "No PR here", status: { name: "In QA" }, updated: ago(H) } },
  { key: "MIO-7260", fields: { summary: "Jake's", status: { name: "In QA" }, updated: ago(30 * M), [QA_FIELD]: QA_USER("Jake Arabski") } },
];
function fakes({ open = OPEN, board = BOARD, leavers = [], failGh = false, failJira = false } = {}) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args.slice(0, 3).join(" "));
    if (failGh) throw new Error("github down");
    assert.deepStrictEqual(args.slice(3), ["--limit", "300"]);
    return open[args[1]] || "";
  };
  const jira = async (jql, fields, opts) => {
    const kind = /status in/.test(jql) ? "jira board" : /status/.test(fields) ? "jira leavers" : "jira titles";
    calls.push(kind);
    if (failJira) throw new Error("jira 503");
    if (kind === "jira board") { assert.strictEqual(opts?.maxPages, 3); assert.ok(fields.includes(QA_FIELD)); return board; }
    if (kind === "jira leavers") return leavers;
    return [{ key: "MIO-7001", fields: { summary: "Hall of fame" } }, { key: "MIO-7100", fields: { summary: "Review me" } }];
  };
  return { gh, jira, calls };
}
const tmpCache = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cc-")), "cache.json");
const noPeople = (data) => {
  const s = JSON.stringify(data);
  assert.ok(!s.includes("@"), "no emails");
  assert.ok(!/acct-|accountId|Nicula|Arabski/.test(s), "no account ids or surnames");
};

test("first run: four open lists side by side, raw PRs in the hall, the pen and the QA lines", async () => {
  const f = fakes();
  const cache = tmpCache();
  const r = await concourse({ gh: f.gh, jira: f.jira, cache, now: NOW });
  assert.strictEqual(r.error, undefined);
  assert.deepStrictEqual([...f.calls].sort(), ["jira board", "jira titles", "open mio-backend main", "open mio-cli main", "open mio-hub main", "open mio-platform main"]);
  assert.strictEqual(r.data.checkedAt, "2026-11-23T20:00:00.000Z");
  assert.strictEqual(r.data.openPrs, 8, "every open PR into main, drafts and old ones too");
  assert.deepStrictEqual(r.data.hall, [
    { key: "PR #2701", repo: "Backend", title: "Fix flaky test", number: 2701, draft: true, updatedAt: ago(30 * M) },
    { key: "MIO-7001", repo: "Hub", title: "Hall of fame", number: 101, draft: false, updatedAt: ago(H) },
    { key: "MIO-7001", repo: "Hub", title: "Hall of fame", number: 102, draft: true, updatedAt: ago(2 * H) },
    { key: "MIO-7001", repo: "Backend", title: "Hall of fame", number: 2702, draft: false, updatedAt: ago(4 * H) },
    { key: "MIO-7300", repo: "Backend", title: "Bump deps for MIO-7300 and MIO-7301", number: 2703, draft: false, updatedAt: ago(5 * H) },
  ], "24 hours, newest first, one per PR; tickets in review or QA are in the pen or at a station instead");
  assert.deepStrictEqual(r.data.review, [{ key: "MIO-7100", repo: "Hub", title: "Review me", since: new Date(NOW - D).toISOString() }]);
  assert.deepStrictEqual(r.data.qa, [
    { key: "MIO-7200", repo: "Admin", title: "QA me", tester: "CLAUDIU", since: new Date(NOW - 2 * H).toISOString() },
    { key: "MIO-7250", repo: "Other", title: "No PR here", tester: null, since: new Date(NOW - H).toISOString() },
    { key: "MIO-7260", repo: "Other", title: "Jake's", tester: "JAKE", since: new Date(NOW - 30 * M).toISOString() },
  ]);
  assert.deepStrictEqual(r.data.events, []);
  assert.deepStrictEqual(Object.keys(r.data), ["checkedAt", "openPrs", "hall", "review", "qa", "events"]);
  noPeople(r.data);
  noPeople(JSON.parse(fs.readFileSync(cache, "utf8")));
});

test("the four open lists are read side by side, alongside the Jira board", async () => {
  let inFlight = 0, most = 0;
  const f = fakes();
  const gh = async (args) => { inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 20)); inFlight--; return f.gh(args); };
  const r = await concourse({ gh, jira: f.jira, cache: tmpCache(), now: NOW });
  assert.strictEqual(most, 4);
  assert.strictEqual(r.data.openPrs, 8);
});

test("inside the lists' max age only the Jira board is read; a ticket out of QA walks back into the hall", async () => {
  const cache = tmpCache();
  await concourse({ ...fakes(), cache, now: NOW });
  const board = BOARD.filter((i) => i.key !== "MIO-7200");
  const f = fakes({ board, leavers: [{ key: "MIO-7200", fields: { summary: "QA me", status: { name: "In Progress" }, updated: new Date(NOW + 30e3).toISOString() } }] });
  const r = await concourse({ gh: f.gh, jira: f.jira, cache, now: NOW + M, listMaxAgeMs: 5 * M });
  assert.deepStrictEqual(f.calls, ["jira board", "jira leavers"]);
  assert.strictEqual(r.data.openPrs, 8);
  assert.deepStrictEqual(r.data.events, [{ key: "MIO-7200", repo: "Admin", title: "QA me", tester: "CLAUDIU", kind: "fail", at: new Date(NOW + 30e3).toISOString() }]);
  assert.ok(r.data.hall.some((p) => p.number === 55 && p.key === "MIO-7200" && p.title === "QA thing"), "back in the hall");
  assert.deepStrictEqual(r.data.qa.map((t) => t.key), ["MIO-7250", "MIO-7260"]);
});

test("a pass shows for 30 minutes; a ticket the board search missed but Jira still has In QA stays at its station", async () => {
  const cache = tmpCache();
  await concourse({ ...fakes(), cache, now: NOW });
  const board = BOARD.filter((i) => !["MIO-7200", "MIO-7260"].includes(i.key));
  const leavers = [
    { key: "MIO-7200", fields: { summary: "QA me", status: { name: "Merged" }, updated: new Date(NOW + 20e3).toISOString() } },
    { key: "MIO-7260", fields: { summary: "Jake's", status: { name: "In QA" }, updated: ago(30 * M), [QA_FIELD]: QA_USER("Jake Arabski") } },
  ];
  const r = await concourse({ ...fakes({ board, leavers }), cache, now: NOW + M, listMaxAgeMs: 60 * M });
  assert.deepStrictEqual(r.data.events.map((e) => [e.key, e.kind, e.tester, e.repo]), [["MIO-7200", "pass", "CLAUDIU", "Admin"]]);
  assert.deepStrictEqual(r.data.qa.map((t) => [t.key, t.tester]), [["MIO-7250", null], ["MIO-7260", "JAKE"]]);
  const later = await concourse({ ...fakes({ board }), cache, now: NOW + 20 * M, listMaxAgeMs: 60 * M });
  assert.strictEqual(later.data.events.length, 1, "still there at 20 minutes");
  const gone = await concourse({ ...fakes({ board }), cache, now: NOW + 31 * M, listMaxAgeMs: 60 * M });
  assert.deepStrictEqual(gone.data.events, [], "gone after 30 minutes");
});

test("Jira down: the pen, the stations and the events keep their last good values, and no pass is lost", async () => {
  const cache = tmpCache();
  const good = await concourse({ ...fakes(), cache, now: NOW });
  const down = await concourse({ ...fakes({ failJira: true }), cache, now: NOW + 10 * M, listMaxAgeMs: 5 * M });
  assert.match(down.error, /jira: jira 503/);
  assert.deepStrictEqual([down.data.review, down.data.qa], [good.data.review, good.data.qa]);
  assert.strictEqual(down.data.hall.find((p) => p.number === 101).title, "Hall of fame", "the cached Jira title");
  assert.strictEqual(down.data.hall.find((p) => p.number === 2701).title, "Fix flaky test");
  const board = BOARD.filter((i) => i.key !== "MIO-7200");
  const leavers = [{ key: "MIO-7200", fields: { summary: "QA me", status: { name: "Done" }, updated: new Date(NOW + 11 * M).toISOString() } }];
  const back = await concourse({ ...fakes({ board, leavers }), cache, now: NOW + 12 * M, listMaxAgeMs: 5 * M });
  assert.strictEqual(back.error, undefined);
  assert.deepStrictEqual(back.data.events.map((e) => [e.key, e.kind]), [["MIO-7200", "pass"]]);
});

test("GitHub down: the open count and the hall stay, with an error; no data at all is null", async () => {
  const cache = tmpCache();
  const good = await concourse({ ...fakes(), cache, now: NOW });
  const f = fakes({ failGh: true });
  const r = await concourse({ gh: f.gh, jira: f.jira, cache, now: NOW + 5 * M, listMaxAgeMs: 5 * M });
  assert.match(r.error, /github: github down/);
  assert.strictEqual(r.data.openPrs, 8);
  assert.deepStrictEqual(r.data.hall, good.data.hall);
  assert.deepStrictEqual(r.data.qa, good.data.qa);
  const f2 = fakes();
  const again = await concourse({ gh: f2.gh, jira: f2.jira, cache, now: NOW + 6 * M, listMaxAgeMs: 5 * M });
  assert.strictEqual(again.error, undefined);
  assert.ok(f2.calls.includes("open mio-hub main"), "a failed refresh is retried the next minute");
  const none = await concourse({ ...fakes({ failGh: true, failJira: true }), cache: tmpCache(), now: NOW });
  assert.strictEqual(none.data, null);
  assert.match(none.error, /github: github down; jira: jira 503|jira: jira 503; github: github down/);
});

test("a ticket's repo: its open PR, else the last one known, else Other", async () => {
  const cache = tmpCache();
  await concourse({ ...fakes(), cache, now: NOW });
  const open = { ...OPEN, "mio-platform": "", "mio-cli": `9\t${ago(H)}\t0\tfeat/MIO-7250-cli\tCLI bit\n` };
  const r = await concourse({ ...fakes({ open }), cache, now: NOW + 10 * M, listMaxAgeMs: 5 * M });
  assert.deepStrictEqual(r.data.qa.map((t) => [t.key, t.repo]), [["MIO-7200", "Admin"], ["MIO-7250", "CLI"], ["MIO-7260", "Other"]]);
  assert.strictEqual(r.data.openPrs, 8);
});

test("lastGoodConcourse: the concourse data from the cache file, without the reader's own bookkeeping", async () => {
  const cache = tmpCache();
  assert.strictEqual(lastGoodConcourse(cache), null, "no cache yet");
  const r = await concourse({ ...fakes(), cache, now: NOW });
  assert.deepStrictEqual(lastGoodConcourse(cache), r.data);
});
