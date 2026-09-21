// Mio DA Dashboard — a small READ-ONLY usage dashboard for the Digital Assistant.
//
// Runs as a native Node service on the Air (launchd-managed sibling to the DA),
// binds to 127.0.0.1 only (reached via SSH tunnel — prompts/replies contain
// customer data, so it never touches the network). Zero external deps beyond
// better-sqlite3, which already lives in the parent server's node_modules.
//
// The DB is opened READ-ONLY: the connection physically refuses writes, so this
// dashboard can never mutate the DA's state.db. It reads the SAME live file the
// server writes (WAL mode → readers see committed data), so stats are current.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Database = require("better-sqlite3");

const PORT = Number(process.env.DASH_PORT || 8790);
const HOST = process.env.DASH_HOST || "127.0.0.1";
const DB_FILE = process.env.USAGE_DB || path.join(__dirname, "..", "data", "state.db");
const PUBLIC = path.join(__dirname, "public");

// Optional HTTP Basic Auth. Enabled only when DASH_PASS is set (in the plist).
// The tailnet is shared with other users' devices, so this keeps the customer
// data in prompts/replies behind a password. Traffic rides the WireGuard tunnel,
// so the credential is encrypted in transit even though it's plain HTTP.
const AUTH_USER = process.env.DASH_USER || "brandon";
const AUTH_PASS = process.env.DASH_PASS || "";
const EXPECTED_AUTH = AUTH_PASS ? "Basic " + Buffer.from(`${AUTH_USER}:${AUTH_PASS}`).toString("base64") : null;
function authed(req, res) {
  if (!EXPECTED_AUTH) return true; // auth disabled
  const got = Buffer.from(req.headers.authorization || "");
  const exp = Buffer.from(EXPECTED_AUTH);
  if (got.length === exp.length && crypto.timingSafeEqual(got, exp)) return true;
  res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Mio DA Dashboard"', "content-type": "text/plain" });
  res.end("Authentication required");
  return false;
}

const db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
db.pragma("busy_timeout = 3000");

const all = (sql, ...args) => db.prepare(sql).all(...args);
const one = (sql, ...args) => db.prepare(sql).get(...args);
const metaVal = (key) => { const r = one("SELECT value FROM meta WHERE key = ?", key); return r ? r.value : null; };
const cutoffIso = (days) => new Date(Date.now() - Number(days) * 86400000).toISOString();
const toolsFor = (id) => { try { return JSON.parse(metaVal("tools:uid:" + id) || "null"); } catch { return null; } };
const toolCount = (id) => { const t = toolsFor(id); return t ? Object.values(t).reduce((a, b) => a + b, 0) : 0; };

// Channel id → friendly name. The Slack app has no channels:read scope, so the
// dashboard can't resolve these live — this is a static map (Brandon, 2026-08-20:
// "rename the channel to its name"). Ids sourced from the DA's own .env channel
// vars. Extend/correct without a code edit by dropping a channel-names.json here
// ({"C0…":"#name"}); it merges over these defaults.
const CHANNEL_NAMES = {
  C0BER0XHD2S: "#mio-digital-assistant",  // SLACK_TICKET_CHANNEL (tickets / Run DA / Success Bot)
  C09RU3EAJCF: "#mio-community-alerts",    // SLACK_COMMUNITY_CHANNEL (community watcher / Ask DA)
  C069EHJBV8W: "#support-spy",            // SUPPORT_SPY_CHANNEL
  directmessage: "DM",
};
try {
  const f = path.join(__dirname, "channel-names.json");
  if (fs.existsSync(f)) Object.assign(CHANNEL_NAMES, JSON.parse(fs.readFileSync(f, "utf8")));
} catch {}
// Show the name if we know it; otherwise leave the raw id so nothing is hidden.
const channelName = (id) => (id ? (CHANNEL_NAMES[id] || id) : id);

// ---- API handlers -------------------------------------------------------

function overview(days) {
  const c = cutoffIso(days);
  const total = one("SELECT COUNT(*) n FROM usage WHERE ts >= ?", c).n;
  const byDay = all("SELECT substr(ts,1,10) day, COUNT(*) c FROM usage WHERE ts >= ? GROUP BY day ORDER BY day", c);
  const byAction = all(`SELECT action, COUNT(*) c, ROUND(AVG(duration_ms)) avg_ms,
      SUM(CASE WHEN duration_ms IS NOT NULL THEN 1 ELSE 0 END) timed,
      SUM(CASE WHEN status='error' THEN 1 ELSE 0 END) errors
    FROM usage WHERE ts >= ? GROUP BY action ORDER BY c DESC`, c);
  const byMode = all("SELECT COALESCE(mode,'(none)') mode, COUNT(*) c FROM usage WHERE ts >= ? GROUP BY mode ORDER BY c DESC", c);
  const byModel = all("SELECT COALESCE(model,'(unrecorded)') model, COUNT(*) c FROM usage WHERE ts >= ? GROUP BY model ORDER BY c DESC", c);
  const byUser = all("SELECT COALESCE(user_name,'(unknown)') user, COUNT(*) c FROM usage WHERE ts >= ? GROUP BY user ORDER BY c DESC LIMIT 12", c);
  const byStatus = all("SELECT COALESCE(status,'(none)') status, COUNT(*) c FROM usage WHERE ts >= ? GROUP BY status ORDER BY c DESC", c);
  const timed = one("SELECT COUNT(duration_ms) n, ROUND(AVG(duration_ms)) avg FROM usage WHERE ts >= ?", c);
  const fallbacks = one("SELECT SUM(CASE WHEN fallback_tier IS NOT NULL AND fallback_tier > 0 THEN 1 ELSE 0 END) n FROM usage WHERE ts >= ?", c).n || 0;
  const errors = one("SELECT COUNT(*) n FROM usage WHERE ts >= ? AND status='error'", c).n;
  return {
    total, byDay, byAction, byMode, byModel, byUser, byStatus,
    avgMs: timed.avg || 0, timedRows: timed.n || 0,
    fallbacks, errors,
    durationCoverage: total ? Math.round((timed.n / total) * 100) : 0,
  };
}

function requests(days) {
  const c = cutoffIso(days);
  // Group near-identical prompts by a normalized 90-char prefix; keep one
  // representative prompt + its span of actions.
  const topPrompts = all(`SELECT MIN(prompt) sample, COUNT(*) c,
      GROUP_CONCAT(DISTINCT action) actions
    FROM usage WHERE prompt IS NOT NULL AND prompt != '' AND ts >= ?
    GROUP BY lower(substr(trim(prompt),1,90)) ORDER BY c DESC LIMIT 25`, c);
  const byActionMode = all("SELECT action, COALESCE(mode,'(none)') mode, COUNT(*) c FROM usage WHERE ts >= ? GROUP BY action, mode ORDER BY c DESC LIMIT 30", c);
  return { topPrompts, byActionMode };
}

function history({ limit, offset, q, action, days }) {
  const wh = [], args = [];
  if (days) { wh.push("ts >= ?"); args.push(cutoffIso(days)); }
  if (action) { wh.push("action = ?"); args.push(action); }
  if (q) { wh.push("(prompt LIKE ? OR user_name LIKE ? OR channel LIKE ?)"); args.push("%" + q + "%", "%" + q + "%", "%" + q + "%"); }
  const where = wh.length ? "WHERE " + wh.join(" AND ") : "";
  const total = one(`SELECT COUNT(*) n FROM usage ${where}`, ...args).n;
  const rows = all(`SELECT id, ts, action, mode, user_name, channel, thread_ts,
      substr(prompt,1,180) prompt, length(prompt) prompt_len,
      duration_ms, model, fallback_tier, status,
      (EXISTS(SELECT 1 FROM meta m WHERE m.key='transcript:'||thread_ts)
        OR EXISTS(SELECT 1 FROM meta m WHERE m.key='draft:'||thread_ts)) has_reply
    FROM usage ${where} ORDER BY ts DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  for (const r of rows) { r.tool_count = toolCount(r.id); r.channel = channelName(r.channel); }
  return { total, rows, limit, offset };
}

function invocation(id) {
  const row = one("SELECT * FROM usage WHERE id = ?", id);
  if (!row) return null;
  row.channel = channelName(row.channel);
  const tt = row.thread_ts;
  const reply = {
    transcript: tt ? metaVal("transcript:" + tt) : null,
    draft: tt ? metaVal("draft:" + tt) : null,
    plan: tt ? metaVal("plan:" + tt) : null,
  };
  return { row, reply, tools: toolsFor(id) };
}

function toolsAgg(days) {
  const c = cutoffIso(days);
  // Sum the per-run tool tallies (captured going forward) across invocations in range.
  const ids = all("SELECT id FROM usage WHERE ts >= ?", c).map((r) => r.id);
  const tally = {};
  let runsWithTools = 0, totalCalls = 0;
  for (const id of ids) {
    const t = toolsFor(id);
    if (!t) continue;
    runsWithTools++;
    for (const [name, n] of Object.entries(t)) { tally[name] = (tally[name] || 0) + n; totalCalls += n; }
  }
  const tools = Object.entries(tally).map(([name, c2]) => ({ name, count: c2 })).sort((a, b) => b.count - a.count);
  return { tools, runsWithTools, totalCalls, runsInRange: ids.length };
}

// ---- HTTP plumbing ------------------------------------------------------

const CT = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json" };
function sendJson(res, obj, code = 200) { const b = JSON.stringify(obj); res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(b) }); res.end(b); }
function sendFile(res, fp) {
  fs.readFile(fp, (err, buf) => {
    if (err) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "content-type": CT[path.extname(fp)] || "application/octet-stream" });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  if (!authed(req, res)) return;
  const url = new URL(req.url, "http://" + HOST);
  const p = url.pathname;
  const days = Math.min(365, Math.max(1, Number(url.searchParams.get("days") || 30)));
  try {
    if (p === "/api/overview") return sendJson(res, overview(days));
    if (p === "/api/requests") return sendJson(res, requests(days));
    if (p === "/api/tools") return sendJson(res, toolsAgg(days));
    if (p === "/api/history") return sendJson(res, history({
      limit: Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50))),
      offset: Math.max(0, Number(url.searchParams.get("offset") || 0)),
      q: (url.searchParams.get("q") || "").trim(),
      action: (url.searchParams.get("action") || "").trim(),
      days: url.searchParams.get("days") ? days : 0,
    }));
    if (p.startsWith("/api/invocation/")) {
      const id = Number(p.split("/").pop());
      const inv = invocation(id);
      return inv ? sendJson(res, inv) : sendJson(res, { error: "not found" }, 404);
    }
    // static
    if (p === "/") return sendFile(res, path.join(PUBLIC, "index.html"));
    const safe = path.normalize(p).replace(/^(\.\.[/\\])+/, "");
    const fp = path.join(PUBLIC, safe);
    if (fp.startsWith(PUBLIC) && fs.existsSync(fp) && fs.statSync(fp).isFile()) return sendFile(res, fp);
    res.writeHead(404); res.end("not found");
  } catch (e) {
    sendJson(res, { error: e.message }, 500);
  }
});

// Bind with retry: when HOST is the NetBird overlay IP, the interface may not
// exist yet at boot (NetBird connects a moment after login). Rather than
// crash-loop, retry the bind until the address is available.
function start() { server.listen(PORT, HOST); }
server.on("listening", () => {
  console.log(new Date().toISOString(), `[dashboard] listening on http://${HOST}:${PORT} (db: ${DB_FILE}, read-only)`);
});
server.on("error", (e) => {
  if (e.code === "EADDRNOTAVAIL" || e.code === "EADDRINUSE") {
    console.log(new Date().toISOString(), `[dashboard] bind ${HOST}:${PORT} not ready (${e.code}) — retrying in 5s`);
    setTimeout(start, 5000);
  } else {
    console.log(new Date().toISOString(), `[dashboard] fatal: ${e.message}`);
    process.exit(1);
  }
});
start();
