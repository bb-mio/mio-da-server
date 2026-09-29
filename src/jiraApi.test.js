const test = require("node:test");
const assert = require("node:assert");
const { jiraTarget } = require("./jiraApi");

test("scoped tokens go through the cloud gateway; browse links stay on the site", () => {
  assert.deepEqual(jiraTarget({ JIRA_CLOUD_ID: "abc-123" }), { site: "northresults.atlassian.net", host: "api.atlassian.com", prefix: "/ex/jira/abc-123" });
});

test("no cloud id → the site host, as before", () => {
  assert.deepEqual(jiraTarget({ JIRA_BASE_URL: "https://x.atlassian.net/" }), { site: "x.atlassian.net", host: "x.atlassian.net", prefix: "" });
});
