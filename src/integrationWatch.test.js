const test = require("node:test");
const assert = require("node:assert");
const W = require("./integrationWatch");
const { byKey } = require("./integrations/registry");

const zoom = byKey("zoom");
const DAY = 864e5;
const now = Date.parse("2026-10-05T12:00:00Z");
const at = (daysAgo) => new Date(now - daysAgo * DAY).toISOString();

test("tickets: names the integration AND describes an import or connection problem", () => {
  const t = [
    { subject: "Zoom Video not Connecting", content: "Once again, my Zoom videos are not all being imported to my membership hub.", createdate: at(1) },
    { subject: "Missing Zoom Recordings", content: "One of my Zoom recordings from this week has not imported.", createdate: at(2) },
    { subject: "Re: Your needle felting results are in", content: "Thinking a Substack and a monthly felting circle on Zoom.", createdate: at(1) },
    { subject: "Re: Karleigh posted", content: "I show the Monday Zoom calls in my calendar as 11am Pacific.", createdate: at(3) },
  ];
  assert.deepEqual(W.matchTickets(t, zoom).map((x) => x.subject), ["Zoom Video not Connecting", "Missing Zoom Recordings"]);
});

test("spike: 3+ this week and at least double the prior four weeks", () => {
  const tk = (daysAgo) => ({ createdate: at(daysAgo) });
  const buckets = W.weekBuckets([tk(1), tk(2), tk(3), tk(4), tk(5), tk(9), tk(16), tk(30)], now, 5);
  assert.deepEqual(buckets, [5, 1, 1, 0, 1]);
  assert.deepEqual(W.spike(buckets), { thisWeek: 5, baseline: 0.8, spiking: true });
  assert.equal(W.spike([2, 0, 0, 0, 0]).spiking, false);
  assert.equal(W.spike([6, 4, 3, 5, 4]).spiking, false);
});

test("vendor items: kept when they touch what we use or announce an end", () => {
  const items = [
    { title: "Changelog: Meetings - New response fields in Cloud Recording APIs", summary: "" },
    { title: "Changelog: Cobrowse SDK - Web - 3.8.1", summary: "" },
    { title: "Changelog: Upcoming change - TLS version requirement", summary: "Connections using an older TLS version will be rejected." },
  ];
  assert.deepEqual(W.relevantItems(items, zoom).map((i) => i.title), ["Changelog: Meetings - New response fields in Cloud Recording APIs", "Changelog: Upcoming change - TLS version requirement"]);
});

const base = { name: "Zoom", days: 30, incidents: [], changes: [], pinned: null, commits: [], notes: [], uses: "", statusLine: "All Systems Operational", tickets: null };

test("verdict: an open outage, then a relevant vendor change, then an expired pinned version, else our end", () => {
  assert.equal(W.verdict({ ...base, incidents: [{ name: "Cloud recordings delayed" }] }).side, "vendor");
  assert.match(W.verdict({ ...base, changes: [{ verdict: "action", title: "Recording download needs header auth" }] }).line, /touches what we use: Recording download needs header auth/);
  assert.equal(W.verdict({ ...base, changes: [{ verdict: "watch", title: "x" }] }).side, "ours");
  assert.match(W.verdict({ ...base, name: "Instagram / Facebook", pinned: { pinned: "v18.0", expired: true, availableUntil: "January 26, 2026", runsAs: "v21.0" } }).line, /pinned to v18\.0, which expired January 26, 2026; .* runs our calls as v21\.0/);
  assert.deepEqual(W.verdict(base), { side: "ours", line: "No Zoom outage or relevant API change in the last 30 days. Look at our end first." });
});

test("check report: verdict first, then status, changes, our commits, tickets and notes", () => {
  const out = W.renderCheck({ ...base, commits: [{ date: "2026-09-15T17:04:12Z", message: "SRCH-7692: log when auto-process skips", path: "app/Listeners/File/FileCreatedAutoProcess.php" }],
    tickets: { buckets: [1, 5, 6, 8, 2, 3], spiking: false }, notes: ["Since Sep 4, 2026 (SRCH-7660), folders with auto-import off get no scheduled fetch."] });
  const lines = out.split("\n");
  assert.equal(lines[1], "→ No Zoom outage or relevant API change in the last 30 days. Look at our end first.");
  assert.match(out, /2026-09-15 SRCH-7692: log when auto-process skips \(FileCreatedAutoProcess\.php\)/);
  assert.match(out, /\*Tickets naming Zoom:\* 1, 5, 6, 8, 2, 3 per week, newest first/);
  assert.match(out, /\*Known on our side:\*\n  • Since Sep 4, 2026 \(SRCH-7660\)/);
});

test("digest: only the sections that have news", () => {
  const d = W.renderDigest({ date: "Mon, Oct 5", incidents: [], pinned: [{ integration: "Instagram / Facebook", pinned: "v18.0", availableUntil: "January 26, 2026", runsAs: "v21.0", runsAsUntil: "January 21, 2027" }],
    changes: [{ integration: "Zoom", verdict: "action", title: "Recording download needs header auth", url: "https://devforum.zoom.us/t/x/1", date: "2026-10-01T15:00:00Z", why: "Our download sends the token in the URL.", check: "ZoomRemoteSource::fetchFile" }],
    spikes: [{ integration: "Zoom", thisWeek: 6, baseline: 1.5, verdict: "No Zoom outage or relevant API change in the last 30 days. Look at our end first." }] });
  assert.match(d, /^☀️ \*Support digest\* · Mon, Oct 5\n\n🔌 \*Integrations\*\n/);
  assert.ok(!/Outages affecting/.test(d));
  assert.match(d, /our code is pinned to v18\.0, which expired January 26, 2026\. Calls now run as v21\.0 \(until January 21, 2027\)/);
  assert.match(d, /🟠 \*Zoom\*: <https:\/\/devforum\.zoom\.us\/t\/x\/1\|Recording download needs header auth> \(Oct 1\)\n {6}Our download sends the token in the URL\. Check: ZoomRemoteSource::fetchFile/);
  assert.match(d, /\*Zoom\*: 6 tickets in the last 7 days \(4-week average 1\.5\)\. No Zoom outage/);
});

test("digest: ticket topics lead, and a quiet day for integrations says so in one line", () => {
  const d = W.renderDigest({ date: "Tue, Oct 6", topics: "*Tickets, last 7 days:* 6 support requests (Mio 6).", incidents: [], pinned: [], changes: [], spikes: [] });
  assert.match(d, /^☀️ \*Support digest\* · Tue, Oct 6\n\n\*Tickets, last 7 days:\* 6 support requests \(Mio 6\)\.\n\n🔌 \*Integrations:\* no vendor outages or relevant changes\./);
});
