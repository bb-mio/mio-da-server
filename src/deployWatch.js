// deployWatch — what just went live on app.membership.io, and which tickets it closes out.
//
// Jenkins posts every "searchie prod" build to #8-searchie-jenkins. After a successful
// one, this posts the Jira issues that shipped, each with its linked HubSpot tickets, in
// #mio-digital-assistant. Then it pings each open ticket's owner inside that ticket's
// DA thread, so they can tell the customer the fix is out (Brandon, 2026-10-01). A ticket
// older than the DA's cards has no thread yet: its card is posted first, the way the
// ticket watch does it, so the owner still gets the ping (SRCH-7675 in deploy #960).
// A key with no HubSpot ticket was usually raised in Slack (an enterprise client's
// Slack Connect channel, the support group DM, an escalation channel): those threads are
// linked, and an internal escalation thread gets the "live" reply (escalationThreads.js).
//
//   node src/deployWatch.js run [--dry-run]   launchd (com.mioda.deploy-watch), every 5 min
//   node src/deployWatch.js replay <days>     re-plan past deploys and print them; never posts
//   node src/deployWatch.js index <days>      record which deploy shipped each key (jira.js reads it)
//
// - Jenkins lists the commits since the previous BUILD. A failed or aborted build's
//   commits ship with the next success, so they are carried forward.
// - Commit messages miss keys that only the branch carries (PR #765 "stop contact tags
//   being silently deleted" was branch SRCH-7582, deploy #959), and Jenkins cuts long
//   lists off with "…". So every deploy also takes the keys of the PRs merged into
//   master between the previous deploy's start and this one's (github-ro prs).
// - The DA bot isn't in the Jenkins channel; the user token reads it, as slackReader does.
// - The first run starts at the newest post and never backfills old deploys.
require("./env");
const path = require("path");
const { execFile } = require("child_process");
const { jiraTarget } = require("./jiraApi");

const SOURCE = process.env.DEPLOY_WATCH_SOURCE || "CVD2S9188"; // #8-searchie-jenkins
const JENKINS_BOT = process.env.DEPLOY_WATCH_BOT || "B06AT2G4Q2K";
const JOB = "searchie prod";
const TARGET = process.env.DEPLOY_WATCH_CHANNEL || process.env.SLACK_TICKET_CHANNEL || "C0BER0XHD2S"; // #mio-digital-assistant
const WORKSPACE = "https://northresults.slack.com";
const PORTAL = process.env.HUBSPOT_PORTAL_ID || "23365482";
const GITHUB_RO = process.env.GITHUB_RO || "/Users/brandon/nova-tools/github-ro.mjs";
const NODE = process.env.GITHUB_RO_NODE || "/usr/local/bin/node";
const DEFAULT_BUILD_MIN = 13; // typical "searchie prod" build; used when a post doesn't say
const LOOKBACK_DAYS = 30;     // how far back the first run looks for the previous deploy
const KEY_RE = /\b(?:SRCH|MIO)-\d+(?![\d…])/g; // a key cut off by "…" is not a key
const SHIPPED = /^(Success|Back to normal|Fixed)$/i;

// ── parsing (pure) ─────────────────────────────────────────────────────────────
// "13 min", "9 min 5 sec", "6 days 19 hr" → minutes; only build-sized values count,
// because "Back to normal after 6 days" is the time since the failure, not the build.
function durationMin(s) {
  let m = 0;
  for (const [, n, unit] of String(s || "").matchAll(/(\d+)\s*(day|hr|min|sec)/g)) m += Number(n) * ({ day: 1440, hr: 60, min: 1, sec: 1 / 60 })[unit];
  return m > 0 && m <= 120 ? m : null;
}

// One Jenkins post → { job, build, result, shipped, minutes, changes, truncated } or null.
function parseJenkinsPost(text) {
  const lines = String(text || "").split("\n");
  const head = (lines[0] || "").match(/^(.+?) - #(\d+) (.+?) after (.+?)(?: \(<|$)/);
  if (!head) return null;
  const result = head[3].trim();
  const changes = [];
  for (const l of lines.slice(1)) {
    const m = l.match(/^\s*- (.+?)(?: \[([^\]]+)\])?\s*$/);
    if (m && !/^No new changes$/i.test(m[1].trim())) changes.push({ msg: m[1].trim(), author: m[2] || null });
  }
  return { job: head[1].trim(), build: Number(head[2]), result, shipped: SHIPPED.test(result), minutes: durationMin(head[4]), changes, truncated: /…\s*$/.test(String(text).trim()) };
}

const keysIn = (texts) => [...new Set(texts.flatMap((t) => String(t || "").match(KEY_RE) || []))];

// Walk prod posts oldest-first. A shipped build takes its own changes plus any carried
// from failed builds since the last success. State: { pending, lastShipped }.
function planShipments(posts, state = {}) {
  let pending = state.pending || { builds: [], changes: [] };
  let last = state.lastShipped || null;
  const shipments = [];
  for (const p of posts) {
    const j = p.parsed;
    if (!j || j.job !== JOB) continue;
    if (!j.shipped) { pending = { builds: [...pending.builds, j.build], changes: [...pending.changes, ...j.changes] }; continue; }
    const changes = [...pending.changes, ...j.changes];
    shipments.push({ ts: p.ts, build: j.build, minutes: j.minutes, carried: pending.builds, changes, keys: keysIn(changes.map((c) => c.msg)), truncated: j.truncated, prev: last });
    pending = { builds: [], changes: [] };
    last = { ts: p.ts, minutes: j.minutes };
  }
  return { shipments, state: { pending, lastShipped: last } };
}

// A PR is in a deploy when it merged after the previous deploy's build started and
// before this one's did. Its keys come from the branch name, else the title's FIRST key:
// titles name related work too ("SRCH-7684: … (SRCH-7680 follow-up)").
function windowFor(s) {
  const start = (x) => Number(x.ts) - (x.minutes || DEFAULT_BUILD_MIN) * 60;
  return s.prev ? { from: start(s.prev), to: start(s) } : null;
}
function prKeysInWindow(prs, win) {
  if (!win) return [];
  const own = (p) => { const k = keysIn([p.ref]); return k.length ? k : keysIn([p.title]).slice(0, 1); };
  return [...new Set(prs.filter((p) => p.mergedAt / 1000 > win.from && p.mergedAt / 1000 <= win.to).flatMap(own))];
}

// ── rendering (pure) ───────────────────────────────────────────────────────────
const when = (ts) => new Date(Number(ts) * 1000).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
const linkText = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\|/g, "/").replace(/\s+/g, " ").trim();
const jiraUrl = (key) => `https://${jiraTarget().site}/browse/${key}`;
const hsUrl = (id) => `https://app.hubspot.com/contacts/${PORTAL}/record/0-5/${id}`;
const threadUrl = (ts) => `${WORKSPACE}/archives/${TARGET}/p${String(ts).replace(".", "")}`;
const cut = (s, n) => (String(s || "").length > n ? String(s).slice(0, n - 1) + "…" : String(s || ""));

const day = (ts) => new Date(Number(ts) * 1000).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// One Slack escalation thread under a key. Its raiser is tagged here only when the thread
// itself couldn't get the reply (client channel, group DM, bot not a member), and only
// the first time that key ships (SRCH-7692 went out in #954, #955 and #959).
function threadLine(t) {
  const where = t.kind === "group" ? "support group DM" : `#${t.channelName || t.channel}`;
  const bits = [`Slack: <${t.url}|${linkText(where)}>`];
  if (t.raiser) bits.push(`raised by ${t.tag ? `<@${t.raiser.id}>` : t.raiser.name}`);
  bits.push(day(t.raisedAt || t.firstTs));
  if (t.kind === "client") bits.push("client's Slack Connect channel");
  if (t.replied) bits.push("replied in thread");
  return `      ↳ ${bits.join(" · ")}`;
}

// rows: [{ key, summary, status, tickets: [{ id, subject, owner, closed, thread }], threads: [...] }]
function renderNotice(s, rows) {
  const nTickets = rows.reduce((n, r) => n + r.tickets.length, 0);
  const nThreads = rows.reduce((n, r) => n + (r.threads || []).length, 0);
  const counts = [nTickets && plural(nTickets, "HubSpot ticket"), nThreads && plural(nThreads, "Slack thread")].filter(Boolean);
  const out = [`🚀 *Live in production: app.membership.io* · deploy #${s.build} · ${when(s.ts)}${counts.length ? " · " + counts.join(" · ") : ""}`];
  if (s.carried.length) out.push(`_Also ships the changes from failed build${s.carried.length > 1 ? "s" : ""} ${s.carried.map((b) => "#" + b).join(", ")}._`);
  for (const r of rows) {
    const status = r.status ? ` · Jira: ${r.status}` : "";
    const summary = r.summary ? " " + linkText(cut(r.summary, 90)) : "";
    const threads = r.threads || [];
    const none = r.tickets.length ? "" : threads.length ? " · no HubSpot ticket, raised in Slack" : " · no HubSpot tickets or Slack escalations";
    out.push(`• *<${jiraUrl(r.key)}|${r.key}>*${summary}${status}${none}`);
    for (const t of threads) out.push(threadLine(t));
    for (const t of r.tickets) {
      const bits = [`<${hsUrl(t.id)}|${linkText(cut(t.subject || "ticket " + t.id, 70))}>`, t.owner || "unassigned"];
      if (t.closed) bits.push("closed");
      else if (t.thread) bits.push(`<${threadUrl(t.thread)}|ticket thread>`);
      else if (t.newCard) bits.push("ticket card + thread to be posted");
      else bits.push("no DA thread");
      out.push(`      ↳ ${bits.join(" · ")}`);
    }
  }
  const unkeyed = s.changes.filter((c) => !(c.msg.match(KEY_RE) || []).length).length;
  if (unkeyed) out.push(`_Plus ${unkeyed} change${unkeyed === 1 ? "" : "s"} with no Jira key._`);
  return out.join("\n");
}

function renderPing({ key, summary, build, ts, mention, slack = false }) {
  return `${mention ? mention + " " : ""}✅ *${key}* is now live in production (app.membership.io deploy #${build}, ${when(ts)})${summary ? `: ${cut(summary, 120)}` : ""}. ${slack ? "If a client reported this, let them know." : "If it fixes this ticket, let the customer know."}`;
}

// ── IO ─────────────────────────────────────────────────────────────────────────
const axios = () => require("axios");

async function fetchProdPosts({ oldest, latest } = {}) {
  const posts = [];
  let cursor;
  do {
    const r = await axios().get("https://slack.com/api/conversations.history", {
      headers: { Authorization: `Bearer ${process.env.SLACK_USER_TOKEN}` }, timeout: 20000,
      params: { channel: SOURCE, limit: 200, cursor, ...(oldest ? { oldest } : {}), ...(latest ? { latest } : {}) },
    });
    if (!r.data.ok) throw new Error(`Slack history: ${r.data.error}`);
    for (const m of r.data.messages || []) {
      if (m.bot_id !== JENKINS_BOT) continue;
      const a = (m.attachments || [])[0] || {};
      const text = (a.fields && a.fields[0] && a.fields[0].value) || a.text || a.fallback || m.text || "";
      const parsed = parseJenkinsPost(text);
      if (parsed && parsed.job === JOB) posts.push({ ts: m.ts, parsed });
    }
    cursor = r.data.response_metadata && r.data.response_metadata.next_cursor;
  } while (cursor);
  return posts.sort((a, b) => Number(a.ts) - Number(b.ts));
}

function mergedPrs(sinceSec) {
  return new Promise((resolve) => {
    execFile(NODE, [GITHUB_RO, "prs", "searchie", "master", "--since", new Date(sinceSec * 1000).toISOString(), "--limit", "30"], { timeout: 60000 }, (err, stdout) => {
      if (err) return resolve(null); // the notice says the GitHub check didn't run
      resolve(String(stdout).trim().split("\n").filter(Boolean).map((l) => { const [number, merged, ref, title] = l.split("\t"); return { number: Number(number), mergedAt: Date.parse(merged), ref, title }; }));
    });
  });
}

async function jiraIssue(key) {
  const { host, prefix } = jiraTarget();
  const auth = "Basic " + Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_TOKEN || process.env.JIRA_API_TOKEN}`).toString("base64");
  const r = await axios().get(`https://${host}${prefix}/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,status`, { headers: { Authorization: auth, accept: "application/json" }, timeout: 20000 });
  const f = r.data.fields || {};
  return { summary: f.summary || "", status: (f.status || {}).name || "" };
}

function defaultDeps({ dryRun }) {
  const { createStore } = require("./store");
  const { createSlackClient } = require("./slackClient");
  const { createHubspotTickets } = require("./hubspotTickets");
  const { createHubspotClient } = require("./hubspotClient");
  const { handleTicketEvent } = require("./ticket");
  const { parseMapping } = require("./ticketWatch");
  const hs = createHubspotTickets();
  const store = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
  const slack = createSlackClient({ channel: TARGET });
  const esc = require("./escalationThreads").createEscalationFinder();
  return {
    slackThreads: (key) => esc.threadsFor(key), canReply: (t) => esc.canReply(t), replyInThread: (t, text) => esc.reply(t, text),
    store, slack,
    fetchProdPosts, mergedPrs, jiraIssue,
    // Same card a new ticket gets (ticket.js); returns the thread it started.
    postCard: async (id) => { await handleTicketEvent(await createHubspotClient().fetchTicket(id), { slack, store }); return store.get("ticket", id) || null; },
    tickets: (key) => hs.ticketsForJiraKey(key),
    owner: (id) => (id ? hs.owner(id) : null),
    mapping: parseMapping(process.env.SLACK_USER_MAPPING),
    dryRun,
    log: (...a) => console.log(new Date().toISOString(), "[deploy-watch]", ...a),
  };
}

// Build the rows for one shipment: keys from Jenkins + merged PRs, Jira, HubSpot.
// A deploy's keys: its Jenkins change list plus the PRs merged into master in its window.
async function keysFor(s, deps) {
  const win = windowFor(s);
  const prs = win ? await deps.mergedPrs(win.from - 3600) : null;
  return { keys: [...new Set([...s.keys, ...(prs ? prKeysInWindow(prs, win) : [])])], githubChecked: !!prs };
}

// What shipped when, by key (2026-10-16). "Is SRCH-1234 live?" used to mean a full replay:
// Slack, GitHub, Jira and HubSpot for every key of every deploy, 30-90 s a run, and one answer
// re-ran it 13 times. Each key now records its deploys here and jira.js prints them.
const shippedKey = (key) => `deploywatch:key:${key}`;
function recordShipment(store, s, keys) {
  for (const key of keys) {
    let rec = null;
    try { rec = JSON.parse(store.getMeta(shippedKey(key)) || "null"); } catch { /* rewrite it */ }
    const deploys = (rec && rec.deploys) || [];
    if (!deploys.some((d) => d.build === s.build)) deploys.push({ build: s.build, ts: s.ts });
    deploys.sort((a, b) => Number(a.ts) - Number(b.ts));
    store.setMeta(shippedKey(key), JSON.stringify({ deploys }));
  }
}
const etTime = (ts) => new Date(Number(ts) * 1000).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
function shippedLine(store, key) {
  if (/^MIO-\d+$/.test(key)) return "Production deploy: not tracked for MIO (V3) keys; the deploy watch covers app.membership.io (SRCH) only.";
  if (!/^SRCH-\d+$/.test(key)) return null;
  let rec = null;
  try { rec = JSON.parse(store.getMeta(shippedKey(key)) || "null"); } catch { /* none */ }
  if (rec && rec.deploys && rec.deploys.length) return `Production deploy (deploy watch): LIVE, shipped in ${rec.deploys.map((d) => `#${d.build} on ${etTime(d.ts)}`).join(", ")}.`;
  const since = store.getMeta("deploywatch:indexedSince");
  return `Production deploy (deploy watch): not in any app.membership.io production deploy${since ? ` since ${etTime(since)}` : ""}. Jira's status lags: "Merged" without a deploy here means it hasn't gone out yet.`;
}

async function rowsFor(s, deps) {
  const { keys, githubChecked } = await keysFor(s, deps);
  const rows = [];
  for (const key of keys) {
    const issue = await deps.jiraIssue(key).catch((e) => { deps.log(`jira ${key}: ${e.message}`); return { summary: "", status: "" }; });
    const tickets = [];
    for (const t of await deps.tickets(key).catch((e) => { deps.log(`hubspot ${key}: ${e.message}`); return []; })) {
      const o = await Promise.resolve(deps.owner(t.ownerId)).catch(() => null);
      tickets.push({ ...t, owner: (o && o.firstName) || null, ownerEmail: (o && o.email) || null, thread: deps.store.get("ticket", t.id) || null });
    }
    // No HubSpot ticket: look for where it was raised in Slack instead.
    const threads = tickets.length || !deps.slackThreads ? [] : await deps.slackThreads(key).catch((e) => { deps.log(`slack threads ${key}: ${e.message}`); return []; });
    rows.push({ key, ...issue, tickets, threads });
  }
  return { rows, githubChecked };
}

async function announce(s, deps) {
  const { rows, githubChecked } = await rowsFor(s, deps);
  if (!deps.dryRun) recordShipment(deps.store, s, rows.map((r) => r.key));
  if (!rows.length) { deps.log(`deploy #${s.build}: no Jira keys, nothing to announce`); return { posted: false, pings: [] }; }
  // An open ticket with no thread gets its card first, so the ping has somewhere to go.
  let carded = 0;
  for (const r of rows) for (const t of r.tickets) {
    if (t.closed || t.thread) continue;
    if (deps.dryRun) { t.newCard = true; continue; }
    t.thread = await deps.postCard(t.id).catch((e) => { deps.log(`card for ${t.id} failed: ${e.message}`); return null; });
    if (t.thread) carded++;
  }
  // Slack escalation threads: reply in the internal ones (first, so the notice can say
  // which got a reply and tag the raiser of the rest).
  const slackPings = [];
  for (const r of rows) for (const t of r.threads || []) {
    if (!(await Promise.resolve(deps.canReply(t)).catch(() => false))) continue;
    const k = `deploywatch:slackpinged:${t.channel}:${t.rootTs}:${r.key}`;
    const text = renderPing({ key: r.key, summary: r.summary, build: s.build, ts: s.ts, mention: t.raiser ? `<@${t.raiser.id}>` : "", slack: true });
    if (deps.dryRun) { slackPings.push({ where: `${t.channelName || t.channel} ${t.rootTs}`, text }); t.replied = true; continue; }
    if (deps.store.getMeta(k)) { t.replied = true; continue; }
    try { await deps.replyInThread(t, text); deps.store.setMeta(k, String(s.build)); t.replied = true; }
    catch (e) { deps.log(`reply in ${t.channel}/${t.rootTs} failed: ${e.message}`); }
  }
  const tagKey = (t, key) => `deploywatch:slacktagged:${t.channel}:${t.rootTs}:${key}`;
  for (const r of rows) for (const t of r.threads || []) t.tag = !!(t.raiser && !t.replied && !deps.store.getMeta(tagKey(t, r.key)));
  let notice = renderNotice(s, rows);
  if (!githubChecked) notice += `\n_Couldn't check the PRs merged on GitHub, so keys that only appear in branch names may be missing._`;
  const pings = [];
  for (const r of rows) for (const t of r.tickets) {
    if (t.closed || !(t.thread || t.newCard)) continue;
    const mention = t.ownerEmail && deps.mapping[String(t.ownerEmail).toLowerCase()] ? `<@${deps.mapping[String(t.ownerEmail).toLowerCase()]}>` : "";
    pings.push({ ticket: t.id, key: r.key, thread: t.thread || "(new card)", text: renderPing({ key: r.key, summary: r.summary, build: s.build, ts: s.ts, mention }) });
  }
  if (deps.dryRun) {
    console.log(`\n----- notice → ${TARGET}\n${notice}`);
    for (const p of pings) console.log(`----- ping → thread ${p.thread} (ticket ${p.ticket})\n${p.text}`);
    for (const p of slackPings) console.log(`----- reply → escalation thread #${p.where}\n${p.text}`);
    return { posted: false, pings, slackPings };
  }
  const noticed = deps.store.getMeta(`deploywatch:noticed:${s.build}`);
  if (!noticed) {
    const r = await deps.slack.post({ text: notice, unfurl: false });
    deps.store.setMeta(`deploywatch:noticed:${s.build}`, String((r && r.ts) || Date.now()));
    for (const row of rows) for (const t of row.threads || []) if (t.tag) deps.store.setMeta(tagKey(t, row.key), String(s.build));
  } else if (carded && /^\d+\.\d+$/.test(noticed)) {
    await deps.slack.update({ ts: noticed, text: notice }).catch((e) => deps.log(`notice update failed: ${e.message}`)); // link the new threads
  }
  for (const p of pings) {
    const k = `deploywatch:pinged:${p.ticket}:${p.key}`;
    if (deps.store.getMeta(k)) continue;
    await deps.slack.post({ text: p.text, thread_ts: p.thread, unfurl: false });
    deps.store.setMeta(k, String(s.build));
  }
  const threadCount = rows.reduce((n, r) => n + (r.threads || []).length, 0);
  const replied = rows.reduce((n, r) => n + (r.threads || []).filter((t) => t.replied).length, 0);
  deps.log(`deploy #${s.build}: ${rows.length} key(s), ${carded} new card(s), ${pings.length} ping(s), ${threadCount} Slack thread(s), ${replied} replied`);
  return { posted: true, pings };
}

const loadState = (store) => { try { return JSON.parse(store.getMeta("deploywatch:state") || "{}"); } catch { return {}; } };
const saveState = (store, st) => store.setMeta("deploywatch:state", JSON.stringify(st));

async function run(deps) {
  const { store, log } = deps;
  let cursor = store.getMeta("deploywatch:cursor");
  let state = loadState(store);
  if (!cursor) {
    // First run: start at the newest post, but remember the last deploy (and any failed
    // builds after it) so the next deploy's PR window and carry-forward are right.
    const posts = await deps.fetchProdPosts({ oldest: String(Date.now() / 1000 - LOOKBACK_DAYS * 86400) });
    state = planShipments(posts, {}).state;
    cursor = posts.length ? posts[posts.length - 1].ts : String(Date.now() / 1000);
    if (!deps.dryRun) { saveState(store, state); store.setMeta("deploywatch:cursor", cursor); }
    log(`initialized at ${cursor} (last deploy ${state.lastShipped ? state.lastShipped.ts : "none in " + LOOKBACK_DAYS + " days"})`);
    return { initialized: true };
  }
  const posts = await deps.fetchProdPosts({ oldest: cursor });
  for (const p of posts) {
    const plan = planShipments([p], state);
    for (const s of plan.shipments) await announce(s, deps); // throws → cursor stays, next run retries
    state = plan.state;
    if (!deps.dryRun) { saveState(store, state); store.setMeta("deploywatch:cursor", p.ts); }
  }
  return { processed: posts.length };
}

async function replay(days, deps) {
  const posts = await deps.fetchProdPosts({ oldest: String(Date.now() / 1000 - (days + LOOKBACK_DAYS) * 86400) });
  const { shipments } = planShipments(posts, {});
  const since = Date.now() / 1000 - days * 86400;
  for (const s of shipments.filter((x) => Number(x.ts) >= since)) await announce(s, { ...deps, dryRun: true });
}

// Backfill the key index from past deploys: Slack and GitHub only, never posts.
async function indexDeploys(days, deps) {
  const posts = await deps.fetchProdPosts({ oldest: String(Date.now() / 1000 - (days + LOOKBACK_DAYS) * 86400) });
  const { shipments } = planShipments(posts, {});
  const since = Math.floor(Date.now() / 1000 - days * 86400);
  const inRange = shipments.filter((x) => Number(x.ts) >= since);
  let entries = 0;
  for (const s of inRange) { const { keys } = await keysFor(s, deps); recordShipment(deps.store, s, keys); entries += keys.length; }
  const prev = deps.store.getMeta("deploywatch:indexedSince");
  if (!prev || since < Number(prev)) deps.store.setMeta("deploywatch:indexedSince", String(since));
  deps.log(`indexed ${inRange.length} deploys from the last ${days} days: ${entries} key entries`);
}

module.exports = { parseJenkinsPost, durationMin, keysIn, planShipments, windowFor, prKeysInWindow, renderNotice, renderPing, run, replay, announce, recordShipment, shippedLine, indexDeploys };

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  const dryRun = process.argv.includes("--dry-run");
  const deps = defaultDeps({ dryRun });
  const go = cmd === "run" ? run(deps) : cmd === "replay" ? replay(Number(arg) || 7, deps) : cmd === "index" ? indexDeploys(Number(arg) || 90, deps) : Promise.reject(new Error("usage: deployWatch.js run [--dry-run] | replay <days> | index <days>"));
  go.then(() => { deps.store.close(); process.exit(0); }, (e) => { deps.log("error: " + e.message); try { deps.store.close(); } catch {} process.exit(1); });
}
