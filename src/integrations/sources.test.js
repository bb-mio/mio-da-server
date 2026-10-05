const test = require("node:test");
const assert = require("node:assert");
const S = require("./sources");

test("statuspage: only incidents and degraded components that touch what we use", () => {
  const zoom = { page: { url: "https://status.zoom.us" }, status: { indicator: "minor", description: "Partially Degraded Service" },
    components: [{ name: "Zoom Meetings", status: "operational" }, { name: "Cloud Recording", status: "degraded_performance" }, { name: "Zoom Phone", status: "partial_outage" }],
    incidents: [
      { id: "pxxs3nsvn2rx", name: "Service Degradation Affecting Customer Using Polycom Devices", status: "identified", impact: "minor", shortlink: "https://stspg.io/x", started_at: "2026-09-25T10:45:29-07:00", updated_at: "2026-10-04T18:32:52-07:00", components: [{ name: "Zoom Rooms" }] },
      { id: "rec1", name: "Cloud recordings delayed", status: "investigating", impact: "major", shortlink: "https://stspg.io/y", started_at: "2026-10-05T09:00:00-07:00", updated_at: "2026-10-05T09:30:00-07:00", components: [{ name: "Cloud Recording" }] },
    ] };
  const s = S.parseStatuspage(zoom, /^(REST API|Cloud Recording)$/i);
  assert.deepEqual(s.incidents.map((i) => i.id), ["rec1"]);
  // OpenAI tags ChatGPT incidents with no components: only a title naming what we use counts.
  const oa = { status: { indicator: "minor" }, components: [], incidents: [
    { id: "c1", name: "Elevated errors in ChatGPT conversations", status: "investigating", components: [] },
    { id: "c2", name: "Elevated API error rates for Responses", status: "investigating", components: [] } ] };
  assert.deepEqual(S.parseStatuspage(oa, /^(Chat Completions|Responses)$/i, /\bapi\b|completions|responses/i).incidents.map((i) => i.id), ["c2"]);
  assert.deepEqual(s.degraded, [{ name: "Cloud Recording", status: "degraded_performance" }]);
  assert.equal(s.indicator, "minor");
});

test("simple status shapes: Wistia and Stripe", () => {
  assert.equal(S.parseSimpleStatus({ page: { name: "Wistia", status: "UP" } }).indicator, "none");
  assert.equal(S.parseSimpleStatus({ page: { status: "DOWN" } }).indicator, "major");
  assert.deepEqual(S.parseStripeStatus({ statuses: { api: "up", webhooks: "degraded" }, message: "x" }).degraded, [{ name: "webhooks", status: "degraded" }]);
});

test("google workspace: Drive incidents in the window only", () => {
  const now = Date.parse("2026-10-05T12:00:00Z");
  const inc = [
    { id: "a", begin: "2026-10-04T10:00:00+00:00", end: "2026-10-04T11:00:00+00:00", external_desc: "**Summary:** Drive uploads failing", affected_products: [{ title: "Google Drive" }] },
    { id: "b", begin: "2026-10-04T10:00:00+00:00", end: null, external_desc: "Studio errors", affected_products: [{ title: "Google Workspace Studio" }] },
    { id: "c", begin: "2026-08-01T10:00:00+00:00", end: "2026-08-01T11:00:00+00:00", external_desc: "old", affected_products: [{ title: "Google Drive" }] },
  ];
  const g = S.parseGoogleStatus(inc, /google drive/i, { now, days: 7 });
  assert.deepEqual(g.incidents.map((i) => [i.id, i.status]), [["a", "resolved"]]);
  assert.match(g.incidents[0].name, /Drive uploads failing/);
});

test("zoom changelog (discourse): topics, without the category's About post", () => {
  const j = { topic_list: { topics: [
    { id: 138571, title: "About the Changelog category", slug: "about-the-changelog-category", created_at: "2025-11-06T19:44:39Z" },
    { id: 146309, title: "Changelog: Upcoming change - TLS version requirement", slug: "changelog-upcoming-change-tls-version-requirement", created_at: "2026-09-08T18:59:09Z" },
  ] } };
  assert.deepEqual(S.parseDiscourse(j, "https://devforum.zoom.us/t/"), [{ id: "d146309", title: "Changelog: Upcoming change - TLS version requirement", url: "https://devforum.zoom.us/t/changelog-upcoming-change-tls-version-requirement/146309", json: "https://devforum.zoom.us/t/146309.json", date: "2026-09-08T18:59:09Z", summary: "" }]);
});

test("feeds: RSS items (MS Graph, Apple) and Atom entries (Meta)", () => {
  const rss = `<rss><channel><item><guid isPermaLink="false">cd25-beta</guid><category>beta</category><title>Tasks and plans</title><description>&lt;div&gt;Added the &lt;b&gt;plannerGoalStatus&lt;/b&gt; enumeration type.&lt;/div&gt;</description><pubDate>Mon, 05 Oct 2026 10:00:00 GMT</pubDate></item></channel></rss>`;
  assert.deepEqual(S.parseFeed(rss), [{ id: "cd25-beta", title: "Tasks and plans", url: "", date: "Mon, 05 Oct 2026 10:00:00 GMT", summary: "Added the plannerGoalStatus enumeration type." }]);
  const atom = `<feed><entry><id>tag:developers.facebook.com,2026-09-15:blog:p1797</id><title>Announcing Meta Business Messaging MCP</title><updated>2026-09-14T23:27:19+00:00</updated><published>2026-09-15T14:00:49+00:00</published><link rel="alternate" type="text/html" href="https://developers.facebook.com/blog/post/2026/09/15/x/"/><summary>Set up WhatsApp &amp;amp; more</summary></entry></feed>`;
  const a = S.parseFeed(atom)[0];
  assert.deepEqual([a.id, a.url, a.date, a.summary], ["tag:developers.facebook.com,2026-09-15:blog:p1797", "https://developers.facebook.com/blog/post/2026/09/15/x/", "2026-09-15T14:00:49+00:00", "Set up WhatsApp & more"]);
});

test("pages: block lines, and only what's new since the last look", () => {
  const html = "<html><script>var x=1</script><nav>Home Docs Pricing and other menu links here</nav><h2>October 1, 2026</h2><p>The videos.list endpoint no longer returns the <code>player</code> embedHtml for private videos.</p><p>short</p></html>";
  const lines = S.pageLines(html);
  assert.deepEqual(lines, ["The videos.list endpoint no longer returns the player embedHtml for private videos."]);
  assert.deepEqual(S.newLines(["a line that was already there", "x"], ["a line that was already there", "brand new line"]), ["brand new line"]);
});

test("meta versions: table parsed, and a pinned version past its date runs as the oldest live one", () => {
  const html = "<table><tr><td>v22.0</td><td>January 21, 2025</td><td>May 20, 2027</td></tr><tr><td>v21.0</td><td>October 2, 2024</td><td>January 21, 2027</td></tr><tr><td>v20.0</td><td>May 21, 2024</td><td>September 24, 2026</td></tr><tr><td>v18.0</td><td>September 12, 2023</td><td>January 26, 2026</td></tr></table>";
  const v = S.parseMetaVersions(html);
  assert.deepEqual(v.map((x) => x.version), ["v22.0", "v21.0", "v20.0", "v18.0"]);
  assert.deepEqual(S.pinnedVersionStatus(v, "v18.0", Date.parse("2026-10-05")), { pinned: "v18.0", availableUntil: "January 26, 2026", expired: true, runsAs: "v21.0", runsAsUntil: "January 21, 2027" });
  assert.equal(S.pinnedVersionStatus(v, "v22.0", Date.parse("2026-10-05")).expired, false);
});
