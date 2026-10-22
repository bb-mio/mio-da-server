// Persistent local scratchpad (SQLite via better-sqlite3). NOT a product DB —
// just this server's own bookkeeping: which events we've seen (dedupe) and which
// Slack thread represents each post (so comments reply into the right thread).
//
// Interface (matches the in-memory store used in tests):
//   get(source, id) -> ts | undefined     set(source, id, ts)   // thread map
//   has(kind, id)   -> boolean            mark(kind, id)         // seen set

const Database = require("better-sqlite3");

function createStore(file) {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_map (source TEXT, id TEXT, ts TEXT, PRIMARY KEY (source, id));
    CREATE TABLE IF NOT EXISTS seen (kind TEXT, id TEXT, PRIMARY KEY (kind, id));
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS spam_signals (kind TEXT, value TEXT, count INTEGER DEFAULT 1, ts TEXT, PRIMARY KEY (kind, value));
    CREATE TABLE IF NOT EXISTS spam_marks (ticket_id TEXT PRIMARY KEY, sender TEXT, domain TEXT, subject TEXT, body TEXT, reason TEXT, category TEXT, marked_by TEXT, ts TEXT);
    -- Lessons loop: in-thread corrections distilled into standing guidance, human-gated
    -- (status stays 'pending' until Keep). Injected into future runs by scope. See
    -- docs/lessons-loop.md. Mirrors the spam_marks write+read-back pattern.
    CREATE TABLE IF NOT EXISTS lessons (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ts            TEXT,
      author        TEXT,
      source        TEXT,                 -- add_ctx | remember | thumbs_down
      scope         TEXT DEFAULT 'desk',  -- desk | engineer | both
      tags          TEXT,
      lesson        TEXT,
      source_thread TEXT,
      status        TEXT DEFAULT 'pending',-- pending | active | retired
      reinforced    INTEGER DEFAULT 0,
      applied_count INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS community_alerts (
      id TEXT PRIMARY KEY,
      created_at TEXT,      -- the reply/mention timestamp = SLA start
      thread_ts TEXT,       -- Slack thread of the community post
      resolved_at TEXT,     -- set once we replied or Liked in the community
      pinged INTEGER DEFAULT 0,   -- 0 = none, 12 = 12h ping sent, 24 = both sent
      payload TEXT          -- JSON alert (kind, slackId, hashes, actor, body…)
    );
  `);
  const _get = db.prepare("SELECT ts FROM thread_map WHERE source = ? AND id = ?");
  const _set = db.prepare("INSERT OR REPLACE INTO thread_map (source, id, ts) VALUES (?, ?, ?)");
  const _has = db.prepare("SELECT 1 FROM seen WHERE kind = ? AND id = ?");
  const _mark = db.prepare("INSERT OR IGNORE INTO seen (kind, id) VALUES (?, ?)");
  const _seenIds = db.prepare("SELECT id FROM seen WHERE kind = ?");
  const _getMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const _setMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
  // Spam-training signals: agents "Mark as Spam" a ticket -> its sender/domain
  // accumulate here so detectSpam auto-flags repeat offenders.
  const _addSig = db.prepare("INSERT INTO spam_signals (kind, value, count, ts) VALUES (?, ?, 1, ?) ON CONFLICT(kind, value) DO UPDATE SET count = count + 1, ts = excluded.ts");
  const _sig = db.prepare("SELECT count FROM spam_signals WHERE kind = ? AND value = ?");
  const _addMark = db.prepare("INSERT OR REPLACE INTO spam_marks (ticket_id, sender, domain, subject, body, reason, category, marked_by, ts) VALUES (@ticket_id, @sender, @domain, @subject, @body, @reason, @category, @marked_by, @ts)");
  // The marked corpus, newest first. Until now spam_marks was WRITE-ONLY — the
  // reason/category an agent typed was stored and never read by anything, so
  // marking a ticket trained nothing beyond the exact sender address. detectSpam
  // reads this to match future tickets on their CONTENT.
  const _marks = db.prepare("SELECT subject, body, reason, category, ts FROM spam_marks WHERE body IS NOT NULL AND body != '' ORDER BY ts DESC LIMIT 300");
  // One-click marking needs a way back (↩️ Undo): read + drop a mark, and take
  // back the sender/domain counts it added.
  const _getMark = db.prepare("SELECT * FROM spam_marks WHERE ticket_id = ?");
  const _delMark = db.prepare("DELETE FROM spam_marks WHERE ticket_id = ?");
  const _decSig = db.prepare("UPDATE spam_signals SET count = count - 1 WHERE kind = ? AND value = ?");
  const _dropSig = db.prepare("DELETE FROM spam_signals WHERE kind = ? AND value = ? AND count <= 0");

  // Lessons loop. Dedup on the distilled sentence (case-insensitive) among rows that
  // are still in play (pending or active); a re-seen lesson is reinforced, not duped.
  const _lessonDupe = db.prepare("SELECT id FROM lessons WHERE lower(lesson) = lower(?) AND status IN ('pending','active') LIMIT 1");
  const _lessonReinforce = db.prepare("UPDATE lessons SET reinforced = reinforced + 1, ts = ? WHERE id = ?");
  const _lessonAdd = db.prepare("INSERT INTO lessons (ts, author, source, scope, tags, lesson, source_thread, status) VALUES (@ts, @author, @source, @scope, @tags, @lesson, @source_thread, 'pending')");
  const _lessonGet = db.prepare("SELECT * FROM lessons WHERE id = ?");
  const _lessonSetStatus = db.prepare("UPDATE lessons SET status = ? WHERE id = ?");
  const _lessonUpdate = db.prepare("UPDATE lessons SET lesson = ?, tags = ?, scope = ? WHERE id = ?");
  // Active lessons visible to a scope: an 'engineer' run sees engineer+both, a 'desk'
  // run sees desk+both. Most-reinforced first, capped (wholesale-while-small; bump the
  // cap or add tag retrieval when the corpus outgrows a single injected block).
  const _lessonsActive = db.prepare("SELECT * FROM lessons WHERE status = 'active' AND scope IN (?, 'both') ORDER BY reinforced DESC, ts DESC LIMIT ?");
  const _lessonBumpApplied = db.prepare("UPDATE lessons SET applied_count = applied_count + 1 WHERE id = ?");
  const _lessonsByStatus = db.prepare("SELECT * FROM lessons WHERE status = ? ORDER BY ts DESC LIMIT ?");

  // Community reply/mention alerts + their 12h/24h SLA state.
  const _getAlert = db.prepare("SELECT * FROM community_alerts WHERE id = ?");
  const _addAlert = db.prepare("INSERT OR IGNORE INTO community_alerts (id, created_at, thread_ts, resolved_at, pinged, payload) VALUES (?, ?, ?, ?, 0, ?)");
  const _openAlerts = db.prepare("SELECT * FROM community_alerts WHERE resolved_at IS NULL ORDER BY created_at");
  const _threadToCommunityId = db.prepare("SELECT id FROM thread_map WHERE source = 'community' AND ts = ? LIMIT 1");
  const _threadToTicketId = db.prepare("SELECT id FROM thread_map WHERE source = 'ticket' AND ts = ? LIMIT 1");
  const _alertByThread = db.prepare("SELECT payload FROM community_alerts WHERE thread_ts = ? ORDER BY created_at DESC LIMIT 1");
  const _resolveAlert = db.prepare("UPDATE community_alerts SET resolved_at = ? WHERE id = ?");
  const _pingAlert = db.prepare("UPDATE community_alerts SET pinged = ? WHERE id = ?");
  const _pruneAlerts = db.prepare("DELETE FROM community_alerts WHERE created_at < ?");
  const hydrateAlert = (r) => {
    if (!r) return undefined;
    let payload = {};
    try { payload = JSON.parse(r.payload || "{}"); } catch {}
    return { ...payload, id: r.id, createdAt: r.created_at, threadTs: r.thread_ts, resolvedAt: r.resolved_at, pinged: r.pinged || 0 };
  };

  return {
    get: (source, id) => { const r = _get.get(source, id); return r ? r.ts : undefined; },
    set: (source, id, ts) => { _set.run(source, id, ts); },
    has: (kind, id) => !!_has.get(kind, id),
    mark: (kind, id) => { _mark.run(kind, id); },
    seenIds: (kind) => _seenIds.all(kind).map((r) => r.id), // e.g. every reply the waitlist thread has posted
    getMeta: (key) => { const r = _getMeta.get(key); return r ? r.value : undefined; },
    setMeta: (key, value) => { _setMeta.run(key, value); },
    addSpamSignal: (kind, value) => { if (value) _addSig.run(kind, String(value), new Date().toISOString()); },
    spamKnown: (kind, value) => { if (!value) return 0; const r = _sig.get(kind, String(value)); return r ? r.count : 0; },
    addSpamMark: (m) => { _addMark.run({ subject: "", body: "", reason: "", category: "", marked_by: "", ts: new Date().toISOString(), domain: "", sender: "", ...m }); },
    spamMarks: () => _marks.all(),
    getSpamMark: (ticketId) => _getMark.get(String(ticketId)) || null,
    removeSpamMark: (ticketId) => _delMark.run(String(ticketId)).changes > 0,
    removeSpamSignal: (kind, value) => { if (!value) return; _decSig.run(kind, String(value)); _dropSig.run(kind, String(value)); },
    getAlert: (id) => hydrateAlert(_getAlert.get(id)),
    addAlert: (alert) => { _addAlert.run(alert.id, alert.createdAt || new Date().toISOString(), alert.threadTs || null, alert.resolvedAt || null, JSON.stringify(alert)); },
    openAlerts: () => _openAlerts.all().map(hydrateAlert),
    // The HubSpot ticket a Slack thread belongs to (its card's thread), or null.
    ticketForThread: (ts) => { if (!ts) return null; const m = _threadToTicketId.get(String(ts)); return m && m.id ? String(m.id) : null; },
    communityPostForThread: (ts) => { if (!ts) return null; const m = _threadToCommunityId.get(ts); if (m && m.id) return String(m.id); const a = _alertByThread.get(ts); if (a && a.payload) { try { const p = JSON.parse(a.payload); if (p.postHash) return String(p.postHash); } catch {} } return null; },
    resolveAlert: (id, ts) => { _resolveAlert.run(ts || new Date().toISOString(), id); },
    setAlertPing: (id, stage) => { _pingAlert.run(stage, id); },
    pruneAlerts: (beforeIso) => { _pruneAlerts.run(beforeIso); },
    // Lessons loop. addLesson returns {id, dup} — dup means an equivalent lesson was
    // reinforced instead of a new row created.
    addLesson: (l) => {
      const lesson = String(l.lesson || "").trim();
      if (!lesson) return { id: null, dup: false };
      const hit = _lessonDupe.get(lesson);
      if (hit) { _lessonReinforce.run(new Date().toISOString(), hit.id); return { id: hit.id, dup: true }; }
      const r = _lessonAdd.run({
        ts: l.ts || new Date().toISOString(), author: l.author || null, source: l.source || null,
        scope: l.scope || "desk", tags: l.tags || null, lesson, source_thread: l.source_thread || null,
      });
      return { id: r.lastInsertRowid, dup: false };
    },
    getLesson: (id) => _lessonGet.get(id),
    setLessonStatus: (id, status) => { _lessonSetStatus.run(status, id); },
    updateLesson: (id, lesson, tags, scope) => { _lessonUpdate.run(lesson, tags, scope, id); },
    activeLessons: (scope, limit = 30) => _lessonsActive.all(scope || "desk", limit),
    bumpLessonApplied: (id) => { _lessonBumpApplied.run(id); },
    lessonsByStatus: (status, limit = 50) => _lessonsByStatus.all(status, limit),
    close: () => db.close(),
  };
}

module.exports = { createStore };
