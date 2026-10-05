// integrationWatch — did a third-party app change, or is it us? (Brandon, 2026-10-05)
//
// membership.io imports from Zoom, YouTube, Vimeo, Drive, Dropbox, Instagram and more,
// and takes payments through Stripe. When one of those vendors changes its API or has an
// outage, it shows up first as a run of support tickets. This keeps an eye on every
// vendor's status page and changelog, matches changes against what OUR code actually
// uses (integrations/registry.js), watches tickets per integration for spikes, and puts
// "their change" next to "our recent changes" so a bug check can tell the two apart.
//
//   node src/integrationWatch.js run [--dry-run]       launchd weekdays 8 AM ET: the support digest
//     (ticket topics every day, plus integration news when there is any; ticketTopics.js)
//   node src/integrationWatch.js check <zoom|meta|…> [--days 30]   evidence for one integration (the DA's bug check)
//   node src/integrationWatch.js list                  the integrations and their sources
require("./env");
const path = require("path");
const fs = require("fs");
const { execFile, spawn } = require("child_process");
const { integrations, byKey, BREAKING } = require("./integrations/registry");
const S = require("./integrations/sources");

const ROOT = path.join(__dirname, "..");
const TARGET = process.env.INTEGRATION_WATCH_CHANNEL || process.env.SLACK_TICKET_CHANNEL || "C0BER0XHD2S"; // #mio-digital-assistant
const GITHUB_RO = process.env.GITHUB_RO || "/Users/brandon/nova-tools/github-ro.mjs";
const NODE = process.env.GITHUB_RO_NODE || "/usr/local/bin/node";
const FIRST_RUN_DAYS = 30;  // on the first look, only changes this recent are assessed
const KEEP_DAYS = 90;       // assessed changes kept for `check`
const DAY = 864e5;
const log = (...a) => console.log(new Date().toISOString(), "[integration-watch]", ...a);

// ── pure ─────────────────────────────────────────────────────────────────────
// A vendor change worth a look: from a product we use (when the feed covers several), and
// it touches what we use or says something is ending.
function relevantItems(items, integ, src = {}) {
  return items.filter((i) => {
    if (src.titleFilter && !src.titleFilter.test(i.title)) return false;
    const t = `${i.title} ${i.summary || ""}`; return integ.watch.test(t) || BREAKING.test(t);
  });
}

// Tickets about this integration: names it and describes an import/connection symptom.
function matchTickets(tickets, integ) {
  return tickets.filter((t) => { const s = `${t.subject || ""} ${t.content || ""}`; return integ.tickets.test(s) && integ.symptoms.test(s); });
}

// Counts per 7-day window, newest first: [last 7 days, the 7 before, …].
function weekBuckets(tickets, now = Date.now(), weeks = 5) {
  const b = Array(weeks).fill(0);
  for (const t of tickets) { const w = Math.floor((now - Date.parse(t.createdate)) / (7 * DAY)); if (w >= 0 && w < weeks) b[w]++; }
  return b;
}

// A spike: at least 3 in the last week and double the prior four weeks' average.
function spike(buckets) {
  const prior = buckets.slice(1, 5);
  const baseline = prior.reduce((a, b) => a + b, 0) / Math.max(prior.length, 1);
  return { thisWeek: buckets[0], baseline: Math.round(baseline * 10) / 10, spiking: buckets[0] >= 3 && buckets[0] >= 2 * Math.max(baseline, 1) };
}

const fmtDay = (d) => { const t = Date.parse(d); return isNaN(t) ? "" : new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : "numeric", timeZone: "America/New_York" }); };
const link = (url, label) => (url ? `<${url}|${String(label).replace(/[|<>]/g, "")}>` : label);

// The verdict a bug check needs, from the evidence for one integration.
function verdict(ev) {
  if (ev.incidents.length) return { side: "vendor", line: `${ev.name} has an outage open right now: ${ev.incidents[0].name}. Check it first.` };
  const action = ev.changes.filter((c) => c.verdict === "action");
  if (action.length) return { side: "vendor", line: `${ev.name} made a change in the last ${ev.days} days that touches what we use: ${action[0].title}. Rule it in or out first.` };
  if (ev.pinned && ev.pinned.expired) return { side: "vendor", line: `Our ${ev.name} code is pinned to ${ev.pinned.pinned}, which expired ${ev.pinned.availableUntil}; ${ev.name} now runs our calls as ${ev.pinned.runsAs}. Field or permission changes in that version reach us without a code change.` };
  return { side: "ours", line: `No ${ev.name} outage or relevant API change in the last ${ev.days} days. Look at our end first.` };
}

function renderCheck(ev) {
  const L = [`*${ev.name}: their change or ours?* (last ${ev.days} days)`, `→ ${verdict(ev).line}`, ""];
  L.push(`*${ev.name} status:* ${ev.statusLine}`);
  for (const i of ev.incidents) L.push(`  • ${link(i.url, i.name)} (${i.status}, since ${fmtDay(i.startedAt)})`);
  if (ev.pinned) L.push(`*Pinned API version:* ${ev.pinned.pinned}, available until ${ev.pinned.availableUntil}${ev.pinned.expired ? `, so it runs as ${ev.pinned.runsAs} now` : ""}`);
  L.push(`*${ev.name} changes that touch what we use:*${ev.changes.length ? "" : " none found"}`);
  for (const c of ev.changes.slice(0, 8)) L.push(`  • ${fmtDay(c.date)} ${link(c.url, c.title)} [${c.verdict || "keyword match, not rated"}]${c.why ? `: ${c.why}` : ""}`);
  L.push(`*Our recent changes to the code it runs through:*${ev.commits.length ? "" : " none"}`);
  for (const c of ev.commits.slice(0, 10)) L.push(`  • ${c.date.slice(0, 10)} ${c.message.slice(0, 100)} (${c.path.split("/").pop()})`);
  if (ev.tickets) L.push(`*Tickets naming ${ev.name}:* ${ev.tickets.buckets.join(", ")} per week, newest first${ev.tickets.spiking ? " (spiking)" : ""}`);
  if (ev.notes.length) { L.push(`*Known on our side:*`); for (const n of ev.notes) L.push(`  • ${n}`); }
  L.push(`*What our code uses:* ${ev.uses}`);
  return L.join("\n");
}

function renderDigest({ date, topics = "", incidents, changes, pinned, spikes }) {
  const L = [`☀️ *Support digest* · ${date}`];
  if (topics) L.push("", topics);
  const news = incidents.length + pinned.length + changes.length + spikes.length;
  L.push("", news ? "🔌 *Integrations*" : "🔌 *Integrations:* no vendor outages or relevant changes.");
  if (incidents.length) { L.push("", "*Outages affecting what we use:*"); for (const i of incidents) L.push(`• *${i.integration}*: ${link(i.url, i.name)} (${i.status})`); }
  if (pinned.length) { L.push("", "*API versions:*"); for (const p of pinned) L.push(`• *${p.integration}*: our code is pinned to ${p.pinned}, which expired ${p.availableUntil}. Calls now run as ${p.runsAs} (until ${p.runsAsUntil}).`); }
  if (changes.length) {
    L.push("", "*Vendor changes that may touch us:*");
    for (const c of changes) L.push(`• ${c.verdict === "action" ? "🟠" : "🔵"} *${c.integration}*: ${link(c.url, c.title)}${c.date ? ` (${fmtDay(c.date)})` : ""}\n      ${c.why}${c.check ? ` Check: ${c.check}` : ""}`);
  }
  if (spikes.length) {
    L.push("", "*Ticket spikes:*");
    for (const s of spikes) L.push(`• *${s.integration}*: ${s.thisWeek} tickets in the last 7 days (4-week average ${s.baseline}). ${s.verdict}`);
  }
  L.push("", `_Bug check on one integration: \`node src/integrationWatch.js check <name>\`_`);
  return L.join("\n");
}

// ── IO ───────────────────────────────────────────────────────────────────────
function store() { const { createStore } = require("./store"); return createStore(process.env.STORE_PATH || path.join(ROOT, "data", "state.db")); }
const getJson = (st, k, d) => { try { return JSON.parse(st.getMeta(k) || "null") ?? d; } catch { return d; } };

async function supportTickets(days) {
  const axios = require("axios");
  const H = { headers: { Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}` }, timeout: 20000 };
  const pipes = ((await axios.get("https://api.hubapi.com/crm/v3/pipelines/tickets", H)).data.results || []).filter((p) => /support/i.test(p.label)).map((p) => String(p.id));
  const out = [];
  let after;
  do {
    const r = await axios.post("https://api.hubapi.com/crm/v3/objects/tickets/search", {
      filterGroups: [{ filters: [{ propertyName: "createdate", operator: "GTE", value: String(Date.now() - days * DAY) }, ...(pipes.length ? [{ propertyName: "hs_pipeline", operator: "IN", values: pipes }] : [])] }],
      properties: ["subject", "content", "createdate"], limit: 100, ...(after ? { after } : {}),
    }, H);
    for (const t of r.data.results || []) out.push({ id: t.id, ...t.properties });
    after = r.data.paging && r.data.paging.next && r.data.paging.next.after;
  } while (after && out.length < 2000);
  return out;
}

function githubCommits(p, limit = 5) {
  return new Promise((resolve) => execFile(NODE, [GITHUB_RO, "commits", "searchie", p, "--limit", String(limit)], { timeout: 60000 }, (err, stdout) => {
    if (err) return resolve([]);
    resolve(String(stdout).trim().split("\n").filter(Boolean).map((l) => { const [sha, date, author, ...msg] = l.split("\t"); return { sha, date, author, message: msg.join(" "), path: p }; }));
  }));
}

async function ourCommits(integ, days) {
  const since = Date.now() - days * DAY;
  const seen = new Set(), out = [];
  for (const p of integ.code) for (const c of await githubCommits(p)) {
    if (Date.parse(c.date) < since || seen.has(c.sha)) continue;
    seen.add(c.sha); out.push(c);
  }
  return out.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

// One claude turn rates every candidate change against what our code uses.
function assess(cands) {
  if (!cands.length) return Promise.resolve([]);
  const dir = path.join(ROOT, "data", "integration-watch");
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, "prompt.txt"), outFile = path.join(dir, "out.txt");
  const profiles = [...new Set(cands.map((c) => c.integration))].map((name) => { const i = integrations.find((x) => x.name === name); return `- ${i.name}: ${i.uses}`; }).join("\n");
  fs.writeFileSync(promptFile, `You are checking third-party vendor changes for membership.io's integrations. For each change below, decide whether it could break or alter how OUR code uses that vendor.

WHAT OUR CODE USES:
${profiles}

VERDICTS:
- "action": it changes or removes something we use (an endpoint, field, auth or token rule, scope, version, rate limit, or a deadline that applies to us). Someone should check our side.
- "watch": it is adjacent and could matter later (an announced future change to something near what we use).
- "none": unrelated to what we use (other products, new features we don't call, SDKs we don't ship).
Be strict: most changes are "none". If the change itself says it applies to a product, platform or distribution channel we don't use (for example Mac apps outside the App Store, real-time media streams, SDKs), it is "none" even when it comes from the same vendor or account. Never invent details that aren't in the change text.

CHANGES:
${cands.map((c) => JSON.stringify({ ref: c.ref, vendor: c.integration, title: c.title, date: c.date, text: (c.summary || "").slice(0, 700) })).join("\n")}

Return ONLY one JSON object, nothing after it:
{"items":[{"ref":"...","verdict":"action|watch|none","why":"one plain sentence","check":"what to look at on our side, or empty"}]}`);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, "weekly", "weeklyDraftWorker.js"), promptFile, outFile], { cwd: ROOT, env: process.env, stdio: "inherit" });
    child.on("exit", () => {
      try { const { firstJsonObject } = require("./weekly/weeklyForm"); resolve((firstJsonObject(fs.readFileSync(outFile, "utf8")).items || [])); }
      catch (e) { log("assessment unreadable:", e.message); resolve(null); }
    });
    child.on("error", () => resolve(null));
  });
}

// ── commands ─────────────────────────────────────────────────────────────────
async function run({ dryRun = false } = {}) {
  const st = store();
  const firstRun = !st.getMeta("intwatch:ran");
  const incidents = [], pinned = [], cands = [];
  for (const integ of integrations) {
    for (const src of integ.sources) {
      let got;
      try { got = await S.fetchSource(src); } catch (e) { log(`${src.id}: ${e.message}`); continue; }
      if (got.kind === "status") {
        const seen = new Set(getJson(st, `intwatch:incidents:${src.id}`, []));
        for (const i of got.status.incidents) if (!seen.has(i.id)) incidents.push({ integration: integ.name, ...i });
        if (!dryRun) st.setMeta(`intwatch:incidents:${src.id}`, JSON.stringify([...seen, ...got.status.incidents.map((i) => i.id)].slice(-300)));
      } else if (got.kind === "items") {
        const seen = new Set(getJson(st, `intwatch:seen:${src.id}`, []));
        const fresh = got.items.filter((i) => !seen.has(i.id) && (!firstRun || !i.date || Date.parse(i.date) > Date.now() - FIRST_RUN_DAYS * DAY));
        for (const i of relevantItems(fresh, integ, src)) cands.push({ ...i, ref: `${src.id}:${i.id}`, integration: integ.name, key: integ.key });
        if (!dryRun) st.setMeta(`intwatch:seen:${src.id}`, JSON.stringify([...seen, ...got.items.map((i) => i.id)].slice(-800)));
      } else if (got.kind === "page") {
        const prev = getJson(st, `intwatch:page:${src.id}`, null);
        if (prev) { const added = S.newLines(prev, got.lines, 15); if (added.length) cands.push({ ref: `${src.id}:${Date.now()}`, integration: integ.name, key: integ.key, title: `${integ.name} changelog page updated`, url: src.url, date: new Date().toISOString(), summary: added.join(" | ") }); }
        if (!dryRun) st.setMeta(`intwatch:page:${src.id}`, JSON.stringify(got.lines.slice(0, 4000)));
      } else if (got.kind === "versions" && integ.pinned) {
        const p = S.pinnedVersionStatus(got.versions, integ.pinned.metaGraph);
        const k = `intwatch:pinned:${integ.key}`;
        if (p && p.expired && st.getMeta(k) !== p.runsAs) { pinned.push({ integration: integ.name, ...p }); if (!dryRun) st.setMeta(k, p.runsAs); }
        if (!dryRun && p) st.setMeta(`intwatch:pinnedState:${integ.key}`, JSON.stringify(p));
      }
    }
  }

  // Zoom's changelog list is titles only: give the rater each post's text.
  for (const c of cands.filter((x) => x.json && !x.summary).slice(0, 12)) { try { c.summary = await S.discourseBody(c.json); } catch {} }
  const rated = await assess(cands);
  const byRef = new Map((rated || []).map((r) => [r.ref, r]));
  const changes = cands.map((c) => ({ ...c, ...(byRef.get(c.ref) || { verdict: rated ? "none" : "watch", why: rated ? "" : "Not rated (assessment failed); check by hand.", check: "" }) })).filter((c) => c.verdict === "action" || c.verdict === "watch");
  if (!dryRun) for (const integ of integrations) {
    const keep = getJson(st, `intwatch:recent:${integ.key}`, []).filter((c) => Date.parse(c.seenAt) > Date.now() - KEEP_DAYS * DAY);
    const add = cands.filter((c) => c.key === integ.key).map((c) => ({ ...c, ...(byRef.get(c.ref) || {}), seenAt: new Date().toISOString() }));
    st.setMeta(`intwatch:recent:${integ.key}`, JSON.stringify([...keep, ...add].slice(-200)));
  }

  // Ticket spikes, each with the likely side.
  const spikes = [];
  try {
    const tickets = await supportTickets(35);
    for (const integ of integrations) {
      const sp = spike(weekBuckets(matchTickets(tickets, integ)));
      if (!sp.spiking) continue;
      const ev = await evidence(integ, 30, { st, tickets, liveStatus: false });
      spikes.push({ integration: integ.name, ...sp, verdict: verdict(ev).line });
    }
  } catch (e) { log("ticket check failed:", e.message); }

  if (!dryRun) st.setMeta("intwatch:ran", new Date().toISOString());
  // What customers asked about this week (labels are cached, so only new tickets cost a call).
  let topics = "";
  try { topics = (await require("./ticketTopics").topicsSection(st, { log })).text; }
  catch (e) { log("ticket topics failed:", e.message); topics = `*Tickets:* couldn't count topics today (${e.message.slice(0, 120)}).`; }
  const date = new Date().toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "America/New_York" });
  const digest = renderDigest({ date, topics, incidents, changes, pinned, spikes });
  log(`${cands.length} candidate change(s), ${changes.length} kept, ${incidents.length} incident(s), ${pinned.length} pinned, ${spikes.length} spike(s)${firstRun ? " (first run)" : ""}`);
  if (dryRun) { console.log(digest); st.close(); return; }
  await require("./slackClient").createSlackClient({ channel: TARGET }).post({ text: digest, unfurl: false });
  st.close();
}

// Everything a bug check needs for one integration.
async function evidence(integ, days, { st, tickets, liveStatus = true } = {}) {
  const ev = { name: integ.name, days, uses: integ.uses, notes: integ.notes, incidents: [], statusLine: "not checked", changes: [], commits: [], pinned: null, tickets: null };
  const statusSrcs = integ.sources.filter((s) => /status/i.test(s.type));
  if (liveStatus && statusSrcs.length) {
    const lines = [];
    for (const s of statusSrcs) {
      try {
        const g = await S.fetchSource(s);
        ev.incidents.push(...g.status.incidents.filter((i) => i.status !== "resolved"));
        // Report the parts we use; a vendor-wide "degraded" is often an unrelated product.
        const other = g.status.indicator !== "none" && !g.status.degraded.length && !g.status.incidents.length ? ` (${ev.name} overall: ${g.status.description}, not in anything we use)` : "";
        lines.push(g.status.degraded.length ? `degraded: ${g.status.degraded.map((d) => `${d.name} (${d.status})`).join(", ")}` : `operational for what we use${other}`);
      }
      catch (e) { lines.push(`couldn't read (${e.message})`); }
    }
    ev.statusLine = lines.join("; ");
  } else if (!statusSrcs.length) ev.statusLine = "no public status page";
  const since = Date.now() - days * DAY;
  const recent = getJson(st, `intwatch:recent:${integ.key}`, []).filter((c) => Date.parse(c.date || c.seenAt) > since && c.verdict !== "none");
  ev.changes = recent;
  // Item feeds read live too, so a change from before the watcher started still shows.
  if (liveStatus) for (const s of integ.sources.filter((x) => x.type === "discourse" || x.type === "feed")) {
    try { const g = await S.fetchSource(s); for (const i of relevantItems(g.items, integ, s)) if (Date.parse(i.date) > since && !ev.changes.some((c) => c.url === i.url)) ev.changes.push({ ...i, verdict: "", why: "" }); } catch {}
  }
  ev.pinned = getJson(st, `intwatch:pinnedState:${integ.key}`, null);
  if (!ev.pinned && liveStatus && integ.pinned) {
    const vs = integ.sources.find((s) => s.type === "metaVersions");
    if (vs) try { ev.pinned = S.pinnedVersionStatus((await S.fetchSource(vs)).versions, integ.pinned.metaGraph); } catch {}
  }
  ev.commits = await ourCommits(integ, days);
  const t = tickets || await supportTickets(42).catch(() => null);
  if (t) { const b = weekBuckets(matchTickets(t, integ), Date.now(), 6); ev.tickets = { buckets: b, ...spike(b) }; }
  return ev;
}

async function check(key, days) {
  const integ = byKey(key);
  if (!integ) throw new Error(`unknown integration "${key}". Known: ${integrations.map((i) => i.key).join(", ")}`);
  const st = store();
  const ev = await evidence(integ, days, { st });
  st.close();
  console.log(renderCheck(ev));
}

module.exports = { relevantItems, matchTickets, weekBuckets, spike, verdict, renderCheck, renderDigest };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  const days = Number((process.argv.find((a) => a.startsWith("--days=")) || "").split("=")[1]) || Number(process.argv[process.argv.indexOf("--days") + 1]) || 30;
  const go = cmd === "run" ? run({ dryRun: process.argv.includes("--dry-run") })
    : cmd === "check" && arg ? check(arg, days)
    : cmd === "list" ? Promise.resolve(console.log(integrations.map((i) => `${i.key.padEnd(13)} ${i.name.padEnd(30)} ${i.sources.map((s) => s.type).join(", ")}`).join("\n")))
    : Promise.reject(new Error("usage: integrationWatch.js run [--dry-run] | check <integration> [--days N] | list"));
  go.then(() => process.exit(0), (e) => { log("error:", e.message); process.exit(1); });
}
