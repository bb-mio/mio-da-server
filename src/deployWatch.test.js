const test = require("node:test");
const assert = require("node:assert");
const { parseJenkinsPost, durationMin, keysIn, planShipments, windowFor, prKeysInWindow, renderNotice, renderPing, announce } = require("./deployWatch");

// Real #8-searchie-jenkins posts (attachment field text), Aug-Sep 2026.
const P951 = "searchie prod - #951 Success after 13 min (<https://jenkins-p6emowwfhadt.internal.searchie.io/job/searchie%20prod/951/display/redirect|Open>)\n searchie prod - #951 Changes:\n - SRCH-7672: fix 500 on Comment Reply/Mention template preview [alkein.developments]";
const P952 = "searchie prod - #952 Success after 13 min (<https://jenkins/job/searchie%20prod/952/display/redirect|Open>)\n searchie prod - #952 Changes:\n - fix(library): SRCH-7680 featured media from search results [manojlovic.marko.89]\n - fix(segments): playlist-completion audio gate (SRCH-7681) (#753) [noreply]";
const P953 = "searchie prod - #953 Failure after 10 min (<https://jenkins/job/searchie%20prod/953/display/redirect|Open>)\n searchie prod - #953 Changes:\n - SRCH-7690: preserve is_auto_sync on folder updates that omit the key [alkein.developments]";
const P954 = "searchie prod - #954 Back to normal after 10 days (<https://jenkins/job/searchie%20prod/954/display/redirect|Open>)\n searchie prod - #954 Changes:\n - SRCH-7665: tidy the transcript cascade [jayr]\n - SRCH-7692: do not require source_url for SDK-fetched sources [alkein.developments]\n - SRCH-76…";
const P944 = "searchie prod - #944 Aborted after 3 min 45 sec (<https://jenkins/job/searchie%20prod/944/display/redirect|Open>)\n searchie prod - #944 Changes:\n - SRCH-7568: something [x]";
const P940 = "searchie prod - #940 Success after 12 min (<https://jenkins/job/searchie%20prod/940/display/redirect|Open>)\n searchie prod - #940 Changes:\n - No new changes";
const CMDS = "searchie prod commands - #997 Back to normal after 22 hr (<https://jenkins/job/searchie%20prod%20commands/997/display/redirect|Open>)";

test("parse: success, failure, aborted, back to normal, no changes, the commands job", () => {
  const a = parseJenkinsPost(P952);
  assert.deepEqual([a.job, a.build, a.result, a.shipped, a.minutes, a.truncated], ["searchie prod", 952, "Success", true, 13, false]);
  assert.deepEqual(a.changes.map((c) => c.author), ["manojlovic.marko.89", "noreply"]);
  assert.equal(parseJenkinsPost(P953).shipped, false);
  assert.deepEqual([parseJenkinsPost(P944).shipped, Math.round(parseJenkinsPost(P944).minutes)], [false, 4]);
  const b = parseJenkinsPost(P954);
  assert.deepEqual([b.shipped, b.minutes, b.truncated], [true, null, true]);
  assert.deepEqual(parseJenkinsPost(P940).changes, []);
  assert.equal(parseJenkinsPost(CMDS).job, "searchie prod commands");
  assert.equal(parseJenkinsPost("hello"), null);
});

test("keys: SRCH and MIO only, a key cut off by … is dropped", () => {
  assert.deepEqual(keysIn(parseJenkinsPost(P954).changes.map((c) => c.msg)), ["SRCH-7665", "SRCH-7692"]);
  assert.deepEqual(keysIn(["SHA-256 and ISO-8601 and UTF-8", "MIO-3104 fix", "SRCH-7681 (#753)"]), ["MIO-3104", "SRCH-7681"]);
  assert.equal(durationMin("6 days 19 hr"), null);
  assert.equal(durationMin("9 min 5 sec").toFixed(2), "9.08");
});

const post = (ts, text) => ({ ts, parsed: parseJenkinsPost(text) });

test("plan: a failed build's changes ship with the next success; commands job ignored", () => {
  const { shipments, state } = planShipments([post("100", P951), post("200", P952), post("250", CMDS), post("300", P953), post("400", P954)]);
  assert.deepEqual(shipments.map((s) => s.build), [951, 952, 954]);
  const s954 = shipments[2];
  assert.deepEqual(s954.carried, [953]);
  assert.deepEqual(s954.keys, ["SRCH-7690", "SRCH-7665", "SRCH-7692"]);
  assert.equal(s954.truncated, true);
  assert.deepEqual(s954.prev, { ts: "200", minutes: 13 });
  assert.deepEqual(state, { pending: { builds: [], changes: [] }, lastShipped: { ts: "400", minutes: null } });
});

test("plan: state carries across runs (failure in one run, success in the next)", () => {
  const first = planShipments([post("100", P951), post("300", P953)]);
  assert.deepEqual(first.shipments.map((s) => s.build), [951]);
  const second = planShipments([post("400", P954)], first.state);
  assert.deepEqual(second.shipments[0].carried, [953]);
  assert.ok(second.shipments[0].keys.includes("SRCH-7690"));
});

test("PR window: merged after the previous build started and before this one did", () => {
  const s = { ts: "10000", minutes: 10, prev: { ts: "5000", minutes: null } };
  const win = windowFor(s);
  assert.deepEqual(win, { from: 5000 - 13 * 60, to: 10000 - 600 });
  const pr = (sec, ref, title) => ({ mergedAt: sec * 1000, ref, title });
  const prs = [
    pr(4000, "SRCH-1-old", "already shipped"),
    pr(4500, "SRCH-2", "merged while the previous build ran (not in it)"),
    pr(7000, "SRCH-7582", "fix(audience): stop contact tags being silently deleted on save"),
    pr(9800, "SRCH-3", "merged during this build"),
    pr(8000, "SRCH-7684-picker_edge_cases", "SRCH-7684: Harden featured media picker (SRCH-7680 follow-up)"),
    pr(8100, "fix-typo", "SRCH-7700: typo (see SRCH-1)"),
  ];
  assert.deepEqual(prKeysInWindow(prs, win), ["SRCH-2", "SRCH-7582", "SRCH-7684", "SRCH-7700"]);
  assert.deepEqual(prKeysInWindow(prs, windowFor({ ts: "1", minutes: 1, prev: null })), []);
});

const rows = [
  { key: "SRCH-7680", summary: "Featured media from search results", status: "Merged", tickets: [
    { id: "48249480469", subject: "Unable to add media to a file", owner: "Zyra", closed: false, thread: "1790000000.111111" },
    { id: "4", subject: "Old one", owner: "Kat", closed: true, thread: "1790000000.2" }] },
  { key: "SRCH-7681", summary: "Playlist-completion audio gate", status: "Done", tickets: [{ id: "5", subject: "HELP! Segments | not working", owner: null, closed: false, thread: null }] },
  { key: "SRCH-7700", summary: "", status: "", tickets: [] },
];

test("notice: keys linked to Jira, tickets with owner and thread, closed and threadless marked", () => {
  const s = { ts: "1789122090.99", build: 952, carried: [953], changes: [{ msg: "SRCH-7680 x" }, { msg: "chore: bump" }, { msg: "tidy" }] };
  const n = renderNotice(s, rows);
  assert.match(n, /^🚀 \*Live in production: app.membership.io\* · deploy #952 · Sep 11, 6:21 AM ET · 3 HubSpot tickets/);
  assert.match(n, /_Also ships the changes from failed build #953._/);
  assert.match(n, /• \*<https:\/\/[^|]+\/browse\/SRCH-7680\|SRCH-7680>\* Featured media from search results · Jira: Merged\n/);
  assert.match(n, /↳ <https:\/\/app.hubspot.com\/contacts\/\d+\/record\/0-5\/48249480469\|Unable to add media to a file> · Zyra · <https:\/\/northresults.slack.com\/archives\/[A-Z0-9]+\/p1790000000111111\|ticket thread>/);
  assert.match(n, /Old one> · Kat · closed/);
  assert.match(n, /HELP! Segments \/ not working> · unassigned · no DA thread/);
  assert.match(n, /\|SRCH-7700>\* · no HubSpot tickets or Slack escalations\n/);
  assert.match(n, /_Plus 2 changes with no Jira key._$/);
});

test("ping: mention first so Slack notifies", () => {
  assert.equal(renderPing({ key: "SRCH-7680", summary: "Featured media", build: 952, ts: "1789122090.99", mention: "<@U1>" }),
    "<@U1> ✅ *SRCH-7680* is now live in production (app.membership.io deploy #952, Sep 11, 6:21 AM ET): Featured media. If it fixes this ticket, let the customer know.");
});

function fakeDeps(over = {}) {
  const meta = {}, posts = [], updates = [], cards = [];
  const threads = { 48249480469: "1790000000.111111" };
  return {
    posts, meta, updates, cards,
    deps: {
      store: { get: (kind, id) => threads[id] || null, getMeta: (k) => meta[k], setMeta: (k, v) => { meta[k] = v; } },
      slack: { post: async (m) => { posts.push(m); return { ts: `17900000${posts.length}0.000100` }; }, update: async (m) => { updates.push(m); } },
      postCard: async (id) => { cards.push(id); threads[id] = "1790000099.000001"; return threads[id]; },
      mergedPrs: async () => [{ mergedAt: 7000 * 1000, ref: "SRCH-7582", title: "fix(audience): tags" }],
      jiraIssue: async (k) => ({ summary: `summary ${k}`, status: "Deployed" }),
      tickets: async (k) => (k === "SRCH-7680" ? [{ id: "48249480469", subject: "Unable to add media", ownerId: "9", closed: false }, { id: "77", subject: "closed one", ownerId: "9", closed: true }] : []),
      owner: async () => ({ firstName: "Zyra", email: "Zyra@membership.io" }),
      mapping: { "zyra@membership.io": "U0ZYRA" },
      dryRun: false, log: () => {},
      ...over,
    },
  };
}

test("announce: posts the notice, pings open threaded tickets once, adds PR-only keys", async () => {
  const s = { ts: "10000", build: 959, minutes: 12, carried: [], changes: [{ msg: "SRCH-7680 fix" }], keys: ["SRCH-7680"], prev: { ts: "5000", minutes: 13 } };
  const { posts, meta, deps } = fakeDeps();
  await announce(s, deps);
  assert.equal(posts.length, 2);
  assert.match(posts[0].text, /SRCH-7680.*\n.*Unable to add media.*\n.*closed one.*closed\n.*SRCH-7582/s);
  assert.equal(posts[0].thread_ts, undefined);
  assert.equal(posts[1].thread_ts, "1790000000.111111");
  assert.match(posts[1].text, /^<@U0ZYRA> ✅ \*SRCH-7680\*/);
  assert.equal(meta["deploywatch:pinged:48249480469:SRCH-7680"], "959");
  await announce(s, deps); // a retry never double-posts
  assert.equal(posts.length, 2);
});

test("announce: an open ticket with no DA thread gets its card first, then the ping (deploy #960)", async () => {
  const s = { ts: "10000", build: 960, minutes: 14, carried: [], changes: [{ msg: "SRCH-7675 recovery" }], keys: ["SRCH-7675"], prev: { ts: "5000", minutes: 13 } };
  const { posts, cards, deps } = fakeDeps({
    mergedPrs: async () => [],
    tickets: async () => [{ id: "45670655092", subject: "SRCH-7675 Transcript Issue", ownerId: "1", closed: false }],
    owner: async () => ({ firstName: "Brandon", email: "brandon.b@membership.io" }),
    mapping: { "brandon.b@membership.io": "U07EHN238HZ" },
  });
  await announce(s, deps);
  assert.deepEqual(cards, ["45670655092"]);
  assert.match(posts[0].text, /SRCH-7675 Transcript Issue> · Brandon · <https:\/\/northresults.slack.com\/archives\/[A-Z0-9]+\/p1790000099000001\|ticket thread>/);
  assert.equal(posts[1].thread_ts, "1790000099.000001");
  assert.match(posts[1].text, /^<@U07EHN238HZ> ✅ \*SRCH-7675\*/);
});

test("announce: a notice already posted is edited to link the thread a later run carded", async () => {
  const s = { ts: "10000", build: 960, minutes: 14, carried: [], changes: [{ msg: "SRCH-7675" }], keys: ["SRCH-7675"], prev: { ts: "5000", minutes: 13 } };
  const { posts, updates, meta, deps } = fakeDeps({ mergedPrs: async () => [], tickets: async () => [{ id: "45670655092", subject: "T", ownerId: "1", closed: false }] });
  meta["deploywatch:noticed:960"] = "1790867103.617519";
  await announce(s, deps);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].ts, "1790867103.617519");
  assert.match(updates[0].text, /ticket thread>/);
  assert.equal(posts.length, 1); // only the ping; the notice isn't posted twice
  assert.equal(posts[0].thread_ts, "1790000099.000001");
});

test("announce: a dry run never posts a card", async () => {
  const s = { ts: "10000", build: 960, minutes: 14, carried: [], changes: [{ msg: "SRCH-7675" }], keys: ["SRCH-7675"], prev: { ts: "5000", minutes: 13 } };
  const { posts, cards, deps } = fakeDeps({ dryRun: true, mergedPrs: async () => [], tickets: async () => [{ id: "45670655092", subject: "T", ownerId: "1", closed: false }] });
  const r = await announce(s, deps);
  assert.deepEqual([cards.length, posts.length, r.pings.length], [0, 0, 1]);
});

test("announce: no keys means no post; a failed GitHub check is said out loud", async () => {
  const quiet = fakeDeps({ mergedPrs: async () => [] });
  await announce({ ts: "10000", build: 945, carried: [], changes: [{ msg: "chore" }], keys: [], prev: { ts: "5000", minutes: 13 } }, quiet.deps);
  assert.equal(quiet.posts.length, 0);
  const noGh = fakeDeps({ mergedPrs: async () => null });
  await announce({ ts: "10000", build: 946, carried: [], changes: [{ msg: "SRCH-7680" }], keys: ["SRCH-7680"], prev: { ts: "5000", minutes: 13 } }, noGh.deps);
  assert.match(noGh.posts[0].text, /Couldn't check the PRs merged on GitHub/);
});

test("announce: a key with no HubSpot ticket links its Slack threads, replies in the internal one, tags the rest", async () => {
  const s = { ts: "10000", build: 961, minutes: 14, carried: [], changes: [{ msg: "SRCH-7693 tag browsing" }], keys: ["SRCH-7693"], prev: { ts: "5000", minutes: 13 } };
  const replies = [];
  const threads = [
    { channel: "C069EHJBV8W", channelName: "8-mio-engineer-support", kind: "escalation", rootTs: "1790778848.000100", firstTs: "1790778848.000100", raisedAt: "1790778848.000100", url: "https://northresults.slack.com/archives/C069EHJBV8W/p1790778848000100", raiser: { id: "U07EHN238HZ", name: "Brandon" } },
    { channel: "C0C0G02JUVD", channelName: "mpdm-x", kind: "group", rootTs: "1790700000.000300", firstTs: "1790700000.000300", raisedAt: "1790700000.000300", url: "https://northresults.slack.com/archives/C0C0G02JUVD/p1790700000000300", raiser: { id: "U07AHJU4W7R", name: "Jamal" } },
    { channel: "C0WAYNE", channelName: "8-mio-wayne", kind: "client", rootTs: "1790500000.000100", firstTs: "1790600000.000400", raisedAt: "1790500000.000100", url: "https://northresults.slack.com/archives/C0WAYNE/p1790500000000100", raiser: null },
  ];
  const { posts, meta, deps } = fakeDeps({
    mergedPrs: async () => [], tickets: async () => [],
    slackThreads: async () => threads.map((t) => ({ ...t })),
    canReply: async (t) => t.kind === "escalation",
    replyInThread: async (t, text) => { replies.push({ channel: t.channel, ts: t.rootTs, text }); },
  });
  await announce(s, deps);
  assert.equal(replies.length, 1);
  assert.deepEqual([replies[0].channel, replies[0].ts], ["C069EHJBV8W", "1790778848.000100"]);
  assert.match(replies[0].text, /^<@U07EHN238HZ> ✅ \*SRCH-7693\* is now live in production .*If a client reported this, let them know\.$/);
  const n = posts[0].text;
  assert.match(n, /· 3 Slack threads/);
  assert.match(n, /SRCH-7693>\* summary SRCH-7693 · Jira: Deployed · no HubSpot ticket, raised in Slack\n/);
  assert.match(n, /Slack: <[^|]+\|#8-mio-engineer-support> · raised by Brandon · Sep 30 · replied in thread/);
  assert.match(n, /Slack: <[^|]+\|support group DM> · raised by <@U07AHJU4W7R> · Sep 29\n/);
  assert.match(n, /Slack: <[^|]+\|#8-mio-wayne> · Sep 27 · client's Slack Connect channel/);
  assert.equal(meta["deploywatch:slackpinged:C069EHJBV8W:1790778848.000100:SRCH-7693"], "961");
  await announce(s, deps); // retry: no second reply, no second notice
  assert.equal(replies.length, 1);
  assert.equal(posts.length, 1);
  // The same key shipping again in a later deploy: no second tag for the group-DM raiser.
  await announce({ ...s, build: 963 }, deps);
  assert.equal(posts.length, 2);
  assert.match(posts[1].text, /support group DM> · raised by Jamal · Sep 29/);
  assert.equal(replies.length, 1);
});

test("announce: keys that have HubSpot tickets don't search Slack", async () => {
  let searched = 0;
  const s = { ts: "10000", build: 962, minutes: 14, carried: [], changes: [{ msg: "SRCH-7680" }], keys: ["SRCH-7680"], prev: { ts: "5000", minutes: 13 } };
  const { deps } = fakeDeps({ mergedPrs: async () => [], slackThreads: async () => { searched++; return []; }, canReply: async () => false });
  await announce(s, deps);
  assert.equal(searched, 0);
});

// --- key index (2026-10-16): jira.js answers "is SRCH-X live?" from this, no replay ---
test("recordShipment keeps each key's deploys once, oldest first; shippedLine reads them", () => {
  const { recordShipment, shippedLine } = require("./deployWatch");
  const meta = {};
  const store = { getMeta: (k) => meta[k], setMeta: (k, v) => { meta[k] = v; } };
  recordShipment(store, { build: 962, ts: "1791900000.000100" }, ["SRCH-7674", "SRCH-7680"]);
  recordShipment(store, { build: 960, ts: "1791800000.000100" }, ["SRCH-7680"]);
  recordShipment(store, { build: 962, ts: "1791900000.000100" }, ["SRCH-7680"]); // replayed: no duplicate
  assert.deepEqual(JSON.parse(meta["deploywatch:key:SRCH-7680"]).deploys.map((d) => d.build), [960, 962]);
  assert.match(shippedLine(store, "SRCH-7674"), /^Production deploy \(deploy watch\): LIVE, shipped in #962 on Oct \d+, 2026/);
  assert.match(shippedLine(store, "SRCH-7680"), /#960 on .*, #962 on /);
  meta["deploywatch:indexedSince"] = "1790000000";
  assert.match(shippedLine(store, "SRCH-1"), /not in any app\.membership\.io production deploy since Sep \d+, 2026/);
  assert.match(shippedLine(store, "MIO-12"), /not tracked for MIO \(V3\)/);
  assert.equal(shippedLine(store, "nonsense"), null);
});

test("announce records the deploy's keys (Jenkins + PR-only); a dry-run replay records nothing", async () => {
  const s = { ts: "10000", build: 959, minutes: 12, carried: [], changes: [{ msg: "SRCH-7680 fix" }], keys: ["SRCH-7680"], prev: { ts: "5000", minutes: 13 } };
  const live = fakeDeps();
  await announce(s, live.deps);
  assert.deepEqual(JSON.parse(live.meta["deploywatch:key:SRCH-7680"]).deploys, [{ build: 959, ts: "10000" }]);
  assert.ok(live.meta["deploywatch:key:SRCH-7582"], "the PR-only key is recorded too");
  const dry = fakeDeps({ dryRun: true });
  const log = console.log; console.log = () => {};
  try { await announce(s, dry.deps); } finally { console.log = log; }
  assert.equal(dry.meta["deploywatch:key:SRCH-7680"], undefined);
});
