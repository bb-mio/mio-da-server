const test = require("node:test");
const assert = require("node:assert");
const { bump, isImportant, selectRows, collectReport, formatReport, reportBlocks, pollBugReportOnce } = require("./bugReport");

const NOW = new Date("2026-09-28T13:20:00Z"); // Mon 09:20 EDT
const YEAR = 365.25 * 864e5;
const T = (id, ownerId, keys, statuses, priorities) => ({ id, ownerId, keys: keys.split(","), statuses: statuses.split(","), priorities: priorities.split(",") });

test("priority goes up one level, capped at Highest; unknown stays", () => {
  assert.equal(bump("Medium"), "High");
  assert.equal(bump("High"), "Highest");
  assert.equal(bump("Highest"), "Highest");
  assert.equal(bump("Low"), "Medium");
  assert.equal(bump("None"), "None");
});

test("important customer = $5k+ lifetime AND 2+ years with us (both needed)", () => {
  const since = (y) => NOW.getTime() - y * YEAR;
  assert.equal(isImportant({ spend: 7128, since: since(6.8) }, NOW), true);
  assert.equal(isImportant({ spend: 5000, since: since(2) }, NOW), true);
  assert.equal(isImportant({ spend: 8666, since: since(1.9) }, NOW), false);
  assert.equal(isImportant({ spend: 4999, since: since(7) }, NOW), false);
  assert.equal(isImportant({ spend: 6008, since: null }, NOW), false); // no Chargebee record: tenure unknown
  assert.equal(isImportant(null, NOW), false);
});

test("rows: weekly statuses only, one row per Jira key (most recently modified ticket wins), live Jira over HubSpot's copy", () => {
  const tickets = [
    T("48466940453", "312165263", "SRCH-7686", "To Do", "Medium"), // newest first
    T("48362363995", "320982913", "SRCH-7686", "To Do", "Medium"), // same key on an older ticket: dropped
    T("48399893883", "320982913", "SRCH-7690", "Deployed", "Medium"),
    T("45746187154", "320982912", "SRCH-7595", "Merged", "High"),
    T("1", "o", "SRCH-1,SRCH-2", "To Do,Blocked", "Medium,High"), // several keys: index-aligned
    T("2", "o", "SRCH-3", "To Do", "Medium"), // HubSpot's copy says To Do, Jira says Closed
    T("3", "o", "SRCH-4", "Unit Testing", "High"), // any other status stays (KibanaToolUI files it under To Do)
  ];
  const live = { "SRCH-3": { status: "Closed", priority: "Medium" }, "SRCH-4": { status: "Unit Testing", priority: "Highest" } };
  assert.deepEqual(selectRows(tickets, live).map((r) => [r.key, r.ticketId, r.status, r.jiraPriority]), [
    ["SRCH-7686", "48466940453", "To Do", "Medium"], ["SRCH-1", "1", "To Do", "Medium"], ["SRCH-4", "3", "Unit Testing", "Highest"]]);
  assert.deepEqual(selectRows(tickets, null).map((r) => r.key), ["SRCH-7686", "SRCH-1", "SRCH-3", "SRCH-4"]); // Jira down: HubSpot's copy
});

test("collect: bumps important customers only, names owners, notes when Jira was down", async () => {
  const tickets = [T("45670655092", "1958763385", "SRCH-7675", "Unit Testing", "High"), T("48223198269", "320982912", "SRCH-7681", "Done", "Medium"),
    T("9", "999", "SRCH-9", "To Do", "Medium"), T("8", null, "SRCH-8", "To Do", "Low")];
  const customers = { 45670655092: { spend: 7128, since: NOW - 6.8 * YEAR }, 48223198269: { spend: 1610, since: NOW - 0.6 * YEAR } };
  const r = await collectReport({
    hsTickets: { openJiraTickets: async () => tickets },
    jiraLive: async () => { throw new Error("401"); },
    customerOf: async (id) => customers[id] || null,
    ownerName: async (id) => ({ 999: "Kat" })[id] || null,
    now: NOW,
  });
  assert.equal(r.jiraLive, false);
  assert.deepEqual(r.rows.map((x) => [x.key, x.owner, x.priority]), [["SRCH-7675", "Brandon", "Highest"], ["SRCH-7681", "Remshar", "Medium"], ["SRCH-9", "Kat", "Medium"], ["SRCH-8", "Unassigned", "Low"]]);
});

test("format: Brandon's weekly layout (owners A-Z, Unassigned last; priority then key; padded columns; linked key + Ticket Link)", () => {
  const rows = [
    { key: "SRCH-7699", ticketId: "48716407926", owner: "Brandon", priority: "Medium", status: "To Do" },
    { key: "SRCH-7675", ticketId: "45670655092", owner: "Brandon", priority: "High", status: "Unit Testing" },
    { key: "SRCH-7637", ticketId: "45451108168", owner: "Brandon", priority: "Highest", status: "To Do" },
    { key: "SRCH-1", ticketId: "1", owner: "Unassigned", priority: "Low", status: "In QA" },
    { key: "SRCH-7686", ticketId: "48466940453", owner: "Rashid", priority: "Medium", status: "To Do" },
    { key: "SRCH-5119", ticketId: "47461239940", owner: "Jamal N", priority: "Medium", status: "To Do" },
  ];
  const J = (k) => `<https://northresults.atlassian.net/browse/${k}|${k}>`;
  const H = (id) => `<https://app.hubspot.com/contacts/23365482/record/0-5/${id}|Ticket Link>`;
  assert.equal(formatReport({ rows, jiraLive: true }), [
    "Brandon - 3 tickets",
    `🔴 Highest\t\t${J("SRCH-7637")}\t\tTo Do       \t\t${H("45451108168")}`,
    `🔺 High   \t\t${J("SRCH-7675")}\t\tUnit Testing\t\t${H("45670655092")}`,
    `🔶 Medium \t\t${J("SRCH-7699")}\t\tTo Do       \t\t${H("48716407926")}`,
    "",
    "Jamal N - 1 ticket",
    `🔶 Medium \t\t${J("SRCH-5119")}\t\tTo Do       \t\t${H("47461239940")}`,
    "",
    "Rashid - 1 ticket",
    `🔶 Medium \t\t${J("SRCH-7686")}\t\tTo Do       \t\t${H("48466940453")}`,
    "",
    "Unassigned - 1 ticket",
    `🔹 Low    \t\t${J("SRCH-1")}\t\tIn QA       \t\t${H("1")}`,
  ].join("\n"));
});

test("format: says so when Jira was unreachable; empty list", () => {
  const one = [{ key: "SRCH-1", ticketId: "1", owner: "Zyra", priority: "Medium", status: "To Do" }];
  assert.match(formatReport({ rows: one, jiraLive: false }), /\n\n_Jira was unreachable, so statuses and priorities are HubSpot's synced copy\._$/);
  assert.equal(formatReport({ rows: [], jiraLive: true }), "No open tickets are linked to Jira right now.");
});

test("blocks: owner headers as text, rows in a monospace block (columns line up), links clickable", () => {
  const rows = [
    { key: "SRCH-7699", ticketId: "48716407926", owner: "Brandon", priority: "Medium", status: "To Do" },
    { key: "SRCH-7675", ticketId: "45670655092", owner: "Brandon", priority: "Highest", status: "Unit Testing" },
    { key: "SRCH-7686", ticketId: "48466940453", owner: "Rashid", priority: "Medium", status: "To Do" },
  ];
  const J = (k) => ({ type: "link", url: `https://northresults.atlassian.net/browse/${k}`, text: k });
  const H = (id) => ({ type: "link", url: `https://app.hubspot.com/contacts/23365482/record/0-5/${id}`, text: "Ticket Link" });
  const t = (text) => ({ type: "text", text });
  assert.deepEqual(reportBlocks({ rows, jiraLive: true }), [{ type: "rich_text", elements: [
    { type: "rich_text_section", elements: [t("Brandon - 2 tickets")] },
    { type: "rich_text_preformatted", border: 0, elements: [
      t("🔴 Highest   "), J("SRCH-7675"), t("   Unit Testing   "), H("45670655092"), t("\n"),
      t("🔶 Medium    "), J("SRCH-7699"), t("   To Do          "), H("48716407926")] },
    { type: "rich_text_section", elements: [t("\nRashid - 1 ticket")] },
    { type: "rich_text_preformatted", border: 0, elements: [t("🔶 Medium    "), J("SRCH-7686"), t("   To Do          "), H("48466940453")] },
  ] }]);
});

test("blocks: Jira-unreachable note at the end; nothing to list → no blocks", () => {
  const els = reportBlocks({ rows: [{ key: "SRCH-1", ticketId: "1", owner: "Zyra", priority: "Medium", status: "To Do" }], jiraLive: false })[0].elements;
  assert.deepEqual(els.at(-1), { type: "rich_text_section", elements: [{ type: "text", text: "\nJira was unreachable, so statuses and priorities are HubSpot's synced copy.", style: { italic: true } }] });
  assert.equal(reportBlocks({ rows: [], jiraLive: true }), null);
});

test("the reply carries the monospace blocks, with the tabbed text as the notification fallback", async () => {
  const meta = new Map(), posted = [];
  const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v) };
  const web = { conversations: { history: async () => ({ messages: [{ ts: "7.1", bot_id: "B076J3B6W1L", text: "weekly Bug Report" }] }) }, chat: { postMessage: async (m) => { posted.push(m); return { ok: true }; } } };
  const report = { rows: [{ key: "SRCH-1", ticketId: "1", owner: "Zyra", priority: "Medium", status: "To Do" }], jiraLive: true };
  await pollBugReportOnce({ web, channel: "C", botId: "B076J3B6W1L", store, collect: async () => report, now: NOW });
  assert.equal(posted[0].text, formatReport(report));
  assert.deepEqual(posted[0].blocks, reportBlocks(report));
});

test("replies once, in the thread, only to the Bug Report Request bot's message", async () => {
  const meta = new Map(), posted = [];
  const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v) };
  const history = [
    { ts: "1790601303.005709", bot_id: "B076J3B6W1L", text: "<!subteam^S07F3LY1659>\n\nPlease provide your weekly Bug Report.\n\nList all high priority JIRA TICKET IDs you have related Hubspot tickets." },
    { ts: "1790601400.000001", user: "U9", text: "weekly Bug Report is mine" },
  ];
  const web = { conversations: { history: async () => ({ messages: history }) }, chat: { postMessage: async (m) => { posted.push(m); return { ok: true }; } } };
  const deps = { web, channel: "C069EHJBV8W", botId: "B076J3B6W1L", store, collect: async () => ({ rows: [], jiraLive: true }), now: NOW, log: () => {} };
  assert.equal(await pollBugReportOnce(deps), 1);
  assert.equal(posted[0].thread_ts, "1790601303.005709");
  assert.equal(posted[0].text, "No open tickets are linked to Jira right now.");
  assert.equal(posted[0].unfurl_links, false); // 36 links must not render as "can't be shown here"
  assert.equal(posted[0].blocks, undefined); // nothing to list: plain text only
  assert.equal(await pollBugReportOnce(deps), 0); // dedup
});

test("a collect failure posts nothing and retries next poll", async () => {
  const meta = new Map();
  const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v) };
  const web = { conversations: { history: async () => ({ messages: [{ ts: "5.1", bot_id: "B076J3B6W1L", text: "weekly Bug Report" }] }) }, chat: { postMessage: async () => assert.fail("no post") } };
  await assert.rejects(pollBugReportOnce({ web, channel: "C", botId: "B076J3B6W1L", store, collect: async () => { throw new Error("hubspot down"); }, now: NOW }));
  assert.equal(meta.get("bugreport:5.1"), undefined);
});
