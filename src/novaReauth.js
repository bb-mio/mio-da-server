// novaReauth.js — headless Nova re-login on the Air, driven by a Slack OTP.
//
// Adapts nova-capture.mjs (headed, on the Mac) to headless-on-the-Air. The Nova
// 2FA session is what the DA's cross-team reads (Nova + Horizon) run on; when it
// genuinely expires it needs an OTP a human holds. This lets Brandon do that from
// a Slack modal instead of SSHing to his Mac and running reauth.sh.
//
// PRE-WARM design so the time-boxed OTP never expires mid-login:
//   beginLogin()   launches headless, submits email+password, and PARKS at the
//                  2FA (#secret) field while Brandon reads his authenticator.
//   submitOtp()    injects the code, waits for the /nova redirect, writes the
//                  session cookies where nova-ro/nova-recover read them, verifies.
// The login runs where the session lives, so there is no scp step.
//
// CLI (for testing):  node src/novaReauth.js interactive   (pre-warm, then read OTP from stdin)

require("./env");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const pexec = promisify(execFile);
const { chromium } = require("/Users/brandon/mio-da-server/node_modules/playwright-core");

const LOGIN_URL = "https://app.membership.io/nova/login";
const NOVA_URL = "https://app.membership.io/nova";
const SESSION_DIR = process.env.NOVA_SESSION_DIR || "/Users/brandon/nova-tools/.session";
const NODE = process.env.NOVA_NODE || "/usr/local/bin/node";
const RECOVER = process.env.NOVA_RECOVER || "/Users/brandon/nova-tools/nova-recover.mjs";
const EMAIL = process.env.NOVA_EMAIL || process.env.NOVA_SCRAPER_EMAIL;
const PASS = process.env.NOVA_PASS || process.env.NOVA_SCRAPER_PASSWORD;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36";
const PREWARM_TTL_MS = Number(process.env.NOVA_PREWARM_TTL_MS || 4 * 60 * 1000);

const pending = new Map(); // nonce -> { browser, ctx, page, timer }
const hasCreds = () => !!(EMAIL && PASS);

async function cleanup(nonce) {
  const p = pending.get(nonce);
  if (!p) return;
  pending.delete(nonce);
  clearTimeout(p.timer);
  try { await p.browser.close(); } catch {}
}

// Launch headless, submit email+password, park at the 2FA (#secret) field.
async function beginLogin() {
  if (!hasCreds()) throw new Error("NOVA_EMAIL / NOVA_PASS not configured on the Air");
  for (const n of [...pending.keys()]) await cleanup(n); // one re-auth in flight at a time
  const browser = await chromium.launch({ headless: true });
  let ctx, page;
  try {
    ctx = await browser.newContext({ userAgent: UA });
    page = await ctx.newPage();
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.fill('input[name="email"]', EMAIL);
    await page.fill('input[name="password"]', PASS);
    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded" }).catch(() => {}),
      page.click('button[type="submit"]'),
    ]);
    await page.waitForSelector("#secret", { timeout: 25000 }); // the 2FA challenge
  } catch (e) {
    try { await browser.close(); } catch {}
    throw new Error("login stalled before the 2FA step (email/password): " + e.message);
  }
  const nonce = crypto.randomBytes(8).toString("hex");
  const timer = setTimeout(() => { cleanup(nonce); }, PREWARM_TTL_MS);
  pending.set(nonce, { browser, ctx, page, timer });
  return { nonce };
}

// Inject the OTP into the parked page, wait for the logged-in redirect, save + verify.
async function submitOtp(nonce, otp) {
  const p = pending.get(nonce);
  if (!p) throw new Error("that Nova re-auth expired — tap the button again for a fresh one");
  const code = String(otp || "").replace(/\D/g, "");
  if (code.length < 6) throw new Error("that doesn't look like a 6-digit code"); // keep the pre-warm alive for a retry
  clearTimeout(p.timer);
  try {
    await p.page.fill("#secret", code);
    await Promise.all([
      p.page.waitForNavigation({ waitUntil: "domcontentloaded" }).catch(() => {}),
      p.page.click('button[type="submit"]').catch(() => p.page.press("#secret", "Enter")),
    ]);
    // poll for the logged-in state (mirrors nova-capture): /nova, not /nova/login, no #secret
    let ok = false;
    for (let i = 0; i < 12; i++) {
      await p.page.waitForTimeout(1500);
      let st;
      try { st = await p.page.evaluate(() => ({ url: location.pathname, otp: !!document.querySelector("#secret"), onLogin: /\/nova\/login/.test(location.pathname) })); } catch { continue; }
      if (st.url.startsWith("/nova") && !st.onLogin && !st.otp) { ok = true; break; }
    }
    if (!ok) throw new Error("the code was rejected or login didn't complete (try a fresh code)");
    await p.page.goto(NOVA_URL, { waitUntil: "domcontentloaded" });
    await p.page.waitForTimeout(1200);
    const cookies = await p.ctx.cookies();
    if (!cookies.some((c) => c.name === "membershipio_session")) throw new Error("logged in but no session cookie was captured");
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    try { fs.copyFileSync(path.join(SESSION_DIR, "nova_cookies.json"), path.join(SESSION_DIR, `nova_cookies.json.bak-reauth-${Date.now()}`)); } catch {}
    fs.writeFileSync(path.join(SESSION_DIR, "nova_cookies.json"), JSON.stringify(cookies, null, 2), { mode: 0o600 });
    fs.writeFileSync(path.join(SESSION_DIR, "nova_state.json"), JSON.stringify(await p.ctx.storageState(), null, 2), { mode: 0o600 });
    let verified = false;
    try { const { stdout } = await pexec(NODE, [RECOVER], { timeout: 25000 }); verified = /clean|admin|recovered/i.test(stdout); } catch {}
    return { ok: true, verified, cookies: cookies.length };
  } finally {
    await cleanup(nonce);
  }
}

// ---- TOTP (RFC 6238, SHA1/30s/6-digit — the 2FA default) so the DA can generate
// its own OTP and self-heal Nova without a human. Seed = NOVA_TOTP_SECRET (base32).
function base32Decode(s) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  s = String(s || "").toUpperCase().replace(/=+$/, "").replace(/[^A-Z2-7]/g, "");
  let bits = ""; const bytes = [];
  for (const c of s) bits += A.indexOf(c).toString(2).padStart(5, "0");
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totp(secret, offsetSteps = 0, { step = 30, digits = 6 } = {}) {
  const key = base32Decode(secret);
  let counter = Math.floor(Date.now() / 1000 / step) + offsetSteps;
  const buf = Buffer.alloc(8);
  for (let i = 7; i >= 0; i--) { buf[i] = counter & 0xff; counter = Math.floor(counter / 256); }
  const h = crypto.createHmac("sha1", key).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  const n = ((h[o] & 0x7f) << 24) | ((h[o + 1] & 0xff) << 16) | ((h[o + 2] & 0xff) << 8) | (h[o + 3] & 0xff);
  return String(n % 10 ** digits).padStart(digits, "0");
}
const hasTotp = () => !!(process.env.NOVA_TOTP_SECRET && hasCreds());
const generateOtp = (offsetSteps = 0) => totp(process.env.NOVA_TOTP_SECRET, offsetSteps);

// Fully headless self-heal: generate the current OTP and log in. Retries once on
// a window boundary (the code that was valid at pre-warm start just rolled over).
async function autoLogin() {
  if (!hasTotp()) throw new Error("NOVA_TOTP_SECRET not configured — can't auto-generate the OTP");
  for (let attempt = 0; attempt < 2; attempt++) {
    const { nonce } = await beginLogin();
    try {
      return await submitOtp(nonce, generateOtp()); // generated fresh, right before submit
    } catch (e) {
      if (attempt === 1) throw e; // second failure is real (bad seed / login change)
      await new Promise((r) => setTimeout(r, 1500)); // let the TOTP window advance, then retry fresh
    }
  }
}

module.exports = { beginLogin, submitOtp, autoLogin, hasCreds, hasTotp, generateOtp };

// ---- CLI (test) ----
if (require.main === module) {
  (async () => {
    if (process.argv[2] === "interactive") {
      const { nonce } = await beginLogin();
      process.stderr.write("READY — parked at the 2FA field. Send the 6-digit OTP on stdin.\n");
      const otp = await new Promise((res) => { let b = ""; process.stdin.on("data", (d) => { b += d; const m = b.match(/\d{6}/); if (m) res(m[0]); }); });
      const r = await submitOtp(nonce, otp);
      console.log("RESULT", JSON.stringify(r));
      process.exit(r.ok ? 0 : 1);
    } else if (process.argv[2] === "gen") {
      console.log(generateOtp()); // compare to your authenticator to confirm the seed
    } else if (process.argv[2] === "auto") {
      const r = await autoLogin();
      console.log("AUTO", JSON.stringify(r));
      process.exit(r.ok ? 0 : 1);
    } else {
      console.log("usage: novaReauth.js interactive | gen | auto");
    }
  })().catch((e) => { console.error("ERR:", e.message); process.exit(1); });
}
