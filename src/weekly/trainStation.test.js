const test = require("node:test");
const assert = require("node:assert");
const { parsePrsTsv, keysOf, etToUtc, cutAtOf, parseManifest, buildQueue, departuresFrom, REPOS } = require("./trainStation");

test("github-ro prs TSV parses into rows", () => {
  const rows = parsePrsTsv("22\t2026-11-16T16:39:45Z\ttrain/2026-11-16-1113\tTrain 2026-11-16 11:13 ET\nnoise\n");
  assert.deepStrictEqual(rows, [{ number: 22, mergedAt: "2026-11-16T16:39:45Z", branch: "train/2026-11-16-1113", title: "Train 2026-11-16 11:13 ET" }]);
});

test("ticket keys: the branch key wins, else every key in the title", () => {
  assert.deepStrictEqual(keysOf({ branch: "feat/MIO-7047-preview-auth-pages", title: "MIO-7047: preview (also MIO-1)" }), ["MIO-7047"]);
  assert.deepStrictEqual(keysOf({ branch: "agent-chat-ui-polish/main", title: "Agent chat: MIO-7288 MIO-7291 MIO-7288" }), ["MIO-7288", "MIO-7291"]);
  assert.deepStrictEqual(keysOf({ branch: "fix/restore-file-test-clock-main", title: "Restore file test clock" }), []);
});

test("ET wall time to UTC across standard and daylight time", () => {
  assert.strictEqual(etToUtc(2026, 11, 16, 11, 13), "2026-11-16T16:13:00.000Z");
  assert.strictEqual(etToUtc(2026, 7, 1, 15, 0), "2026-07-01T19:00:00.000Z");
});

test("a train's cut time comes from its id; anything else falls back to the merge time", () => {
  assert.strictEqual(cutAtOf({ branch: "train/2026-11-16-1113", mergedAt: "2026-11-16T16:39:45Z" }), "2026-11-16T16:13:00.000Z");
  assert.strictEqual(cutAtOf({ branch: "train/2026-11-15-early", mergedAt: "2026-11-15T19:02:59Z" }), "2026-11-15T19:02:59Z");
});

test("manifest: cars per repo with a tag, every key once; dry runs ignored", () => {
  const m = parseManifest(JSON.stringify({ id: "x", dry_run: false, pins: [
    { repo: "Searchie-Inc/mio-hub", tag: "v0.162.0", keys: ["MIO-1", "MIO-2"] },
    { repo: "Searchie-Inc/mio-backend", tag: "v1.8.0", keys: ["MIO-2", "MIO-3"] }] }));
  assert.deepStrictEqual(m, { id: "x", cars: [{ repo: "Hub", tag: "v0.162.0" }, { repo: "Backend", tag: "v1.8.0" }], keys: ["MIO-1", "MIO-2", "MIO-3"] });
  assert.strictEqual(parseManifest(JSON.stringify({ id: "y", dry_run: true, pins: [] })), null);
});

test("queue: one passenger per ticket since the cut, earliest PR wins, keyless PRs ride as PR #n", () => {
  const q = buildQueue({
    cutAt: "2026-11-16T16:13:00Z",
    prsByRepo: {
      "mio-hub": [{ number: 9, mergedAt: "2026-11-16T19:03:43Z", branch: "feat/MIO-7047-x", title: "t" }, { number: 8, mergedAt: "2026-11-16T15:00:00Z", branch: "feat/MIO-1-old", title: "old" }],
      "mio-platform": [{ number: 5, mergedAt: "2026-11-16T17:50:23Z", branch: "feat/MIO-7047-y", title: "t2" }],
      "mio-backend": [{ number: 2601, mergedAt: "2026-11-16T16:50:58Z", branch: "fix/clock", title: "Restore file test clock" }],
    },
    titles: { "MIO-7047": "Preview sign-in pages" },
  });
  assert.deepStrictEqual(q, [
    { key: "PR #2601", repo: "Backend", title: "Restore file test clock", at: "2026-11-16T16:50:58Z" },
    { key: "MIO-7047", repo: "Admin", title: "Preview sign-in pages", at: "2026-11-16T17:50:23Z" },
  ]);
});

test("departures: merged train/ and hotfix/ PRs only, oldest first", () => {
  const d = departuresFrom([
    { number: 22, mergedAt: "2026-11-16T16:39:45Z", branch: "train/2026-11-16-1113", title: "Train" },
    { number: 20, mergedAt: "2026-11-14T14:23:25Z", branch: "hotfix/admin-5737-1114", title: "Hotfix" },
    { number: 10, mergedAt: "2026-11-10T21:16:35Z", branch: "train-hardening-1110", title: "release: retry" },
  ]);
  assert.deepStrictEqual(d.map((x) => [x.id, x.kind]), [["hotfix/admin-5737-1114", "express"], ["train/2026-11-16-1113", "train"]]);
});

// ---- Task 6: fetchers (github-ro and Jira), with injected runners ----
const { githubRo, fileBody, jiraSearch, trainStation, issueType } = require("./trainStation");
const fs = require("fs");
const os = require("os");
const path = require("path");

test("githubRo runs github-ro with this node and returns its stdout", async () => {
  const calls = [];
  const out = await githubRo(["prs", "mio-releases", "main"], { run: async (bin, args) => { calls.push([bin, args]); return "ok\n"; } });
  assert.strictEqual(out, "ok\n");
  assert.strictEqual(calls[0][0], process.execPath);
  assert.ok(calls[0][1][0].endsWith("/nova-tools/github-ro.mjs"));
  assert.deepStrictEqual(calls[0][1].slice(1), ["prs", "mio-releases", "main"]);
});

test("fileBody drops github-ro's header line", () => {
  assert.strictEqual(fileBody("# a/b@main (3 bytes)\n{}\n"), "{}\n");
});

test("jiraSearch: GET through the gateway with Basic auth, returns the issues", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([url, init]); return { ok: true, status: 200, json: async () => ({ issues: [{ key: "MIO-1" }] }) }; };
  const issues = await jiraSearch("project = MIO", "summary", { fetchImpl, env: { JIRA_CLOUD_ID: "abc", JIRA_EMAIL: "e@x", JIRA_TOKEN: "t" } });
  assert.deepStrictEqual(issues, [{ key: "MIO-1" }]);
  const u = new URL(seen[0][0]);
  assert.strictEqual(u.host, "api.atlassian.com");
  assert.strictEqual(u.pathname, "/ex/jira/abc/rest/api/3/search/jql");
  assert.strictEqual(u.searchParams.get("jql"), "project = MIO");
  assert.strictEqual(u.searchParams.get("fields"), "summary");
  assert.strictEqual(u.searchParams.get("maxResults"), "100");
  assert.strictEqual(seen[0][1].method, "GET");
  assert.ok(seen[0][1].headers.authorization.startsWith("Basic "));
  await jiraSearch("x", "summary", { fetchImpl, env: { JIRA_EMAIL: "e@x", JIRA_API_TOKEN: "t" } });
  assert.strictEqual(new URL(seen[1][0]).host, "northresults.atlassian.net");
});

test("jiraSearch: follows pages when asked, and fails clearly", async () => {
  const pages = [{ issues: [{ key: "A" }], nextPageToken: "p2" }, { issues: [{ key: "B" }], isLast: true }];
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return { ok: true, status: 200, json: async () => pages[urls.length - 1] }; };
  const env = { JIRA_EMAIL: "e@x", JIRA_TOKEN: "t" };
  assert.deepStrictEqual((await jiraSearch("x", "created", { fetchImpl, env, maxPages: 5 })).map((i) => i.key), ["A", "B"]);
  assert.strictEqual(new URL(urls[1]).searchParams.get("nextPageToken"), "p2");
  await assert.rejects(jiraSearch("x", "summary", { fetchImpl: async () => ({ ok: false, status: 401 }), env }), /jira 401/);
  await assert.rejects(jiraSearch("x", "summary", { fetchImpl, env: {} }), /no Jira creds/);
});

// ---- Task 7: the orchestrator, its cache and its cadence ----
const NOW = Date.parse("2026-11-16T19:30:00Z");
const TRAIN = "22\t2026-11-16T16:39:45Z\ttrain/2026-11-16-1113\tTrain 2026-11-16 11:13 ET\n";
const OLD = "20\t2026-11-14T14:23:25Z\thotfix/admin-5737-1114\tHotfix\n10\t2026-11-10T21:16:35Z\ttrain-hardening-1110\trelease: retry\n";
const MANIFESTS = {
  22: ["trains/2026-11-16-1113.json", { id: "2026-11-16-1113", dry_run: false, pins: [{ repo: "Searchie-Inc/mio-hub", tag: "v0.162.0", keys: ["MIO-7000"] }, { repo: "Searchie-Inc/mio-cli", keys: [] }] }],
  23: ["trains/hotfix-hub-1116.json", { id: "hotfix-hub-1116", dry_run: false, pins: [{ repo: "Searchie-Inc/mio-hub", tag: "v0.162.1", keys: ["MIO-7047"] }] }],
};
const REPO_PRS = {
  "mio-hub": "9\t2026-11-16T19:03:43Z\tfeat/MIO-7047-x\tPreview\n8\t2026-11-16T15:00:00Z\tfeat/MIO-1-old\told\n",
  "mio-platform": "5\t2026-11-16T17:50:23Z\tfeat/MIO-7300-y\tAdmin thing\n",
  "mio-backend": "2601\t2026-11-16T16:50:58Z\tfix/clock\tRestore file test clock\n",
};
function fakes({ releases = TRAIN + OLD, failGh = false, failJira = false, created = [], today = 14 } = {}) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args.slice(0, 3).join(" "));
    if (failGh) throw new Error("github down");
    if (args[0] === "prs") return args[1] === "mio-releases" ? releases : REPO_PRS[args[1]] || "";
    if (args[0] === "pr") return `# PR #${args[2]} [closed/merged] Train\nbot · x -> main\n  added\t+40/-0\t${MANIFESTS[args[2]][0]}\n  modified\t+1/-1\tREADME.md\n`;
    const m = Object.values(MANIFESTS).find(([name]) => name === args[2]);
    return `# searchie-inc/mio-releases/${args[2]}@main (10 bytes)\n${JSON.stringify(m[1])}\n`;
  };
  const jira = async (jql) => {
    calls.push(/^key in/.test(jql) ? "jira titles" : /startOfDay/.test(jql) ? "jira today" : "jira new");
    if (failJira) throw new Error("jira 503");
    if (/^key in/.test(jql)) return [{ key: "MIO-7047", fields: { summary: "Preview sign-in pages" } }];
    if (/startOfDay/.test(jql)) return new Array(today).fill({ key: "x" });
    return created;
  };
  return { gh, jira, calls };
}
const tmpCache = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ts-")), "cache.json");

test("issue types map to bug, story, task or other", () => {
  assert.deepStrictEqual(["Bug", "Story", "Sub-task", "Task", "Epic", undefined].map(issueType), ["bug", "story", "task", "task", "other", "other"]);
});

test("first run: departures, the last train's manifest, the queue since its cut, titles, new tickets", async () => {
  const f = fakes({ created: [{ key: "MIO-7600", fields: { issuetype: { name: "Bug" }, created: "2026-11-16T14:25:00.000-0500" } }] });
  const cache = tmpCache();
  const r = await trainStation({ gh: f.gh, jira: f.jira, cache, now: NOW });
  assert.strictEqual(r.error, undefined);
  assert.deepStrictEqual(f.calls, ["prs mio-releases main", "pr mio-releases 22", "file mio-releases trains/2026-11-16-1113.json",
    "prs mio-backend main", "prs mio-hub main", "prs mio-platform main", "prs mio-cli main", "jira titles", "jira new", "jira today"]);
  assert.deepStrictEqual(r.data.lastTrain, { id: "train/2026-11-16-1113", number: 22, kind: "train", mergedAt: "2026-11-16T16:39:45Z", cutAt: "2026-11-16T16:13:00.000Z",
    cars: [{ repo: "Hub", tag: "v0.162.0" }], keys: ["MIO-7000"] });
  assert.deepStrictEqual(r.data.queue, [
    { key: "PR #2601", repo: "Backend", title: "Restore file test clock", at: "2026-11-16T16:50:58Z" },
    { key: "MIO-7300", repo: "Admin", title: "Admin thing", at: "2026-11-16T17:50:23Z" },
    { key: "MIO-7047", repo: "Hub", title: "Preview sign-in pages", at: "2026-11-16T19:03:43Z" },
  ]);
  assert.deepStrictEqual(r.data.departures.map((d) => d.id), ["hotfix/admin-5737-1114", "train/2026-11-16-1113"]);
  assert.deepStrictEqual(r.data.issued, [{ key: "MIO-7600", type: "bug", at: "2026-11-16T19:25:00.000Z" }]);
  assert.strictEqual(r.data.issuedToday, 14);
  assert.strictEqual(r.data.checkedAt, "2026-11-16T19:30:00.000Z");
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(cache, "utf8")).queue, r.data.queue);
  assert.ok(!JSON.stringify(r.data).includes("@"), "no emails in the train data");
});

test("a second run inside the queue's max age re-reads only departures and new tickets", async () => {
  const cache = tmpCache();
  await trainStation({ ...fakes(), cache, now: NOW });
  const f = fakes({ today: 15 });
  const r = await trainStation({ gh: f.gh, jira: f.jira, cache, now: NOW + 60e3, queueMaxAgeMs: 5 * 60e3 });
  assert.deepStrictEqual(f.calls, ["prs mio-releases main", "jira new", "jira today"]);
  assert.strictEqual(r.data.queue.length, 3);
  assert.strictEqual(r.data.issuedToday, 15);
});

test("a new departure refreshes the queue at once; an express takes only its own tickets", async () => {
  const cache = tmpCache();
  await trainStation({ ...fakes(), cache, now: NOW });
  const f = fakes({ releases: "23\t2026-11-16T19:31:00Z\thotfix/hub-1116\tHotfix hub\n" + TRAIN + OLD });
  const r = await trainStation({ gh: f.gh, jira: f.jira, cache, now: NOW + 2 * 60e3, queueMaxAgeMs: 5 * 60e3 });
  assert.ok(f.calls.includes("pr mio-releases 23") && f.calls.includes("prs mio-hub main"));
  assert.ok(!f.calls.includes("pr mio-releases 22"), "the earlier manifest comes from the cache");
  assert.deepStrictEqual([r.data.lastTrain.id, r.data.lastTrain.kind, r.data.lastTrain.keys], ["hotfix/hub-1116", "express", ["MIO-7047"]]);
  assert.deepStrictEqual(r.data.queue.map((p) => p.key), ["PR #2601", "MIO-7300"]);   // still cut at the 11:13 train
});

test("GitHub down: the cached queue and departures stay, with an error; no data at all is null", async () => {
  const cache = tmpCache();
  const good = await trainStation({ ...fakes(), cache, now: NOW });
  const f = fakes({ failGh: true, today: 16 });
  const r = await trainStation({ gh: f.gh, jira: f.jira, cache, now: NOW + 10 * 60e3 });
  assert.match(r.error, /github: github down/);
  assert.deepStrictEqual(r.data.queue, good.data.queue);
  assert.deepStrictEqual(r.data.lastTrain, good.data.lastTrain);
  assert.strictEqual(r.data.issuedToday, 16);
  const none = await trainStation({ ...fakes({ failGh: true, failJira: true }), cache: tmpCache(), now: NOW });
  assert.strictEqual(none.data, null);
  assert.match(none.error, /github: github down; jira: jira 503/);
});

test("Jira down: PR titles stand in, the issued list and count keep their last good values", async () => {
  const cache = tmpCache();
  await trainStation({ ...fakes({ created: [{ key: "MIO-7600", fields: { issuetype: { name: "Task" }, created: "2026-11-16T19:25:00.000Z" } }] }), cache, now: NOW });
  const r = await trainStation({ ...fakes({ failJira: true }), cache, now: NOW + 10 * 60e3 });
  assert.match(r.error, /jira: jira 503/);
  assert.strictEqual(r.data.queue.find((p) => p.key === "MIO-7047").title, "Preview sign-in pages");   // the cached Jira title
  assert.deepStrictEqual(r.data.issued.map((i) => i.key), ["MIO-7600"]);
  assert.strictEqual(r.data.issuedToday, 14);
});

test("issued keeps the last 20 tickets under 2 hours old, oldest first, one per key", async () => {
  const cache = tmpCache();
  const mk = (n, min) => ({ key: `MIO-${n}`, fields: { issuetype: { name: "Story" }, created: new Date(NOW - min * 60e3).toISOString() } });
  await trainStation({ ...fakes({ created: [mk(1, 119), mk(2, 5)] }), cache, now: NOW });
  const more = Array.from({ length: 22 }, (_, i) => mk(100 + i, 3 - i * 0.1));
  const r = await trainStation({ ...fakes({ created: [mk(2, 5), ...more] }), cache, now: NOW + 2 * 60e3 });
  assert.strictEqual(r.data.issued.length, 20);
  assert.ok(!r.data.issued.some((i) => i.key === "MIO-1"), "over 2 hours old by now");
  assert.strictEqual(r.data.issued.filter((i) => i.key === "MIO-2").length <= 1, true);
  assert.strictEqual(r.data.issued[r.data.issued.length - 1].key, "MIO-121");
});

test("lastGood: the station data from the cache file, without the reader's own bookkeeping", async () => {
  const { lastGood } = require("./trainStation");
  const cache = tmpCache();
  assert.strictEqual(lastGood(cache), null, "no cache yet");
  const r = await trainStation({ ...fakes(), cache, now: NOW });
  assert.deepStrictEqual(lastGood(cache), r.data);
});
