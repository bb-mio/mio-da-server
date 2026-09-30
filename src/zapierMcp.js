// zapierMcp — the Zapier MCP (mcp.zapier.com) for DA runs about Zapier
// (Brandon, 2026-09-30). Its URL carries the token, so it goes in a private temp
// file per run, never on the command line. Tools that reconfigure Zapier are
// always blocked. The one write tool is allowed only on runs a person asked for,
// and only after the Membership.io test account (team+scraper, the account the
// Zapier connection uses) is confirmed on its test team: current team is
// server-side state that impersonation has left on a customer team before
// (teamGuard.js, 2026-08-24). Automatic ticket drafts never write.
const fs = require("fs");
const os = require("os");
const path = require("path");

const TOPIC = /\bzap(?:ier|s)?\b|make\.com|\bwebhooks?\b/i;
const ALWAYS_BLOCKED = [
  "enable_zapier_action", "disable_zapier_action", "auto_provision_mcp", "manage_zapier_connections",
  "write_code_action", "create_zapier_skill", "update_zapier_skill", "delete_zapier_skill", "send_feedback",
].map((t) => `mcp__zapier__${t}`);
const WRITE_TOOL = "mcp__zapier__execute_zapier_write_action";
// Node's default 250 ms happy-eyeballs attempt fails intermittently on the Air
// ("fetch failed"); the same fix the DA's scripts use (--network-family-autoselection-attempt-timeout).
try { require("net").setDefaultAutoSelectFamilyAttemptTimeout(5000); } catch {}
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const wantsZapier = (text) => TOPIC.test(String(text || ""));

// CLI args for one claude spawn, plus cleanup. mode: "off" | "read" | "write".
function zapierMcpArgs(mode, { env = process.env, tmpdir = os.tmpdir() } = {}) {
  if (mode === "off" || !env.ZAPIER_MCP_URL || env.ZAPIER_MCP === "0") return { mode: "off", args: [], cleanup: () => {} };
  const dir = fs.mkdtempSync(path.join(tmpdir, "zapmcp-"));
  const file = path.join(dir, "mcp.json");
  // Claude talks to our relay (zapierRelay.js), which pins every app call to a test
  // connection and forwards to Zapier; it never gets the Zapier URL itself.
  const relay = { type: "stdio", command: process.execPath, args: [path.join(__dirname, "zapierRelay.js")],
    env: { ZAPIER_MCP_URL: env.ZAPIER_MCP_URL, ZAPIER_RELAY_WRITES: mode === "write" ? "1" : "0",
      ZAPIER_RELAY_LOG: env.ZAPIER_RELAY_LOG || path.join(__dirname, "..", "data", "zapier-relay.log"),
      ...(env.ZAPIER_PINS ? { ZAPIER_PINS: env.ZAPIER_PINS } : {}),
      ...(env.ZAPIER_FORM_IDS ? { ZAPIER_FORM_IDS: env.ZAPIER_FORM_IDS } : {}),
      ...(env.ZAPIER_SHEET_IDS ? { ZAPIER_SHEET_IDS: env.ZAPIER_SHEET_IDS } : {}) } };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { zapier: relay } }), { mode: 0o600 });
  const blocked = mode === "write" ? ALWAYS_BLOCKED : [...ALWAYS_BLOCKED, WRITE_TOOL];
  return { mode, args: ["--mcp-config", file, "--disallowedTools", ...blocked],
    cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

// Is the Membership.io test account on its test team? Fails closed.
async function testAccountOnTestTeam({ env = process.env, fetchImpl = fetch, retryMs = 2000 } = {}) {
  const first = await checkOnce({ env, fetchImpl });
  if (first.ok || !first.network) return first;
  await new Promise((r) => setTimeout(r, retryMs)); // one retry on a network error, not on a wrong team
  return checkOnce({ env, fetchImpl });
}

async function checkOnce({ env, fetchImpl }) {
  const host = env.MIO_HOST || "https://app.membership.io";
  const teamId = Number(env.ZAPIER_TEST_TEAM_ID || 86888);
  const email = env.ZAPIER_MIO_EMAIL || env.NOVA_EMAIL, password = env.ZAPIER_MIO_PASS || env.NOVA_PASS;
  if (!email || !password) return { ok: false, why: "no test-account credentials" };
  try {
    const a = await fetchImpl(`${host}/api/v2/authenticate-user`, { method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": UA }, body: JSON.stringify({ email, password }) });
    if (!a.ok) return { ok: false, why: `sign-in failed (HTTP ${a.status})` };
    const { accessToken } = await a.json();
    const r = await fetchImpl(`${host}/api/v2/me`, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json", "user-agent": UA } });
    if (!r.ok) return { ok: false, why: `/me failed (HTTP ${r.status})` };
    const me = await r.json(); // NOT data-wrapped: me.data.current_team_id would be undefined
    return Number(me.current_team_id) === teamId ? { ok: true } : { ok: false, why: `test account is on team ${me.current_team_id}, not ${teamId}` };
  } catch (e) {
    return { ok: false, why: e.message, network: true };
  }
}

// "off" | "read" | "write" for one run. surface "ticket" = automatic ticket draft.
async function zapierModeFor({ text, surface, env = process.env, check = testAccountOnTestTeam, log = () => {} }) {
  if (!env.ZAPIER_MCP_URL || env.ZAPIER_MCP === "0" || !wantsZapier(text)) return "off";
  if (surface === "ticket") return "read";
  // Writes stay off until ZAPIER_MCP_WRITES=1: the MCP has no default Membership.io
  // connection and 7 of its 9 are Brandon's real brandon.b@ accounts, so the team
  // check alone can't keep a write on the test account (found 2026-09-30).
  if (env.ZAPIER_MCP_WRITES !== "1") return "read";
  const t = await check({ env });
  if (!t.ok) log(`zapier MCP: read-only for this run (${t.why})`);
  return t.ok ? "write" : "read";
}

module.exports = { wantsZapier, zapierMcpArgs, testAccountOnTestTeam, zapierModeFor, ALWAYS_BLOCKED, WRITE_TOOL };
