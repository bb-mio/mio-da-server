const test = require("node:test");
const assert = require("node:assert");
const m = require("./v3ApiMcp");

test("validatePath allows read routes and blocks auth, keys, traversal and junk", () => {
  assert.equal(m.validatePath("/api/v1/teams/T1/hubs"), null);
  assert.equal(m.validatePath("/api/v1/teams/T1/hubs/H1/members"), null);
  for (const bad of ["/api/v1/auth/me", "/api/v1/teams/T1/api-keys", "/api/v1/contact-auth/me", "/api/v1/teams/T1/oauth-clients", "/api/v1/teams/../x", "/api/v1/teams//x", "/v2/x", "https://evil.com/api/v1/x", "/api/v1/teams/T1?x=1", "/api/v1/teams/T 1", ""]) {
    assert.ok(m.validatePath(bad), `should block ${bad}`);
  }
});

const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

test("v3_get sends a GET with the key and returns status + body; it never sends other verbs", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return res(200, { data: [{ id: "H1" }] }); };
  const out = await m.callTool("v3_get", { path: "/api/v1/teams/T1/hubs", query: { "page[size]": "5" } }, { fetchImpl, key: "mio_sk_live_x" });
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, "Bearer mio_sk_live_x");
  assert.equal(calls[0].url, "https://api.member.dev/api/v1/teams/T1/hubs?page%5Bsize%5D=5");
  assert.match(out.content[0].text, /^HTTP 200/);
  assert.match(out.content[0].text, /"H1"/);
  assert.ok(!out.isError);
});

test("v3_get refuses a blocked path without calling the API", async () => {
  let called = false;
  const out = await m.callTool("v3_get", { path: "/api/v1/teams/T1/api-keys" }, { fetchImpl: async () => { called = true; }, key: "k" });
  assert.equal(called, false);
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /not allowed/);
});

test("v3_whoami names the team and lists its hubs", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/api/v1/teams")) return res(200, { data: [{ id: "T1", attributes: { name: "Acme", slug: "acme" } }] });
    if (url.includes("/api/v1/teams/T1/hubs")) return res(200, { data: [{ id: "H1", attributes: { title: "Main hub", slug: "main" } }] });
    return res(404, {});
  };
  const out = await m.callTool("v3_whoami", {}, { fetchImpl, key: "k" });
  const j = JSON.parse(out.content[0].text);
  assert.deepStrictEqual(j.team, { id: "T1", name: "Acme", slug: "acme" });
  assert.deepStrictEqual(j.hubs, [{ id: "H1", name: "Main hub", slug: "main", url: "https://hub.member.dev/main" }]);
});

test("no key configured: tools say so instead of failing oddly", async () => {
  const out = await m.callTool("v3_whoami", {}, { fetchImpl: async () => res(200, {}), key: "" });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /V3_API_KEY is not set/);
});

test("handle speaks MCP: initialize, tools/list, tools/call, unknown method, notifications", async () => {
  const deps = { fetchImpl: async () => res(200, { data: [] }), key: "k" };
  const init = await m.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, deps);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.ok(init.result.capabilities.tools);
  const list = await m.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps);
  assert.deepStrictEqual(list.result.tools.map((t) => t.name), ["v3_whoami", "v3_get"]);
  const call = await m.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "v3_get", arguments: { path: "/api/v1/teams/T1/hubs" } } }, deps);
  assert.match(call.result.content[0].text, /^HTTP 200/);
  assert.equal((await m.handle({ jsonrpc: "2.0", id: 4, method: "nope" }, deps)).error.code, -32601);
  assert.equal(await m.handle({ jsonrpc: "2.0", method: "notifications/initialized" }, deps), null);
});
