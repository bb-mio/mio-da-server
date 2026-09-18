'use strict';
/*
 * Tool uptime + health log for the DA's external dependencies.
 *
 * Tracks two things the DA can't run without and that fail SILENTLY today:
 *   - nova         : the cross-team READ session (2FA cookie). Logs out periodically;
 *                    the keepalive self-heals it via auto-TOTP. We record each
 *                    logout, self-heal, human-page and recovery so there's a history.
 *   - claude_oauth : the Claude subscription credential the spawns authenticate with.
 *                    When it expires, a spawn comes back "Failed to authenticate:
 *                    OAuth session expired and could not be refreshed" — sometimes as
 *                    a thrown error (already routed to backup), sometimes AS the
 *                    answer (exit 0, posted to Slack as a 2s stub). We detect BOTH,
 *                    record them, and DM the owner (this does NOT clear on its own).
 *
 * Storage (under data/, alongside authwatch-state.json):
 *   tool-uptime.jsonl        append-only event history  {ts,tool,event,...}
 *   tool-uptime-state.json   current status per tool + alert cooldown timestamps
 *
 * Alerts DM the owner directly over the Slack Web API (https to slack.com), so this
 * works from any in-process caller without needing the bolt client. Everything here
 * is best-effort: a logging/alert failure never throws into the caller.
 *
 * CLI:
 *   node src/uptimeLog.js report [tool] [days]   # human-readable uptime summary
 *   node src/uptimeLog.js tail [n]               # last n raw events
 *   node src/uptimeLog.js test-alert             # send a test DM to the owner
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const DATA = process.env.MIODA_DATA || path.join(__dirname, '..', 'data');
const LOG = process.env.UPTIME_LOG || path.join(DATA, 'tool-uptime.jsonl');
const STATE = process.env.UPTIME_STATE || path.join(DATA, 'tool-uptime-state.json');
const OWNER = process.env.DA_OWNER_ID || 'U07EHN238HZ';                       // Brandon
const ALERT_COOLDOWN_MS = Number(process.env.UPTIME_ALERT_COOLDOWN_MS || 30 * 60 * 1000);
// Quiet hours: during this LOCAL window, OAuth DMs are suppressed entirely — the
// events are still RECORDED to the uptime log (failures and recoveries), just no
// off-hours pings. Default 22:00–06:00 America/Toronto (ET). Disable with
// OAUTH_QUIET_HOURS=off; override the window as "START-END" (24h) / the tz with OAUTH_QUIET_TZ.
const QUIET_TZ = process.env.OAUTH_QUIET_TZ || 'America/Toronto';
const QUIET_RANGE = process.env.OAUTH_QUIET_HOURS || '22-6';
function inQuietHours(d = new Date()) {
  const m = String(QUIET_RANGE).match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!m) return false; // "off"/blank/invalid → never quiet
  const start = Number(m[1]) % 24, end = Number(m[2]) % 24;
  let hour;
  try { hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: QUIET_TZ, hour: 'numeric', hour12: false }).format(d)) % 24; }
  catch { hour = d.getHours(); }
  return start <= end ? (hour >= start && hour < end) : (hour >= start || hour < end);
}
const RECORD_DEDUP_MS = Number(process.env.UPTIME_RECORD_DEDUP_MS || 60 * 1000);

// --- storage -----------------------------------------------------------------

function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } }
function writeState(s) { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 2)); } catch {} }

function record(tool, event, detail = {}) {
  const row = { ts: new Date().toISOString(), tool, event, ...detail };
  try { fs.mkdirSync(DATA, { recursive: true }); fs.appendFileSync(LOG, JSON.stringify(row) + '\n'); } catch {}
  return row;
}

// --- Slack DM to the owner (best-effort, no throw) ---------------------------

function slackApi(method, payload) {
  return new Promise((resolve) => {
    const token = process.env.SLACK_BOT_TOKEN;
    if (!token) return resolve({ ok: false, error: 'no_token' });
    const body = JSON.stringify(payload);
    const req = https.request(
      { hostname: 'slack.com', path: '/api/' + method, method: 'POST', timeout: 10000,
        headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: 'Bearer ' + token, 'Content-Length': Buffer.byteLength(body) } },
      (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve({ ok: false, error: 'bad_json' }); } }); }
    );
    req.on('error', () => resolve({ ok: false, error: 'net' }));
    req.on('timeout', () => { try { req.destroy(); } catch {} resolve({ ok: false, error: 'timeout' }); });
    req.write(body); req.end();
  });
}

async function slackDM(text) {
  const im = await slackApi('conversations.open', { users: OWNER });
  const ch = im && im.ok && im.channel && im.channel.id;
  if (!ch) return false;
  const r = await slackApi('chat.postMessage', { channel: ch, text });
  return !!(r && r.ok);
}

// Alert with a per-key cooldown so a repeating failure doesn't spam the DM.
// cooldownMs:0 forces send (used for recovery "all clear" notices).
async function alert(key, text, { cooldownMs = ALERT_COOLDOWN_MS, quiet = false } = {}) {
  if (quiet && inQuietHours()) return false; // off-hours: DM suppressed (the caller still records the event)
  const s = readState();
  const now = Date.now();
  s.alerts = s.alerts || {};
  if (cooldownMs && now - (s.alerts[key] || 0) < cooldownMs) return false;
  s.alerts[key] = now; writeState(s);
  try { return await slackDM(text); } catch { return false; }
}

// --- Nova session events (edge-triggered from the keepalive) -----------------

function novaStatus() { return (readState().nova || {}).status || 'up'; }

// Session found dead (recover exit 4). Edge-only: records once per down episode.
function novaLogout(detail = {}) {
  const s = readState();
  if (s.nova && s.nova.status === 'down') return; // already in a down episode
  record('nova', 'logout', detail);
  s.nova = { status: 'down', since: new Date().toISOString() }; writeState(s);
}

// Auto-TOTP re-login succeeded within the tick (no human needed).
function novaSelfHeal(extra = {}) {
  const s = readState();
  const since = s.nova && s.nova.since ? Date.parse(s.nova.since) : Date.now();
  const downMs = Math.max(0, Date.now() - since);
  record('nova', 'selfheal', { downMs, ...extra });
  s.nova = { status: 'up' }; writeState(s);
  return downMs;
}

// Auto-heal unavailable/failed — a human was paged.
function novaPageHuman(detail = {}) { record('nova', 'page_human', detail); }

// A clean keepalive after a down episode (recovered by a human / the button).
// No-op unless we were actually down, so routine OK ticks don't spam history.
function novaRecovered(via = 'keepalive') {
  const s = readState();
  if (!s.nova || s.nova.status !== 'down') return null;
  const since = s.nova.since ? Date.parse(s.nova.since) : Date.now();
  const downMs = Math.max(0, Date.now() - since);
  record('nova', 'recovered', { via, downMs });
  s.nova = { status: 'up' }; writeState(s);
  return downMs;
}

// A transient (non-expiry) outage that persisted long enough to matter.
function novaDegraded(detail = {}) { record('nova', 'degraded', detail); }

// --- Claude OAuth events -----------------------------------------------------

// Very specific: the CLI's auth-failure text. Length-guarded so a real support
// answer that merely mentions "authenticate" isn't mistaken for a failure.
const AUTH_FAIL = [
  /failed to authenticate/i,
  /oauth session expired/i,
  /could not be refreshed/i,
  /invalid[_ ]?grant/i,
  /oauth token (has )?expired/i,
];
function looksLikeAuthFail(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 800) return false;
  return AUTH_FAIL.some((re) => re.test(s));
}

// Detect + record + alert an OAuth failure. Returns true when one was detected.
// De-dups records within RECORD_DEDUP_MS (inline detection + the log watcher can
// both see the same failure) and cools down the DM via alert().
async function checkClaudeAuth(text, source = 'unknown') {
  if (!looksLikeAuthFail(text)) return false;
  const snippet = String(text).replace(/\s+/g, ' ').trim().slice(0, 200);
  const s = readState();
  const now = Date.now();
  const lastRec = (s.claude_oauth && s.claude_oauth.lastRecordAt) || 0;
  if (now - lastRec >= RECORD_DEDUP_MS) record('claude_oauth', 'auth_failed', { source, detail: snippet });
  s.claude_oauth = { status: 'down', since: (s.claude_oauth && s.claude_oauth.since) || new Date().toISOString(), lastRecordAt: now };
  writeState(s);
  await alert(
    'claude_oauth',
    ':rotating_light: *DA Claude auth is failing.* A spawn (`' + source + '`) came back with an OAuth error:\n> ' + snippet +
      '\nThe DA is falling back to the backup account/LLM, but primary spawns will keep failing until you re-login. Fix on the Air:\n' +
      '`ssh mio-air-ts` → `claude /login` (or refresh `~/.claude-brandonb/.credentials.json`). This does *not* clear on its own.',
    { quiet: true } // suppress the DM during quiet hours; the auth_failed event above is still logged
  );
  return true;
}

// A claude spawn succeeded — clear a prior auth-down state and post an all-clear.
function noteClaudeOk(source = 'unknown') {
  const s = readState();
  if (s.claude_oauth && s.claude_oauth.status === 'down') {
    const downMs = Math.max(0, Date.now() - Date.parse(s.claude_oauth.since || new Date().toISOString()));
    record('claude_oauth', 'recovered', { source, downMs });
    s.claude_oauth = { status: 'up' }; writeState(s);
    alert('claude_oauth_recovered', ':white_check_mark: *DA Claude auth recovered* — spawns are authenticating again (was down ~' + Math.round(downMs / 60000) + 'm).', { cooldownMs: 0, quiet: true }).catch(() => {});
  }
}

// --- reporting ---------------------------------------------------------------

function readEvents(sinceMs) {
  let raw = '';
  try { raw = fs.readFileSync(LOG, 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (sinceMs && Date.parse(o.ts) < sinceMs) continue;
    rows.push(o);
  }
  return rows;
}

function fmtDur(ms) {
  if (ms == null) return '?';
  const s = Math.round(ms / 1000);
  if (s < 90) return s + 's';
  const m = Math.round(s / 60);
  if (m < 90) return m + 'm';
  return (m / 60).toFixed(1) + 'h';
}

function renderReport(tool, days = 7) {
  const since = Date.now() - days * 86400000;
  let rows = readEvents(since);
  if (tool) rows = rows.filter((r) => r.tool === tool);
  const out = [];
  out.push(`Tool uptime — last ${days}d (since ${new Date(since).toISOString().slice(0, 10)})`);
  const tools = tool ? [tool] : [...new Set(rows.map((r) => r.tool))].sort();
  if (!tools.length) { out.push('  (no events recorded yet)'); }
  for (const t of tools) {
    const e = rows.filter((r) => r.tool === t);
    const by = (name) => e.filter((r) => r.event === name);
    if (t === 'nova') {
      const heals = by('selfheal');
      const downs = [...heals, ...by('recovered')];
      const avg = downs.length ? downs.reduce((a, r) => a + (r.downMs || 0), 0) / downs.length : null;
      out.push(`\n  nova: ${by('logout').length} logout(s) · ${heals.length} self-heal(s) · ${by('page_human').length} human-page(s) · ${by('recovered').length} manual-recover(s)`);
      if (avg != null) out.push(`        avg downtime ${fmtDur(avg)} · longest ${fmtDur(Math.max(0, ...downs.map((r) => r.downMs || 0)))}`);
      out.push(`        now: ${novaStatus().toUpperCase()}`);
    } else if (t === 'claude_oauth') {
      out.push(`\n  claude_oauth: ${by('auth_failed').length} auth-failure(s) · ${by('recovered').length} recover(s)`);
      out.push(`        now: ${((readState().claude_oauth || {}).status || 'up').toUpperCase()}`);
    } else {
      out.push(`\n  ${t}: ${e.length} event(s)`);
    }
    const last = e.slice(-5);
    for (const r of last) out.push(`        ${r.ts}  ${r.event}${r.downMs != null ? ' (' + fmtDur(r.downMs) + ')' : ''}${r.source ? ' [' + r.source + ']' : ''}${r.via ? ' via ' + r.via : ''}`);
  }
  return out.join('\n');
}

module.exports = {
  record, alert, slackDM,
  novaStatus, novaLogout, novaSelfHeal, novaPageHuman, novaRecovered, novaDegraded,
  looksLikeAuthFail, checkClaudeAuth, noteClaudeOk, inQuietHours,
  readEvents, renderReport,
};

// --- CLI ---------------------------------------------------------------------

if (require.main === module) {
  const [cmd, a1, a2] = process.argv.slice(2);
  if (cmd === 'report') {
    console.log(renderReport(a1 && a1 !== '-' ? a1 : null, Number(a2) || 7));
  } else if (cmd === 'tail') {
    const n = Number(a1) || 20;
    for (const r of readEvents().slice(-n)) console.log(JSON.stringify(r));
  } else if (cmd === 'test-alert') {
    alert('test', ':wrench: uptime test alert from the Air (' + new Date().toISOString() + ')', { cooldownMs: 0 })
      .then((ok) => { console.log('DM sent:', ok); process.exit(ok ? 0 : 1); });
  } else {
    console.log('usage: node src/uptimeLog.js report [tool] [days] | tail [n] | test-alert');
    process.exit(1);
  }
}
