// egress-env — env additions that route a DA claude-spawn's TOOLS through the local
// egress guard (curl/python honor HTTPS_PROXY) and load the node write-guard (node
// ignores HTTPS_PROXY). Together they block write verbs to Nova (/nova, /nova-api)
// tool-agnostically; reads, /api/v2 sandbox writes, impersonation, and every other
// host pass. Scoped to the claude spawn only — the server's own processes bypass.
// Set EGRESS_DISABLE=1 to turn off (e.g. if the proxy is down). Anthropic + Slack are
// in NO_PROXY so claude's own inference + the Socket-Mode traffic never touch it.
const CERTS = "/Users/brandon/mio-da-server/egress-proxy/certs";
const GUARD = "/Users/brandon/mio-da-server/egress-proxy/nova-write-guard.js";
const NO_PROXY = "127.0.0.1,localhost,::1,.anthropic.com,api.anthropic.com,console.anthropic.com,claude.ai,statsig.anthropic.com,sentry.io,.slack.com,slack.com";

module.exports = function applyEgress(e) {
  if (process.env.EGRESS_DISABLE === "1") return e;
  const url = process.env.EGRESS_URL || "http://127.0.0.1:8899";
  e.HTTP_PROXY = e.HTTPS_PROXY = e.http_proxy = e.https_proxy = url;
  e.NO_PROXY = e.no_proxy = NO_PROXY;
  e.CURL_CA_BUNDLE = e.REQUESTS_CA_BUNDLE = `${CERTS}/ca-bundle-combined.crt`;
  e.NODE_EXTRA_CA_CERTS = `${CERTS}/ca.crt`;
  e.NODE_OPTIONS = (e.NODE_OPTIONS ? e.NODE_OPTIONS + " " : "") + `--require ${GUARD}`;
  return e;
};
