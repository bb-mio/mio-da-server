const test = require("node:test");
const assert = require("node:assert");
const { assess, verdict, decide, messageFor } = require("./cloudflareWatch");

const group = (id, name) => ({ id, name, group: true, status: "operational" });
const comp = (name, status, group_id) => ({ id: name, name, status, group: false, group_id });
const naLoc = (n, status) => Array.from({ length: n }, (_, i) => comp(`NA-${status}-${i}`, status, "na"));
const summary = ({ incidents = [], services = {}, naDown = 0 } = {}) => ({
  status: { description: "Partial System Outage" },
  components: [group("svc", "Cloudflare Sites and Services"), group("na", "North America"),
    ...["CDN/Cache", "SSL Certificate Provisioning", "SSL for SaaS Provisioning", "Authoritative DNS", "Workers"].map((n) => comp(n, services[n] || "operational", "svc")),
    ...naLoc(naDown, "major_outage"), ...naLoc(60 - naDown, "operational")],
  incidents,
});
// Today's real incident (2026-10-27): no components, firewall vendors, nothing to do with our hubs.
const firewall = { id: "dk2obcyw2aew", name: "ERR_TIMED_OUT and ERR_EMPTY_RESPONSE being observed by Cloudflare Customers", status: "identified", impact: "minor", components: [], incident_updates: [{ body: "third-party firewall firmware" }] };
const ssl = { id: "ssl1", name: "Delays in SSL certificate issuance", status: "investigating", impact: "minor", components: [{ name: "SSL for SaaS Provisioning" }], incident_updates: [{ body: "New custom hostnames may wait for certificates." }] };

test("only incidents on the services our clients use count; today's firewall incident doesn't", () => {
  const a = assess(summary({ incidents: [firewall, ssl, { ...ssl, id: "w", name: "Workers KV latency", components: [{ name: "Workers" }] }] }));
  assert.deepEqual(a.incidents.map((i) => i.id), ["ssl1"]);
  assert.equal(a.incidents[0].link, "https://www.cloudflarestatus.com/incidents/ssl1");
  assert.equal(assess(summary({ incidents: [{ ...firewall, id: "x", name: "Elevated 522 errors in Toronto" }] })).incidents.length, 1, "an untagged incident naming 52x counts");
});

test("service components and North American locations are counted", () => {
  const a = assess(summary({ services: { "CDN/Cache": "partial_outage" }, naDown: 5 }));
  assert.deepEqual(a.servicesDown, ["CDN/Cache (partial outage)"]);
  assert.deepEqual([a.naDown, a.naTotal], [5, 60]);
});

test("a hub answering 2xx-4xx is up; timeouts, 5xx and Cloudflare 52x are down", () => {
  assert.equal(verdict({ domain: "a", code: 302 }).ok, true);
  assert.equal(verdict({ domain: "a", code: 403 }).ok, true);
  assert.deepEqual([verdict({ domain: "a", code: 522 }).ok, verdict({ domain: "a", code: 522 }).why], [false, "Cloudflare 522"]);
  assert.deepEqual([verdict({ domain: "a", code: 502 }).why], ["HTTP 502"]);
  assert.equal(verdict({ domain: "a", error: "timeout" }).why, "timed out");
});

const ok = (d) => ({ domain: d, ok: true, why: "HTTP 302" });
const bad = (d) => ({ domain: d, ok: false, why: "Cloudflare 522" });
const hubs = (nBad) => ["a", "b", "c", "d"].map((d, i) => (i < nBad ? bad(d) : ok(d)));
const quiet = assess(summary());

test("two checks in a row with 2+ hubs failing opens one episode (Grok asked when Cloudflare is silent); two clean checks close it", () => {
  let r = decide({}, { cf: quiet, probes: hubs(2), now: 0 });
  assert.deepEqual(r.actions, []);
  r = decide(r.state, { cf: quiet, probes: hubs(2), now: 300000 });
  assert.equal(r.actions[0].type, "open");
  assert.equal(r.actions[0].grok, true);
  assert.match(messageFor(r.actions[0]), /Custom-domain hubs aren't loading\* \(2 of 4/);
  r = decide(r.state, { cf: quiet, probes: hubs(2), now: 600000 });
  assert.deepEqual(r.actions, [], "no repeat while nothing changes");
  r = decide(r.state, { cf: quiet, probes: hubs(3), now: 900000 });
  assert.equal(r.actions[0].type, "update");
  r = decide(r.state, { cf: quiet, probes: hubs(0), now: 1200000 });
  assert.deepEqual(r.actions, []);
  r = decide(r.state, { cf: quiet, probes: hubs(0), now: 1500000 });
  assert.equal(r.actions[0].type, "resolve");
  assert.equal(r.actions[0].minutes, 25);
  assert.equal(r.state.episode, null);
});

test("one failing hub never alerts (one client's own DNS), and Grok isn't asked when Cloudflare already has an incident", () => {
  let r = decide({}, { cf: quiet, probes: hubs(1) });
  r = decide(r.state, { cf: quiet, probes: hubs(1) });
  assert.deepEqual(r.actions, []);
  const cf = assess(summary({ incidents: [ssl] }));
  r = decide({ failPolls: 1, incidents: { ssl1: { status: "investigating", ts: "1.1" } } }, { cf, probes: hubs(2) });
  assert.equal(r.actions.find((a) => a.type === "open").grok, false);
});

test("a Cloudflare incident posts once, updates when its status changes, and closes when it's gone", () => {
  let r = decide({}, { cf: assess(summary({ incidents: [ssl] })), probes: hubs(0) });
  assert.deepEqual(r.actions.map((a) => a.type), ["incident"]);
  assert.match(messageFor(r.actions[0]), /Cloudflare incident:\* <https:\/\/www\.cloudflarestatus\.com\/incidents\/ssl1\|Delays in SSL certificate issuance> \(minor, investigating\)[\s\S]*all 4 test hubs loading/);
  r.state.incidents.ssl1.ts = "9.9";
  r = decide(r.state, { cf: assess(summary({ incidents: [ssl] })), probes: hubs(0) });
  assert.deepEqual(r.actions, []);
  r = decide(r.state, { cf: assess(summary({ incidents: [{ ...ssl, status: "monitoring" }] })), probes: hubs(0) });
  assert.deepEqual(r.actions.map((a) => [a.type, a.ts]), [["incident-update", "9.9"]]);
  r = decide(r.state, { cf: quiet, probes: hubs(0) });
  assert.deepEqual(r.actions.map((a) => a.type), ["incident-resolved"]);
  assert.deepEqual(r.state.incidents, {});
  r = decide({ incidents: { ssl1: { status: "x" } } }, { cf: null, probes: hubs(0) });
  assert.deepEqual(r.actions, [], "a status page that doesn't answer closes nothing");
});

test("15+ North American locations down twice in a row alerts once; the usual handful never does", () => {
  const busy = assess(summary({ naDown: 16 })), usual = assess(summary({ naDown: 5 }));
  let r = decide({}, { cf: usual, probes: hubs(0) });
  r = decide(r.state, { cf: usual, probes: hubs(0) });
  assert.deepEqual(r.actions, []);
  r = decide({}, { cf: busy, probes: hubs(0) });
  assert.deepEqual(r.actions, []);
  r = decide(r.state, { cf: busy, probes: hubs(0) });
  assert.deepEqual(r.actions.map((a) => a.type), ["na"]);
  r = decide(r.state, { cf: busy, probes: hubs(0) });
  assert.deepEqual(r.actions, [], "not again while it lasts");
});
