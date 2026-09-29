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
