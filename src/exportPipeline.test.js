const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const xp = require("./exportPipeline");

const fakeStore = () => { const m = {}; return { m, getMeta: (k) => m[k], setMeta: (k, v) => { m[k] = v; } }; };
const fakeSlack = () => { const calls = []; return { calls,
  update: async (o) => { calls.push(["update", o]); }, post: async (o) => { calls.push(["post", o]); return { ts: "1.1" }; },
  uploadFile: async (o) => { calls.push(["upload", { ...o, csv: fs.readFileSync(o.path, "utf8") }]); } }; };
const hubRes = (id, title, team, domain, created = "2024-03-01 10:00:00") => ({ id: { value: id }, fields: [
  { attribute: "title", value: title }, { attribute: "team", value: team, belongsToId: 1 }, { attribute: "domain", value: domain }, { attribute: "created_at", value: created }] });
const nova = async (p) => {
  if (/^\/nova-api\/hubs\/16357$/.test(p)) return { resource: hubRes(16357, "InstaclubHub", "Team Johnson", "app.instaclubhub.com") };
  if (/search=InstaClubHub/i.test(p)) return { resources: [hubRes(30249, "InstaClubHub Español", "Team Johnson", "es.instaclubhub.com"), hubRes(22733, "InstaClubHub 5 Day Mini-Course", "Team Johnson", null), hubRes(16357, "InstaclubHub", "Team Johnson", "app.instaclubhub.com")] };
  if (/search=app\.instaclubhub\.com/.test(p)) return { resources: [hubRes(16357, "InstaclubHub", "Team Johnson", "app.instaclubhub.com")] };
  if (/search=Heal/.test(p)) return { resources: [hubRes(35947, "Heal Your Life Plus", "Marcus Cohoon", null), hubRes(21205, "Heal Your Life+", "Hay House", "healyourlifeplusmembership.com")] };
  return { resources: [] };
};
const runReplying = (json) => async (prompt, opts) => { assert.deepEqual(opts.extraArgs, ["--tools", '""', "--strict-mcp-config"]); assert.match(prompt, /Today is 2026-10-20/); return JSON.stringify(json); };
const NOW = Date.parse("2026-10-20T15:00:00Z");
const pre = { plan: { contentExport: 0.93 }, email: null };

test("eligible only above the cutoff, and off with EXPORT_PIPELINE=0", () => {
  assert.equal(xp.eligible(pre), true);
  assert.equal(xp.eligible({ plan: { contentExport: 0.5 } }), false);
  assert.equal(xp.eligible(null), false);
  process.env.EXPORT_PIPELINE = "0";
  try { assert.equal(xp.eligible(pre), false); } finally { delete process.env.EXPORT_PIPELINE; }
});

test("parseExtract keeps only well-formed values", () => {
  assert.deepEqual(xp.parseExtract('noise {"hub":"InstaClubHub","from":"2026-01-01","to":"bad","all_time":false,"other":"page clicks"}'),
    { hub: "InstaClubHub", from: "2026-01-01", to: null, allTime: false, other: "page clicks" });
  assert.deepEqual(xp.parseExtract("not json"), { hub: null, from: null, to: null, allTime: false, other: null });
});

test("resolveHub: exact name among several, domain, id, hash; plain words aren't tried as hashes", async () => {
  const byName = await xp.resolveHub("InstaClubHub", { nova });
  assert.equal(byName.hub.id, 16357);
  assert.equal(byName.candidates.length, 3);
  assert.equal((await xp.resolveHub("https://app.instaclubhub.com/page/x", { nova })).hub.id, 16357);
  assert.equal((await xp.resolveHub("16357", { nova })).hub.title, "InstaclubHub");
  const heal = await xp.resolveHub("Heal Your Life", { nova });
  assert.equal(heal.hub, undefined);
  assert.deepEqual(heal.candidates.map((c) => c.id), [35947, 21205]);
  assert.equal(xp.hashDecode("Experience"), null);
});

test("begin: everything known → starts at once and says so in the status message", async () => {
  const store = fakeStore(), slack = fakeSlack();
  const calls = [];
  const tool = async (args, o) => { calls.push([args, o]); return { ok: true, beforeMaxReportId: 168 }; };
  const r = await xp.begin({ text: "Kelsey wants watch time per video in InstaClubHub for 2026-01-01 to 2026-10-19", pre, channel: "C1", thread_ts: "9.9", formTs: "9.10", slack, store, nova, tool, now: NOW,
    run: runReplying({ hub: "InstaClubHub", from: "2026-01-01", to: "2026-10-19", all_time: false, other: null }) });
  assert.equal(r.handled, true);
  assert.deepEqual(calls[0][0], ["start", "--hub", "16357", "--from", "2026-01-01", "--to", "2026-10-19", "--i-am-authorized"]);
  assert.deepEqual(calls[0][1], { env: { MIODA_EXPORT_PIPELINE: "1" } });
  assert.equal(r.job.status, "running");
  assert.match(slack.calls[0][1].markdown, /Content analytics export started.*InstaclubHub.*2026-01-01 → 2026-10-19.*post the CSV in this thread/);
  assert.deepEqual(JSON.parse(store.m["export:active"]), [r.job.id]);
});

test("begin: no time frame → a form that asks for it, notes what the export doesn't cover", async () => {
  const store = fakeStore(), slack = fakeSlack();
  const tool = async () => { throw new Error("must not start"); };
  const r = await xp.begin({ text: "1. total watch time for every lesson in the InstaClubHub 2. which pages were visited the most?", pre, channel: "C1", thread_ts: "9.9", formTs: "9.10", slack, store, nova, tool, now: NOW,
    run: runReplying({ hub: "InstaClubHub", from: null, to: null, all_time: false, other: "page visits and template clicks" }) });
  assert.equal(r.job.status, "needs_input");
  const blocks = slack.calls[0][1].blocks;
  const ids = blocks.filter((b) => b.type === "actions").flatMap((b) => b.elements.map((e) => e.action_id));
  assert.deepEqual(ids, ["export_hub", "export_hub_enter", "export_from", "export_to", "export_start", "export_cancel"]);
  assert.equal(blocks.find((b) => b.block_id && b.block_id.endsWith(":hub")).elements[0].initial_option.value, "16357");
  const note = blocks[blocks.length - 1].elements[0].text;
  assert.match(note, /Missing: From date, To date\./);
  assert.match(note, /Not in this export: page visits and template clicks/);
});

test("begin: \"all time\" runs from the hub's creation to today", async () => {
  const store = fakeStore(), slack = fakeSlack(); let args;
  await xp.begin({ text: "all-time watch time per video, InstaClubHub", pre, channel: "C1", thread_ts: "9.9", formTs: "9.10", slack, store, nova, now: NOW,
    tool: async (a) => { args = a; return { ok: true, beforeMaxReportId: 0 }; },
    run: runReplying({ hub: "app.instaclubhub.com", from: null, to: null, all_time: true }) });
  assert.deepEqual(args.slice(3, 7), ["--from", "2024-03-01", "--to", "2026-10-20"]);
});

test("begin in a client's channel never runs: files don't go there, and never by DM", async () => {
  const r = await xp.begin({ text: "watch time", pre, ephemeralUser: "U1", run: async () => { throw new Error("no"); } });
  assert.equal(r.ephemeral, true);
  assert.match(r.text, /ask me in #mio-digital-assistant/);
});

test("the form: Start takes the pickers' values, refuses while something's missing, then starts", async () => {
  const store = fakeStore(), slack = fakeSlack();
  const { job } = await xp.begin({ text: "watch time per video for Heal Your Life", pre, channel: "C1", thread_ts: "9.9", formTs: "9.10", slack, store, nova, now: NOW,
    tool: async () => ({ ok: true, beforeMaxReportId: 5 }), run: runReplying({ hub: "Heal Your Life", from: null, to: null }) });
  const st = (from, to, hub) => ({ values: { [`xp:${job.id}:dates`]: { export_from: { selected_date: from }, export_to: { selected_date: to } }, [`xp:${job.id}:hub`]: { export_hub: hub ? { selected_option: { value: hub } } : {} } } });
  let r = await xp.onStart({ store, jobId: job.id, user: "U9", state: st("2026-09-01", null, null), slack, tool: async () => ({ ok: true }) });
  assert.match(r.error, /Still missing: hub, To date/);
  r = await xp.onStart({ store, jobId: job.id, user: "U9", state: st("2026-09-01", "2026-09-30", "21205"), slack, tool: async (a) => { assert.equal(a[2], "21205"); return { ok: true, beforeMaxReportId: 160 }; } });
  assert.equal(r.ok, true);
  assert.equal(xp.load(store, job.id).status, "running");
  assert.match(slack.calls[slack.calls.length - 1][1].markdown, /started\* by <@U9>: \*Heal Your Life\+\*/);
  assert.match((await xp.onStart({ store, jobId: job.id, user: "U9", state: st(), slack })).error, /already been started/);
});

test("the watcher: posts the CSV with a summary when the report is done, then forgets the job", async () => {
  const store = fakeStore(), slack = fakeSlack();
  const job = { id: "j1", status: "running", channel: "C1", thread_ts: "9.9", formTs: "9.10", hub: { id: 16357, title: "InstaclubHub", team: "Team Johnson" }, from: "2026-01-01", to: "2026-10-19", beforeMaxReportId: 168, startedAt: Date.now(), createdAt: Date.now() };
  xp.save(store, job);
  const csv = '"File Title","Folder Title",Playlists,Tags,"Consumption Time"\n"Lesson 1",Default,"A, B",,"7,320"\n"Lesson 2",Default,,,600\n"Lesson 3",Default,,,0\n';
  let n = 0;
  const tool = async (a) => {
    if (a[0] === "status") return { ok: true, reports: n++ ? [{ id: 169, title: "Report - 2026-01-01 - 2026-10-19", status: "success" }] : [{ id: 169, title: "Report - 2026-01-01 - 2026-10-19", status: "pending" }] };
    if (a[0] === "download") { fs.writeFileSync(a[4], csv); return { ok: true }; }
  };
  await xp.tick({ store, slackFor: () => slack, tool });
  assert.equal(slack.calls.length, 0, "pending: nothing posted");
  await xp.tick({ store, slackFor: () => slack, tool });
  const up = slack.calls.find((c) => c[0] === "upload")[1];
  assert.equal(up.thread_ts, "9.9");
  assert.equal(up.csv, csv);
  assert.match(up.comment, /InstaclubHub\* \(2026-01-01 → 2026-10-19\) · 3 videos · 132 min in total/);
  assert.match(up.comment, /Most watched: 1\. Lesson 1 \(122 min\) · 2\. Lesson 2 \(10 min\)$/m);
  assert.equal(fs.existsSync(up.path), false, "the file is deleted after posting");
  assert.equal(xp.load(store, "j1").status, "done");
  assert.deepEqual(JSON.parse(store.m["export:active"]), []);
});

test("the watcher: a failed report and a timeout are each said in the thread", async () => {
  const store = fakeStore(), slack = fakeSlack();
  xp.save(store, { id: "f1", status: "running", channel: "C1", thread_ts: "1.1", hub: { id: 1, title: "H" }, from: "2026-01-01", to: "2026-01-31", beforeMaxReportId: 0, startedAt: Date.now(), createdAt: Date.now() });
  xp.save(store, { id: "t1", status: "running", channel: "C1", thread_ts: "2.2", hub: { id: 2, title: "G" }, from: "2026-01-01", to: "2026-01-31", beforeMaxReportId: 0, startedAt: Date.now() - 4 * 3600e3, createdAt: Date.now() });
  const tool = async (a) => ({ ok: true, reports: a[2] === "1" ? [{ id: 7, title: "Report - 2026-01-01 - 2026-01-31", status: "failed" }] : [] });
  await xp.tick({ store, slackFor: () => slack, tool });
  const posts = slack.calls.filter((c) => c[0] === "post").map((c) => c[1]);
  assert.match(posts.find((p) => p.thread_ts === "1.1").text, /marked .* as failed \(report 7\)/);
  assert.match(posts.find((p) => p.thread_ts === "2.2").text, /hasn't finished after 3 hours and no report appeared/);
});

test("parseCsv handles quotes, commas and doubled quotes", () => {
  assert.deepEqual(xp.parseCsv('a,"b, c","d ""e"""\n1,2,3\n'), [["a", "b, c", 'd "e"'], ["1", "2", "3"]]);
});
