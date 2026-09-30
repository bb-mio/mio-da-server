const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const { wantsZapier, zapierMcpArgs, testAccountOnTestTeam, zapierModeFor, WRITE_TOOL } = require("./zapierMcp");

const ENV = { ZAPIER_MCP_URL: "https://mcp.zapier.com/api/v1/connect?token=t0k", NOVA_EMAIL: "t@x.io", NOVA_PASS: "pw", ZAPIER_MCP_WRITES: "1" };

test("only Zapier-ish requests get the MCP", () => {
  for (const s of ["How do I connect ThriveCart with Zapier?", "my zap stopped", "two zaps", "Make.com instead?", "set up a webhook"]) assert.ok(wantsZapier(s), s);
  for (const s of ["hub login broken", "zapped my data", "make a playlist"]) assert.ok(!wantsZapier(s), s);
});

test("off without a URL, with ZAPIER_MCP=0, or mode off", () => {
  assert.deepEqual(zapierMcpArgs("read", { env: {} }).args, []);
  assert.deepEqual(zapierMcpArgs("read", { env: { ...ENV, ZAPIER_MCP: "0" } }).args, []);
  assert.deepEqual(zapierMcpArgs("off", { env: ENV }).args, []);
});

test("read: private config file (0600) with the URL, write tool blocked, cleanup removes it", () => {
  const z = zapierMcpArgs("read", { env: ENV, tmpdir: os.tmpdir() });
  const file = z.args[z.args.indexOf("--mcp-config") + 1];
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.zapier;
  assert.equal(cfg.type, "stdio");
  assert.match(cfg.args[0], /zapierRelay\.js$/);
  assert.equal(cfg.env.ZAPIER_MCP_URL, ENV.ZAPIER_MCP_URL); // only inside the private file
  assert.equal(cfg.env.ZAPIER_RELAY_WRITES, "0");
  assert.ok(!z.args.join(" ").includes("t0k")); // the token never reaches the command line
  const blocked = z.args.slice(z.args.indexOf("--disallowedTools") + 1);
  assert.ok(blocked.includes(WRITE_TOOL));
  assert.ok(blocked.includes("mcp__zapier__manage_zapier_connections"));
  z.cleanup();
  assert.ok(!fs.existsSync(file));
});

test("write: the write tool is allowed, reconfiguring tools stay blocked", () => {
  const z = zapierMcpArgs("write", { env: ENV });
  assert.equal(JSON.parse(fs.readFileSync(z.args[z.args.indexOf("--mcp-config") + 1], "utf8")).mcpServers.zapier.env.ZAPIER_RELAY_WRITES, "1");
  const blocked = z.args.slice(z.args.indexOf("--disallowedTools") + 1);
  assert.ok(!blocked.includes(WRITE_TOOL));
  for (const t of ["enable_zapier_action", "write_code_action", "delete_zapier_skill", "auto_provision_mcp"]) assert.ok(blocked.includes(`mcp__zapier__${t}`), t);
  z.cleanup();
});

function fakeFetch({ signIn = 200, team = 86888, meStatus = 200 } = {}) {
  const calls = [];
  const f = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.endsWith("/authenticate-user")) return { ok: signIn === 200, status: signIn, json: async () => ({ accessToken: "abc" }) };
    return { ok: meStatus === 200, status: meStatus, json: async () => ({ current_team_id: team, data: {} }) };
  };
  f.calls = calls;
  return f;
}

test("team check: ok only on the test team; reads /me top-level; fails closed", async () => {
  const f = fakeFetch();
  assert.deepEqual(await testAccountOnTestTeam({ env: ENV, fetchImpl: f }), { ok: true });
  assert.equal(f.calls[1].opts.headers.authorization, "Bearer abc");
  assert.match(f.calls[0].opts.headers["user-agent"], /Mozilla/); // the edge 403s requests with no browser UA
  assert.match((await testAccountOnTestTeam({ env: ENV, fetchImpl: fakeFetch({ team: 3001 }) })).why, /team 3001, not 86888/);
  assert.equal((await testAccountOnTestTeam({ env: ENV, fetchImpl: fakeFetch({ signIn: 401 }) })).ok, false);
  assert.equal((await testAccountOnTestTeam({ env: { ZAPIER_MCP_URL: "x" }, fetchImpl: fakeFetch() })).ok, false);
  assert.equal((await testAccountOnTestTeam({ env: ENV, fetchImpl: async () => { throw new Error("ETIMEDOUT"); } })).ok, false);
});

test("mode: ticket drafts read-only; asks write only when the team check passes; off-topic off", async () => {
  const pass = async () => ({ ok: true }), fail = async () => ({ ok: false, why: "x" });
  let checked = false;
  assert.equal(await zapierModeFor({ text: "zapier help", surface: "ticket", env: ENV, check: async () => { checked = true; return { ok: true }; } }), "read");
  assert.equal(checked, false); // no sign-in on every automatic draft
  assert.equal(await zapierModeFor({ text: "zapier help", surface: "ask", env: ENV, check: pass }), "write");
  assert.equal(await zapierModeFor({ text: "zapier help", surface: "ask", env: ENV, check: fail }), "read");
  assert.equal(await zapierModeFor({ text: "hub is slow", surface: "ask", env: ENV, check: pass }), "off");
  assert.equal(await zapierModeFor({ text: "zapier help", surface: "ask", env: {}, check: pass }), "off");
});

test("writes are off unless ZAPIER_MCP_WRITES=1 (7 of 9 Membership.io connections are real accounts)", async () => {
  const { ZAPIER_MCP_WRITES, ...noWrites } = ENV;
  let checked = false;
  assert.equal(await zapierModeFor({ text: "zapier help", surface: "ask", env: noWrites, check: async () => { checked = true; return { ok: true }; } }), "read");
  assert.equal(checked, false);
  assert.equal(await zapierModeFor({ text: "zapier help", surface: "ask", env: { ...noWrites, ZAPIER_MCP_WRITES: "0" }, check: async () => ({ ok: true }) }), "read");
});

test("team check retries once on a network error, never on a wrong team", async () => {
  let n = 0;
  const flaky = async (url) => { n++; if (n === 1) throw new Error("fetch failed"); return fakeFetch()(url); };
  assert.deepEqual(await testAccountOnTestTeam({ env: ENV, fetchImpl: flaky, retryMs: 1 }), { ok: true });
  let m = 0;
  const wrongTeam = fakeFetch({ team: 3001 });
  const counting = async (u, o) => { m++; return wrongTeam(u, o); };
  assert.equal((await testAccountOnTestTeam({ env: ENV, fetchImpl: counting, retryMs: 1 })).ok, false);
  assert.equal(m, 2); // sign-in + /me once: no retry for a wrong team
});
