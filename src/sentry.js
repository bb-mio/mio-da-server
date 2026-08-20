// Read-only Sentry triage for the DA. Resolves an error identifier (trace id,
// short id, issue URL, numeric id, or free text) to its issue + latest stack
// trace, so a "there's a 500" ticket becomes a concrete diagnosis the DA can
// summarize and route. READ-ONLY: it only GETs from the Sentry API. Token comes
// from SENTRY_AUTH_TOKEN in .env (piped from KibanaToolUI/.env); org defaults to
// searchie-inc (SENTRY_ORG to override). Self-contained — no SDK.
//
//   node src/sentry.js <trace-id | SEARCHIE-INC-XXX | issue-url | numeric-id | search terms>

require("./env");
const https = require("https");
const TOKEN = process.env.SENTRY_AUTH_TOKEN;
const ORG = process.env.SENTRY_ORG || "searchie-inc";

function api(path) {
  return new Promise((res, rej) => {
    const r = https.request({ host: "sentry.io", path: "/api/0" + path, headers: { Authorization: "Bearer " + TOKEN, "user-agent": "mio-da/1.0", accept: "application/json" } },
      (x) => { let d = ""; x.on("data", c => d += c); x.on("end", () => res({ status: x.statusCode, body: d })); });
    r.on("error", rej); r.end();
  });
}
async function j(path) { const r = await api(path); if (r.status < 200 || r.status >= 300) throw new Error(`${path} → ${r.status}: ${r.body.slice(0, 160)}`); return JSON.parse(r.body); }

async function resolveIssueIds(id) {
  id = String(id).trim();
  let m = id.match(/issues\/(\d+)/); if (m) return [m[1]];               // full issue URL
  if (/^\d{6,}$/.test(id)) return [id];                                  // numeric issue id
  if (/^[0-9a-f]{32}$/i.test(id)) return (await j(`/organizations/${ORG}/issues/?query=${encodeURIComponent("trace:" + id)}&limit=5`)).map(i => i.id); // trace id
  return (await j(`/organizations/${ORG}/issues/?query=${encodeURIComponent(id)}&limit=5`)).map(i => i.id); // short id or free text
}
function stackFrom(ev) {
  const exc = (ev.entries || []).find(e => e.type === "exception");
  if (!exc) return "";
  const vals = (exc.data && exc.data.values) || []; const v = vals[vals.length - 1] || {};
  const out = [`  ${v.type || ""}: ${(v.value || "").slice(0, 200)}`];
  const frames = ((v.stacktrace && v.stacktrace.frames) || []).filter(f => f.inApp);
  frames.slice(-6).forEach(f => out.push(`    at ${f.function || "?"} (${f.filename || f.module || "?"}:${f.lineNo || "?"})`));
  return out.join("\n");
}
(async () => {
  if (!TOKEN) { console.error("sentry: no SENTRY_AUTH_TOKEN in env/.env — add a read-only Sentry token to ~/mio-da-server/.env"); process.exit(2); }
  const arg = process.argv.slice(2).join(" ");
  if (!arg) { console.error("usage: node sentry.js <trace-id | SEARCHIE-INC-XXX | issue-url | numeric-id | search terms>"); process.exit(1); }
  const ids = await resolveIssueIds(arg);
  if (!ids.length) { console.log("no Sentry issue matched: " + arg); return; }
  for (const id of ids.slice(0, 3)) {
    const iss = await j(`/issues/${id}/`);
    console.log(`\n● ${iss.shortId}  ${iss.title}`);
    console.log(`  culprit: ${iss.culprit || "?"} | level: ${iss.level} | count: ${iss.count} | users: ${iss.userCount}`);
    console.log(`  first: ${(iss.firstSeen || "").slice(0, 10)}  last: ${(iss.lastSeen || "").slice(0, 10)}  status: ${iss.status}`);
    if (iss.metadata && iss.metadata.value) console.log(`  value: ${String(iss.metadata.value).slice(0, 180)}`);
    console.log(`  link: ${iss.permalink || `https://${ORG}.sentry.io/issues/${id}/`}`);
    try {
      const ev = await j(`/issues/${id}/events/latest/`);
      const rel = (ev.release && ev.release.version) || ((ev.tags || []).find(t => t.key === "release") || {}).value;
      if (rel) console.log(`  release: ${rel}`);
      const url = ((ev.tags || []).find(t => t.key === "url") || {}).value; if (url) console.log(`  url: ${url}`);
      const st = stackFrom(ev); if (st) console.log("  stack (in-app):\n" + st);
    } catch (e) { console.log("  (latest event unavailable: " + e.message + ")"); }
  }
})().catch(e => { console.log("sentry error: " + e.message); process.exit(1); });
