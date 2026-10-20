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
  const loki = async () => ({ ok: true, text: "" });
  await xp.tick({ store, slackFor: () => slack, tool, loki });
  assert.deepEqual(slack.calls.map((c) => c[0]), ["update"], "pending: only the indicator, nothing posted");
  await xp.tick({ store, slackFor: () => slack, tool, loki });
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

// Horizon's lines as loki-ro prints them (newest first), from 2026-10-20.
const HZ = [
  "# 7 lines · 3.0h window · limit 200 (read-only, redacted)",
  "2026-10-20T15:35:59.240Z [2026-10-20 15:35:57][cee5e630-2504-4b9c-812a-5a462bd29fcd] Processing: App\\Jobs\\ExportHubContentAnalyticsInCsvJob",
  "2026-10-20T15:00:44.145Z [2026-10-20 15:00:43][1a0d254e-7036-4e12-ad8f-48b888784e2b] Processed:  App\\Jobs\\ExportHubContentAnalyticsInCsvJob",
  "2026-10-20T15:00:44.145Z [2026-10-20 15:00:43][1a0d254e-7036-4e12-ad8f-48b888784e2b] Processing: App\\Jobs\\ExportHubContentAnalyticsInCsvJob",
  "2026-10-20T14:51:31.445Z [2026-10-20 14:51:31][643d40b2-8d82-4ef4-9b6e-367adcc53ace] Processed:  App\\Jobs\\ExportHubContentAnalyticsInCsvJob",
  "2026-10-20T14:51:31.445Z [2026-10-20 14:51:30][643d40b2-8d82-4ef4-9b6e-367adcc53ace] Processing: App\\Jobs\\ExportHubContentAnalyticsInCsvJob",
].join("\n");
const T = (hms) => Date.parse(`2026-10-20T${hms}Z`);

test("Horizon's lines: this export's job is the first picked up after it was asked for", () => {
  const ev = xp.parseHorizon(HZ);
  assert.deepEqual(ev.map((e) => `${e.uuid.slice(0, 4)} ${e.event}`), ["643d Processing", "643d Processed", "1a0d Processing", "1a0d Processed", "cee5 Processing"], "oldest first; a start before its end in the same second");
  assert.deepEqual(xp.horizonState(ev, { since: T("15:00:30") }), { state: "processed", uuid: "1a0d254e-7036-4e12-ad8f-48b888784e2b", pickedAt: T("15:00:43"), attempt: 1, endedAt: T("15:00:43") });
  const live = xp.horizonState(ev, { since: T("15:00:30"), claimed: new Set(["1a0d254e-7036-4e12-ad8f-48b888784e2b"]) });
  assert.deepEqual(live, { state: "processing", uuid: "cee5e630-2504-4b9c-812a-5a462bd29fcd", pickedAt: T("15:35:57"), attempt: 1, endedAt: null });
  assert.deepEqual(xp.horizonState(ev, { since: T("15:40:00") }), { state: "queued" });
  const retried = xp.parseHorizon(HZ + "\n2026-10-20T16:05:59.000Z [2026-10-20 16:05:58][cee5e630-2504-4b9c-812a-5a462bd29fcd] Processing: App\\Jobs\\ExportHubContentAnalyticsInCsvJob");
  assert.equal(xp.horizonState(retried, { uuid: "cee5e630-2504-4b9c-812a-5a462bd29fcd" }).attempt, 2);
  assert.equal(xp.parseHorizon(HZ + "\n" + HZ).length, 5, "a line Loki returns twice counts once");
});

test("the indicator: the status message shows the Horizon job live, refreshed every 2 minutes", async () => {
  const store = fakeStore(), slack = fakeSlack();
  xp.save(store, { id: "h1", status: "running", channel: "C1", thread_ts: "9.9", formTs: "9.10", hub: { id: 16357, title: "InstaclubHub" }, from: "2026-01-01", to: "2026-10-20", beforeMaxReportId: 109, requestedAt: T("15:35:50"), startedAt: T("15:35:57"), createdAt: T("15:05:00"), startedBy: "U7" });
  const tool = async () => ({ ok: true, reports: [{ id: 171, title: "Report - 2026-01-01 - 2026-10-20", status: "pending" }] });
  const lokiCalls = [];
  let text = HZ;
  const loki = async (a) => { lokiCalls.push(a); return { ok: true, text }; };
  let t = T("15:54:00");
  const tickAt = () => xp.tick({ store, slackFor: () => slack, tool, loki, now: () => t });
  await tickAt();
  assert.deepEqual(lokiCalls[0], ["query", '{service_name="laravel-horizon"} |= "ExportHubContentAnalyticsInCsvJob"', "--from", "2026-10-20T15:35:45.000Z", "--limit", "200"]);
  const u = slack.calls[0][1];
  assert.equal(u.ts, "9.10");
  assert.match(u.blocks[0].text, /export started\* by <@U7>: .*InstaclubHub/);
  assert.equal(u.blocks[1].elements[0].text, "⏳ *Horizon:* processing for 18 min (job `cee5e630`), picked up <!date^1792510557^{time}|15:35 UTC> · Nova report #171: pending · updated <!date^1792511640^{time}|15:54 UTC>");
  assert.equal(xp.load(store, "h1").horizon.uuid, "cee5e630-2504-4b9c-812a-5a462bd29fcd");
  t += 60e3; await tickAt();
  assert.equal(lokiCalls.length, 1, "not again within 2 minutes");
  t += 60e3; text = "2026-10-20T15:56:01.000Z [2026-10-20 15:56:00][cee5e630-2504-4b9c-812a-5a462bd29fcd] Failed:     App\\Jobs\\ExportHubContentAnalyticsInCsvJob\n" + HZ;
  await tickAt();
  assert.equal(lokiCalls.length, 2);
  const post = slack.calls.find((c) => c[0] === "post")[1];
  assert.equal(post.text, "❌ Horizon logged the export job for InstaclubHub as failed after 20 min: https://app.membership.io/horizon/failed/cee5e630-2504-4b9c-812a-5a462bd29fcd. Nova's report #171 isn't done; if it still finishes, I'll post the CSV here.");
  assert.match(slack.calls[slack.calls.length - 1][1].blocks[1].elements[0].text, /^❌ \*Horizon:\* the job failed after 20 min \(job `cee5e630`\)/);
  t += 120e3; await tickAt();
  assert.equal(slack.calls.filter((c) => c[0] === "post").length, 1, "the failure is said once");
  assert.equal(xp.load(store, "h1").status, "running", "still watching Nova's report");
});

test("the indicator: not picked up yet, and Loki unreachable, are both said plainly", () => {
  const job = { startedAt: T("15:00:00"), reportId: null };
  assert.match(xp.progressLine(job, { state: "queued" }, T("15:03:00")), /^⏳ \*Horizon:\* queued, not picked up yet \(3 min since the export started\) · no Nova report yet · updated /);
  assert.match(xp.progressLine({ ...job, reportId: 9, reportStatus: "pending" }, { state: "unknown" }, T("16:10:00")), /^⏳ Horizon's logs couldn't be read just now \(1 h 10 min since the export started\) · Nova report #9: pending/);
});

test("parseCsv handles quotes, commas and doubled quotes", () => {
  assert.deepEqual(xp.parseCsv('a,"b, c","d ""e"""\n1,2,3\n'), [["a", "b, c", 'd "e"'], ["1", "2", "3"]]);
});
