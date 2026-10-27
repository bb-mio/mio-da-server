// cloudflareWatch — is Cloudflare breaking our clients' custom-domain hubs? (Brandon, 2026-10-27:
// "What about CloudFlare as a watcher? That's an important one.")
//
// membership.io's own hosts (app., hub-xxxx., custom subdomains, ingress.) are served by our nginx
// directly; Cloudflare is NOT in front of them. Every V2 CUSTOM DOMAIN is: the client's own
// Cloudflare zone proxies it to ingress.membership.io (and V3 custom domains use Cloudflare for
// SaaS). So a Cloudflare problem shows up as members of custom-domain hubs not getting in.
//
// Every 5 minutes (launchd com.mioda.cloudflare-watch), two signals:
//   1. OUR TEST HUBS: 8 Enterprise clients' custom domains, each on its own Cloudflare zone, are
//      requested (headers only, no JavaScript, so their analytics never count it). Two checks in a
//      row with 2+ failing (timeout, 5xx, Cloudflare 52x) = members are affected.
//   2. CLOUDFLARE'S STATUS: an incident on the services our clients use (CDN/Cache, SSL provisioning,
//      SSL for SaaS, DNS, dashboard, API), or 15+ North American locations down twice in a row.
//      Single-location outages and maintenance are routine there (5 of 63 NA down on an ordinary
//      morning, 2026-10-27) and ignored.
// Alerts post in #mio-digital-assistant: one message per episode, updates in its thread, an all-
// clear at the end. When our hubs fail but Cloudflare says nothing, Grok searches X and the web
// for early reports (src/grok.js) and adds what it finds to the thread.
//
//   node src/cloudflareWatch.js run [--dry-run]   the 5-minute check
//   node src/cloudflareWatch.js check [domain]    right now: Cloudflare + the test hubs (+ a domain)
require("./env");
const path = require("path");
// Node gives each address 250 ms to connect before calling it ETIMEDOUT; from the Air that fails
// real hubs in under 300 ms (hub.askmethod.com, 2026-10-27). The DA's other tools pass 5000.
try { require("net").setDefaultAutoSelectFamilyAttemptTimeout(5000); } catch {}

const ROOT = path.join(__dirname, "..");
const TARGET = process.env.CF_WATCH_CHANNEL || "C0BER0XHD2S"; // #mio-digital-assistant
const STATUS_URL = "https://www.cloudflarestatus.com/api/v2/summary.json";
const DOMAINS = (process.env.CF_WATCH_DOMAINS || [
  "members.mazartacademy.com",          // MazArt Academy
  "community.betweenthesefourwalls.com", // Tired Dad
  "campus.therestorationmastermind.com", // Albiware
  "hub.askmethod.com",                  // Ask Method
  "alliance.mantalks.com",              // ManTalks
  "plus.amyporterfield.com",            // Team Porterfield
  "apmembership.com",                   // Hay House
  "ue-fund.becomecgpro.com",            // CG Pro
].join(",")).split(",").map((d) => d.trim()).filter(Boolean);
const SERVICES = ["CDN/Cache", "SSL Certificate Provisioning", "SSL for SaaS Provisioning", "Authoritative DNS", "DNS Updates", "Dashboard", "API"];
const SERVICE_WORDS = /\b(ssl|tls|certificate|cdn|cach(e|ing)|dns|custom hostname|ssl for saas|52\d|5xx|origin)\b/i;
const NA_DOWN = Number(process.env.CF_WATCH_NA_DOWN || 15);
const MIN_FAILING = Number(process.env.CF_WATCH_MIN_FAILING || 2);
const UA = "Mozilla/5.0 (Macintosh) membership.io-uptime-check";
const log = (...a) => console.log(new Date().toISOString(), "[cloudflare-watch]", ...a);

// ── pure ─────────────────────────────────────────────────────────────────────
// Cloudflare's summary → what matters to us.
function assess(summary) {
  const comps = (summary && summary.components) || [];
  const groups = Object.fromEntries(comps.filter((c) => c.group).map((g) => [g.id, g.name]));
  const services = comps.filter((c) => SERVICES.includes(c.name));
  const servicesDown = services.filter((c) => c.status !== "operational" && c.status !== "under_maintenance");
  const na = comps.filter((c) => !c.group && groups[c.group_id] === "North America");
  const naDown = na.filter((c) => c.status === "major_outage");
  const incidents = ((summary && summary.incidents) || []).filter((i) => {
    if (i.impact === "none" || i.impact === "maintenance") return false;
    const names = (i.components || []).map((c) => c.name);
    return names.some((n) => SERVICES.includes(n)) || (!names.length && SERVICE_WORDS.test(i.name));
  }).map((i) => ({ id: i.id, name: i.name, status: i.status, impact: i.impact, link: i.shortlink || `https://www.cloudflarestatus.com/incidents/${i.id}`,
    update: String(((i.incident_updates || [])[0] || {}).body || "").replace(/\s+/g, " ").slice(0, 300) }));
  return { overall: (summary && summary.status && summary.status.description) || "unknown", servicesDown: servicesDown.map((c) => `${c.name} (${c.status.replace(/_/g, " ")})`),
    naDown: naDown.length, naTotal: na.length, incidents };
}

// One test hub's response → ok or not, and why. 2xx-4xx is the hub answering (a 302 to its login is
// normal; 403 is a bot block, 404 a domain-setting problem on one hub, not an outage).
function verdict(r) {
  if (r.error) return { ...r, ok: false, why: /abort|timeout/i.test(r.error) ? "timed out" : r.error };
  if (r.code >= 500) return { ...r, ok: false, why: r.code >= 520 && r.code <= 530 ? `Cloudflare ${r.code}` : `HTTP ${r.code}` };
  return { ...r, ok: true, why: `HTTP ${r.code}` };
}

// The next state and what to post. state: { failPolls, failSince, okPolls, naPolls, episode, incidents }.
function decide(prev, { cf, probes, now = Date.now() }) {
  const s = { failPolls: 0, okPolls: 0, naPolls: 0, episode: null, incidents: {}, ...prev };
  const failing = probes.filter((p) => !p.ok);
  const actions = [];
  s.failPolls = failing.length >= MIN_FAILING ? s.failPolls + 1 : 0;
  if (s.failPolls === 1) s.failSince = now; // an outage is timed from its first failed check
  s.okPolls = failing.length === 0 ? s.okPolls + 1 : 0;
  s.naPolls = cf && cf.naDown >= NA_DOWN ? s.naPolls + 1 : 0;

  // Our hubs failing: the episode that matters most.
  if (!s.episode && s.failPolls >= 2) {
    s.episode = { openedAt: s.failSince != null ? s.failSince : now, failing: failing.map((p) => p.domain) };
    actions.push({ type: "open", failing, cf, total: probes.length, grok: !(cf && (cf.incidents.length || cf.servicesDown.length)) });
  } else if (s.episode && s.okPolls >= 2) {
    actions.push({ type: "resolve", episode: s.episode, minutes: Math.round((now - s.episode.openedAt) / 60000), total: probes.length });
    s.episode = null;
  } else if (s.episode) {
    const was = [...s.episode.failing].sort().join(","), is = failing.map((p) => p.domain).sort().join(",");
    if (is && is !== was) { s.episode.failing = failing.map((p) => p.domain); actions.push({ type: "update", episode: s.episode, failing, total: probes.length }); }
  }

  // Cloudflare's own incidents on services our clients use: one message each, updates in its thread.
  const seen = { ...s.incidents };
  for (const i of (cf && cf.incidents) || []) {
    const had = seen[i.id];
    if (!had) actions.push({ type: "incident", incident: i, probes });
    else if (had.status !== i.status) actions.push({ type: "incident-update", incident: i, ts: had.ts });
    seen[i.id] = { ...(had || {}), status: i.status, name: i.name, link: i.link };
  }
  for (const [id, had] of Object.entries(seen)) {
    if (!((cf && cf.incidents) || []).some((i) => i.id === id) && cf) { actions.push({ type: "incident-resolved", id, had }); delete seen[id]; }
  }
  s.incidents = seen;
  if (s.naPolls === 2) actions.push({ type: "na", cf, probes });
  return { state: s, actions };
}

const hubsLine = (probes) => {
  const bad = probes.filter((p) => !p.ok);
  return bad.length ? `${bad.length} of ${probes.length} test hubs failing: ${bad.map((p) => `${p.domain} (${p.why})`).join(", ")}` : `all ${probes.length} test hubs loading`;
};
const cfLine = (cf) => !cf ? "Cloudflare's status page didn't answer." :
  `Cloudflare: ${cf.overall}${cf.servicesDown.length ? `; ${cf.servicesDown.join(", ")}` : ""}${cf.incidents.length ? `; ${cf.incidents.map((i) => `<${i.link}|${i.name}> (${i.impact}, ${i.status})`).join("; ")}` : "; no incident on the services our clients use"}.`;
const SCOPE = "Only hubs on a client's own custom domain go through Cloudflare; hubs on *.membership.io don't.";

function messageFor(a) {
  switch (a.type) {
    case "open": return `🔴 *Custom-domain hubs aren't loading* (${a.failing.length} of ${a.total} test hubs, two checks in a row).\n${a.failing.map((p) => `• ${p.domain}: ${p.why}`).join("\n")}\n${cfLine(a.cf)}\n${SCOPE} Members of affected hubs may see timeouts or Cloudflare error pages; tickets saying "my hub is down" likely come from this.`;
    case "update": return `🔴 Still failing: ${a.failing.map((p) => `${p.domain} (${p.why})`).join(", ")} (${a.failing.length} of ${a.total}).`;
    case "resolve": return `✅ *Resolved:* all ${a.total} test hubs load again, after about ${a.minutes} min.`;
    case "incident": return `🟡 *Cloudflare incident:* <${a.incident.link}|${a.incident.name}> (${a.incident.impact}, ${a.incident.status}).\n${a.incident.update ? `> ${a.incident.update}\n` : ""}Our side: ${hubsLine(a.probes)}. ${SCOPE}`;
    case "incident-update": return `🟡 Cloudflare now says *${a.incident.status}*: ${a.incident.update || a.incident.name}`;
    case "incident-resolved": return `✅ Cloudflare closed <${a.had.link}|${a.had.name}>.`;
    case "na": return `🟡 *Cloudflare: ${a.cf.naDown} of ${a.cf.naTotal} North American locations down* (two checks in a row). Our side: ${hubsLine(a.probes)}. ${SCOPE}`;
    default: return "";
  }
}

// ── io ───────────────────────────────────────────────────────────────────────
async function fetchStatus() {
  try { const r = await fetch(STATUS_URL, { signal: AbortSignal.timeout(15000) }); return assess(await r.json()); } catch (e) { log(`status page: ${e.message}`); return null; }
}
async function probe(domain) {
  const t0 = Date.now();
  try {
    const r = await fetch(`https://${domain}/`, { method: "GET", redirect: "manual", headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
    try { await r.body?.cancel(); } catch {}
    return verdict({ domain, code: r.status, ms: Date.now() - t0, cf: !!r.headers.get("cf-ray") });
  } catch (e) { return verdict({ domain, error: e.name === "TimeoutError" ? "timeout" : (e.cause && e.cause.code) || e.message, ms: Date.now() - t0 }); }
}
// A failed test is tried once more after 3 s before it counts: one dropped request isn't an outage.
const probeOnce = async (d) => { const r = await probe(d); if (r.ok) return r; await new Promise((x) => setTimeout(x, 3000)); return probe(d); };
const probeAll = (domains = DOMAINS) => Promise.all(domains.map(probeOnce));
function store() { const { createStore } = require("./store"); return createStore(process.env.STORE_PATH || path.join(ROOT, "data", "state.db")); }

async function run({ dryRun = false } = {}) {
  const st = store();
  const prev = JSON.parse(st.getMeta("cfwatch:state") || "{}");
  const [cf, probes] = await Promise.all([fetchStatus(), probeAll()]);
  const { state, actions } = decide(prev, { cf, probes });
  log(`${hubsLine(probes)}; ${cf ? `${cf.overall}, ${cf.incidents.length} relevant incident(s), NA down ${cf.naDown}/${cf.naTotal}` : "status page down"}${actions.length ? `; actions: ${actions.map((a) => a.type).join(",")}` : ""}`);
  const slack = dryRun ? null : require("./slackClient").createSlackClient({ channel: TARGET });
  const post = async (text, thread_ts) => { if (dryRun) { console.log(`[dry-run]${thread_ts ? ` (thread ${thread_ts})` : ""} ${text}`); return { ts: `dry-${Date.now()}` }; } return slack.post({ text, thread_ts, unfurl: false }); };
  for (const a of actions) {
    try {
      if (a.type === "open") {
        const m = await post(messageFor(a)); state.episode.ts = m.ts;
        if (a.grok) {
          const g = await require("./grok").search("Are people reporting Cloudflare problems in the last 30 minutes (sites timing out, 52x errors, SSL errors)? Check X posts and outage trackers. Only report reports from the last hour.", { timeoutMs: 120000 });
          await post(g.error ? `Grok couldn't check X: ${g.error}` : `🔎 *Grok, early reports on X and the web:*\n${g.text}`, m.ts);
        }
      } else if (a.type === "update") await post(messageFor(a), a.episode.ts);
      else if (a.type === "resolve") {
        await post(messageFor(a), a.episode.ts);
        if (!dryRun && a.episode.ts) await slack.update({ ts: a.episode.ts, text: `✅ *Resolved* (custom-domain hubs load again, about ${a.minutes} min)` }).catch(() => {});
      } else if (a.type === "incident") { const m = await post(messageFor(a)); state.incidents[a.incident.id].ts = m.ts; }
      else if (a.type === "incident-update") await post(messageFor(a), a.ts);
      else if (a.type === "incident-resolved") await post(messageFor(a), a.had.ts);
      else if (a.type === "na") await post(messageFor(a));
    } catch (e) { log(`post failed (${a.type}): ${e.data ? e.data.error : e.message}`); }
  }
  if (!dryRun) st.setMeta("cfwatch:state", JSON.stringify(state));
}

// For the DA and people: Cloudflare and the test hubs right now, plus any domain asked about.
async function check(extra) {
  const domains = extra ? [...DOMAINS, String(extra).replace(/^https?:\/\//, "").replace(/\/.*$/, "")] : DOMAINS;
  const [cf, probes] = await Promise.all([fetchStatus(), probeAll(domains)]);
  console.log(cfLine(cf).replace(/<([^|>]+)\|([^>]+)>/g, "$2 ($1)"));
  if (cf) console.log(`North America: ${cf.naDown} of ${cf.naTotal} locations down (an alert needs ${NA_DOWN}+; a few is routine).`);
  for (const p of probes) console.log(`${p.ok ? "ok  " : "FAIL"} ${p.domain}: ${p.why}${p.ms != null ? `, ${p.ms} ms` : ""}${p.cf === false && !p.error ? " (not through Cloudflare)" : ""}`);
  console.log(SCOPE);
}

module.exports = { assess, verdict, decide, messageFor, DOMAINS, SERVICES };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  const done = (p) => p.then(() => process.exit(0), (e) => { log(`error: ${e.stack || e.message}`); process.exit(1); });
  if (cmd === "run") done(run({ dryRun: process.argv.includes("--dry-run") }));
  else if (cmd === "check") done(check(arg));
  else { console.error("usage: node src/cloudflareWatch.js run [--dry-run] | check [domain]"); process.exit(2); }
}
