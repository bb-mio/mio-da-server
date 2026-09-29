const test = require("node:test");
const assert = require("node:assert");
const { urgencyFor, srchKeys, collectDevTickets, formatReport } = require("./bugReport");

const NOW = new Date("2026-09-28T13:20:00Z"); // Mon 09:20 EDT
const DAY = 864e5;

test("urgency is by how often the customer wrote in the last 14 days", () => {
  assert.equal(urgencyFor({ inbound14: 2, priority: null }), "high");
  assert.equal(urgencyFor({ inbound14: 1, priority: "HIGH" }), "high");
  assert.equal(urgencyFor({ inbound14: 1, priority: "MEDIUM" }), "medium");
  assert.equal(urgencyFor({ inbound14: 0, priority: "HIGH" }), "low");
});

test("SRCH keys from subject and thread, placeholder SRCH-1234 ignored", () => {
  assert.deepEqual(srchKeys("[SRCH-6635] SRCH-6635 | Transcript", "see SRCH-1234 and SRCH-7690"), ["SRCH-6635", "SRCH-7690"]);
});

test("collect: dev-stage tickets only, days in stage, 14-day customer messages, sorted by urgency", async () => {
  const tickets = [
    { id: "1", stageName: "Waiting on Development Team Action", subject: "[SRCH-7665] My List broken", ownerEmail: "remshar@searchie.io", priority: null, url: "u1" },
    { id: "2", stageName: "Waiting on Development Team Action", subject: "Old bug", ownerEmail: "zyra@membership.io", priority: "HIGH", url: "u2" },
    { id: "3", stageName: "Waiting on us", subject: "not dev", url: "u3" },
  ];
  const emails = {
    1: [{ inbound: true, ts: NOW - 1 * DAY }, { inbound: true, ts: NOW - 3 * DAY }, { inbound: false, ts: NOW - 2 * DAY }],
    2: [{ inbound: true, ts: NOW - 130 * DAY }],
  };
  const rows = await collectDevTickets({
    hubspot: { fetchOpenTickets: async () => tickets },
    hsTickets: { stageEnteredAt: async (id) => (id === "1" ? NOW - 0.5 * DAY : NOW - 126 * DAY), emails: async (id) => emails[id] || [] },
    now: NOW,
  });
  assert.deepEqual(rows.map((r) => [r.id, r.urgency, r.daysInStage, r.inbound14]), [["1", "high", 0, 2], ["2", "low", 126, 0]]);
  assert.deepEqual(rows[0].srch, ["SRCH-7665"]);
  assert.equal(rows[1].daysSinceCustomer, 130);
});

test("format: grouped, linked, owner names without pings", () => {
  const text = formatReport([
    { id: "1", url: "u1", subject: "[SRCH-7665] My List broken", owner: "remshar@searchie.io", urgency: "high", daysInStage: 0, inbound14: 2, daysSinceCustomer: 1, srch: ["SRCH-7665"] },
    { id: "2", url: "u2", subject: "Old bug", owner: "zyra@membership.io", urgency: "low", daysInStage: 126, inbound14: 0, daysSinceCustomer: 130, srch: [] },
  ], NOW);
  assert.match(text, /Bug tickets waiting on the dev team: 2/);
  assert.match(text, /🔴 \*High \(1\)\*\n• <u1\|My List broken> · SRCH-7665 · 0d in dev · 2 customer messages in 14d, last 1d ago · Remshar/);
  assert.match(text, /⚪ \*Low \(1\)\*/);
  assert.doesNotMatch(text, /<@/);
});

test("format: a subject with <, > or & can't break the Slack link", () => {
  const text = formatReport([{ id: "1", url: "u1", subject: "Video <iframe> & embed > broken", owner: null, urgency: "low", daysInStage: 3, inbound14: 0, srch: [] }], NOW);
  assert.match(text, /• <u1\|Video &lt;iframe&gt; &amp; embed &gt; broken> · 3d in dev · Unassigned/);
});

const { pollBugReportOnce } = require("./bugReport");

test("replies once, in the thread, only to the Bug Report Request bot's message", async () => {
  const meta = new Map(), posted = [];
  const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v) };
  const history = [
    { ts: "1790601303.005709", bot_id: "B076J3B6W1L", text: "<!subteam^S07F3LY1659>\n\nPlease provide your weekly Bug Report.\n\nList all high priority JIRA TICKET IDs you have related Hubspot tickets." },
    { ts: "1790601400.000001", user: "U9", text: "weekly Bug Report is mine" },
  ];
  const web = { conversations: { history: async () => ({ messages: history }) }, chat: { postMessage: async (m) => { posted.push(m); return { ok: true }; } } };
  const deps = { web, channel: "C069EHJBV8W", botId: "B076J3B6W1L", store, collect: async () => [], now: NOW, log: () => {} };
  assert.equal(await pollBugReportOnce(deps), 1);
  assert.equal(posted[0].thread_ts, "1790601303.005709");
  assert.match(posted[0].text, /Bug tickets waiting on the dev team: 0/);
  assert.equal(posted[0].unfurl_links, false); // 20+ links must not render as "can't be shown here"
  assert.equal(await pollBugReportOnce(deps), 0); // dedup
});

test("a collect failure posts nothing and retries next poll", async () => {
  const meta = new Map();
  const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v) };
  const web = { conversations: { history: async () => ({ messages: [{ ts: "5.1", bot_id: "B076J3B6W1L", text: "weekly Bug Report" }] }) }, chat: { postMessage: async () => assert.fail("no post") } };
  await assert.rejects(pollBugReportOnce({ web, channel: "C", botId: "B076J3B6W1L", store, collect: async () => { throw new Error("hubspot down"); }, now: NOW }));
  assert.equal(meta.get("bugreport:5.1"), undefined);
});
