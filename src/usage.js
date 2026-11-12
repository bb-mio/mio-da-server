// Who used Mio DA, for what, and how it went.
//
// Until now this only existed as free text in data/server.log, which meant no way
// to answer "who actually uses this thing" without grepping. This records one row
// per invocation into the same state.db.
//
// Deliberately its own connection rather than a method on store.js: the ask/draft/
// engineer workers are SEPARATE processes and need to close out their own rows.
// WAL mode (already on) makes concurrent writers safe.
//
// Scope note: only Slack-originated work lands here. Driving the agent from a
// Claude Code session never touches these entry points, so those runs are excluded
// by construction — the report reflects real human usage of the bot, not Brandon's
// own tooling sessions.

const path = require("path");
const Database = require("better-sqlite3");

const DB_FILE = process.env.USAGE_DB || path.join(__dirname, "..", "data", "state.db");

let db = null;
let stmts = null;

function init() {
  if (db) return;
  db = new Database(DB_FILE);
  db.pragma("journal_mode = WAL");
  // busy_timeout matters here: several worker processes may close out rows at the
  // same moment the poller is writing, and we would rather wait than throw.
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ts            TEXT NOT NULL,
      source        TEXT,
      action        TEXT,
      user_id       TEXT,
      user_name     TEXT,
      channel       TEXT,
      mode          TEXT,
      prompt        TEXT,
      thread_ts     TEXT,
      status        TEXT,
      duration_ms   INTEGER,
      model         TEXT,
      fallback_tier INTEGER,
      error         TEXT,
      origin        TEXT DEFAULT 'live'
    );
    CREATE INDEX IF NOT EXISTS usage_ts_idx ON usage(ts);
    CREATE INDEX IF NOT EXISTS usage_user_idx ON usage(user_id);
    -- Slack user_id -> display name. The Slack app has neither users:read nor
    -- channels:read, so we CANNOT resolve a name from an id via the API. But the
    -- button/slash/shortcut/community payloads DO carry the name, while app_mention
    -- events carry only the id. So we learn names from the surfaces that provide
    -- them and reuse them to fill the ones that don't (the app_mention gap Brandon
    -- reported 2026-08-20 — every "mention" row had a NULL user_name).
    CREATE TABLE IF NOT EXISTS slack_users (
      user_id    TEXT PRIMARY KEY,
      user_name  TEXT,
      updated_at TEXT
    );
  `);
  stmts = {
    ins: db.prepare(`INSERT INTO usage (ts, source, action, user_id, user_name, channel, mode, prompt, thread_ts, status, origin)
                     VALUES (@ts, @source, @action, @user_id, @user_name, @channel, @mode, @prompt, @thread_ts, @status, @origin)`),
    fin: db.prepare(`UPDATE usage SET status = @status, duration_ms = @duration_ms, model = @model,
                     fallback_tier = @fallback_tier, error = @error WHERE id = @id`),
    range: db.prepare(`SELECT * FROM usage WHERE ts >= ? AND ts < ? ORDER BY ts ASC`),
    // `IS`, not `=`: several log lines (va_draft, da_investigate, ask_da…) never
    // recorded a user id, and `user_id = NULL` is never true — so `=` silently
    // re-inserted every one of those rows on each backfill re-run.
    dupe: db.prepare(`SELECT 1 FROM usage WHERE ts = ? AND action = ? AND user_id IS ? AND origin = 'backfill'`),
    nameGet: db.prepare(`SELECT user_name FROM slack_users WHERE user_id = ?`),
    namePut: db.prepare(`INSERT INTO slack_users (user_id, user_name, updated_at) VALUES (?, ?, ?)
                         ON CONFLICT(user_id) DO UPDATE SET user_name = excluded.user_name, updated_at = excluded.updated_at`),
    // Seed the cache from every id we've ever seen WITH a name (buttons/slash/etc).
    seedNames: db.prepare(`INSERT INTO slack_users (user_id, user_name, updated_at)
                           SELECT user_id, user_name, MAX(ts) FROM usage
                           WHERE user_id IS NOT NULL AND user_name IS NOT NULL
                           GROUP BY user_id
                           ON CONFLICT(user_id) DO UPDATE SET user_name = excluded.user_name, updated_at = excluded.updated_at`),
    // Fill historical NULL names (the app_mention rows) from what we now know.
    backfillNames: db.prepare(`UPDATE usage SET user_name = (SELECT s.user_name FROM slack_users s WHERE s.user_id = usage.user_id)
                               WHERE user_name IS NULL AND user_id IN (SELECT user_id FROM slack_users)`),
  };
}

// One-time at boot: learn names from the rows that have them, then backfill the
// rows that don't. Idempotent. Called from index.js so it runs once per server
// start, not on every worker's init(). Returns {seeded, backfilled} for the log.
function syncNames() {
  return safe(() => {
    const s = stmts.seedNames.run();
    const b = stmts.backfillNames.run();
    return { seeded: s.changes, backfilled: b.changes };
  }, { seeded: 0, backfilled: 0 });
}

// Never let bookkeeping break a live request. Every public call is wrapped: if the
// DB is locked or the file is gone, we log and carry on serving Slack.
function safe(fn, fallbackValue) {
  try {
    init();
    return fn();
  } catch (e) {
    try { console.log(new Date().toISOString(), `[usage] ${e.message}`); } catch {}
    return fallbackValue;
  }
}

// Open a row when an invocation starts. Returns an id for finish(), or null.
function record(row = {}) {
  return safe(() => {
    const ts = row.ts || new Date().toISOString();
    // Name cache: if this surface gave us a name, remember it; if it didn't
    // (app_mention), fill it from what another surface taught us.
    let userName = row.user_name || null;
    if (row.user_id) {
      if (userName) { try { stmts.namePut.run(row.user_id, userName, ts); } catch {} }
      else { const hit = stmts.nameGet.get(row.user_id); if (hit && hit.user_name) userName = hit.user_name; }
    }
    const r = stmts.ins.run({
      ts,
      source: row.source || null,
      action: row.action || null,
      user_id: row.user_id || null,
      user_name: userName,
      channel: row.channel || null,
      mode: row.mode || null,
      prompt: row.prompt ? String(row.prompt).replace(/\s+/g, " ").trim().slice(0, 500) : null,
      thread_ts: row.thread_ts || null,
      status: row.status || "started",
      origin: row.origin || "live",
    });
    return r.lastInsertRowid;
  }, null);
}

// Close a row out. No-op on a null id so callers never need to branch.
function finish(id, patch = {}) {
  if (!id) return;
  safe(() => stmts.fin.run({
    id,
    status: patch.status || "ok",
    duration_ms: patch.duration_ms == null ? null : Math.round(patch.duration_ms),
    model: patch.model || null,
    fallback_tier: patch.fallback_tier == null ? null : Number(patch.fallback_tier),
    error: patch.error ? String(patch.error).slice(0, 400) : null,
  }));
}

// Convenience: time an async invocation end to end.
async function track(row, fn) {
  const id = record(row);
  const t0 = Date.now();
  let tier = null;
  try {
    const out = await fn((t) => { tier = t; });
    finish(id, { status: "ok", duration_ms: Date.now() - t0, model: row.model, fallback_tier: tier ? tier.n : null });
    return out;
  } catch (e) {
    finish(id, { status: "error", duration_ms: Date.now() - t0, model: row.model, fallback_tier: tier ? tier.n : null, error: e.message });
    throw e;
  }
}

function rangeRows(fromIso, toIso) {
  return safe(() => stmts.range.all(fromIso, toIso), []);
}

function hasBackfill(ts, action, userId) {
  return safe(() => !!stmts.dupe.get(ts, action, userId), false);
}

// The Slack user who started the run behind a usage row (null when unknown).
function userOf(id) {
  return safe(() => { init(); const r = id ? db.prepare("SELECT user_id FROM usage WHERE id = ?").get(Number(id)) : null; return (r && r.user_id) || null; }, null);
}

function close() {
  try { if (db) db.close(); } catch {}
  db = null; stmts = null;
}

module.exports = { record, finish, track, rangeRows, hasBackfill, syncNames, userOf, close, DB_FILE };
