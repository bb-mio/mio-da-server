// One-shot: rebuild usage history from data/server.log so the first weekly report
// has real weeks in it instead of starting from zero.
//
// The log only carries what was printed at invocation time — who, when, which mode,
// and a truncated prompt. Outcome and duration were never logged, so backfilled rows
// are marked origin='backfill' with status='unknown' and the report counts them
// separately rather than pretending they were successes.
//
//   node src/backfillUsage.js [--dry]

require("./env");

const fs = require("fs");
const path = require("path");
const usage = require("./usage");

const LOG = process.env.SERVER_LOG || path.join(__dirname, "..", "data", "server.log");
const DRY = process.argv.includes("--dry");

// ts is always the first token: 2026-08-03T20:36:55.618Z
const TS = "^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z) ";

const PATTERNS = [
  // /mio-da from U01J778ALH1 [answer]: can a hub use a custom domain?
  { re: new RegExp(TS + "\\/mio-da from (\\S+) \\[([^\\]]+)\\]: ?(.*)$"),
    map: (m) => ({ source: "slash", action: "/mio-da", user_id: m[2], mode: m[3], prompt: m[4] }) },
  // app_mention from U07EHN238HZ on 1785335135.310639 [answer]: investigate
  { re: new RegExp(TS + "app_mention from (\\S+) on (\\S+) \\[([^\\]]+)\\](?: \\(resume [^)]*\\))?: ?(.*)$"),
    map: (m) => ({ source: "mention", action: "app_mention", user_id: m[2], thread_ts: m[3], mode: m[4], prompt: m[5] }) },
  // ask_mio_va shortcut from U123 on thread 1785...
  { re: new RegExp(TS + "ask_mio_va shortcut from (\\S+) on thread (\\S+)"),
    map: (m) => ({ source: "shortcut", action: "ask_mio_va", user_id: m[2], thread_ts: m[3], mode: "answer" }) },
  // va_build approved by U123 for thread 1785...
  { re: new RegExp(TS + "va_build approved by (\\S+) for thread (\\S+)"),
    map: (m) => ({ source: "button", action: "va_build", user_id: m[2], thread_ts: m[3], mode: "execute" }) },
  // va_draft for thread 1785... / va_replicate for thread 1785...
  { re: new RegExp(TS + "va_(draft|replicate) for thread (\\S+)"),
    map: (m) => ({ source: "button", action: `va_${m[2]}`, thread_ts: m[3], mode: m[2] }) },
  // va_add_ctx re-run [draft] for thread 1785...
  { re: new RegExp(TS + "va_add_ctx re-run \\[([^\\]]+)\\] for thread (\\S+)"),
    map: (m) => ({ source: "button", action: "va_add_ctx", mode: m[2], thread_ts: m[3] }) },
  // da_investigate spawned for thread 1785...
  { re: new RegExp(TS + "da_investigate spawned for thread (\\S+)"),
    map: (m) => ({ source: "button", action: "da_investigate", thread_ts: m[2], mode: "engineer" }) },
  // Ask DA clicked on community thread 1785...
  { re: new RegExp(TS + "Ask DA clicked on community thread (\\S+)"),
    map: (m) => ({ source: "community", action: "ask_da", thread_ts: m[2], mode: "community" }) },
];

function parseLine(line) {
  for (const p of PATTERNS) {
    const m = line.match(p.re);
    if (m) return { ts: m[1], ...p.map(m) };
  }
  return null;
}

function main() {
  if (!fs.existsSync(LOG)) {
    console.log(`no log at ${LOG} — nothing to backfill`);
    return;
  }
  // The log has some binary noise in it (a stray control byte from an old run),
  // so read as latin1 and split on newlines rather than trusting utf8 decoding.
  const lines = fs.readFileSync(LOG, "latin1").split(/\r?\n/);
  const rows = [];
  for (const line of lines) {
    const r = parseLine(line);
    if (r) rows.push(r);
  }

  let inserted = 0, skipped = 0;
  for (const r of rows) {
    // Re-running the backfill must not double-count.
    if (usage.hasBackfill(r.ts, r.action, r.user_id || null)) { skipped++; continue; }
    if (!DRY) {
      usage.record({ ...r, status: "unknown", origin: "backfill" });
    }
    inserted++;
  }

  const byAction = {};
  for (const r of rows) byAction[r.action] = (byAction[r.action] || 0) + 1;
  console.log(`${DRY ? "[dry] " : ""}parsed ${rows.length} invocation(s) from ${LOG}`);
  console.log(`  inserted ${inserted}, skipped ${skipped} already-backfilled`);
  for (const [a, n] of Object.entries(byAction).sort((x, y) => y[1] - x[1])) console.log(`  ${a}: ${n}`);
  if (rows.length) console.log(`  range ${rows[0].ts} .. ${rows[rows.length - 1].ts}`);
}

main();
usage.close();
