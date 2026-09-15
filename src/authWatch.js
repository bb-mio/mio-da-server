// Mio DA credential-expiry watch (com.mioda.authwatch, daily via launchd).
//
// The DA authenticates as brandon.b from a subscription-OAuth credential whose
// REFRESH token has a hard ~30-day life (non-rolling) — so roughly monthly it
// must be re-authed in a browser or the DA goes dark unannounced (exactly what
// happened 2026-09-15). This reads that credential, works out how many days are
// left, and DMs Brandon BEFORE it lapses — plus fires immediately if the token
// is already empty/expired (the DA is down right now).
//
//   node src/authWatch.js           → check; DM only on WARN/CRITICAL, de-duped to once/day
//   node src/authWatch.js --force   → DM the current status no matter what (end-to-end test)
//   node src/authWatch.js --dry     → print only, never DM
//
// Deliberately dependency-light and self-contained: it must keep working even
// when the DA's own claude spawns can't authenticate.

require("./env");
const fs = require("fs");
const path = require("path");
const { WebClient } = require("@slack/web-api");

const CONFIG_DIR = process.env.MIOVA_CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude-brandonb");
const CRED = path.join(CONFIG_DIR, ".credentials.json");
const BRANDON = process.env.AUTHWATCH_DM || process.env.USAGE_REPORT_DM || "U07EHN238HZ";
const WARN_DAYS = Number(process.env.AUTHWATCH_WARN_DAYS || 3);
const STATE = path.join(__dirname, "..", "data", "authwatch-state.json");
const TZ = process.env.TZ_DISPLAY || "America/Toronto";
const DRY = process.argv.includes("--dry");
const FORCE = process.argv.includes("--force");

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

function classify(c) {
  const now = Date.now();
  if (c.missing) return { level: "CRITICAL", why: "the login credential file is missing — the DA cannot authenticate", days: null };
  if (!c.hasAccess || !c.hasRefresh) return { level: "CRITICAL", why: "the login credential is blank (logged out) — the DA cannot authenticate", days: null };
  if (c.refreshExp && c.refreshExp <= now) return { level: "CRITICAL", why: "the login has expired — the DA is failing every run", days: 0 };
  const days = c.refreshExp ? Math.floor((c.refreshExp - now) / 86400000) : null;
  if (days !== null && days <= WARN_DAYS) return { level: "WARN", why: `the DA login expires in ${days} day${days === 1 ? "" : "s"}`, days };
  return { level: "OK", why: days === null ? "no refresh-expiry recorded on the credential" : `the DA login is valid for ${days} more days`, days };
}

function fmtDate(ms) {
  try {
    return new Date(ms).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  } catch { return new Date(ms).toISOString(); }
}

function messageFor(level, why, c) {
  const exp = c.refreshExp ? fmtDate(c.refreshExp) : "unknown";
  const head = level === "CRITICAL" ? ":red_circle: *Mio DA is offline — its login needs refreshing*"
    : level === "WARN" ? ":large_orange_circle: *Mio DA login expiring soon*"
    : ":large_green_circle: *Mio DA login is healthy*";
  const lines = [head, `${why[0].toUpperCase()}${why.slice(1)}${c.refreshExp ? ` (expires *${exp}*)` : ""}.`];
  if (level !== "OK") {
    lines.push(
      "",
      "*Re-auth — about 60 seconds:*",
      "1. `ssh mio-air-ts`",
      "2. `CLAUDE_CONFIG_DIR=/Users/brandon/.claude-brandonb claude`",
      "3. type `/login` → pick the Max account → open the link, approve as *brandon.b*, paste the code back → `/exit`",
      "4. done — the next DA run uses it automatically (no restart needed)."
    );
  }
  return lines.join("\n");
}

(async () => {
  const c = readCred();
  const { level, why } = classify(c);
  console.log(new Date().toISOString(), `authwatch: ${level} — ${why}`);

  // De-dupe so a multi-day WARN/CRITICAL window doesn't nag more than once per day.
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch {}
  const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  const alreadyToday = prev.level === level && prev.day === today;

  const shouldDM = FORCE || (level !== "OK" && !alreadyToday);
  if (shouldDM && !DRY) {
    try {
      const web = new WebClient(process.env.SLACK_BOT_TOKEN);
      const im = await web.conversations.open({ users: BRANDON });
      // section (Slack mrkdwn) + a one-click "Re-auth" button handled by com.mioda.server.
      const blocks = [{ type: "section", text: { type: "mrkdwn", text: messageFor(level, why, c) } }];
      blocks.push({ type: "actions", elements: [
        { type: "button", action_id: "reauth_da", style: level === "CRITICAL" ? "danger" : "primary",
          text: { type: "plain_text", text: "Re-auth Mio DA", emoji: true } },
      ] });
      await web.chat.postMessage({ channel: im.channel.id, text: `Mio DA login: ${why}`, blocks });
      console.log("authwatch: DM sent to", BRANDON);
    } catch (e) {
      console.error("authwatch: DM failed —", e.data ? e.data.error : e.message);
      process.exitCode = 1;
    }
  } else {
    console.log("authwatch: no DM", DRY ? "(dry)" : alreadyToday ? "(already notified today)" : "(OK)");
  }

  try { fs.writeFileSync(STATE, JSON.stringify({ level, day: today, why, at: new Date().toISOString() }, null, 2)); } catch {}
})();
