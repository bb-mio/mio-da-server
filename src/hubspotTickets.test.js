const test = require("node:test");
const assert = require("node:assert");
const { createHubspotTickets } = require("./hubspotTickets");

function fakeHttp(routes) {
  const calls = [];
  const h = (method) => async (url, a) => {
    calls.push({ method, url, body: method === "get" ? undefined : a });
    for (const [re, fn] of routes) if (re.test(`${method.toUpperCase()} ${url}`)) return { data: fn(url, a) };
    throw new Error(`no route ${method} ${url}`);
  };
  return { calls, get: h("get"), post: h("post"), patch: h("patch") };
}

test("emails: ISO timestamps parsed, sorted oldest-first, inbound flagged, last N ids", async () => {
  const http = fakeHttp([
    [/GET .*tickets\/77\/associations\/emails/, () => ({ results: [{ toObjectId: 1 }, { toObjectId: 2 }, { toObjectId: 3 }] })],
    [/POST .*emails\/batch\/read/, (u, body) => ({ results: body.inputs.map(({ id }) => ({ id, properties: {
      hs_email_direction: id === "3" ? "INCOMING_EMAIL" : "EMAIL", hs_email_text: `t${id}`, hs_email_from_email: "x@y.co",
      hs_timestamp: { 2: "2026-09-27T10:00:00Z", 3: "2026-09-28T10:00:00Z" }[id] } })) })],
  ]);
  const hs = createHubspotTickets({ token: "t", http });
  const e = await hs.emails("77", 2);
  assert.deepEqual(e.map((x) => x.id), ["2", "3"]);
  assert.equal(e[1].inbound, true);
  assert.equal(e[1].ts, Date.parse("2026-09-28T10:00:00Z"));
  assert.equal(http.calls[1].body.inputs.length, 2);
});

test("stageEnteredAt, closedStageFor, setStage", async () => {
  const http = fakeHttp([
    [/GET .*tickets\/77\?properties=hs_v2_date_entered_current_stage/, () => ({ properties: { hs_v2_date_entered_current_stage: "2026-09-15T12:00:00Z" } })],
    [/GET .*pipelines\/tickets/, () => ({ results: [{ id: "p1", stages: [{ id: "s1", metadata: { ticketState: "OPEN" } }, { id: "s9", metadata: { ticketState: "CLOSED" } }] }] })],
    [/PATCH .*tickets\/77$/, () => ({})],
  ]);
  const hs = createHubspotTickets({ token: "t", http });
  assert.equal(await hs.stageEnteredAt("77"), Date.parse("2026-09-15T12:00:00Z"));
  assert.equal(await hs.closedStageFor("p1"), "s9");
  assert.equal(await hs.closedStageFor("nope"), null);
  await hs.setStage("77", "s9");
  assert.deepEqual(http.calls.at(-1).body, { properties: { hs_pipeline_stage: "s9" } });
});

test("a ticket with no emails returns []", async () => {
  const http = fakeHttp([[/GET .*associations\/emails/, () => ({ results: [] })]]);
  assert.deepEqual(await createHubspotTickets({ token: "t", http }).emails("1"), []);
});

test("openJiraTickets: open stages only, Jira-linked, newest first, paged, comma lists split", async () => {
  const http = fakeHttp([
    [/GET .*pipelines\/tickets/, () => ({ results: [{ id: "p1", stages: [{ id: "s1", metadata: { ticketState: "OPEN" } }, { id: "s9", metadata: { ticketState: "CLOSED" } }] }] })],
    [/POST .*tickets\/search/, (u, body) => (body.after
      ? { results: [{ id: "2", properties: { hubspot_owner_id: "o2", si_jira_issue_key: "SRCH-2", si_jira_issue_status: "Done", si_jira_issue_priority: "High" } }] }
      : { results: [{ id: "1", properties: { hubspot_owner_id: "o1", si_jira_issue_key: "SRCH-1, SRCH-3", si_jira_issue_status: "To Do, Merged", si_jira_issue_priority: "Medium" } }], paging: { next: { after: "100" } } })],
  ]);
  const hs = createHubspotTickets({ token: "t", http });
  assert.deepEqual(await hs.openJiraTickets(), [
    { id: "1", ownerId: "o1", keys: ["SRCH-1", "SRCH-3"], statuses: ["To Do", "Merged"], priorities: ["Medium"] },
    { id: "2", ownerId: "o2", keys: ["SRCH-2"], statuses: ["Done"], priorities: ["High"] },
  ]);
  const q = http.calls.find((c) => /search/.test(c.url)).body;
  assert.deepEqual(q.filterGroups[0].filters, [{ propertyName: "si_jira_issue_key", operator: "HAS_PROPERTY" }, { propertyName: "hs_pipeline_stage", operator: "NOT_IN", values: ["s9"] }]);
  assert.deepEqual(q.sorts, [{ propertyName: "hs_lastmodifieddate", direction: "DESCENDING" }]);
});

test("customerEmail: first external contact, else the first external address on the ticket's emails", async () => {
  const http = fakeHttp([
    [/GET .*tickets\/1\/associations\/contacts/, () => ({ results: [{ toObjectId: "c1" }, { toObjectId: "c2" }] })],
    [/GET .*tickets\/2\/associations\/contacts/, () => ({ results: [{ toObjectId: "c1" }] })],
    [/POST .*contacts\/batch\/read/, (u, b) => ({ results: b.inputs.map(({ id }) => ({ id, properties: { email: id === "c1" ? "zyra@membership.io" : "Pat@Client.com" } })) })],
    [/GET .*tickets\/2\/associations\/emails/, () => ({ results: [{ toObjectId: 5 }, { toObjectId: 6 }] })],
    [/POST .*emails\/batch\/read/, () => ({ results: [
      { id: "6", properties: { hs_email_direction: "EMAIL", hs_email_to_email: "sam@shop.co", hs_email_from_email: "zyra@membership.io", hs_timestamp: "2026-09-02T00:00:00Z" } },
      { id: "5", properties: { hs_email_direction: "INCOMING_EMAIL", hs_email_from_email: "First@Shop.co", hs_timestamp: "2026-09-01T00:00:00Z" } },
    ] })],
  ]);
  const hs = createHubspotTickets({ token: "t", http });
  assert.equal(await hs.customerEmail("1"), "pat@client.com");
  assert.equal(await hs.customerEmail("2"), "first@shop.co"); // oldest email first
});

test("contactSpend: the larger of Mio customer value and total revenue; null with no contact", async () => {
  const http = fakeHttp([[/POST .*contacts\/search/, (u, b) => ({ results: b.filterGroups[0].filters[0].value === "a@b.co" ? [{ properties: { mio_customer_value: "7128.5", total_revenue: "300" } }] : [] })]]);
  const hs = createHubspotTickets({ token: "t", http });
  assert.equal(await hs.contactSpend("a@b.co"), 7128.5);
  assert.equal(await hs.contactSpend("x@y.co"), null);
});

test("ownerFirstName: from the owners list, fetched once", async () => {
  const http = fakeHttp([[/GET .*\/owners/, () => ({ results: [{ id: "42", firstName: "Kat", lastName: "R" }] })]]);
  const hs = createHubspotTickets({ token: "t", http });
  assert.equal(await hs.ownerFirstName("42"), "Kat");
  assert.equal(await hs.ownerFirstName("7"), null);
  assert.equal(http.calls.length, 1);
});

test("emails carry the subject (auto-reply detection)", async () => {
  const http = fakeHttp([
    [/GET .*tickets\/77\/associations\/emails/, () => ({ results: [{ toObjectId: 1 }] })],
    [/POST .*emails\/batch\/read/, (u, body) => {
      assert.ok(body.properties.includes("hs_email_subject"));
      return { results: [{ id: "1", properties: { hs_email_direction: "INCOMING_EMAIL", hs_email_subject: "Automatic reply: hi", hs_timestamp: "2026-10-01T00:00:00Z" } }] };
    }],
  ]);
  assert.equal((await createHubspotTickets({ token: "t", http }).emails("77"))[0].subject, "Automatic reply: hi");
});

test("closeTimes: every entry into a closed stage, from the stage history, oldest first", async () => {
  const http = fakeHttp([
    [/GET .*\/crm\/v3\/pipelines\/tickets$/, () => ({ results: [{ id: "26983269", stages: [{ id: "61795077", metadata: { ticketState: "OPEN" } }, { id: "61795078", metadata: { ticketState: "CLOSED" } }] }] })],
    [/GET .*tickets\/9\?propertiesWithHistory=hs_pipeline_stage$/, () => ({ propertiesWithHistory: { hs_pipeline_stage: [
      { value: "61795077", timestamp: "2026-10-05T10:00:00Z" }, { value: "61795078", timestamp: "2026-10-04T10:00:00Z" },
      { value: "61795077", timestamp: "2026-10-03T10:00:00Z" }, { value: "61795078", timestamp: "2026-10-02T10:00:00Z" },
      { value: "61795077", timestamp: "2026-10-01T10:00:00Z" } ] } })],
  ]);
  const hs = createHubspotTickets({ token: "t", http });
  assert.deepEqual(await hs.closeTimes("9"), [Date.parse("2026-10-02T10:00:00Z"), Date.parse("2026-10-04T10:00:00Z")]);
  assert.deepEqual((await hs.stageHistory("9")).map((x) => x.stageId), ["61795077", "61795078", "61795077", "61795078", "61795077"]);
});
