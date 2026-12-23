"use strict";
// successStore: Success escalations, their decisions and their HubSpot notes (PRD "Digital
// Assistant | Success Escalation Workflow" v1.0, section 9). Its own SQLite file
// (data/success-escalations.db), shared by the server and the CLI.
// - escalations: one row per posted escalation; `version` guards every status change, so a
//   stale or double click can't overwrite a newer decision.
// - decisions: the full history (never updated, only appended).
// - notes: each HubSpot note has a unique key, so a retry never writes it twice.
// - drafts: a preview's data, keyed by the id the modal carries (a modal's metadata is small).
const path = require("path");
const fs = require("fs");

const DB_PATH = () => process.env.SUCCESS_DB_PATH || path.join(__dirname, "..", "data", "success-escalations.db");

const STATUS = {
  pending_review: { label: "Pending review", emoji: "🟡", final: false },
  refund_approved: { label: "Refund approved, pending processing", emoji: "🟢", final: true },
  refund_denied: { label: "Refund denied", emoji: "🔴", final: true },
  more_info: { label: "More info requested", emoji: "🟠", final: false },
  alternative: { label: "Alternative action proposed", emoji: "🔵", final: true },
  // 2026-12-21: downgrade requests (Brandon: support uses Escalate to Success for them too).
  downgrade_approved: { label: "Downgrade approved, pending processing", emoji: "🟢", final: true },
  downgrade_denied: { label: "Downgrade denied", emoji: "🔴", final: true },
};

function openStore(file = DB_PATH()) {
  const Database = require("better-sqlite3");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS escalations (
      id TEXT PRIMARY KEY, ticket_id TEXT, draft_id TEXT UNIQUE, test INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0,
      initiator TEXT, created_at INTEGER, snapshot_at INTEGER,
      target_channel TEXT, message_ts TEXT, permalink TEXT,
      source_channel TEXT, source_ts TEXT, status_ts TEXT, card_channel TEXT, card_ts TEXT,
      customer_email TEXT, contact_id TEXT, matched_ids TEXT, facts TEXT, draft TEXT,
      replaces TEXT, new_reason TEXT, superseded_by TEXT
    );
    CREATE INDEX IF NOT EXISTS escalations_ticket ON escalations(ticket_id, test);
    CREATE TABLE IF NOT EXISTS decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, escalation_id TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, status_from TEXT, status_to TEXT, comment TEXT, category TEXT,
      charge_ref TEXT, amount REAL, currency TEXT, scope TEXT, override_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS notes (
      key TEXT PRIMARY KEY, escalation_id TEXT, ticket_id TEXT, contact_id TEXT, body TEXT,
      status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, last_error TEXT, hubspot_id TEXT, created_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, created_at INTEGER, data TEXT);
  `);
  // 2026-11-25: where an approved refund is done (the Chargebee invoice or the Stripe payment page).
  // 2026-11-26: the amount in words ("the last 3 months", "full $297 minus 5% fee of $14.85").
  const cols = db.prepare("PRAGMA table_info(decisions)").all().map((c) => c.name);
  if (!cols.includes("refund_link")) db.exec("ALTER TABLE decisions ADD COLUMN refund_link TEXT");
  if (!cols.includes("amount_note")) db.exec("ALTER TABLE decisions ADD COLUMN amount_note TEXT");
  // 2026-11-26: where a "Refund and Cancel" cancellation is done (the subscription, or the customer page).
  if (!cols.includes("cancel_link")) db.exec("ALTER TABLE decisions ADD COLUMN cancel_link TEXT");
  if (!cols.includes("cancel_label")) db.exec("ALTER TABLE decisions ADD COLUMN cancel_label TEXT");
  // 2026-11-26: a refund can cover several charges (JSON: ref, link, amount, currency, cancel link and label).
  if (!cols.includes("charges")) db.exec("ALTER TABLE decisions ADD COLUMN charges TEXT");
  // 2026-12-21: a check-mark reaction from Karleigh on a still-open escalation (handled another way) turns its bar blue.
  const ecols = db.prepare("PRAGMA table_info(escalations)").all().map((c) => c.name);
  if (!ecols.includes("checked_by")) db.exec("ALTER TABLE escalations ADD COLUMN checked_by TEXT");
  if (!ecols.includes("checked_at")) db.exec("ALTER TABLE escalations ADD COLUMN checked_at INTEGER");
  // 2026-12-22: decisions written as thread replies (successReplies.js): the newest reply already read, and on a decision
  // where it came from ("thread") and which reply.
  if (!ecols.includes("reply_read_ts")) db.exec("ALTER TABLE escalations ADD COLUMN reply_read_ts TEXT");
  if (!cols.includes("via")) db.exec("ALTER TABLE decisions ADD COLUMN via TEXT");
  if (!cols.includes("via_ts")) db.exec("ALTER TABLE decisions ADD COLUMN via_ts TEXT");
  const row = (r) => (r ? { ...r, facts: r.facts ? JSON.parse(r.facts) : null, draft: r.draft ? JSON.parse(r.draft) : null, matched_ids: r.matched_ids ? JSON.parse(r.matched_ids) : null } : null);

  const api = {
    db,
    saveDraft(id, data, now = Date.now()) {
      db.prepare("INSERT OR REPLACE INTO drafts (id, created_at, data) VALUES (?, ?, ?)").run(id, now, JSON.stringify(data));
      db.prepare("DELETE FROM drafts WHERE created_at < ?").run(now - 7 * 86400000);
    },
    getDraft(id) { const r = db.prepare("SELECT data FROM drafts WHERE id = ?").get(id); return r ? JSON.parse(r.data) : null; },

    // Insert once per preview (draft_id is unique): a double submit returns the first row.
    create(e) {
      const existing = db.prepare("SELECT * FROM escalations WHERE draft_id = ?").get(e.draft_id);
      if (existing) return { created: false, esc: row(existing) };
      db.prepare(`INSERT INTO escalations (id, ticket_id, draft_id, test, status, version, initiator, created_at, snapshot_at, source_channel, source_ts, card_channel, card_ts, customer_email, contact_id, matched_ids, facts, draft, replaces, new_reason)
        VALUES (@id, @ticket_id, @draft_id, @test, 'pending_review', 0, @initiator, @created_at, @snapshot_at, @source_channel, @source_ts, @card_channel, @card_ts, @customer_email, @contact_id, @matched_ids, @facts, @draft, @replaces, @new_reason)`).run({
        ticket_id: null, initiator: null, created_at: Date.now(), snapshot_at: null, source_channel: null, source_ts: null, card_channel: null, card_ts: null, customer_email: null, contact_id: null, replaces: null, new_reason: null, ...e,
        test: e.test ? 1 : 0, matched_ids: JSON.stringify(e.matched_ids || null), facts: JSON.stringify(e.facts || null), draft: JSON.stringify(e.draft || null),
      });
      if (e.replaces) db.prepare("UPDATE escalations SET superseded_by = ? WHERE id = ?").run(e.id, e.replaces);
      return { created: true, esc: api.get(e.id) };
    },
    get(id) { return row(db.prepare("SELECT * FROM escalations WHERE id = ?").get(id)); },
    // The live (not superseded) escalation for a ticket, newest first.
    forTicket(ticketId, test = false) {
      return row(db.prepare("SELECT * FROM escalations WHERE ticket_id = ? AND test = ? AND superseded_by IS NULL ORDER BY created_at DESC LIMIT 1").get(String(ticketId), test ? 1 : 0));
    },
    // Posted escalations still waiting on a decision, newest first (the check-mark sweep reads their reactions).
    openPosted(sinceMs = 0) {
      return db.prepare("SELECT * FROM escalations WHERE status IN ('pending_review', 'more_info') AND message_ts IS NOT NULL AND superseded_by IS NULL AND created_at >= ? ORDER BY created_at DESC").all(sinceMs).map(row);
    },
    // A record whose Slack post failed: drop it so the next click isn't treated as a duplicate.
    remove(id) { db.prepare("DELETE FROM escalations WHERE id = ? AND message_ts IS NULL").run(id); },
    setFields(id, fields) {
      const keys = Object.keys(fields);
      if (!keys.length) return;
      const enc = Object.fromEntries(keys.map((k) => [k, ["facts", "draft", "matched_ids"].includes(k) ? JSON.stringify(fields[k]) : fields[k]]));
      db.prepare(`UPDATE escalations SET ${keys.map((k) => `${k} = @${k}`).join(", ")} WHERE id = @id`).run({ ...enc, id });
    },
    // Change status only if nobody changed it since `version`: { ok, esc } or { ok:false, esc }.
    transition(id, version, toStatus, d, now = Date.now()) {
      const tx = db.transaction(() => {
        const cur = db.prepare("SELECT status, version FROM escalations WHERE id = ?").get(id);
        if (!cur || cur.version !== version) return false;
        db.prepare("UPDATE escalations SET status = ?, version = version + 1 WHERE id = ? AND version = ?").run(toStatus, id, version);
        db.prepare(`INSERT INTO decisions (escalation_id, at, actor, action, status_from, status_to, comment, category, charge_ref, amount, currency, scope, override_reason, refund_link, amount_note, cancel_link, cancel_label, charges, via, via_ts)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, now, d.actor, d.action, cur.status, toStatus, d.comment || null, d.category || null, d.charge_ref || null, d.amount == null ? null : Number(d.amount), d.currency || null, d.scope || null, d.override_reason || null, d.refund_link || null, d.amount_note || null, d.cancel_link || null, d.cancel_label || null, Array.isArray(d.charges) ? JSON.stringify(d.charges) : d.charges || null, d.via || null, d.via_ts || null);
        return true;
      });
      const ok = tx();
      return { ok, esc: api.get(id) };
    },
    decisions(id) { return db.prepare("SELECT * FROM decisions WHERE escalation_id = ? ORDER BY id").all(id); },

    // HubSpot notes: insert once per key; the writer marks them done or failed.
    queueNote({ key, escalation_id, ticket_id, contact_id, body }, now = Date.now()) {
      const r = db.prepare("INSERT OR IGNORE INTO notes (key, escalation_id, ticket_id, contact_id, body, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)").run(key, escalation_id, ticket_id, contact_id || null, body, now);
      return r.changes === 1;
    },
    note(key) { return db.prepare("SELECT * FROM notes WHERE key = ?").get(key) || null; },
    pendingNotes(maxTries = 10) { return db.prepare("SELECT * FROM notes WHERE status = 'pending' AND tries < ? ORDER BY created_at").all(maxTries); },
    markNote(key, { ok, hubspotId = null, error = null }) {
      if (ok) db.prepare("UPDATE notes SET status = 'done', hubspot_id = ?, last_error = NULL, tries = tries + 1 WHERE key = ?").run(hubspotId, key);
      else db.prepare("UPDATE notes SET tries = tries + 1, last_error = ? WHERE key = ?").run(String(error || "").slice(0, 300), key);
    },
    close() { db.close(); },
  };
  return api;
}

module.exports = { openStore, STATUS, DB_PATH };
