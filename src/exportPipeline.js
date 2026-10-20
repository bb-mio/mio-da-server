// exportPipeline — hub content-analytics exports as their own DA pipeline (Brandon, 2026-10-20: "a
// separate pipeline for the DA: when an export is being asked for it needs to know the time frame,
// ask the agent for any missing fields"; the file goes in the thread where it was asked, never a DM).
//
//   1. Detect: the prefetch's Jev call also asks whether the request is a content-analytics export
//      (prefetch.js PLAN.content_export). The ask worker hands those to begin() instead of a DA run.
//   2. Extract: one tools-off model call reads the hub and the time frame from the request.
//   3. Resolve the hub through Nova: name, domain or URL, 10-character hash, id, or owner's email.
//   4. Anything missing, the status message becomes a form: hub picker, From/To date pickers,
//      Start. With everything known the export starts straight away.
//   5. Start: nova-tools/nova-export.mjs runs the one Nova action the pipeline may run (the write
//      exception, Brandon 2026-10-20). The job is kept in the store.
//   6. Watch: index.js ticks every 30 s; when the hub's new report is done, the CSV is downloaded,
//      summarized and posted as a file in the same thread, then deleted from disk. Until then the
//      status message carries a live Horizon line (the indicator, below), refreshed every 2 min.
//
// The CSV has one row per video: File Title, Folder Title, Playlists, Tags, Consumption Time. That
// last column is SECONDS: for each viewing session, how far into the video the viewer got (the
// furthest playback position), summed over sessions (HubMediaInteractionsService::calculateWatchTime).
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");

const NOVA_EXPORT = process.env.NOVA_EXPORT || "/Users/brandon/nova-tools/nova-export.mjs";
const NODE = process.env.NOVA_EXPORT_NODE || "/usr/local/bin/node";
const EXPORT_DIR = path.join(__dirname, "..", "data", "exports");
const NOVA_UI = "https://app.membership.io/nova/resources";
const TIMEOUT_MS = Number(process.env.EXPORT_TIMEOUT_MS || 3 * 3600e3); // reports took up to 108 min
const ACTIVE = "export:active";
const jobKey = (id) => `export:job:${id}`;

// The Jev question (asked in prefetch.js's single call).
const EXPORT_Q = "Is the agent asking to export or pull a hub's content analytics: watch time, consumption, views or plays per video, lesson or piece of content in a hub (for example 'which videos were watched most')? Answer no for one member's activity, page clicks or visits, member lists, billing, or why a number looks wrong.";
const eligible = (pre) => process.env.EXPORT_PIPELINE !== "0" && Boolean(pre && pre.plan && pre.plan.contentExport >= Number(process.env.EXPORT_MIN || 0.8));

// ---------- store ----------
function load(store, id) { try { return JSON.parse(store.getMeta(jobKey(id)) || "null"); } catch { return null; } }
function save(store, job) {
  store.setMeta(jobKey(job.id), JSON.stringify(job));
  let active = []; try { active = JSON.parse(store.getMeta(ACTIVE) || "[]"); } catch {}
  const live = job.status === "needs_input" || job.status === "running";
  active = active.filter((x) => x !== job.id);
  if (live) active.push(job.id);
  store.setMeta(ACTIVE, JSON.stringify(active));
}
function activeJobs(store) { let a = []; try { a = JSON.parse(store.getMeta(ACTIVE) || "[]"); } catch {} return a.map((id) => load(store, id)).filter(Boolean); }

// ---------- extraction ----------
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
function extractPrompt(text, today) {
  return [
    `Today is ${today}. Read the support request below and extract what a hub content-analytics export needs. Reply with ONE line of JSON and nothing else:`,
    '{"hub": "<the hub exactly as the request names it: its name, URL or domain, 10-character hash, numeric id, or the owner\'s email; null if none>", "from": "YYYY-MM-DD or null", "to": "YYYY-MM-DD or null", "all_time": true|false, "other": "<anything else the request asks for that a per-video watch-time export does not answer, in a few words; null if nothing>"}',
    "Fill a date only if the request states or clearly implies it: \"last month\" = the previous calendar month; \"this year\" = Jan 1 to today; \"last 90 days\" = 90 days back to today. \"All time\", \"ever\" or \"since launch\" = all_time true with from null. No time frame at all = from and to null, all_time false.",
    "",
    "Request:",
    String(text || "").slice(0, 4000),
  ].join("\n");
}
function parseExtract(out) {
  const m = String(out || "").match(/\{[\s\S]*\}/);
  let j = {}; try { j = m ? JSON.parse(m[0]) : {}; } catch { j = {}; }
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
  return { hub: j.hub ? String(j.hub).trim().slice(0, 200) : null, from: day(j.from), to: day(j.to), allTime: j.all_time === true, other: j.other ? String(j.other).slice(0, 200) : null };
}

// ---------- hub resolution ----------
const hubRow = (r) => {
  const f = {}; for (const x of r.fields || []) f[x.attribute] = x.belongsToId ? { label: x.value, id: x.belongsToId } : x.value;
  return { id: Number(r.id && r.id.value != null ? r.id.value : r.id), title: f.title || "?", team: f.team ? f.team.label : "?", domain: f.domain || null, createdAt: String(f.created_at || "").slice(0, 10) };
};
function hashDecode(hash) {
  try { let H = require("hashids"); H = H.default || H; const [id] = new H("App\\Hub" + "1438499399441188823337594627364527448737137662314561870272", 10).decode(hash); return id ? Number(id) : null; } catch { return null; }
}
// → { hub } when one hub is clearly meant, else { candidates } (possibly empty).
async function resolveHub(hint, { nova, lookupAccount } = {}) {
  const h = String(hint || "").trim();
  if (!h) return { candidates: [] };
  const byId = async (id) => { const j = await nova(`/nova-api/hubs/${id}`); return j && j.resource ? { hub: hubRow(j.resource) } : { candidates: [] }; };
  if (/^\d{3,9}$/.test(h)) return byId(h);
  const email = (h.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/) || [])[0];
  if (email && lookupAccount) {
    const a = await lookupAccount(email);
    const hubs = (a.teamHubs || []).flatMap((t) => (Array.isArray(t.hubs) ? t.hubs.map((x) => ({ id: x.id, title: x.f.title || "?", team: t.team.f.name || "?", domain: null })) : []));
    return hubs.length === 1 ? { hub: hubs[0] } : { candidates: hubs.slice(0, 25) };
  }
  // A hub hash looks like JyjKMyvV61 or rdVPGWERag: 10 characters, digits or several capitals. A
  // plain word ("Experience") is never tried, and a decode that doesn't round-trip returns nothing.
  for (const tok of h.match(/\b[A-Za-z0-9]{10}\b/g) || []) {
    if (!/\d/.test(tok) && (tok.match(/[A-Z]/g) || []).length < 2) continue;
    const id = hashDecode(tok);
    if (id) return byId(id);
  }
  const host = (h.match(/(?:https?:\/\/)?((?:[\w-]+\.)+[a-z]{2,})(?:[/:?#]|$)/i) || [])[1];
  const q = host || h.replace(/^["']|["']$/g, "");
  const rows = (((await nova(`/nova-api/hubs?search=${encodeURIComponent(q)}&perPage=25`)) || {}).resources || []).map(hubRow);
  // Exact means the same title ignoring case and spacing only: "Heal Your Life" must not pick
  // "Heal Your Life+" over "Heal Your Life Plus" (two customers' hubs). Anything less goes to the agent.
  const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
  const exact = rows.filter((r) => (host ? String(r.domain || "").toLowerCase() === host.toLowerCase() : norm(r.title) === norm(q)));
  if (exact.length === 1) return { hub: exact[0], candidates: rows.slice(0, 10) };
  if (rows.length === 1) return { hub: rows[0] };
  return { candidates: rows.slice(0, 10) };
}

// ---------- the form ----------
const missing = (job) => [!job.hub && "hub", !job.from && "From date", !job.to && "To date"].filter(Boolean);
const hubText = (h) => `*${h.title}* · team ${h.team}${h.domain ? ` · ${h.domain}` : ""} · <${NOVA_UI}/hubs/${h.id}|hub ${h.id}>`;
const plain = (t) => ({ type: "plain_text", text: t, emoji: true });
function formBlocks(job) {
  const B = [{ type: "section", text: { type: "mrkdwn", text: "📊 *Content analytics export*: a CSV of every video's watch time in a hub, from Nova's *Export Hub Content Analytics*. Fill in what's missing, then *Start export*." } }];
  B.push({ type: "section", text: { type: "mrkdwn", text: job.hub ? `*Hub:* ${hubText(job.hub)}` : job.candidates && job.candidates.length ? "*Hub:* pick the one they mean" : `*Hub:* I couldn't find it${job.hint ? ` from "${job.hint}"` : ""}. Use *Other hub…* (name, URL, hash, id or the owner's email).` } });
  const opts = (job.candidates || []).filter((c) => c && c.id).slice(0, 25).map((c) => ({ text: plain(`${c.title} (${c.team})`.slice(0, 75)), value: String(c.id) }));
  const hubEls = [];
  if (opts.length) {
    const sel = { type: "static_select", action_id: "export_hub", placeholder: plain("Pick the hub"), options: opts };
    const init = job.hub && opts.find((o) => o.value === String(job.hub.id));
    if (init) sel.initial_option = init;
    hubEls.push(sel);
  }
  hubEls.push({ type: "button", action_id: "export_hub_enter", text: plain("Other hub…"), value: job.id });
  B.push({ type: "actions", block_id: `xp:${job.id}:hub`, elements: hubEls });
  const from = { type: "datepicker", action_id: "export_from", placeholder: plain("From") };
  const to = { type: "datepicker", action_id: "export_to", placeholder: plain("To") };
  if (job.from) from.initial_date = job.from;
  if (job.to) to.initial_date = job.to;
  B.push({ type: "actions", block_id: `xp:${job.id}:dates`, elements: [from, to] });
  B.push({ type: "actions", block_id: `xp:${job.id}:go`, elements: [
    { type: "button", action_id: "export_start", style: "primary", text: plain("Start export"), value: job.id },
    { type: "button", action_id: "export_cancel", text: plain("Cancel"), value: job.id },
  ] });
  const notes = [];
  if (missing(job).length) notes.push(`Missing: ${missing(job).join(", ")}.`);
  if (job.other) notes.push(`Not in this export: ${job.other}. @mention me separately for that.`);
  notes.push("Watch time in the CSV is in seconds: per viewing session, how far into the video the viewer got.");
  B.push({ type: "context", elements: [{ type: "mrkdwn", text: notes.join(" ") }] });
  return B;
}
const startedText = (job, who) => `▶️ *Content analytics export started*${who ? ` by <@${who}>` : ""}: ${hubText(job.hub)}, ${job.from} → ${job.to}. I'll post the CSV in this thread when Nova finishes (long ranges can take up to ~2 hours).`;

// ---------- start ----------
function runTool(args, { env } = {}) {
  return new Promise((resolve) => execFile(NODE, ["--network-family-autoselection-attempt-timeout=5000", NOVA_EXPORT, ...args], { timeout: 60000, maxBuffer: 1 << 20, env: { ...process.env, ...(env || {}) } }, (err, stdout) => {
    let j = null; try { j = JSON.parse(String(stdout || "").trim().split("\n").pop()); } catch {}
    resolve(j || { ok: false, error: (err && err.message) || "no output from nova-export" });
  }));
}
async function start(job, { tool = runTool, log = () => {} } = {}) {
  const requestedAt = Date.now(); // Horizon picks the job up after this (the indicator matches on it)
  const r = await tool(["start", "--hub", String(job.hub.id), "--from", job.from, "--to", job.to, "--i-am-authorized"], { env: { MIODA_EXPORT_PIPELINE: "1" } });
  if (!r.ok) { log(`export ${job.id}: start failed: ${r.error}`); return { ok: false, error: r.error }; }
  Object.assign(job, { status: "running", beforeMaxReportId: r.beforeMaxReportId || 0, requestedAt, startedAt: Date.now() });
  log(`export ${job.id}: started hub ${job.hub.id} ${job.from}..${job.to} (reports before: ${job.beforeMaxReportId})`);
  return { ok: true };
}

// ---------- begin (from the ask worker) ----------
// Returns { handled, text }. The status message (formTs) becomes the form or the "started" note.
async function begin({ text, pre, channel, thread_ts, formTs, ephemeralUser, slack, store, run, model, nova, lookupAccount, tool, log = () => {}, now = Date.now() }) {
  if (ephemeralUser) {
    // A client's shared channel: the file must not be posted here and is never DMed.
    return { handled: true, ephemeral: true, text: "📊 That's a content-analytics export, which posts a CSV file in the thread. Files never go in a client channel, so ask me in #mio-digital-assistant (paste this thread's link) and I'll run it there." };
  }
  const x = parseExtract(await run(extractPrompt(text, ymd(now)), { model, thinkTokens: 0, timeoutMs: 45000, stallMs: 30000, noFallback: true, zapier: "off", cwd: "/tmp/mioda-fastlane", extraArgs: ["--tools", '""', "--strict-mcp-config"] }).catch(() => ""));
  const hint = x.hub || (pre && pre.email) || null;
  const r = hint ? await resolveHub(hint, { nova, lookupAccount }).catch((e) => { log(`export: hub lookup failed: ${e.message}`); return { candidates: [] }; }) : { candidates: [] };
  const job = {
    id: `${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, status: "needs_input", channel, thread_ts, formTs,
    request: String(text || "").slice(0, 300), hint, hub: r.hub || null, candidates: r.candidates || [],
    from: x.from || (x.allTime && r.hub && r.hub.createdAt) || null, to: x.to || (x.allTime ? ymd(now) : null), other: x.other, createdAt: now,
  };
  if (!missing(job).length) {
    const s = await start(job, { tool, log });
    if (s.ok) { save(store, job); await slack.update({ ts: formTs, text: startedText(job), markdown: startedText(job) }).catch(() => {}); return { handled: true, job }; }
    job.error = s.error;
  }
  save(store, job);
  const blocks = formBlocks(job);
  if (job.error) blocks.splice(1, 0, { type: "section", text: { type: "mrkdwn", text: `⚠️ Couldn't start it: ${job.error}` } });
  await slack.update({ ts: formTs, text: "📊 Content analytics export: fill in what's missing", blocks });
  log(`export ${job.id}: asked for ${missing(job).join(", ") || "a retry"} (hint: ${hint || "none"})`);
  return { handled: true, job };
}

// ---------- the form's buttons (index.js) ----------
const jobIdOf = (blockId) => (String(blockId || "").match(/^xp:([a-z0-9]+):/) || [])[1];
function onPick({ store, actionId, blockId, value }) {
  const job = load(store, jobIdOf(blockId)); if (!job || job.status !== "needs_input") return null;
  if (actionId === "export_from") job.from = value || null;
  if (actionId === "export_to") job.to = value || null;
  if (actionId === "export_hub") job.hub = (job.candidates || []).find((c) => String(c.id) === String(value)) || job.hub;
  save(store, job);
  return job;
}
// Start clicked: take any picker values from the form's state, then start or say what's missing.
async function onStart({ store, jobId, user, state, slack, tool, log = () => {} }) {
  const job = load(store, jobId); if (!job || job.status !== "needs_input") return { error: "This export has already been started or cancelled." };
  const v = (state && state.values) || {};
  const dates = v[`xp:${job.id}:dates`] || {}, hub = v[`xp:${job.id}:hub`] || {};
  if (dates.export_from && dates.export_from.selected_date) job.from = dates.export_from.selected_date;
  if (dates.export_to && dates.export_to.selected_date) job.to = dates.export_to.selected_date;
  if (hub.export_hub && hub.export_hub.selected_option) job.hub = (job.candidates || []).find((c) => String(c.id) === hub.export_hub.selected_option.value) || job.hub;
  if (missing(job).length) { save(store, job); return { error: `Still missing: ${missing(job).join(", ")}.` }; }
  if (job.to < job.from) return { error: "To is before From." };
  const s = await start(job, { tool, log });
  if (!s.ok) { job.error = s.error; save(store, job); return { error: `Couldn't start it: ${s.error}` }; }
  job.startedBy = user; save(store, job);
  await slack.update({ ts: job.formTs, text: startedText(job, user), markdown: startedText(job, user) }).catch(() => {});
  return { ok: true };
}
async function onCancel({ store, jobId, user, slack }) {
  const job = load(store, jobId); if (!job || job.status !== "needs_input") return;
  job.status = "cancelled"; save(store, job);
  await slack.update({ ts: job.formTs, text: `📊 Content analytics export cancelled by <@${user}>.`, markdown: `📊 Content analytics export cancelled by <@${user}>.` }).catch(() => {});
}
const hubModal = (jobId) => ({
  type: "modal", callback_id: "export_hub_modal", private_metadata: jobId, title: plain("Which hub?"), submit: plain("Use this hub"), close: plain("Cancel"),
  blocks: [{ type: "input", block_id: "hub", label: plain("Hub name, URL, domain, hash, id or owner email"), element: { type: "plain_text_input", action_id: "hub_text" } }],
});
async function onHubText({ store, jobId, text, nova, lookupAccount, slack }) {
  const job = load(store, jobId); if (!job || job.status !== "needs_input") return { error: "This export has already been started or cancelled." };
  const r = await resolveHub(text, { nova, lookupAccount }).catch(() => ({ candidates: [] }));
  if (!r.hub && !(r.candidates || []).length) return { error: `No hub found for "${String(text).slice(0, 60)}".` };
  job.hint = text; job.hub = r.hub || null; job.candidates = r.candidates && r.candidates.length ? r.candidates : (r.hub ? [r.hub] : []);
  save(store, job);
  await slack.update({ ts: job.formTs, text: "📊 Content analytics export", blocks: formBlocks(job) }).catch(() => {});
  return { ok: true };
}

// ---------- the CSV ----------
function parseCsv(text) {
  const rows = []; let row = [], cell = "", q = false;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x !== ""));
}
const mins = (sec) => (sec >= 60 ? `${Math.round(sec / 60).toLocaleString("en-US")} min` : `${sec} s`);
function summarize(csvText) {
  const [header, ...rows] = parseCsv(csvText);
  const ti = (header || []).indexOf("File Title"), ci = (header || []).indexOf("Consumption Time");
  const vids = rows.map((r) => ({ title: r[ti] || "?", sec: Number(String(r[ci] || "0").replace(/,/g, "")) || 0 }));
  const total = vids.reduce((a, v) => a + v.sec, 0);
  const top = [...vids].sort((a, b) => b.sec - a.sec).slice(0, 5).filter((v) => v.sec > 0);
  return { videos: vids.length, totalSec: total, top };
}
function deliveryText(job, s) {
  const L = [`📊 *Content analytics: ${job.hub.title}* (${job.from} → ${job.to}) · ${s.videos} videos · ${mins(s.totalSec)} in total`];
  if (s.top.length) L.push("Most watched: " + s.top.map((v, i) => `${i + 1}. ${v.title} (${mins(v.sec)})`).join(" · "));
  L.push("_\"Consumption Time\" in the CSV is in seconds: for each viewing session, how far into the video the viewer got, summed. Skipping ahead counts._");
  return L.join("\n");
}

// ---------- the Horizon indicator ----------
// Brandon, 2026-10-20: "an indicator in-channel to watch how the horizon job is doing". While the
// report is pending, the thread's status message gets a live line, refreshed every 2 minutes:
// whether Horizon has picked the job up, how long it has been processing, and the report in Nova.
// Read-only: Horizon's own log lines in Loki (loki-ro) and the hub's Reports (nova-export status).
// Horizon logs "[time][job uuid] Processing|Processed|Failed: App\Jobs\ExportHubContentAnalyticsInCsvJob";
// this export's job is the first one picked up after the export was asked for, skipping a uuid
// that another live export has already claimed.
const LOKI_RO = process.env.LOKI_RO || "/Users/brandon/nova-tools/loki-ro.mjs";
const PROGRESS_MS = Number(process.env.EXPORT_PROGRESS_MS || 120000);
const HORIZON_FAILED = "https://app.membership.io/horizon/failed";
const HZ_QUERY = '{service_name="laravel-horizon"} |= "ExportHubContentAnalyticsInCsvJob"';
const HZ_LINE = /\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\]\[([0-9a-f-]{36})\] (Processing|Processed|Failed):\s+App\\Jobs\\ExportHubContentAnalyticsInCsvJob\b/;
const HZ_RANK = { Processing: 0, Processed: 1, Failed: 1 }; // same second: the start comes first
function runLoki(args) {
  return new Promise((resolve) => execFile(NODE, ["--network-family-autoselection-attempt-timeout=5000", LOKI_RO, ...args], { timeout: 120000, maxBuffer: 1 << 20 }, (err, stdout, stderr) =>
    resolve(err ? { ok: false, error: String(stderr || err.message).trim().split("\n").pop().slice(0, 200) } : { ok: true, text: String(stdout || "") })));
}
function parseHorizon(text) {
  const seen = new Set(), out = [];
  for (const line of String(text || "").split("\n")) {
    const m = line.match(HZ_LINE); if (!m || seen.has(m.slice(1).join("|"))) continue;
    seen.add(m.slice(1).join("|"));
    out.push({ at: Date.parse(m[1].replace(" ", "T") + "Z"), uuid: m[2], event: m[3] }); // Horizon logs in UTC
  }
  return out.sort((a, b) => a.at - b.at || HZ_RANK[a.event] - HZ_RANK[b.event]);
}
// Where this export's job is: queued (not picked up yet), processing, processed or failed.
function horizonState(events, { uuid, since, claimed = new Set() }) {
  if (!uuid) {
    const first = events.find((e) => e.event === "Processing" && e.at >= since && !claimed.has(e.uuid));
    if (!first) return { state: "queued" };
    uuid = first.uuid;
  }
  const mine = events.filter((e) => e.uuid === uuid), tries = mine.filter((e) => e.event === "Processing");
  if (!tries.length) return { state: "queued", uuid };
  const last = mine[mine.length - 1];
  const state = last.event === "Processed" ? "processed" : last.event === "Failed" ? "failed" : "processing";
  return { state, uuid, pickedAt: tries[tries.length - 1].at, attempt: tries.length, endedAt: state === "processing" ? null : last.at };
}
const dur = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m < 1 ? "under a minute" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const clock = (ms) => `<!date^${Math.floor(ms / 1000)}^{time}|${new Date(ms).toISOString().slice(11, 16)} UTC>`; // each reader's own time zone
function progressLine(job, hz, now) {
  const id = hz.uuid ? ` (job \`${hz.uuid.slice(0, 8)}\`)` : "";
  let h;
  if (hz.state === "processing") h = `⏳ *Horizon:* processing for ${dur(now - hz.pickedAt)}${id}, picked up ${clock(hz.pickedAt)}${hz.attempt > 1 ? `, attempt ${hz.attempt}` : ""}`;
  else if (hz.state === "processed") h = `✅ *Horizon:* finished in ${dur(hz.endedAt - hz.pickedAt)}${id}; the CSV follows once Nova has it`;
  else if (hz.state === "failed") h = `❌ *Horizon:* the job failed after ${dur(hz.endedAt - hz.pickedAt)}${id}`;
  else if (hz.state === "queued") h = `⏳ *Horizon:* queued, not picked up yet (${dur(now - job.startedAt)} since the export started)`;
  else h = `⏳ Horizon's logs couldn't be read just now (${dur(now - job.startedAt)} since the export started)`;
  return `${h} · ${job.reportId ? `Nova report #${job.reportId}: ${job.reportStatus || "pending"}` : "no Nova report yet"} · updated ${clock(now)}`;
}
async function progress(job, { store, slack, loki, now, log }) {
  job.progressAt = now;
  const since = (job.requestedAt || job.startedAt - 30e3) - 5e3;
  const r = await loki(["query", HZ_QUERY, "--from", new Date(since).toISOString(), "--limit", "200"]);
  let hz = { state: "unknown" };
  if (r.ok) {
    const claimed = new Set(activeJobs(store).filter((j) => j.id !== job.id && j.horizon && j.horizon.uuid).map((j) => j.horizon.uuid));
    hz = horizonState(parseHorizon(r.text), { uuid: job.horizon && job.horizon.uuid, since, claimed });
  } else log(`export ${job.id}: horizon check failed: ${r.error}`);
  if (hz.uuid) job.horizon = { ...(job.horizon || {}), uuid: hz.uuid, state: hz.state };
  if (hz.state === "failed" && !job.horizon.failNoted) { // an edit doesn't notify anyone: say it in the thread once
    job.horizon.failNoted = true;
    await slack.post({ thread_ts: job.thread_ts, text: `❌ Horizon logged the export job for ${job.hub.title} as failed after ${dur(hz.endedAt - hz.pickedAt)}: ${HORIZON_FAILED}/${hz.uuid}. Nova's report${job.reportId ? ` #${job.reportId}` : ""} isn't done; if it still finishes, I'll post the CSV here.` }).catch(() => {});
  }
  save(store, job);
  const line = progressLine(job, hz, now);
  await slack.update({ ts: job.formTs, text: `Content analytics export: ${job.hub.title}, ${job.from} → ${job.to}`, blocks: [
    { type: "markdown", text: startedText(job, job.startedBy) }, { type: "context", elements: [{ type: "mrkdwn", text: line }] }] }).catch(() => {});
}

// ---------- the watcher (index.js, every 30 s) ----------
let ticking = false;
async function tick({ store, slackFor, tool = runTool, loki = runLoki, log = () => {}, now = () => Date.now() }) {
  if (ticking) return; ticking = true;
  try {
    for (const job of activeJobs(store)) {
      if (job.status === "needs_input") { if (now() - job.createdAt > 7 * 864e5) { job.status = "expired"; save(store, job); } continue; }
      if (job.status !== "running") continue;
      const slack = slackFor(job.channel);
      const st = await tool(["status", "--hub", String(job.hub.id), "--after", String(job.beforeMaxReportId || 0)]);
      if (!st.ok) { log(`export ${job.id}: status check failed: ${st.error}`); continue; }
      const title = `Report - ${job.from} - ${job.to}`;
      const rep = (st.reports || []).filter((r) => r.title === title).sort((a, b) => a.id - b.id)[0];
      if (rep) { job.reportId = rep.id; job.reportStatus = rep.status; }
      if (rep && rep.status === "success") {
        fs.mkdirSync(EXPORT_DIR, { recursive: true, mode: 0o700 });
        const safe = String(job.hub.title).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || `hub-${job.hub.id}`;
        const file = path.join(EXPORT_DIR, `${safe}-content-analytics-${job.from}-to-${job.to}.csv`);
        const dl = await tool(["download", "--report", String(rep.id), "--out", file]);
        if (!dl.ok) { log(`export ${job.id}: download failed: ${dl.error}`); continue; }
        try {
          const s = summarize(fs.readFileSync(file, "utf8"));
          await slack.uploadFile({ path: file, thread_ts: job.thread_ts, title: path.basename(file), comment: deliveryText(job, s) });
          job.status = "done"; job.doneAt = now(); save(store, job);
          await slack.update({ ts: job.formTs, text: `✅ Content analytics export done: ${job.hub.title}, ${job.from} → ${job.to}. The CSV is below.`, markdown: `✅ *Content analytics export done*: ${hubText(job.hub)}, ${job.from} → ${job.to}. The CSV is below.` }).catch(() => {});
          log(`export ${job.id}: posted report ${rep.id} (${s.videos} videos)`);
        } finally { try { fs.unlinkSync(file); } catch {} } // it's in Slack now; customer data doesn't stay on disk
      } else if (rep && rep.status === "failed") {
        job.status = "failed"; save(store, job);
        await slack.post({ thread_ts: job.thread_ts, text: `❌ Nova marked the content analytics export for ${job.hub.title} (${job.from} → ${job.to}) as failed (report ${rep.id}). A shorter range usually works; @mention me to try again.` }).catch(() => {});
        if (job.formTs) await slack.update({ ts: job.formTs, text: "Content analytics export failed", markdown: `❌ *Content analytics export failed*: ${hubText(job.hub)}, ${job.from} → ${job.to} (Nova report #${rep.id}). Details below.` }).catch(() => {});
      } else if (now() - job.startedAt > TIMEOUT_MS) {
        job.status = "timeout"; save(store, job);
        await slack.post({ thread_ts: job.thread_ts, text: `⏱️ The content analytics export for ${job.hub.title} hasn't finished after ${Math.round(TIMEOUT_MS / 3600e3)} hours${job.reportId ? ` (report ${job.reportId} still ${rep ? rep.status : "pending"})` : " and no report appeared in Nova"}. Check the hub's Reports in Nova: ${NOVA_UI}/hubs/${job.hub.id}` }).catch(() => {});
        if (job.formTs) await slack.update({ ts: job.formTs, text: "Content analytics export didn't finish", markdown: `⏱️ *Content analytics export didn't finish within ${Math.round(TIMEOUT_MS / 3600e3)} hours*: ${hubText(job.hub)}, ${job.from} → ${job.to}. Details below.` }).catch(() => {});
      } else if (job.formTs && now() - (job.progressAt || 0) >= PROGRESS_MS) {
        await progress(job, { store, slack, loki, now: now(), log }); // still pending: refresh the Horizon line
      }
    }
  } catch (e) { log(`export watcher: ${e.message}`); } finally { ticking = false; }
}

module.exports = { EXPORT_Q, eligible, extractPrompt, parseExtract, resolveHub, hashDecode, missing, formBlocks, begin, start, onPick, onStart, onCancel, hubModal, onHubText, parseCsv, summarize, deliveryText, parseHorizon, horizonState, progressLine, tick, load, save, activeJobs, jobIdOf };
