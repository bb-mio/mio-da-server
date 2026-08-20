// Persistence for the weekly pipeline. Opens the SAME state.db the support
// server uses (WAL mode → safe concurrent access from these separate processes)
// and owns its own tables. It also reads/writes the shared `meta` table, which
// is how the drafter hands approved answers to the live server's Bolt handlers.
const path = require("path");
const Database = require("better-sqlite3");

function defaultDbPath() {
  return process.env.STORE_PATH || path.join(__dirname, "..", "..", "data", "state.db");
}

function createWeeklyStore(file) {
  const db = new Database(file || defaultDbPath());
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_tickets (
      day TEXT, ticket_id TEXT, subject TEXT, stage TEXT, url TEXT, last_modified TEXT,
      PRIMARY KEY (day, ticket_id));
    CREATE TABLE IF NOT EXISTS daily_slack (
      day TEXT, ts TEXT PRIMARY KEY, channel TEXT, text TEXT, permalink TEXT, thread_ts TEXT);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `);

  const upTicket = db.prepare(`INSERT OR REPLACE INTO daily_tickets
    (day,ticket_id,subject,stage,url,last_modified)
    VALUES (@day,@ticket_id,@subject,@stage,@url,@last_modified)`);
  const upSlack = db.prepare(`INSERT OR REPLACE INTO daily_slack
    (day,ts,channel,text,permalink,thread_ts)
    VALUES (@day,@ts,@channel,@text,@permalink,@thread_ts)`);
  const selTickets = db.prepare(`SELECT * FROM daily_tickets WHERE day BETWEEN ? AND ? ORDER BY day, last_modified DESC`);
  const selSlack = db.prepare(`SELECT * FROM daily_slack WHERE day BETWEEN ? AND ? ORDER BY day, ts`);
  const getMeta = db.prepare(`SELECT value FROM meta WHERE key = ?`);
  const setMeta = db.prepare(`INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)`);

  return {
    db,
    upsertTicket: (r) => upTicket.run(r),
    upsertSlack: (r) => upSlack.run(r),
    getWeek: (fromDay, toDay) => ({
      tickets: selTickets.all(fromDay, toDay),
      slack: selSlack.all(fromDay, toDay),
    }),
    getMeta: (k) => { const r = getMeta.get(k); return r ? r.value : null; },
    setMeta: (k, v) => setMeta.run(k, v),
    close: () => db.close(),
  };
}

module.exports = { createWeeklyStore, defaultDbPath };
