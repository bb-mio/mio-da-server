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
  return json;
}

function credFrom(tok, priorSub) {
  const now = Date.now();
  return {
    claudeAiOauth: {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: now + (Number(tok.expires_in) || 3600) * 1000,
      // claude rewrites this precisely on its next auto-refresh; estimate 30d so
      // authWatch has something to warn on until then.
      refreshTokenExpiresAt: now + 30 * 86400000,
      scopes: (tok.scope ? String(tok.scope).split(/\s+/) : SCOPES.split(/\s+/)),
      subscriptionType: priorSub || "max",
    },
  };
}

// Verify a config dir authenticates. Returns { loggedIn, email } (no secrets).
// Async so it never blocks the DA server's event loop during the button flow.
async function verifyConfigDir(dir) {
  try {
    const { stdout } = await pexecFile(CLAUDE_BIN, ["auth", "status", "--json"], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
      timeout: 30000,
    });
    const s = JSON.parse(stdout);
    return { loggedIn: !!s.loggedIn, email: s.email || null };
  } catch (e) {
    return { loggedIn: false, error: e.message };
  }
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
  return { ok: true, email: v.email, expiresAt: cred.claudeAiOauth.expiresAt };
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
    } else {
      console.log("usage: reauth.js url | check-url | exchange <code> [--config DIR]");
    }
  })().catch((e) => { console.error("ERR:", e.message); process.exit(1); });
}
