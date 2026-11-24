// Mio DA Claude-login watch (com.mioda.authwatch, daily via launchd).
//
// Since 2026-09-21 every DA claude spawn authenticates with a long-lived
// `claude setup-token` kept in .env as CLAUDE_CODE_OAUTH_TOKEN (claudeAuthEnv
// prefers it over the config-dir file credential). So when that token is set, this
// watches IT: one real test call, plus a countdown from CLAUDE_CODE_OAUTH_TOKEN_MINTED
// to the end of its 1-year life. The file credential's ~30-day refresh expiry no
// longer matters then and is not alerted on. Alerting on it caused the false
// "login expiring soon" DMs of 2026-10-17 to 10-19.
//
// Without the env token the DA falls back to the file credential, so the old check
// applies: read its refresh expiry and never call claude. A test call would refresh
// that rotating token alongside the DA's own spawns, the race that revokes it.
// (A setup-token has no refresh token, so its test call can't cause that.)
//
// Either way the renewal is the same: mint a setup-token on the Mac and pipe it to
// scripts/renew-claude-login.sh. Not `/login` over SSH, which the old DM said.
//
//   node src/authWatch.js           → check; DM only on WARN/CRITICAL, de-duped to once/day
//   node src/authWatch.js --force   → DM the current status no matter what (end-to-end test)
//   node src/authWatch.js --dry     → print only, never DM, never write state
//
// Deliberately dependency-light and self-contained: it must keep working even
// when the DA's own claude spawns can't authenticate.

require("./env");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const CONFIG_DIR = process.env.MIOVA_CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude-brandonb");
const CRED = path.join(CONFIG_DIR, ".credentials.json");
const BRANDON = process.env.AUTHWATCH_DM || process.env.USAGE_REPORT_DM || "U07EHN238HZ";
const WARN_DAYS = Number(process.env.AUTHWATCH_WARN_DAYS || 3);
const TOKEN_LIFE_DAYS = Number(process.env.AUTHWATCH_TOKEN_LIFE_DAYS || 365);
const STATE = path.join(__dirname, "..", "data", "authwatch-state.json");
const TZ = process.env.TZ_DISPLAY || "America/Toronto";
const DRY = process.argv.includes("--dry");
const FORCE = process.argv.includes("--force");
const DAY = 86400000;

function readCred() {
  try {
    const o = (JSON.parse(fs.readFileSync(CRED, "utf8")) || {}).claudeAiOauth || {};
    return {
      hasAccess: !!(o.accessToken && String(o.accessToken).length),
      hasRefresh: !!(o.refreshToken && String(o.refreshToken).length),
      accessExp: o.expiresAt || 0,
      refreshExp: o.refreshTokenExpiresAt || 0,
      sub: o.subscriptionType || "?",
    };
  } catch (e) {
    return { missing: true, err: e.message };
  }
}

// Fallback mode only (no setup-token in .env): the file credential's refresh expiry.
function classifyFileCred(c, now = Date.now()) {
  if (c.missing) return { level: "CRITICAL", why: "the login credential file is missing, so the DA cannot authenticate", expMs: null };
  if (!c.hasAccess || !c.hasRefresh) return { level: "CRITICAL", why: "the login credential is blank (logged out), so the DA cannot authenticate", expMs: null };
  if (c.refreshExp && c.refreshExp <= now) return { level: "CRITICAL", why: "the login has expired, so the DA is failing every run", expMs: c.refreshExp };
  const days = c.refreshExp ? Math.floor((c.refreshExp - now) / DAY) : null;
  if (days !== null && days <= WARN_DAYS) return { level: "WARN", why: `the DA login expires in ${days} day${days === 1 ? "" : "s"}`, expMs: c.refreshExp };
  return { level: "OK", why: days === null ? "no refresh-expiry recorded on the credential" : `the DA login is valid for ${days} more days`, expMs: c.refreshExp || null };
}

// "2026-10-19" → ms, or null when unset or unparseable.
function parseMinted(s) {
  const m = String(s || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return Number.isFinite(ms) ? ms : null;
}

// Setup-token mode: the test call decides health, the mint date drives the countdown.
function classifyToken({ probe, mintedMs, now = Date.now(), warnDays = WARN_DAYS, lifeDays = TOKEN_LIFE_DAYS }) {
  if (!probe.ok) return { level: "CRITICAL", why: `the DA's Claude token failed a test call (${probe.detail})`, expMs: null };
  if (!mintedMs) return { level: "OK", why: "the DA's Claude token passed a test call (no CLAUDE_CODE_OAUTH_TOKEN_MINTED in .env, so no countdown)", expMs: null };
  const expMs = mintedMs + lifeDays * DAY;
  const days = Math.floor((expMs - now) / DAY);
  if (days < 0) return { level: "WARN", why: `the DA's Claude token is past its expected ${lifeDays}-day life but still answering`, expMs };
  if (days <= warnDays) return { level: "WARN", why: `the DA's Claude token expires in ${days} day${days === 1 ? "" : "s"}`, expMs };
  return { level: "OK", why: `the DA's Claude token passed a test call and is good for ${days} more days`, expMs };
}

// One real turn, authenticated exactly like a primary DA spawn (lessons.js / escalate.js
// env + mioVaRunner's keychain-less HOME).
function probeToken() {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: CONFIG_DIR, HOME: process.env.MIODA_CLAUDE_HOME || "/Users/brandon/.mioda-home" };
  require("./claudeAuthEnv")(env, { configDir: CONFIG_DIR });
  require("./billingEnv").scrubBillingEnv(env); // billing keys never reach the agent (2026-11-24)
  const r = spawnSync("claude", ["-p", "Reply with just OK", "--model", process.env.MIOVA_HAIKU_MODEL || "haiku"], {
    env, input: "", encoding: "utf8", timeout: 120000,
  });
  if (r.error) return { ok: false, detail: r.error.code === "ETIMEDOUT" ? "no answer within 2 minutes" : r.error.message };
  if (/\bOK\b/.test(r.stdout || "")) return { ok: true };
  const out = `${r.stdout || ""} ${r.stderr || ""}`.replace(/sk-ant-[\w-]+/g, "sk-ant-…").replace(/\s+/g, " ").trim();
  return { ok: false, detail: out.slice(0, 200) || `claude exited ${r.status}` };
}

function fmtDate(ms) {
  try {
    return new Date(ms).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  } catch { return new Date(ms).toISOString(); }
}

const RENEW_ONE_LINER = `printf "Paste token: "; read -rs T; echo; printf '%s\\n' "$T" | ssh mio-air-ts '~/mio-da-server/scripts/renew-claude-login.sh'; unset T`;

function messageFor(level, why, { expMs = null, fallback = false } = {}) {
  const head = level === "CRITICAL" ? ":red_circle: *Mio DA is offline: its Claude login needs renewing*"
    : level === "WARN" ? ":large_orange_circle: *Mio DA's Claude login expires soon*"
    : ":large_green_circle: *Mio DA's Claude login is healthy*";
  const lines = [head, `${why[0].toUpperCase()}${why.slice(1)}${expMs ? ` (expires *${fmtDate(expMs)}*)` : ""}.`];
  if (fallback) lines.push("There's no setup-token in `.env`, so the DA is running on its fallback file login.");
  if (level !== "OK") {
    lines.push(
      "",
      "*Renew, about a minute, all on your Mac (nothing to copy out of SSH):*",
      "1. In a Mac terminal: `claude setup-token` → approve in the browser as *brandon.b* (not team@) → copy the `sk-ant-oat01-…` token it prints.",
      "2. In the same terminal, run this and paste the token at the prompt (nothing shows while you paste):",
      "`" + RENEW_ONE_LINER + "`",
      "3. Done. It tests the token first and changes nothing if it fails, then updates the DA and the Sales Advisor and restarts both."
    );
  }
  return lines.join("\n");
}

async function main() {
  const token = (process.env.CLAUDE_CODE_OAUTH_TOKEN || "").trim();
  let res, fallback = false;
  if (token) {
    let probe = probeToken();
    if (!probe.ok) { // one retry, so a network blip isn't reported as an outage
      await new Promise((r) => setTimeout(r, 30000));
      probe = probeToken();
    }
    res = classifyToken({ probe, mintedMs: parseMinted(process.env.CLAUDE_CODE_OAUTH_TOKEN_MINTED) });
  } else {
    fallback = true;
    res = classifyFileCred(readCred());
  }
  const { level, why, expMs } = res;
  console.log(new Date().toISOString(), `authwatch: ${level} (${fallback ? "file login" : "setup-token"}) — ${why}`);

  // De-dupe so a multi-day WARN/CRITICAL window doesn't nag more than once per day.
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch {}
  const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  const alreadyToday = prev.level === level && prev.day === today;

  const shouldDM = FORCE || (level !== "OK" && !alreadyToday);
  if (shouldDM && !DRY) {
    try {
      const { WebClient } = require("@slack/web-api");
      const web = new WebClient(process.env.SLACK_BOT_TOKEN);
      const im = await web.conversations.open({ users: BRANDON });
      // Text-only reminder: the renewal steps live in messageFor(). (An in-Slack
      // re-auth button isn't viable: claude rejects hand-minted OAuth tokens and
      // setup-token needs a browser approval.)
      const blocks = [{ type: "section", text: { type: "mrkdwn", text: messageFor(level, why, { expMs, fallback }) } }];
      await web.chat.postMessage({ channel: im.channel.id, text: `Mio DA login: ${why}`, blocks });
      console.log("authwatch: DM sent to", BRANDON);
    } catch (e) {
      console.error("authwatch: DM failed —", e.data ? e.data.error : e.message);
      process.exitCode = 1;
    }
  } else {
    console.log("authwatch: no DM", DRY ? "(dry)" : alreadyToday ? "(already notified today)" : "(OK)");
  }

  if (DRY) return;
  try { fs.writeFileSync(STATE, JSON.stringify({ level, day: today, why, at: new Date().toISOString() }, null, 2)); } catch {}
}

module.exports = { classifyFileCred, classifyToken, parseMinted, messageFor, RENEW_ONE_LINER };

if (require.main === module) main();
