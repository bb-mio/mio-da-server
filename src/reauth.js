// Mio DA remote re-auth — implements claude-code's subscription OAuth (PKCE)
// directly, so the DA can be re-authed from a Slack button instead of an SSH
// `/login`. claude's own login UI can't be driven headlessly (it needs a real
// tty), so we do the exchange ourselves and write the credential claude reads.
//
// Flow (two-tap): beginReauth() -> authorize URL (opened in the browser, approved
// as brandon.b, which yields a code) -> completeReauth(code) -> token exchange ->
// write ~/.claude-brandonb/.credentials.json. The live credential is backed up
// first and RESTORED if the new one doesn't verify, so a bad exchange can never
// break a currently-working login.
//
// Params are env-overridable (REAUTH_*) so they can be tuned without a redeploy.
//
// CLI (for validation):
//   node src/reauth.js url                         → print the authorize URL
//   node src/reauth.js exchange <code> [--config D] → exchange + write cred (D=config dir; defaults to a /tmp test dir)
//   node src/reauth.js check-url                    → fetch the authorize URL, report if the client/scopes are accepted

require("./env");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const pexecFile = promisify(execFile);

const CLIENT_ID = process.env.REAUTH_CLIENT_ID || "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const AUTH_URL = process.env.REAUTH_AUTH_URL || "https://claude.ai/oauth/authorize";
const TOKEN_URL = process.env.REAUTH_TOKEN_URL || "https://console.anthropic.com/v1/oauth/token";
const REDIRECT_URI = process.env.REAUTH_REDIRECT_URI || "https://console.anthropic.com/oauth/code/callback";
const SCOPES = process.env.REAUTH_SCOPES || "org:create_api_key user:profile user:inference";
const CONFIG_DIR = process.env.MIOVA_CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude-brandonb");
const CLAUDE_BIN = process.env.CLAUDE_BIN || "/Users/brandon/.local/node/bin/claude";
const PENDING = path.join(__dirname, "..", "data", "reauth-pending.json");

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Build the PKCE + state, persist the verifier, return the authorize URL.
function beginReauth() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const state = b64url(crypto.randomBytes(32));
  fs.writeFileSync(PENDING, JSON.stringify({ verifier, state, at: Date.now() }), { mode: 0o600 });
  const q = new URLSearchParams({
    code: "true",
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  return { url: `${AUTH_URL}?${q.toString()}`, state };
}

// The callback page shows the code as "<code>#<state>" (or just "<code>"). Accept
// either, tolerate whitespace/pasted URL fragments.
function parsePasted(pasted) {
  let s = String(pasted || "").trim();
  const m = s.match(/[?&]code=([^&\s]+)/); // in case they paste the whole callback URL
  if (m) s = decodeURIComponent(m[1]);
  const [code, state] = s.split("#");
  return { code: (code || "").trim(), state: (state || "").trim() };
}

async function exchange(code, state, verifier) {
  const body = {
    grant_type: "authorization_code",
    code,
    state,
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  };
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!r.ok || !json || !json.access_token) {
    const detail = (json && (json.error_description || json.error)) || text.slice(0, 300);
    const err = new Error(`token exchange failed (HTTP ${r.status}): ${detail}`);
    err.nonSecret = true;
    throw err;
  }
  // Non-secret diagnostics (NO token values) so we can tell what the exchange granted.
  console.log(`reauth: exchange OK — http=${r.status} token_type=${json.token_type || "?"} expires_in=${json.expires_in || "?"} scope=${JSON.stringify(json.scope || json.scopes || null)} account=${JSON.stringify((json.account && json.account.email_address) || json.email || null)} keys=[${Object.keys(json).join(",")}]`);
  return json;
}

function credFrom(tok, priorSub) {
  const now = Date.now();
  return {
    claudeAiOauth: {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: now + (Number(tok.expires_in) || 3600) * 1000,
      // Use the real refresh-token lifetime from the exchange when present so
      // authWatch warns on the right day; fall back to a 30d estimate.
      refreshTokenExpiresAt: now + (Number(tok.refresh_token_expires_in) || 30 * 86400) * 1000,
      scopes: (tok.scope ? String(tok.scope).split(/\s+/) : SCOPES.split(/\s+/)),
      subscriptionType: priorSub || "max",
    },
  };
}

// Run claude with stdin IGNORED (/dev/null). Passing the prompt as a -p arg while
// leaving stdin an open pipe makes claude wait for piped input ("no stdin data
// received in 3s") and mis-behave — so we detach stdin explicitly.
function runClaude(args, env, timeoutMs) {
  return new Promise((resolve) => {
    const { spawn } = require("child_process");
    const child = spawn(CLAUDE_BIN, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.on("close", (code) => { clearTimeout(t); resolve({ code, stdout: out, stderr: err }); });
    child.on("error", (e) => { clearTimeout(t); resolve({ code: -1, stdout: out, stderr: String(e.message) }); });
  });
}

// Verify the credential by doing what the DA actually does — a real inference
// turn — NOT `claude auth status`, which is flaky in the launchd server process
// (the "session-context-specific" failure from the 2026-08 incident). Mirror the
// DA's spawn env: strip CLAUDE_CODE_OAUTH_TOKEN so the config-dir credential we
// just wrote is the one exercised.
async function verifyConfigDir(dir) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir };
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  env.HOME = process.env.MIODA_CLAUDE_HOME || "/Users/brandon/.mioda-home"; // skip the login keychain (unreachable in the launchd daemon) → use the file cred
  const r = await runClaude(
    ["-p", "Reply with the single word OK", "--model", "sonnet", "--dangerously-skip-permissions",
      "--output-format", "json", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'],
    env, 90000);
  let s = null; try { s = JSON.parse(r.stdout); } catch {}
  if (s && s.is_error === false) return { loggedIn: true, error: null };
  const detail = (s && s.is_error) ? `inference error: ${String(s.result || s.subtype || "").slice(0, 150)}`
    : (r.stderr ? r.stderr.replace(/\s+/g, " ").trim().slice(0, 300) : `exit ${r.code}, no JSON output`);
  console.log(`reauth: verify(inference) failed — code=${r.code} — ${detail}`);
  return { loggedIn: false, error: detail };
}

function priorSub(dir) {
  try { return (JSON.parse(fs.readFileSync(path.join(dir, ".credentials.json"), "utf8")).claudeAiOauth || {}).subscriptionType; } catch { return null; }
}

// Complete: exchange the pasted code and (on success + verification) install the
// credential into `configDir`, backing up + restoring on any failure.
async function completeReauth(pasted, { configDir = CONFIG_DIR } = {}) {
  let pending;
  try { pending = JSON.parse(fs.readFileSync(PENDING, "utf8")); }
  catch { const e = new Error("no re-auth in progress (start it from the button first)"); e.nonSecret = true; throw e; }
  if (Date.now() - pending.at > 15 * 60000) { const e = new Error("that re-auth link expired — start a new one"); e.nonSecret = true; throw e; }

  const { code, state } = parsePasted(pasted);
  if (!code) { const e = new Error("no code found in what you pasted"); e.nonSecret = true; throw e; }

  const tok = await exchange(code, state || pending.state, pending.verifier);
  const email = (tok.account && (tok.account.email_address || tok.account.email)) || null;
  const cred = credFrom(tok, priorSub(configDir));

  const credPath = path.join(configDir, ".credentials.json");
  fs.mkdirSync(configDir, { recursive: true });
  let backup = null;
  if (fs.existsSync(credPath)) {
    backup = `${credPath}.bak-reauth-${Date.now()}`;
    fs.copyFileSync(credPath, backup);
  }
  fs.writeFileSync(credPath, JSON.stringify(cred), { mode: 0o600 });

  const v = await verifyConfigDir(configDir);
  if (!v.loggedIn) {
    // roll back so a bad write can't break a working login
    if (backup) fs.copyFileSync(backup, credPath);
    else fs.rmSync(credPath, { force: true });
    const e = new Error(`new credential did not verify (${v.error || "not logged in"}); restored the previous one`);
    e.nonSecret = true;
    throw e;
  }
  try { fs.rmSync(PENDING, { force: true }); } catch {}
  return { ok: true, email, expiresAt: cred.claudeAiOauth.expiresAt };
}

module.exports = { beginReauth, completeReauth, CONFIG_DIR };

// ---- CLI ----
if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  (async () => {
    if (cmd === "url") {
      console.log(beginReauth().url);
    } else if (cmd === "check-url") {
      const { url } = beginReauth();
      const r = await fetch(url, { redirect: "manual" });
      const body = await r.text().catch(() => "");
      const bad = /invalid_client|invalid_scope|unauthorized_client|client not found/i.test(body);
      console.log(`HTTP ${r.status} ${r.headers.get("location") ? "-> " + r.headers.get("location").slice(0, 80) : ""}`);
      console.log(bad ? "REJECTED: " + (body.match(/invalid_[a-z]+|client not found/i) || [""])[0] : "client_id + scopes look ACCEPTED (a login/consent page or redirect, no invalid_client)");
    } else if (cmd === "exchange") {
      const code = rest.find((a) => !a.startsWith("--"));
      const ci = rest.indexOf("--config");
      const configDir = ci >= 0 ? rest[ci + 1] : "/tmp/reauth-test";
      const out = await completeReauth(code, { configDir });
      console.log("OK", JSON.stringify({ ...out, expiresAt: new Date(out.expiresAt).toISOString(), configDir }));
    } else if (cmd === "verify") {
      const dir = rest.find((a) => !a.startsWith("--")) || CONFIG_DIR;
      const v = await verifyConfigDir(dir);
      console.log("verify:", JSON.stringify(v));
    } else {
      console.log("usage: reauth.js url | check-url | exchange <code> [--config DIR] | verify [DIR]");
    }
  })().catch((e) => { console.error("ERR:", e.message); process.exit(1); });
}
