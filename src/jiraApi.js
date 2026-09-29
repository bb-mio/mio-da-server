// jiraApi — where Jira REST calls go. A scoped Atlassian API token only works
// through the cloud gateway (api.atlassian.com/ex/jira/<cloudId>); on the site
// host it answers 404 "Issue does not exist", which reads like a missing ticket.
// Set JIRA_CLOUD_ID to use the gateway; unset keeps the site host (classic tokens).
// Browse links always use the site (JIRA_BASE_URL).
function jiraTarget(env = process.env) {
  const site = String(env.JIRA_BASE_URL || "northresults.atlassian.net").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const cloudId = String(env.JIRA_CLOUD_ID || "").trim();
  return cloudId ? { site, host: "api.atlassian.com", prefix: `/ex/jira/${cloudId}` } : { site, host: site, prefix: "" };
}

module.exports = { jiraTarget };
