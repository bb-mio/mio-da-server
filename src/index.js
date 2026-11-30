// mio-surface-server — community -> Slack poller entrypoint.
//
// Modes (env):
//   DRY_RUN=1     log what it would post to Slack instead of sending
//   SEED_ONLY=1   mark all current posts/comments as seen (no posts), then exit
//                 — run once on first deploy so we don't flood the channel with
//                   a thread for every existing discussion.
//   POLL_INTERVAL_MS  default 300000 (5 min)
//   STORE_PATH        default ./data/state.db
//   SLACK_CHANNEL     default #mio-da

const path = require("path");
const fs = require("fs");
require("./env"); // load .env into process.env

// Pure modules (no native deps) are safe to require at top level for testing.
const { handleCommunityEvent } = require("./community");
const { newEventsFrom } = require("./poller");
const { handleTicketEvent, bodyBlocks } = require("./ticket");
const { classifyTicket } = require("./classifier");
const sla = require("./sla");
const communityWatch = require("./communityWatch");
const { createAlertPipeline } = require("./communityAlerts");
const { createMemberDirectory } = require("./memberDirectory");
const { extractReply, stripMarkdown } = require("./mioVaRunner");
const usage = require("./usage");
const lessons = require("./lessons");
const unsub = require("./unsubscribe");
const { auditCapabilities, auditNovaSession } = require("./capabilityAudit");
const { cleanBody } = require("./format");
const { detectSpam, senderParts, FREE_PROVIDERS } = require("./spam");
const jevTriage = require("./jevTriage");
const { createChargebeeClient } = require("./chargebeeClient");
const { customerModalView } = require("./customerInfo");
const { isDfyInquiry } = require("./successMatch");
const { buildCard } = require("./successCard");
const successState = require("./successState");
const uptimeLog = require("./uptimeLog"); // dependency uptime history (Nova session, Claude OAuth) + owner alerts
const SUCCESS_CHANNEL = process.env.SUCCESS_CHANNEL_ID || "C07KVC68Y6Q";

// A modal that opens at once (Slack's trigger_id lasts 3 seconds) and is filled in with views.update once the slow
// part (a HubSpot or community fetch) is done.
const loadingModal = (title, text) => ({ type: "modal", title: { type: "plain_text", text: title }, close: { type: "plain_text", text: "Close" }, blocks: [{ type: "section", text: { type: "mrkdwn", text: `⏳ ${text}` } }] });

// Bounded worker pool (src/workerPool.js). Each worker is a separate node process running a
// mostly network-bound claude stream, so several run fine in parallel. Cap at
// MIOVA_CONCURRENCY (default 3) to stay under Claude rate limits; execute BUILDS also run one
// at a time so concurrent sandbox writes can't collide (that is how duplicate prices got
// made). A request that has to wait shows its place on its own Slack message:
// "⏳ Requesting Mio DA… (Queue: 3/3, currently 4th)" (Brandon, 2026-10-13).
const MAX_CONCURRENT = Math.max(1, Number(process.env.MIOVA_CONCURRENCY || 3));
let queueSlack = null;
const botWeb = () => { if (!queueSlack) { const { WebClient } = require("@slack/web-api"); queueSlack = new WebClient(process.env.SLACK_BOT_TOKEN); } return queueSlack; };
// The Cancel button (src/runControl.js): every queued DA run is registered here.
const runControl = require("./runControl");
const procTree = require("./procTree");
const runs = runControl.createRegistry();
const workerPool = require("./workerPool").createPool({
  max: MAX_CONCURRENT,
  log: (m) => console.log(new Date().toISOString(), m),
  note: ({ channel, ts, runId }, text) => {
    if (process.env.DRY_RUN === "1") return Promise.resolve();
    const run = runId ? runs.get(runId) : null;
    // A live run's message keeps its Cancel button while it waits; after its first edit.
    return Promise.resolve(run && run.ui).catch(() => {}).then(() => botWeb().chat.update({ channel, ts, text, ...(run ? { blocks: runControl.withControls({ text }, runId) } : {}) }));
  },
});
const sectionOf = (text) => [{ type: "section", text: { type: "mrkdwn", text: String(text || " ").slice(0, 2900) } }];
const RUN_STDIO = ["inherit", "inherit", "inherit", "ipc"]; // ipc: the worker reports its status message
const runEnv = (run) => ({ MIODA_RUN_ID: run.id, MIODA_STATUS_TS: run.statusTs || "" });

// Register a DA run for the Cancel button and put the button on its message straight away.
// statusTs: the message the worker will edit (pre-posted "Requesting…"); note: the request's
// own message when it's a different one ("✍️ drafting the customer reply…").
function registerRun({ kind, channel, threadTs, statusTs, note, usageId, log = () => {} }) {
  const separateNote = note && note.ts && note.ts !== statusTs;
  const run = runs.add({ kind, channel: (note && note.channel) || channel, threadTs: threadTs || null, statusTs: statusTs || null,
    noteTs: separateNote ? note.ts : null, noteBase: separateNote ? note.base : null, usageId: usageId || null });
  const ts = statusTs || (note && note.ts);
  const text = (note && note.base) || "⏳ Requesting Mio DA…";
  run.ui = ts && process.env.DRY_RUN !== "1"
    ? botWeb().chat.update({ channel: run.channel, ts, text, blocks: runControl.withControls({ text }, run.id) }).catch((e) => log(`run ${run.id}: couldn't add the Cancel button: ${e.data ? e.data.error : e.message}`))
    : Promise.resolve();
  return run;
}

// The worker process of a run: it can tell us its status message, and Cancel can stop it.
function trackChild(run, child) {
  runs.started(run.id, child);
  child.on("message", (m) => { if (m && m.type === "run-status") runs.setStatus(run.id, m.ts); });
}

// A run ended (finished, failed or cancelled): take the Cancel button off its messages. The
// status message is re-read so the worker's last text (✅ finished, partial findings…) is kept.
async function endRun(run, log = () => {}) {
  if (!run || run.ended) return;
  run.ended = true;
  runs.end(run.id);
  if (run.cancelledBy || process.env.DRY_RUN === "1") return; // Cancel already rewrote its messages
  await new Promise((r) => setTimeout(r, 1500)); // let the worker's last edit land first
  const web = botWeb();
  if (run.noteTs) await web.chat.update({ channel: run.channel, ts: run.noteTs, text: run.noteBase, blocks: sectionOf(run.noteBase) }).catch(() => {});
  if (!run.statusTs) return;
  try {
    const r = run.threadTs
      ? await web.conversations.replies({ channel: run.channel, ts: run.threadTs, oldest: run.statusTs, latest: run.statusTs, inclusive: true, limit: 5 })
      : await web.conversations.history({ channel: run.channel, oldest: run.statusTs, latest: run.statusTs, inclusive: true, limit: 1 });
    const m = (r.messages || []).find((x) => x.ts === run.statusTs);
    if (!m || !runControl.hasControls(m.blocks)) return;
    await web.chat.update({ channel: run.channel, ts: run.statusTs, text: m.text || " ", blocks: runControl.withoutControls(m.blocks) || sectionOf(m.text) });
  } catch (e) { log(`run ${run.id}: couldn't take the Cancel button off: ${e.data ? e.data.error : e.message}`); }
}

// Close a run's usage row from its exit: cancelled, failed, or (code 0) left to the worker.
// Node's network AggregateError (ETIMEDOUT on every address) has an EMPTY .message, so log the code.
function errCode(e) {
  if (!e) return "unknown error";
  const c = e.code || (e.cause && e.cause.code) || (e.errors && e.errors[0] && e.errors[0].code);
  return [c, e.message].filter(Boolean).join(" ") || String(e);
}

function finishUsage(run, usageId, code, errMsg) {
  if (!usageId) return;
  if (run && run.cancelledBy) usage.finish(usageId, { status: "cancelled", error: `cancelled by ${run.cancelledBy}` });
  else if (errMsg) usage.finish(usageId, { status: "error", error: errMsg });
  else if (code !== 0) usage.finish(usageId, { status: "error", error: `worker exited ${code}` });
}
// Queue a worker; start(done) must spawn the child and call done() when it exits. `note`
// ({ channel, ts, base }) is the request's own message, for the queue line. Resolves when
// THIS worker finishes.
function scheduleWorker(isBuild, start, note = null) { return workerPool.schedule(isBuild, start, note); }
// Resolve once nothing is running or queued (shutdown drain).
function drainWorkers() { return workerPool.drain(); }
const DRAFT_TYPES = new Set(["feasibility", "feature"]);

// Draft in a dedicated worker PROCESS (not the server's event loop) so the heavy
// claude stream can't starve Socket Mode / polling. Serialized: one worker at a
// time (the Go has 2 cores). The server just spawns and waits on the child.
// auto: { trigger, afterHours } for an automatic run (the HubSpot note's heading): afterHours is
// the after-hours DA (src/autoRun.js), a background job that waits behind people's runs; without
// it, the poller's on-shift new-ticket draft. by: who clicked Run DA (the note says so).
function enqueueDraft({ ticket, store, log, extraContext, statusTs, auto = null, by = null, byId = null }) {
  const ch = process.env.SLACK_TICKET_CHANNEL || process.env.SLACK_CHANNEL;
  const note = statusTs ? { channel: ch, ts: statusTs, base: "⏳ Requesting Mio DA…" } : null;
  const thread_ts = store.get("ticket", ticket.id) || "";
  const afterHours = !!(auto && auto.afterHours);
  if (afterHours && !thread_ts) { log(`auto DA: no Slack card for ticket ${ticket.id}, not run`); return Promise.resolve(); }
  const run = registerRun({ kind: `draft ${ticket.id}`, channel: ch, threadTs: thread_ts, statusTs, note, log });
  if (note) note.runId = run.id;
  const env = {
    ...process.env, ...runEnv(run),
    ...(auto ? { MIODA_AUTO_TRIGGER: auto.trigger, ...(afterHours ? { MIODA_AUTO_RUN: "1" } : {}) } : {}),
    ...(by ? { MIODA_RUN_BY: by } : {}),
  };
  let started = false;
  const queued = workerPool.schedule(false, (done) => {
    started = true;
    run.ui.finally(() => {
      const { spawn } = require("child_process");
      // Fixed argv positions: [ticketId, thread_ts, extraContext, statusTs]. statusTs
      // (if set) is a pre-posted "Requesting…" message the worker morphs into status.
      const args = [path.join(__dirname, "draftWorker.js"), ticket.id, thread_ts, extraContext || "", statusTs || ""];
      log(`spawning draft worker for ticket ${ticket.id}${extraContext ? " (with added context)" : ""}${afterHours ? " (after-hours DA)" : ""}…`);
      const child = spawn(process.execPath, args, {
        cwd: path.join(__dirname, ".."), env, stdio: RUN_STDIO,
      });
      trackChild(run, child);
      child.on("exit", (code) => {
        log(`draft worker for ${ticket.id} exited (${code})${run.cancelledBy ? " (cancelled)" : ""}`);
        if (!auto) require("./donePing").pingDone({ userId: byId, channel: ch, thread_ts, code, cancelled: run.cancelledBy }, { log });
        endRun(run, log); done();
      });
      child.on("error", (e) => { log(`draft worker spawn error: ${e.message}`); endRun(run, log); done(); });
    });
  }, note, run.id, { background: afterHours });
  // An after-hours run dropped from the queue at 9 AM never started: close it out.
  if (afterHours) queued.then(() => { if (!started) { endRun(run, log); log(`after-hours DA run for ${ticket.id} dropped (shift started)`); } });
  return queued;
}

// Free-form /mio-da ask — same worker+serialization pattern so it can't deadlock
// or thrash the 2-core CPU alongside ticket drafts.
// Pull any HubSpot ticket links (…/record/0-5/{id}) out of the text and fetch
// those tickets, so mio-da can analyze a ticket someone pasted into a thread.
// Links live in a message's ATTACHMENT metadata, not its text. A forwarded Slack
// message carries the source permalink in from_url/title_link, so harvesting these
// is what makes a forward expand into the WHOLE source thread rather than just the
// single shared message. Fed only to fetchLinkedSlackThreads, which ignores any URL
// that isn't a Slack permalink — so link unfurls never pollute the prompt.
const attachLinks = (m) => (m.attachments || []).flatMap((a) => [a.from_url, a.title_link, a.original_url]).filter(Boolean).join(" ");

// The images people posted in the thread the DA was mentioned in (screenshots, forwarded
// messages with images) that this thread's DA session hasn't been given yet, downloaded and
// listed for the runner to attach (src/slackThreadImages.js, src/images.js). Before 2026-10-23 a
// mention thread's images never reached the DA at all. Tracked per thread in meta imgs:<ts>,
// so a follow-up only adds the new ones; the DA's own posts are skipped.
async function threadImagesBlock(client, channel, rootTs, { messages, store, log = () => {} } = {}) {
  try {
    const si = require("./slackThreadImages");
    const msgs = (messages || ((await client.conversations.replies({ channel, ts: rootTs, limit: 100 })).messages || [])).filter((m) => !m.bot_id);
    const key = `imgs:${rootTs}`;
    const given = new Set(String((store && store.getMeta(key)) || "").split(",").filter(Boolean));
    const files = si.imageFiles(msgs, { max: 40 }).filter((f) => !given.has(f.id)).slice(0, 8);
    if (!files.length) return "";
    const got = await si.download(files, { tokens: [process.env.SLACK_BOT_TOKEN, process.env.SLACK_USER_TOKEN], log });
    const savedIds = got.saved.map((x) => x.id);
    if (store && savedIds.length) store.setMeta(key, [...given, ...savedIds].join(","));
    log(`thread images ${rootTs}: ${got.saved.length} attached, ${got.failed.length} couldn't be opened`);
    return si.block(got, "this Slack thread");
  } catch (e) { log(`thread images ${rootTs} failed: ${e.message}`); return ""; }
}

// What a RESUMED session hasn't seen in its thread (src/threadUpdates.js): the messages posted
// since its last run ended, and the ticket re-read whole from HubSpot when a customer replied in
// between (the Customer replied card cuts each email at 1,200 characters). Used by every path
// that resumes a thread's session: a follow-up mention, ✅ Yes draft it, 🔁 Replicate, 💬 Add
// context. Best-effort: on any failure the resume goes ahead with the ask alone, as before.
async function threadFreshContext(client, channel, rootTs, { store, hubspot, skipTs = [], log = () => {} } = {}) {
  const tu = require("./threadUpdates");
  const out = { updates: "", ticketWhole: "", messages: undefined };
  try {
    const messages = [];
    let cursor;
    for (let page = 0; page < 5; page++) { // replies come oldest first: page to reach the newest
      const r = await client.conversations.replies({ channel, ts: rootTs, limit: 200, ...(cursor ? { cursor } : {}) });
      messages.push(...(r.messages || []));
      cursor = r.response_metadata && r.response_metadata.next_cursor;
      if (!cursor) break;
    }
    out.messages = messages;
    const fresh = tu.newMessages(messages, { rootTs, sinceTs: store && store.getMeta && store.getMeta(tu.seenKey(rootTs)), skipTs });
    out.updates = tu.render(fresh);
    const ticket = tu.hasCustomerReply(fresh) && store && store.ticketForThread ? store.ticketForThread(rootTs) : null;
    if (ticket && hubspot) {
      try {
        const x = await hubspot.fetchTicketExtras(ticket, { downloadDir: require("os").tmpdir() });
        const b = require("./ticketThread").block(ticket, x);
        if (b) out.ticketWhole = `--- HUBSPOT TICKET ${ticket}: re-read from HubSpot just now because the customer replied (the card in the thread is cut off) ---\n${b}\n--- END TICKET ---`;
      } catch (e) { log(`resume ${rootTs}: ticket ${ticket} re-read failed: ${e.message}`); }
    }
    if (fresh.length) log(`resume ${rootTs}: ${fresh.length} new thread message(s)${out.ticketWhole ? " + ticket re-read" : ""}`);
  } catch (e) { log(`resume ${rootTs}: thread read failed: ${e.message}`); }
  return out;
}

// A stored button prompt (draftctx) resumed later: add what the thread gained since, if anything.
async function withFreshContext(prompt, { client, channel, rootTs, resume, store, hubspot, skipTs = [], log }) {
  if (!resume) return prompt; // no session = a fresh run that re-reads from its stored prompt anyway
  const f = await threadFreshContext(client, channel, rootTs, { store, hubspot, skipTs, log });
  if (!f.updates && !f.ticketWhole) return prompt;
  return require("./threadUpdates").resumePrompt({ ask: prompt, updates: f.updates, ticketWhole: f.ticketWhole });
}

async function fetchLinkedTickets(text, hubspot, log, { skip = [] } = {}) {
  if (!hubspot) return "";
  const ids = [...new Set([...String(text).matchAll(/record\/0-5\/(\d+)/g)].map((m) => m[1]))].filter((id) => !skip.map(String).includes(id)).slice(0, 3);
  if (!ids.length) return "";
  const parts = [];
  for (const id of ids) {
    // The first linked ticket is read WHOLE: every email, the contact's other threads and its
    // screenshots, same as a ticket card's thread. A pasted link used to bring only the last 6
    // emails as text, so "look at his recent screenshots" had nothing to look at (Rowan
    // Endacott, 2026-10-23: his invoice screenshots held the amount, card and descriptor).
    if (id === ids[0] && hubspot.fetchTicketExtras) {
      try {
        const x = await hubspot.fetchTicketExtras(id, { downloadDir: require("os").tmpdir() });
        const b = require("./ticketThread").block(id, x);
        if (b) {
          const t = await hubspot.fetchTicket(id).catch(() => ({}));
          parts.push([
            `--- HUBSPOT TICKET ${id} (read whole from HubSpot just now) ---`,
            `Pipeline: ${t.pipelineName || "?"}${t.stageName ? " · " + t.stageName : ""}`,
            `From: ${[t.senderName, t.senderEmail || x.senderEmail].filter(Boolean).join(" ") || "?"}`,
            `Subject: ${t.subject || "(none)"}`,
            b,
            `--- END TICKET ${id} ---`,
          ].join("\n"));
          if (log) log(`ticket link ${id} read whole (${x.thread.length} emails, ${x.screenshots.length} screenshots)`);
          continue;
        }
      } catch (e) { if (log) log(`ticket link ${id} whole read failed, falling back: ${e.message}`); }
    }
    try {
      const t = await hubspot.fetchTicket(id);
      let body = cleanBody(t.body);
      // Email-based tickets have an empty body — pull the actual email thread.
      if (body.length < 20 && hubspot.getTicketEmails) {
        try {
          const emails = await hubspot.getTicketEmails(id, 6);
          if (emails.length) {
            body = "(email thread)\n" + emails.map((e) => {
              const who = /membership\.io/i.test(e.from) ? "us" : "customer";
              return `[${who} · ${e.from || "?"}] ${cleanBody(e.text).slice(0, 800)}`;
            }).join("\n---\n").slice(0, 4000);
          }
        } catch (e) { if (log) log(`ticket ${id} email fetch failed: ${e.message}`); }
      }
      parts.push([
        `--- HUBSPOT TICKET ${id} ---`,
        `Pipeline: ${t.pipelineName || "?"}${t.stageName ? " · " + t.stageName : ""}`,
        `From: ${[t.senderName, t.senderEmail].filter(Boolean).join(" ") || "?"}`,
        `Subject: ${t.subject || "(none)"}`,
        `Body: ${body.slice(0, 3500)}`,
      ].join("\n"));
    } catch (e) { if (log) log(`ticket-link fetch failed for ${id}: ${e.message}`); }
  }
  return parts.length
    ? "\n\nThe referenced HubSpot ticket(s) below were fetched for you — analyze them directly; do NOT try to fetch HubSpot yourself.\n\n" + parts.join("\n\n")
    : "";
}

// Build detection (first-turn heuristic, re-run phrases, build asks in follow-ups)
// lives in buildIntent.js so it can be tested.
const { looksLikeBuild, isRerunRequest, wantsBuild } = require("./buildIntent");

function enqueueAsk({ prompt, channel, thread_ts, responseUrl, mode, log, statusTs, resume, usageId, ephemeralUser, queueNote }) {
  const note = statusTs ? { channel, ts: statusTs, base: "⏳ Requesting Mio DA…" } : queueNote && queueNote.ts ? { channel, ...queueNote } : null;
  // An ephemeral run has no public message to carry the button, but a worker-posted status gets it.
  const run = registerRun({ kind: `ask ${mode || "answer"}`, channel, threadTs: thread_ts, statusTs, note, usageId, log });
  if (note) note.runId = run.id;
  // Execute builds are the only writes → cap them to one at a time (isBuild).
  return scheduleWorker(mode === "execute", (done) => {
    run.ui.finally(() => {
      const { spawn } = require("child_process");
      const args = [path.join(__dirname, "askWorker.js"), channel, thread_ts || "", prompt, responseUrl || "", mode || "answer", statusTs || "", resume || ""];
      log(`spawning ask worker in ${channel} [${mode || "answer"}]${resume ? " (resume)" : ""}${ephemeralUser ? " (ephemeral)" : ""}…`);
      const child = spawn(process.execPath, args, {
        cwd: path.join(__dirname, ".."),
        // The worker closes out its own usage row — it is the only side that knows
        // the outcome and whether the backup LLM was used.
        env: { ...process.env, ...runEnv(run), MIODA_USAGE_ID: usageId ? String(usageId) : "", MIODA_EPHEMERAL_USER: ephemeralUser || "" },
        stdio: RUN_STDIO,
      });
      trackChild(run, child);
      // Safety net: a worker that dies before finishing (crash, OOM, kill) would
      // leave the row stuck on "started" forever. Close it from the exit code.
      child.on("exit", (code) => {
        log(`ask worker exited (${code})${run.cancelledBy ? " (cancelled)" : ""}`);
        finishUsage(run, usageId, code);
        require("./donePing").pingDone({ userId: usage.userOf(usageId), channel, thread_ts, code, cancelled: run.cancelledBy, ephemeral: !!ephemeralUser }, { log });
        endRun(run, log); done();
      });
      child.on("error", (e) => { log(`ask worker spawn error: ${e.message}`); finishUsage(run, usageId, null, e.message); endRun(run, log); done(); });
    });
  }, note, run.id);
}

// Deeper investigation — the DA runs its engineering-investigation capability
// (Sentry / GitHub source / HubSpot / internal API, READ-ONLY) in its own process
// and posts findings back into the same thread AS THE DA. Gated on ENGINEER_DIR.
function enqueueEngineer({ channel, thread_ts, input, statusTs, log, usageId }) {
  const note = statusTs ? { channel, ts: statusTs, base: "🔎 Mio DA is investigating this deeper…" } : null;
  const run = registerRun({ kind: "engineer", channel, threadTs: thread_ts, statusTs, note, usageId, log });
  if (note) note.runId = run.id;
  return scheduleWorker(false, (done) => {
    run.ui.finally(() => {
      const { spawn } = require("child_process");
      const args = [path.join(__dirname, "engineerWorker.js"), channel, thread_ts || "", input || "", statusTs || ""];
      log(`spawning engineer worker in ${channel}…`);
      const child = spawn(process.execPath, args, {
        cwd: path.join(__dirname, ".."),
        env: { ...process.env, ...runEnv(run), MIODA_USAGE_ID: usageId ? String(usageId) : "" },
        stdio: RUN_STDIO,
      });
      trackChild(run, child);
      child.on("exit", (code) => {
        log(`engineer worker exited (${code})${run.cancelledBy ? " (cancelled)" : ""}`);
        finishUsage(run, usageId, code);
        require("./donePing").pingDone({ userId: usage.userOf(usageId), channel, thread_ts, code, cancelled: run.cancelledBy }, { log });
        endRun(run, log); done();
      });
      child.on("error", (e) => { log(`engineer worker spawn error: ${e.message}`); finishUsage(run, usageId, null, e.message); endRun(run, log); done(); });
    });
  }, note, run.id);
}

// One-line problem summary for the Support Spy handoff. Spawned (not in-process)
// so claude never runs on the server event loop; capped so a hung run can't stall
// the button. Returns "" on any failure.
function summarizeThread(contextText) {
  return new Promise((resolve) => {
    const { spawn } = require("child_process");
    let out = "", settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(t); try { child.kill(); } catch {} resolve(v); };
    const child = spawn(process.execPath, [path.join(__dirname, "summaryWorker.js")], { cwd: path.join(__dirname, ".."), env: process.env, stdio: ["pipe", "pipe", "inherit"] });
    const t = setTimeout(() => finish(""), 45000);
    child.stdout.on("data", (d) => (out += d));
    child.on("exit", () => finish(out.replace(/\s+/g, " ").trim()));
    child.on("error", () => finish(""));
    try { child.stdin.write(String(contextText || "")); child.stdin.end(); } catch { finish(""); }
  });
}

// Pull the visible text out of a Slack message's BLOCKS. The DA posts its answer as
// a markdown/section block with message.text just "Mio DA", so a handoff that only
// reads m.text misses the whole findings body (incl. the customer email + data).
function blockText(m) {
  const out = [];
  const grab = (t) => { if (typeof t === "string") out.push(t); else if (t && t.text) out.push(t.text); };
  for (const b of (m.blocks || [])) {
    grab(b.text);
    for (const e of (b.elements || [])) { grab(e.text); for (const e2 of (e.elements || [])) grab(e2.text); }
  }
  return out.join("\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
// Heavy/native factories (axios, better-sqlite3, @slack/web-api) are lazy-required
// inside main() so unit tests can import pollOnce without installing them.

const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 5 * 60 * 1000);
const DRY_RUN = process.env.DRY_RUN === "1";
const SEED_ONLY = process.env.SEED_ONLY === "1";

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

// `/discussions/{hash}/comments` returns TOP-LEVEL comments only — threaded
// replies live on a separate resource — so a snapshot built from it alone
// silently dropped every nested answer, staff ones included (Karleigh replying
// to Karen on aBP8oXVrOQ never reached Slack).
//
// Chasing replies costs one extra call per comment, so it is bounded to recent
// posts: unbounded that is ~40 extra calls every 5 minutes across the 50-post
// window, almost all of them for old threads that will never gain a reply.
async function buildSnapshot(scraper) {
  const posts = await scraper.fetchDiscussions();
  const comments = {};
  const windowDays = Number(process.env.COMMUNITY_REPLY_WINDOW_D || 14);
  const cutoff = Date.now() - windowDays * 864e5;
  let replyCalls = 0;

  for (const p of posts) {
    try {
      const top = await scraper.fetchComments(p.hash);
      const all = [...top];
      // No `replies_count` on the comment payload, so "does this have replies?"
      // can only be answered by asking. Age-gate instead of asking every time.
      const recent = !p.createdAt || new Date(p.createdAt).getTime() >= cutoff;
      if (recent) {
        for (const c of top) {
          try {
            replyCalls++;
            for (const r of await scraper.fetchReplies(c.hash)) {
              all.push({
                ...r,
                parentHash: c.hash,
                // r.parentId comes straight from the API; c.numericId is the
                // same value read off the parent, kept as a fallback.
                parentId: r.parentId || c.numericId || null,
                parentAuthor: c.authorName || null,
                parentAudienceId: c.audienceId != null ? c.audienceId : null,
              });
            }
          } catch (e) {
            log("reply fetch failed", c.hash, e.message);
          }
        }
      }
      comments[p.hash] = all;
    } catch (e) {
      log("comment fetch failed", p.hash, e.message);
      comments[p.hash] = [];
    }
  }
  if (replyCalls) log(`snapshot: chased replies on ${replyCalls} comment(s) within ${windowDays}d`);
  return { posts, comments };
}

async function pollOnce({ scraper, slack, store, alerts, directory, watchMap }) {
  const snap = await buildSnapshot(scraper);
  const events = newEventsFrom(snap, store);
  // Age gate: anything we are seeing for the FIRST time but which happened long
  // ago is history, not news — record it as seen and stay quiet. Without this,
  // widening what the snapshot covers dumps a backlog into the channel: turning
  // on threaded replies surfaced 26 previously-invisible replies going back 14
  // days, all of which would have posted at once.
  const maxAgeH = Number(process.env.COMMUNITY_MIRROR_MAX_AGE_H || 24);
  const staleCutoff = Date.now() - maxAgeH * 3600 * 1000;
  const isStale = (ev) => ev.createdAt && new Date(ev.createdAt).getTime() < staleCutoff;
  const fresh = events.filter((ev) => !isStale(ev));
  const aged = events.filter(isStale);

  // Optional safety cap: post at most N events this cycle and baseline the rest
  // (mark seen without posting). Prevents flooding the channel on first run.
  const cap = Number(process.env.MAX_NEW_EVENTS || 0);
  const toPost = cap > 0 ? fresh.slice(0, cap) : fresh;
  const toBaseline = [...aged, ...(cap > 0 ? fresh.slice(cap) : [])];
  log(`poll: ${snap.posts.length} posts scanned, ${events.length} new event(s)` +
      (toBaseline.length ? ` (posting ${toPost.length}, baselining ${toBaseline.length}${aged.length ? ` — ${aged.length} older than ${maxAgeH}h` : ""})` : ""));

  for (const ev of toPost) {
    await handleCommunityEvent(ev, { slack, store, directory, watchMap });
    store.mark(ev.type, ev.id);
    log(`handled ${ev.type} ${ev.id}${ev.postId ? " on " + ev.postId : ""}`);
  }
  for (const ev of toBaseline) {
    store.mark(ev.type, ev.id); // seen, not posted
  }
  // Reply/mention watcher: backstop scan over the snapshot we already have (the
  // Pusher listener is the real-time path) plus the 12h / 24h SLA sweep.
  if (alerts) {
    try {
      await alerts.pollOnce({ snapshot: snap });
    } catch (e) {
      log("community alert sweep error:", e.message);
    }
  }
  return toPost.length;
}

const TICKET_WATERMARK = "ticket_watermark";

// Watermark-based ticket poll: fetch everything created since the last processed
// createdate, so a downtime gap self-heals (no reliance on the "newest N" window).
// Posts up to TICKET_MAX_PER_POLL fresh tickets per cycle (throttles a big
// backlog without dropping any — the rest stay > watermark for the next poll).
async function pollTicketsOnce({ hubspot, slack, store, chargebee }) {
  let watermark = store.getMeta(TICKET_WATERMARK);
  if (!watermark) {
    // First run: baseline to the newest ticket; don't backfill all of history.
    const recent = await hubspot.fetchRecentTickets(1);
    watermark = (recent[0] && recent[0].createdAt) || new Date().toISOString();
    store.setMeta(TICKET_WATERMARK, watermark);
    log(`ticket watermark initialized to ${watermark}`);
    return 0;
  }

  const tickets = await hubspot.fetchTicketsSince(watermark, { cap: 300 }); // oldest-first
  const freshAll = tickets.filter((t) => !store.has("ticket", t.id));

  // Spam is FLAGGED, not hidden. Silently dropping it meant nobody could close
  // the ticket in HubSpot, and a false positive (a real customer asking about
  // SEO settings trips the marketing rule) vanished with no trace. The card now
  // posts with a red bar + "POSSIBLE SPAM" banner. SUPPRESS_SPAM=1 hides again.
  const suppress = process.env.SUPPRESS_SPAM === "1";
  const fresh = [];
  let spamCount = 0;
  for (const t of freshAll) {
    // Always classify — even in flag mode — because the verdict decides whether
    // to spend a Claude run auto-drafting, and it is reused for the card so the
    // banner shows exactly the reasons this poll decided on.
    const s = detectSpam(t, { store });                 // sender/domain + marked-content signals
    let { spam, score, reasons } = s;
    // Borderline (some signal, not yet conclusive) + known sender + Chargebee up
    // -> "not a member.io customer" is a +1 tell. Only checked when already
    // suspicious, so it never adds a lookup to a clean ticket.
    if (!spam && score >= 1 && t.senderEmail && chargebee) {
      const known = await chargebee.isCustomer(t.senderEmail);
      if (known === false) { score += 1; reasons = [...reasons, "sender not a member.io customer"]; spam = score >= 3; }
    }
    // Jev (src/jevTriage.js), a second judge: adds a flag the rules missed or notes that it
    // doubts one (an agent's "Not spam" wins), and sets the ticket type when confident.
    ({ spam, score, reasons } = await jevTriage.triage(t, { spam, score, reasons, ham: s.ham }, { store, log }));
    if (spam) {
      spamCount++;
      t._spam = { spam: true, score, reasons };
      store.setMeta(`spam:${t.id}`, "1"); // the after-hours DA never runs it (autoRun.isSpam; Not spam lifts it)
      if (suppress) {
        store.mark("ticket", t.id); // seen — never reprocessed
        log(`suppressed spam ticket ${t.id} (${reasons.join(", ")}): ${String(t.subject || "").slice(0, 70)} | ${t.url}`);
        continue;
      }
      log(`spam ticket ${t.id} (${reasons.join(", ")}): ${String(t.subject || "").slice(0, 70)} | ${t.url}`);
    }
    fresh.push(t);
  }
  if (spamCount && store.setMeta) {
    store.setMeta("spam_suppressed_count", String(Number(store.getMeta("spam_suppressed_count") || 0) + spamCount));
  }

  const perPoll = Number(process.env.TICKET_MAX_PER_POLL || 25);
  const toPost = fresh.slice(0, perPoll);
  log(`ticket poll: ${tickets.length} since watermark, ${freshAll.length} new (${spamCount} spam flagged), posting ${toPost.length}`);

  const draftEnabled = process.env.MIOVA_DRAFT !== "0";
  // Off shift, the after-hours DA (src/autoRun.js) runs every waiting Support ticket, new ones
  // included: the poller leaves them to it, so none runs twice. In dry mode it drafts as before.
  const ar = require("./autoRun");
  const afterHoursOwns = ["schedule", "on"].includes(ar.mode()) && ar.isOn();
  for (const t of toPost) {
    // What the sender is worth and who they work for (clientValue.js): the card's caution line.
    if (!t._spam && t.senderEmail && process.env.CLIENT_VALUE_CARD !== "0") t._value = await cardValue(t);
    await handleTicketEvent(t, { slack, store, spam: t._spam });
    store.mark("ticket", t.id);
    log(`handled ticket ${t.id}`);
    // Never spend a Claude run replying to a spammer. Cold-outreach spam
    // ("would love to collaborate") classifies as `feature`, which IS a draft
    // type, so without this the weekly limit gets burned on junk.
    if (draftEnabled && DRAFT_TYPES.has(t.type) && !t._spam) {
      if (afterHoursOwns && String(t.pipelineId) === ar.SUPPORT.pipeline) log(`auto-draft for ticket ${t.id} left to the after-hours DA`);
      else enqueueDraft({ ticket: t, slack, store, log, auto: { trigger: "new ticket", afterHours: false } });
    } else if (t._spam) {
      log(`skipped auto-draft for spam ticket ${t.id}`);
    }
  }

  // Advance the watermark only past what we processed this cycle. If we capped,
  // the un-posted fresh tickets have a later createdAt and remain > watermark.
  let newWatermark = watermark;
  if (toPost.length) newWatermark = toPost[toPost.length - 1].createdAt;
  else if (tickets.length) newWatermark = tickets[tickets.length - 1].createdAt; // all already seen
  if (newWatermark && newWatermark !== watermark) store.setMeta(TICKET_WATERMARK, newWatermark);

  return toPost.length;
}

// Capped, so a slow HubSpot or Nova never holds a card back; on a timeout the card posts without
// the line and the DA run still gets the full check in its account lookup.
async function cardValue(t) {
  const started = Date.now();
  let timer;
  try {
    const a = await Promise.race([
      require("./clientValue").assess(t.senderEmail, { ticket: t, log }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timed out")), Number(process.env.CLIENT_VALUE_TIMEOUT_MS || 20000)); }),
    ]);
    if (a.caution || a.links.length) log(`client value for ticket ${t.id}: ${a.caution ? "CAUTION" : "linked"} (${Date.now() - started} ms)`);
    return a;
  } catch (e) {
    log(`client value for ticket ${t.id} skipped: ${e.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// email -> Slack user id, from SLACK_USER_MAPPING (JSON). Keys lowercased.
function parseUserMapping(raw) {
  try {
    const obj = JSON.parse(raw || "{}");
    const out = {};
    for (const [email, id] of Object.entries(obj)) if (email && id) out[email.toLowerCase()] = id;
    return out;
  } catch { return {}; }
}

// Two people sharing one Slack id is always a config mistake, and it fails
// SILENTLY: every alert for the loser of the collision goes to the other person.
// That is exactly what happened with erika@ and jamal@ both set to U01J778ALH1 —
// weeks of Jamal's community replies and SLA pings landed on Erika before anyone
// noticed. Shout about it at startup instead of mis-routing quietly.
function auditUserMapping(mapping, watchRaw, log) {
  const byId = new Map();
  for (const [email, id] of Object.entries(mapping || {})) {
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(email);
  }
  let bad = 0;
  for (const [id, emails] of byId) {
    if (emails.length > 1) {
      bad++;
      log(`⚠️  SLACK_USER_MAPPING: ${emails.join(" and ")} BOTH map to ${id} — every alert for the others goes to whoever owns that id. Fix the mapping.`);
    }
  }
  // Same check for the community watch map, whose values are the same Slack ids.
  try {
    const watch = JSON.parse(watchRaw || "{}");
    const ids = new Set(Object.values(watch).filter(Boolean));
    for (const id of ids) {
      const owners = (byId.get(id) || []);
      if (owners.length > 1) {
        bad++;
        log(`⚠️  COMMUNITY_WATCH routes to ${id}, which is ambiguous (${owners.join(", ")}).`);
      }
    }
  } catch {}
  if (!bad) log(`user mapping OK (${byId.size} distinct Slack id(s), no collisions)`);
  return bad;
}

// SLA pass: for every OPEN ticket the DA has already threaded and where the ball
// is in our court, reply into that thread once at 75% (warning) and once at breach,
// @mentioning the owner. Deduped via meta `sla:<id>` (ok -> warning -> breached),
// which resets to clear if the customer replies and the clock restarts. Owner must
// be in the mapping (so we can ping a real person) — unmapped owners are skipped.
async function pollSlaOnce({ hubspot, slack, store, mapping, log, now = new Date() }) {
  if (!sla.isBusinessHoursNow(now)) return 0; // SLA clock only runs business hours
  const open = await hubspot.fetchOpenTickets({ cap: 500 });
  let alerts = 0;
  for (const t of open) {
    const thread_ts = store.get("ticket", t.id);
    if (!thread_ts) continue;                          // only tickets we can reply into
    if (!sla.stageIsOurCourt(t.stageName)) continue;   // only "new" / "waiting on us"
    const slackId = t.ownerEmail && mapping[t.ownerEmail.toLowerCase()];
    if (!slackId) continue;                            // only mapped owners (so we can ping)

    // Tier (ACV) only changes the deadline for P1/P2 — skip the extra lookups otherwise.
    const pr = sla.mapPriority(t.priority);
    let acv = null;
    if (pr === sla.Priority.P1 || pr === sla.Priority.P2) acv = await hubspot.fetchTierAcv(t.id).catch(() => null);

    const res = sla.slaStatusFor({ createdAt: t.createdAt, lastCustomerResponseAt: t.lastCustomerResponseAt, hsPriority: t.priority, acv }, now);
    const key = `sla:${t.id}`;
    const prev = (store.getMeta && store.getMeta(key)) || "";
    const mention = `<@${slackId}>`;

    if (res.status === "breached" && prev !== "breached") {
      await slack.post({ text: sla.breachReply({ ...res, mention }), thread_ts });
      if (store.setMeta) store.setMeta(key, "breached");
      log(`SLA breach alerted for ticket ${t.id} (owner ${t.ownerEmail})`);
      alerts++;
    } else if (res.status === "warning" && prev === "") {
      await slack.post({ text: sla.warningReply({ ...res, mention }), thread_ts });
      if (store.setMeta) store.setMeta(key, "warning");
      log(`SLA warning alerted for ticket ${t.id} (owner ${t.ownerEmail})`);
      alerts++;
    } else if (res.status === "ok" && prev) {
      if (store.setMeta) store.setMeta(key, ""); // clock reset (customer replied) → re-arm
    }
  }
  if (alerts) log(`SLA pass: ${alerts} alert(s) posted`);
  return alerts;
}

function seed({ snap, store }) {
  let n = 0;
  for (const p of snap.posts) {
    if (!store.has("post", p.hash)) { store.mark("post", p.hash); n++; }
    for (const c of snap.comments[p.hash] || []) {
      if (!store.has("comment", c.id)) { store.mark("comment", c.id); n++; }
    }
  }
  return n;
}

async function main() {
  const { createScraper } = require("./communityScraper");
  const { createSlackClient } = require("./slackClient");
  const { createStore } = require("./store");
  const { createHubspotClient } = require("./hubspotClient");
  const { createSlackReader, fetchLinkedSlackThreads } = require("./slackReader");

  const storePath = process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });

  const scraper = createScraper();
  const store = createStore(storePath);
  // Slack self-healing (src/slackWatchdog.js, Brandon 2026-11-23): reconnects a dead Socket Mode
  // connection on any of the bots, and answers DA @mentions that Slack never delivered.
  const slackWatch = require("./slackWatchdog");
  const watchdog = slackWatch.createWatchdog({ log, store, alert: (level, text) => { try { require("./ops/events").emit({ agent: "da", level, text }); } catch (e) { log("slack-watch alert not written: " + e.message); } } });
  const mentionSeen = slackWatch.mentionGuard({ store });
  const { fetchFullCommunityThread } = require("./communityThread");
  const jiraAudit = require("./jiraAudit");
  // Community posts go out as a SEPARATE bot ("Membership.io Community Assistant")
  // when SLACK_COMMUNITY_BOT_TOKEN is set, so they're visually distinct from the
  // DA's ticket posts. Falls back to the main bot token if the community bot isn't
  // configured yet, so this is safe to deploy before the token exists.
  // Community stream (post cards + reply/mention alerts + question SLA pings) has
  // its own channel. The alerts thread UNDER the post cards, so the whole stream
  // moves together; tickets stay on SLACK_TICKET_CHANNEL.
  const slack = createSlackClient({ token: process.env.SLACK_COMMUNITY_BOT_TOKEN || process.env.SLACK_BOT_TOKEN, channel: process.env.SLACK_COMMUNITY_CHANNEL || undefined, dryRun: DRY_RUN, log });
  // Tickets: only active when a HubSpot token is configured. Can target a
  // separate channel (SLACK_TICKET_CHANNEL), else the default channel.
  const hubspot = process.env.HUBSPOT_TOKEN ? createHubspotClient() : null;
  // Reads any Slack thread pasted as a permalink. Deliberately uses the USER
  // token: the bot only sees channels it was invited to. See src/slackReader.js.
  const slackReader = process.env.SLACK_USER_TOKEN ? createSlackReader({ log }) : null;
  const chargebee = require("./billingVault").hasChargebee() ? createChargebeeClient() : null;
  const ticketSlack = createSlackClient({ channel: process.env.SLACK_TICKET_CHANNEL, dryRun: DRY_RUN, log });

  // Lessons loop (docs/lessons-loop.md): distill a correction into a one-sentence
  // lesson, store it as PENDING, and post a Keep/Edit/Discard card to the DA channel.
  // Best-effort + non-blocking — a distiller miss never affects the correction's re-run.
  const LESSON_CARD_CHANNEL = process.env.LESSONS_CHANNEL || process.env.SLACK_TICKET_CHANNEL;
  // The card posts IN-THREAD in the channel where the correction happened (threaded
  // under source_thread), so it stays with its conversation. When a statusTs is given
  // (the "Distilling…" placeholder), the card replaces it in place. Returns the lesson
  // id, or null when nothing was proposed. cardChannel falls back to LESSON_CARD_CHANNEL.
  async function proposeLesson({ client, channel, statusTs, original, correction, author, source, source_thread }) {
    const cardChannel = channel || LESSON_CARD_CHANNEL;
    const notify = async (text) => { try { if (statusTs && cardChannel) await client.chat.update({ channel: cardChannel, ts: statusTs, text }); } catch {} };
    try {
      const d = await lessons.distill(original || "", correction || "");
      if (!d) { await notify("📚 Couldn't turn that into a lesson right now (model unavailable) — try again later."); return null; }
      let lesson, tags, scope;
      if (d.skip) {
        // Auto-captured corrections that don't generalize are dropped; an explicit
        // "remember:" is the human asking directly, so keep it near-verbatim.
        if (source !== "remember") return null;
        lesson = String(correction).replace(/\s+/g, " ").trim().slice(0, 240); tags = ""; scope = "both";
      } else { lesson = d.lesson; tags = (d.tags || []).join(","); scope = d.scope; }
      const { id, dup } = store.addLesson({ author, source, scope, tags, lesson, source_thread });
      if (!id) return null;
      if (dup) { await notify(`📚 Already have that lesson — reinforced it.`); log(`lesson reinforced #${id} via ${source}`); return null; }
      const row = store.getLesson(id);
      const blocks = lessons.proposalBlocks(row);
      if (cardChannel && client) {
        if (statusTs) await client.chat.update({ channel: cardChannel, ts: statusTs, text: `📚 New lesson proposed: ${lesson}`, blocks });
        else await client.chat.postMessage({ channel: cardChannel, thread_ts: source_thread || undefined, text: `📚 New lesson proposed: ${lesson}`, blocks });
      }
      log(`lesson proposed #${id} (${scope}) via ${source}: ${lesson.slice(0, 80)}`);
      return id;
    } catch (e) { log("proposeLesson error: " + e.message); await notify("📚 Couldn't save that as a lesson (error)."); return null; }
  }
  // SLA alerting is on only when an owner-email -> Slack-id mapping is configured.
  // Community reply/mention watcher. COMMUNITY_WATCH maps community audience
  // ids AND audience hashes -> Slack user ids (hashes are needed because a
  // mention inside a top-level comment only carries the hash). Alerts land in the
  // post's own Slack thread; nobody gets a DM.
  const communityWatchMap = communityWatch.parseWatchMap(process.env.COMMUNITY_WATCH);
  // Member emails for HubSpot escalation. The community hub session cannot supply
  // them (HubAudienceResource never serializes email), so this uses an optional
  // token from an account on the Membership.io Team — see memberDirectory.js.
  // Without it the cards just omit the email line.
  const directory = createMemberDirectory({ token: process.env.MIO_COMMUNITY_TOKEN, store, log });
  log(directory.enabled
    ? "community member emails ON (MIO_COMMUNITY_TOKEN set)"
    : "community member emails off — set MIO_COMMUNITY_TOKEN (a token from an account on the Membership.io Team) to show them");
  let alerts = null;
  if (Object.keys(communityWatchMap).length && process.env.COMMUNITY_WATCH_ENABLED !== "0") {
    alerts = createAlertPipeline({
      scraper, slack, store, watchMap: communityWatchMap, log,
      maxAgeHours: Number(process.env.COMMUNITY_ALERT_MAX_AGE_H || 48),
      // Unanswered "Your Questions" posts: chase @miosupport at 2 business hours,
      // end of that day, then a 24-business-hour breach.
      questionCategoryIds: String(process.env.COMMUNITY_QUESTION_CATEGORY_IDS || "")
        .split(",").map((s) => Number(s.trim())).filter(Boolean),
      supportMention: process.env.COMMUNITY_SUPPORT_MENTION || "",
      questionFirstHours: Number(process.env.COMMUNITY_QUESTION_FIRST_H || 2),
      questionBreachHours: Number(process.env.COMMUNITY_QUESTION_BREACH_H || 24),
      // Reply beats mention when a member does both in one comment.
      mentionGraceMs: Number(process.env.COMMUNITY_MENTION_GRACE_MS ?? 4000),
      directory,
    });
    try {
      const { createCommunityListener } = require("./communityListener");
      createCommunityListener({
        hubId: process.env.COMMUNITY_HUB_ID,
        audienceIds: Object.keys(communityWatchMap).filter((k) => /^\d+$/.test(k)),
        onNotification: (payload, audienceId) => alerts.onNotification(payload, audienceId),
        log,
      }).start();
    } catch (e) {
      log("community listener failed to start (falling back to polling): " + e.message);
    }
    const _cov = communityWatch.coverageFromEnv();
    const _pinged = new Set(Object.values(communityWatchMap).filter(Boolean)).size;
    const _silent = Object.values(communityWatchMap).filter((v) => v === "").length;
    log(`community reply watcher on (${_pinged} pinged${_silent ? `, ${_silent} silent key(s) mirrored without a ping` : ""}; escalation clock ${_cov.startHour}:00-${_cov.endHour}:00 ET on ${_cov.days.length} day(s)/week; detection is 24/7)`);
  }

  const slaMapping = process.env.SLACK_USER_MAPPING ? parseUserMapping(process.env.SLACK_USER_MAPPING) : null;
  if (hubspot && slaMapping && process.env.SLA_ALERTS !== "0") log(`SLA alerts on (${Object.keys(slaMapping).length} mapped owners)`);
  else if (hubspot) log("SLA alerts off — set SLACK_USER_MAPPING (owner email -> Slack id JSON) to enable");

  // Boot-time audits. Both exist for the same reason: this server's worst failures
  // have been SILENT config/knowledge gaps (two people sharing one Slack id; a wired
  // capability no context knew about). Shout at startup instead of finding out weeks later.
  if (slaMapping) auditUserMapping(slaMapping, process.env.COMMUNITY_WATCH, log);
  auditCapabilities(log);
  auditNovaSession(log);
  // Learn Slack display names from the surfaces that provide them and backfill the
  // app_mention rows that had none (Slack app lacks users:read, so we can't resolve
  // an id → name via the API — we reuse names seen on button/slash/community rows).
  { const n = usage.syncNames(); log(`usage names: seeded ${n.seeded} user(s), backfilled ${n.backfilled} row(s)`); }

  // Nova session keepalive + expiry alert. nova-recover exits 0 = clean admin,
  // 4 = a GENUINELY dead 2FA session (needs a human OTP re-login), anything else =
  // a transient blip (CloudFront/5xx/25s-timeout) that self-heals next tick. The old
  // logic paged "session expired — re-auth" on ANY non-zero exit, so a routine blip
  // (e.g. the 03:10→03:29 self-recovery seen 2026-09-14) looked like an expiry and
  // spammed #mio-da. Now: retry within the tick, page for OTP re-auth ONLY on code 4,
  // and treat transient failures as soft — surfaced (with a different, non-"expired"
  // message) only if they persist for hours.
  const NOVA_KEEPALIVE_MS = Number(process.env.NOVA_KEEPALIVE_MS || 20 * 60 * 1000);
  const NOVA_SOFT_FAIL_ALERT = Number(process.env.NOVA_SOFT_FAIL_ALERT || 6); // ticks (~2h at 20m) of straight soft-fails before surfacing
  let novaExpiredAlerted = false, novaLastOkAt = Date.now(), novaSoftFails = 0;
  function novaRecoverOnce() {
    const { execFileSync } = require("child_process");
    const NODE = process.env.NOVA_NODE || "/usr/local/bin/node";
    const RECOVER = process.env.NOVA_RECOVER || path.join(process.env.HOME || "/Users/brandon", "nova-tools", "nova-recover.mjs");
    try { const out = execFileSync(NODE, [RECOVER], { timeout: 25000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); return { code: 0, out }; }
    catch (e) { return { code: e.status || 1, out: String((e.stdout || "") + (e.stderr || "")) }; }
  }
  async function novaKeepalive() {
    // Retry before believing a failure — a transient blip clears in seconds.
    let r = { code: 0, out: "" };
    for (let attempt = 0; attempt < 3; attempt++) {
      r = novaRecoverOnce();
      if (r.code === 0 || r.code === 4) break; // success or a definitive expiry — retrying won't change it
      if (attempt < 2) await new Promise((res) => setTimeout(res, 5000));
    }
    if (r.code === 0) {
      const heldMin = Math.round((Date.now() - novaLastOkAt) / 60000);
      novaLastOkAt = Date.now();
      const downMs = uptimeLog.novaRecovered("keepalive"); // records only if we were in a down episode
      if (novaExpiredAlerted || novaSoftFails) log(`Nova session recovered ✅ (keepalive${downMs != null ? `, was down ~${Math.round(downMs / 60000)}m` : ""})`);
      else log(`Nova keepalive OK (held ${heldMin}m)${/recovered/i.test(r.out) ? " — auto-recovered a stuck impersonation" : ""}`);
      novaExpiredAlerted = false; novaSoftFails = 0;
      return;
    }
    if (r.code === 4) {
      // Genuine 2FA-session expiry. FIRST try to self-heal via auto-TOTP (no human);
      // only page a human if that is unavailable or fails.
      novaSoftFails = 0;
      uptimeLog.novaLogout({ code: 4 }); // record the logout (edge-triggered; once per down episode)
      try {
        const novaReauth = require("./novaReauth");
        if (novaReauth.hasTotp()) {
          log("⚠️  Nova session EXPIRED (code 4) — auto-re-authing via TOTP…");
          const res = await novaReauth.autoLogin();
          if (res && res.ok) {
            const downMs = uptimeLog.novaSelfHeal({ verified: !!res.verified });
            log(`Nova session AUTO-re-authed ✅ (${res.verified ? "verified" : "saved, unverified"}, healed in ~${Math.round(downMs / 1000)}s)`);
            if (novaExpiredAlerted) { novaExpiredAlerted = false; try { await ticketSlack.post({ text: "✅ *Nova session auto-re-authed* — cross-team reads are back (no action needed)." }); } catch {} }
            return;
          }
          log("Nova auto-re-auth returned no success — falling back to a human alert.");
        }
      } catch (e) { log("Nova auto-re-auth failed (" + e.message + ") — falling back to a human alert."); }
      uptimeLog.novaPageHuman({ reason: "autologin_unavailable_or_failed" });
      if (!novaExpiredAlerted) {
        novaExpiredAlerted = true;
        log("⚠️  Nova session EXPIRED (code 4) — auto-re-auth unavailable/failed, alerting #mio-da");
        try { await ticketSlack.post({ text: "🔑 *Nova session expired* and auto-re-auth is unavailable/failed — the DA's cross-team reads (Nova + Horizon) are down. Tap *Re-auth Nova* in your DM, or run `~/Documents/Projects/nova-tools/reauth.sh`." }); }
        catch (e) { log("nova expiry alert failed: " + e.message); }
      }
      return;
    }
    // Transient failure that didn't clear after retries — do NOT tell Brandon to
    // re-auth (it almost always self-heals). Only surface it if it PERSISTS.
    novaSoftFails++;
    log(`Nova keepalive soft-fail #${novaSoftFails} (code ${r.code}) — transient, not paging${novaSoftFails >= NOVA_SOFT_FAIL_ALERT ? "" : " (self-heals next tick)"}`);
    if (novaSoftFails === NOVA_SOFT_FAIL_ALERT) {
      const downMin = Math.round((Date.now() - novaLastOkAt) / 60000);
      uptimeLog.novaDegraded({ code: r.code, downMin, softFails: novaSoftFails });
      try { await ticketSlack.post({ text: `⚠️ *Nova reads have been failing ~${downMin}m* (${novaSoftFails} checks straight) — not necessarily an expiry, Nova/CloudFront may be unreachable. If it doesn't clear on its own, re-auth from your Mac: \`~/Documents/Projects/nova-tools/reauth.sh\`.` }); }
      catch (e) { log("nova soft-fail alert failed: " + e.message); }
    }
  }
  setTimeout(() => { novaKeepalive().catch(() => {}); }, 60 * 1000);       // catch a boot-time expiry within a minute
  setInterval(() => { novaKeepalive().catch(() => {}); }, NOVA_KEEPALIVE_MS);

  // Claude OAuth watchdog — catch-all net. The mio-va spawn path detects auth
  // failures inline (mioVaRunner), but engineer/escalate/lessons/keepalive spawns
  // surface theirs only in the log. The daemon's stdout+stderr are redirected to
  // data/server.log, so tail it for the CLI's OAuth-failure signature and route any
  // match through uptimeLog (deduped record + cooldowned owner DM). Offset starts at
  // EOF so we never re-alert on history; resets on rotation/truncate.
  if (process.env.OAUTH_LOG_WATCH !== "0") {
    const SRV_LOG = process.env.SERVER_LOG || path.join(process.env.HOME || "/Users/brandon", "mio-da-server", "data", "server.log");
    let logPos = 0;
    try { logPos = fs.statSync(SRV_LOG).size; } catch { logPos = 0; }
    setInterval(() => {
      let size;
      try { size = fs.statSync(SRV_LOG).size; } catch { return; }
      if (size < logPos) logPos = 0;               // rotated/truncated — re-baseline
      if (size <= logPos) return;
      let chunk = "";
      try { const fd = fs.openSync(SRV_LOG, "r"); const buf = Buffer.alloc(size - logPos); fs.readSync(fd, buf, 0, buf.length, logPos); fs.closeSync(fd); chunk = buf.toString("utf8"); }
      catch { return; }
      logPos = size;
      for (const line of chunk.split("\n")) {
        // Skip our own watcher/alert lines to avoid a feedback loop.
        if (!line || /uptimeLog|DA Claude auth/.test(line)) continue;
        if (uptimeLog.looksLikeAuthFail(line)) uptimeLog.checkClaudeAuth(line, "server.log").catch(() => {});
      }
    }, Number(process.env.OAUTH_LOG_WATCH_MS || 60 * 1000)).unref();
  }

  if (SEED_ONLY) {
    log("SEED_ONLY: baselining current state (no Slack posts)…");
    const snap = await buildSnapshot(scraper);
    let n = seed({ snap, store });
    if (hubspot) {
      const tickets = await hubspot.fetchRecentTickets(Number(process.env.TICKET_FETCH || 20));
      for (const t of tickets) if (!store.has("ticket", t.id)) { store.mark("ticket", t.id); n++; }
      log(`  (baselined ${tickets.length} recent tickets too)`);
    }
    log(`seeded ${n} item(s) across ${snap.posts.length} posts. Exiting.`);
    store.close();
    return;
  }

  // The specialists the Coordinator (router block below) hands questions to: the DA block fills
  // `v2`, the V3 block fills `v3`. Each is { name, client, ask(event) } and posts as its own bot.
  const specialists = {};

  // Interactive "Run DA" button over Socket Mode (needs SLACK_APP_TOKEN +
  // Interactivity enabled on the Slack app). Runs alongside the poll loop.
  if (process.env.SLACK_APP_TOKEN && process.env.SLACK_BUTTONS !== "0") {
    try {
      const { App } = require("@slack/bolt");
      const boltApp = new App({
        token: process.env.SLACK_BOT_TOKEN, appToken: process.env.SLACK_APP_TOKEN,
        socketMode: true, logLevel: "error",
      });
      // "Re-auth Nova" one-tap button (DM'd on demand / by the expiry alert): the DA
      // generates its OWN OTP (auto-TOTP) and re-logins Nova headlessly — nothing to
      // type. A manual override; the keepalive also self-heals on a real expiry.
      boltApp.action("nova_reauth", async ({ ack, body, client }) => {
        await ack();
        const user = body.user.id;
        const dm = async (text) => { try { const im = await client.conversations.open({ users: user }); await client.chat.postMessage({ channel: im.channel.id, text }); } catch (e) { log("nova_reauth dm error: " + e.message); } };
        try {
          const novaReauth = require("./novaReauth");
          if (!novaReauth.hasTotp()) { await dm(":warning: Nova auto-re-auth isn't configured yet (no TOTP seed on the Air)."); return; }
          await dm(":hourglass_flowing_sand: Re-authing Nova… (headless login, ~15s)");
          const res = await novaReauth.autoLogin();
          if (res && res.ok) { uptimeLog.novaRecovered("button"); log("Nova manual re-auth ✅ (button)"); await dm(`:white_check_mark: *Nova re-authed* — cross-team reads restored${res.verified ? " (verified)" : ""}.`); }
          else { await dm(":x: Nova re-auth didn't complete — tap again, or run reauth.sh from your Mac."); }
        } catch (e) { log("nova_reauth error: " + e.message); await dm(`:x: *Nova re-auth failed:* ${e.message}`); }
      });
      // Per-ticket cooldown so two people clicking "Run DA" at the same moment don't
      // spawn two parallel sessions on the same ticket. In-memory (single daemon).
      const RUN_DA_COOLDOWN_MS = Number(process.env.RUN_DA_COOLDOWN_MS || 30000);
      const runDaLast = new Map(); // ticketId -> last-accepted click ts
      // ⏹ Cancel on a DA run (src/runControl.js): drop it if it's still waiting, or stop it and
      // everything it started if it's working. Anyone who can see the button can use it.
      boltApp.action(runControl.ACTION_ID, async ({ ack, body, client }) => {
        await ack();
        try {
          const runId = body.actions && body.actions[0] && body.actions[0].value;
          const who = body.user && body.user.id;
          const channel = body.channel && body.channel.id;
          const msg = body.message || {};
          const run = runs.get(runId);
          if (!run || run.ended) {
            // Already over: just take the stale button off the message that was clicked.
            if (msg.ts && runControl.hasControls(msg.blocks)) await client.chat.update({ channel, ts: msg.ts, text: msg.text || " ", blocks: runControl.withoutControls(msg.blocks) || sectionOf(msg.text) }).catch(() => {});
            await client.chat.postEphemeral({ channel, user: who, thread_ts: msg.thread_ts, text: "That run already finished." }).catch(() => {});
            return;
          }
          if (run.cancelledBy) return;
          run.cancelledBy = who;
          const wasRunning = run.state === "running";
          const text = runControl.cancelledText(run, who);
          if (!wasRunning) {
            workerPool.cancel(run.id);
            finishUsage(run, run.usageId, null);
            endRun(run, log);
          } else if (run.child && run.child.pid) {
            const pids = procTree.killTree(run.child.pid);
            log(`run ${run.id} (${run.kind}): stopping ${pids.length} process(es)`);
            await new Promise((r) => setTimeout(r, 1500)); // its last in-flight edit lands before ours
          }
          const statusTs = run.statusTs || msg.ts;
          await client.chat.update({ channel: run.channel || channel, ts: statusTs, text, blocks: sectionOf(text) }).catch((e) => log(`cancel note failed: ${e.data ? e.data.error : e.message}`));
          if (run.noteTs && run.noteTs !== statusTs) await client.chat.update({ channel: run.channel || channel, ts: run.noteTs, text: run.noteBase, blocks: sectionOf(run.noteBase) }).catch(() => {});
          log(`run ${run.id} (${run.kind}) cancelled by ${who} while ${wasRunning ? "running" : "queued"}`);
        } catch (e) { log("run_cancel error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      boltApp.action("run_va", async ({ ack, body, client }) => {
        await ack();
        try {
          const ticketId = body.actions[0].value;
          const now = Date.now();
          const prev = runDaLast.get(ticketId) || 0;
          if (now - prev < RUN_DA_COOLDOWN_MS) {
            const secs = Math.ceil((RUN_DA_COOLDOWN_MS - (now - prev)) / 1000);
            log(`Run DA cooldown: ignored duplicate click on ticket ${ticketId} (${secs}s left)`);
            try {
              const ch = body.channel && body.channel.id;
              const who = body.user && body.user.id;
              const ts = body.message && (body.message.thread_ts || body.message.ts);
              if (ch && who) await client.chat.postEphemeral({ channel: ch, user: who, thread_ts: ts, text: `⏳ Mio DA was just started on this ticket — ignoring the duplicate click so it doesn't run twice in parallel. Give it ~${secs}s.` }).catch(() => {});
            } catch {}
            return;
          }
          runDaLast.set(ticketId, now);
          // A Run DA on a reply inside the thread (a "Customer replied" post) answers in that thread.
          const thread_ts = body.message && (body.message.thread_ts || body.message.ts);
          if (thread_ts && !store.get("ticket", ticketId)) store.set("ticket", ticketId, thread_ts);
          if (!hubspot) { log("Run DA clicked but no HubSpot token"); return; }
          // Immediate ack — queue + HubSpot fetch can take a few seconds; never look hung.
          let statusTs = null;
          try { statusTs = (await ticketSlack.post({ text: "⏳ Requesting Mio DA…", thread_ts })).ts; } catch {}
          // HubSpot can blip (slow network on the Air): retry once, and if it still fails say so on the
          // placeholder and clear the cooldown, so the "Requesting" line never sits there forever.
          let ticket;
          try { ticket = await hubspot.fetchTicket(ticketId); } catch (e1) {
            log(`Run DA: HubSpot fetch for ticket ${ticketId} failed (${errCode(e1)}), retrying once`);
            await new Promise((r) => setTimeout(r, 3000));
            try { ticket = await hubspot.fetchTicket(ticketId); } catch (e2) {
              runDaLast.delete(ticketId);
              if (statusTs) await ticketSlack.update({ ts: statusTs, text: "⚠️ Mio DA couldn't start: HubSpot didn't respond (a network hiccup on the DA server). Click *Run DA* again in a minute." }).catch(() => {});
              throw e2;
            }
          }
          ticket.type = classifyTicket(ticket);
          log(`Run DA button clicked for ticket ${ticketId}`);
          enqueueDraft({ ticket, slack: ticketSlack, store, log, statusTs, by: (body.user && (body.user.name || body.user.username)) || null, byId: (body.user && body.user.id) || null });
        } catch (e) { log("run_va handler error: " + errCode(e)); }
      });

      // "Re-auth Mio DA" button (from the authWatch reminder DM). claude's own
      // login can't be driven headlessly, so we run the OAuth exchange ourselves:
      // this opens a modal with the approve-link + a code box; the submit handler
      // exchanges the code and installs the credential (backed up + verified, so a
      // bad exchange can't break a working login). See src/reauth.js.
      boltApp.action("reauth_da", async ({ ack, body, client }) => {
        await ack();
        try {
          const reauth = require("./reauth");
          const { url } = reauth.beginReauth();
          await client.views.open({
            trigger_id: body.trigger_id,
            view: {
              type: "modal", callback_id: "reauth_modal",
              title: { type: "plain_text", text: "Re-auth Mio DA" },
              submit: { type: "plain_text", text: "Finish" },
              close: { type: "plain_text", text: "Cancel" },
              blocks: [
                { type: "section", text: { type: "mrkdwn", text: `*1.* Open this link and approve as *brandon.b*:\n<${url}|:key: Approve Mio DA login>` } },
                { type: "section", text: { type: "mrkdwn", text: "*2.* The page shows a code — copy it." } },
                { type: "input", block_id: "code", label: { type: "plain_text", text: "3. Paste the code here, then hit Finish" },
                  element: { type: "plain_text_input", action_id: "code", placeholder: { type: "plain_text", text: "paste the code from the approval page" } } },
              ],
            },
          });
        } catch (e) { log("reauth_da open error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      // ── content-analytics export form (src/exportPipeline.js) ─────────────────
      {
        const xp = require("./exportPipeline");
        const lk = require("./lookup");
        const { createSlackClient } = require("./slackClient");
        const slackFor = (ch) => createSlackClient({ channel: ch });
        boltApp.action(/^export_(from|to|hub)$/, async ({ ack, action }) => {
          await ack();
          try { xp.onPick({ store, actionId: action.action_id, blockId: action.block_id, value: action.selected_date || (action.selected_option && action.selected_option.value) }); }
          catch (e) { log("export pick error: " + e.message); }
        });
        boltApp.action("export_start", async ({ ack, body, action, client }) => {
          await ack();
          try {
            const job = xp.load(store, action.value);
            const r = await xp.onStart({ store, jobId: action.value, user: body.user.id, state: body.state, slack: slackFor(job ? job.channel : body.channel.id), log });
            if (r.error) await client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, thread_ts: job ? job.thread_ts : undefined, text: `📊 ${r.error}` });
          } catch (e) { log("export start error: " + e.message); }
        });
        boltApp.action("export_cancel", async ({ ack, body, action }) => {
          await ack();
          try { const job = xp.load(store, action.value); await xp.onCancel({ store, jobId: action.value, user: body.user.id, slack: slackFor(job ? job.channel : body.channel.id) }); }
          catch (e) { log("export cancel error: " + e.message); }
        });
        boltApp.action("export_hub_enter", async ({ ack, body, action, client }) => {
          await ack();
          try { await client.views.open({ trigger_id: body.trigger_id, view: xp.hubModal(action.value) }); } catch (e) { log("export hub modal error: " + e.message); }
        });
        // Ack first (Slack allows 3 s; an owner-email lookup takes longer), then resolve and update the form.
        boltApp.view("export_hub_modal", async ({ ack, body, view, client }) => {
          await ack();
          const jobId = view.private_metadata, job = xp.load(store, jobId);
          const text = ((view.state.values.hub || {}).hub_text || {}).value || "";
          const r = await xp.onHubText({ store, jobId, text, nova: (p) => lk.novaRo(p), lookupAccount: (e) => lk.lookupAccount(e), slack: slackFor(job ? job.channel : "") }).catch((e) => ({ error: e.message }));
          if (r.error && job) await client.chat.postEphemeral({ channel: job.channel, user: body.user.id, thread_ts: job.thread_ts, text: `📊 ${r.error}` }).catch(() => {});
        });
      }

      boltApp.view("reauth_modal", async ({ ack, body, view, client }) => {
        await ack(); // Slack needs a response in 3s; the exchange runs after and reports via DM.
        const user = body.user.id;
        const dm = async (text) => { try { const im = await client.conversations.open({ users: user }); await client.chat.postMessage({ channel: im.channel.id, text }); } catch (e) { log("reauth dm error: " + e.message); } };
        try {
          const code = (view.state.values.code && view.state.values.code.code && view.state.values.code.code.value) || "";
          const reauth = require("./reauth");
          const r = await reauth.completeReauth(code);
          log(`reauth: success for ${r.email}`);
          await dm(`:white_check_mark: *Mio DA re-authed* as ${r.email}. The next run uses the new login automatically — no restart needed.`);
        } catch (e) {
          log("reauth submit error: " + e.message);
          await dm(`:x: *Re-auth didn't complete:* ${e.message}\nYour previous login is untouched. Try the button again, or re-auth manually: \`ssh mio-air-ts\` → \`CLAUDE_CONFIG_DIR=/Users/brandon/.claude-brandonb claude\` → \`/login\`.`);
        }
      });

      // "Generate Response" clicked on a DFY inquiry card → spawn successRunner
      // for that one inquiry and ping the clicker. Idempotent via successState so
      // a double-click (or restart) never fires two drafts.
      boltApp.action("gen_success_response", async ({ ack, body, client }) => {
        await ack();
        try {
          const sourceTs = body.actions[0].value;
          const channel = body.channel.id;
          const clicker = body.user.id;
          const card = buildCard(sourceTs);          // reused to restore the button on any abort
          // One draft per inquiry, survives restarts.
          if (successState.isGenerated(store, sourceTs)) return;
          successState.markGenerated(store, sourceTs);
          // Swap the button out so it can't be clicked again.
          await client.chat.update({
            channel, ts: body.message.ts,
            text: "⏳ Generating the draft…",
            blocks: [{ type: "section", text: { type: "mrkdwn", text: `⏳ *Generating the draft…* _(started by <@${clicker}>)_` } }],
          }).catch(() => {});
          // Recover the inquiry text stashed when we carded it — no conversations.history
          // (that needs a channels:history scope we do not provision, which would silently hang).
          const inquiryText = successState.getText(store, sourceTs);
          if (!inquiryText) {
            // Nothing to generate from → roll back so the button works again on a retry.
            successState.clearGenerated(store, sourceTs);
            await client.chat.update({ channel, ts: body.message.ts, text: card.text, blocks: card.blocks }).catch(() => {});
            await client.chat.postMessage({ channel, thread_ts: sourceTs, text: "⚠️ I couldn't recover the inquiry text, please re-post the inquiry and try again." }).catch(() => {});
            return;
          }
          // Seed a live status in the thread; hand its ts to the runner to morph. If even
          // this fails, roll back (restore the button) rather than stranding a burned key.
          let statusTs;
          try {
            statusTs = (await client.chat.postMessage({ channel, thread_ts: sourceTs, text: "🔎 Success Bot is working on this…" })).ts;
          } catch (e) {
            successState.clearGenerated(store, sourceTs);
            await client.chat.update({ channel, ts: body.message.ts, text: card.text, blocks: card.blocks }).catch(() => {});
            log("gen_success_response status-seed failed, rolled back: " + (e.data ? JSON.stringify(e.data) : e.message));
            return;
          }
          const usageId = usage.record({
            source: "button", action: "gen_success_response", user_id: clicker,
            channel, mode: "success", prompt: inquiryText.slice(0, 500), thread_ts: sourceTs,
          });
          // Spawn the runner in its own process — mirrors enqueueAsk's node bin / cwd / env.
          const { spawn } = require("child_process");
          const args = [path.join(__dirname, "successRunner.js"), channel, sourceTs, inquiryText, clicker, statusTs];
          log(`spawning success runner in ${channel} for ${sourceTs}…`);
          const child = spawn(process.execPath, args, {
            cwd: path.join(__dirname, ".."),
            env: { ...process.env, MIODA_USAGE_ID: String(usageId) },
            stdio: "inherit",
          });
          child.on("exit", (code) => { log(`success runner exited (${code})`); if (usageId && code !== 0) usage.finish(usageId, { status: "error", error: `worker exited ${code}` }); });
          child.on("error", (e) => { log(`success runner spawn error: ${e.message}`); if (usageId) usage.finish(usageId, { status: "error", error: e.message }); });
        } catch (e) { log("gen_success_response error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // #mio-success-inquiries watcher — Zapier posts a "New DFY Inquiry"; we
      // thread a "Generate Response" button under it. Idempotent via successState
      // so a restart never double-cards. Our own card is self-rejected by isDfyInquiry.
      // Unlike app_mention (which drops event.bot_id || event.subtype), this watcher
      // INTENTIONALLY accepts bot messages: the Zapier DFY inquiry arrives as a bot_message.
      // Non-text subtypes (message_changed/deleted, text under event.message.text) fall out
      // safely via the typeof ev.text !== "string" guard inside isDfyInquiry.
      // DM light-guard state: coalesce a rapid-fire burst into ONE run, and skip pure
      // acknowledgements ("thanks"/"ok"). Per-DM in-memory buffer (lost on restart — fine).
      const dmBurst = new Map(); // channel -> { texts:[], user, firstTs, timer }
      const DM_DEBOUNCE_MS = Number(process.env.DA_DM_DEBOUNCE_MS || 3500);
      const DM_ACK_RE = /^(?:ok(?:ay)?|k|thx|thanks|thank you|ty|got ?it|great|perfect|nice|cool|awesome|sounds good|will do|no worries|👍|🙏|👌|✅|🙌)[\s!.]*$/i;
      boltApp.event("message", async ({ event, client }) => {
        try {
          // --- Direct message to the DA (message.im) → run the answer flow, reply in the DM.
          // In a 1:1 bot DM Slack sends message.im (NOT app_mention), so this is the only path
          // that works there. REQUIRES (Slack app config): the Messages Tab enabled in App Home,
          // the `im:history` scope, and the `message.im` event subscribed — without all three
          // Slack never delivers this event, so a DM silently does nothing.
          if (event.channel_type === "im") {
            if (event.bot_id || event.subtype) return;          // ignore the bot's own msgs, edits, joins
            const ask = String(event.text || "").replace(/<@[A-Z0-9]+>/g, "").trim();
            if (!ask) return;
            if (DM_ACK_RE.test(ask)) { log(`DM ack ignored from ${event.user}: ${ask.slice(0, 40)}`); return; } // don't spawn a run for "thanks"/"ok"
            // Debounce: coalesce a rapid-fire burst (messages < DM_DEBOUNCE_MS apart) into ONE run,
            // threaded on the first message. Each burst is still an independent investigation.
            const ch = event.channel;
            let b = dmBurst.get(ch);
            if (!b) { b = { texts: [], user: event.user, firstTs: event.ts, timer: null }; dmBurst.set(ch, b); }
            b.texts.push(ask); b.user = event.user;
            if (b.timer) clearTimeout(b.timer);
            b.timer = setTimeout(() => {
              dmBurst.delete(ch);
              const combined = b.texts.join("\n").slice(0, 6000);
              (async () => {
                let statusTs = null;
                try { statusTs = (await client.chat.postMessage({ channel: ch, thread_ts: b.firstTs, text: "⏳ Requesting Mio DA…" })).ts; } catch {}
                const usageId = usage.record({ source: "dm", action: "message.im", user_id: b.user, channel: ch, mode: "answer", prompt: combined, thread_ts: b.firstTs });
                log(`DM from ${b.user}${b.texts.length > 1 ? ` (${b.texts.length} msgs coalesced)` : ""}: ${combined.slice(0, 80)}`);
                const linked = await fetchLinkedTickets(combined, hubspot, log).catch(() => "");
                enqueueAsk({ prompt: `A support agent messaged me directly (DM) and asked: "${combined}"\nAnswer their request directly.` + linked, channel: ch, thread_ts: b.firstTs, mode: "answer", log, statusTs, usageId });
              })().catch((e) => log("DM run error: " + e.message));
            }, DM_DEBOUNCE_MS);
            return;
          }

          if (event.channel !== SUCCESS_CHANNEL) return;
          if (process.env.SUCCESS_BOT === "0") return;   // Success Bot off (Brandon, 2026-10-13)
          if (event.thread_ts) return;               // only top-level inquiry posts, not thread replies
          if (!isDfyInquiry(event)) return;
          if (successState.isCarded(store, event.ts)) return;   // idempotent, survives restart
          const card = buildCard(event.ts);
          await client.chat.postMessage({ channel: event.channel, thread_ts: event.ts, text: card.text, blocks: card.blocks });
          successState.markCarded(store, event.ts);
          successState.stashText(store, event.ts, event.text);   // recover in the action handler without an API call
          log(`success: carded DFY inquiry ${event.ts}`);
        } catch (e) { log("success message watcher error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // /mio-da <prompt> — free-form ask. Announce it in-channel, then run mio-da
      // in a worker and post the answer into the thread.
      boltApp.command("/mio-da", async ({ ack, command, client, respond }) => {
        await ack();
        log(`/mio-da received in ${command.channel_id} (${command.channel_name || "?"}) from ${command.user_id}`);
        try {
          const prompt = (command.text || "").trim();
          if (!prompt) {
            await respond({ response_type: "ephemeral", text: "Usage: `/mio-da <question>` — e.g. `/mio-da can a hub use a custom domain?`" });
            return;
          }
          const mode = looksLikeBuild(prompt) ? "research" : "answer";
          // Guest-accessible channel → keep the whole slash interaction PRIVATE: the slash
          // invocation is already hidden from others; respond ephemerally (no public announce),
          // and let the worker post the answer ephemerally (no responseUrl → ephemeral branch).
          const slashEphemeral = (process.env.DA_EPHEMERAL_CHANNELS || "").split(",").map((s) => s.trim()).filter(Boolean).includes(command.channel_id);
          if (slashEphemeral) {
            await respond({ response_type: "ephemeral", text: "⏳ Requesting Mio DA… _(only visible to you)_" }).catch(() => {});
            log(`/mio-da from ${command.user_id} [${mode}] (ephemeral): ${prompt.slice(0, 80)}`);
            const usageId = usage.record({ source: "slash", action: "/mio-da", user_id: command.user_id, user_name: command.user_name, channel: command.channel_name || command.channel_id, mode, prompt, thread_ts: null });
            const linked = await fetchLinkedTickets(prompt, hubspot, log) + await fetchLinkedSlackThreads(prompt, slackReader, log);
            enqueueAsk({ prompt: prompt + linked, channel: command.channel_id, thread_ts: null, mode, log, usageId, ephemeralUser: command.user_id });
            return;
          }
          const tag = mode === "research" ? " _(researching first — I'll propose a plan to approve)_" : "";
          const announce = `:mag: *Mio DA* — <@${command.user_id}> asked:\n>${prompt.slice(0, 700)}${tag}`;
          let thread_ts = null;
          try {
            const posted = await client.chat.postMessage({ channel: command.channel_id, text: announce });
            thread_ts = posted.ts;
          } catch (e) {
            // Can't post directly (DM the bot isn't in / restricted channel). Fall
            // back to response_url so the user still sees it, and answer un-threaded.
            log(`/mio-da announce failed in ${command.channel_id}: ${e.data ? e.data.error : e.message}`);
            await respond({ response_type: "in_channel", text: announce }).catch(() => {});
          }
          log(`/mio-da from ${command.user_id} [${mode}]: ${prompt.slice(0, 80)}`);
          const usageId = usage.record({
            source: "slash", action: "/mio-da", user_id: command.user_id, user_name: command.user_name,
            channel: command.channel_name || command.channel_id, mode, prompt, thread_ts,
          });
          const linked = await fetchLinkedTickets(prompt, hubspot, log) +
            await fetchLinkedSlackThreads(prompt, slackReader, log);
          enqueueAsk({ prompt: prompt + linked, channel: command.channel_id, thread_ts, responseUrl: command.response_url, mode, log, usageId });
        } catch (e) { log("mio-da command error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // "▶️ Build it" on a research/plan reply → run the approved plan in execute mode.
      boltApp.action("va_build", async ({ ack, body, client }) => {
        await ack();
        try {
          const key = body.actions[0].value; // thread_ts the plan was stored under
          const channel = body.channel.id;
          const raw = store.getMeta && store.getMeta(`plan:${key}`);
          if (!raw) { await client.chat.postEphemeral({ channel, user: body.user.id, text: "That plan expired — re-run `/mio-da` to research it again." }).catch(() => {}); return; }
          let plan; try { plan = JSON.parse(raw); } catch { plan = { request: "", plan: raw }; }
          const qText = `▶️ <@${body.user.id}> approved — building in the sandbox…`;
          const qm = await client.chat.postMessage({ channel, thread_ts: key, text: qText });
          log(`va_build approved by ${body.user.id} for thread ${key}`);
          const usageId = usage.record({ source: "button", action: "va_build", user_id: body.user.id, user_name: body.user.name, channel, mode: "execute", prompt: plan.request, thread_ts: key });
          enqueueAsk({ prompt: `Original request: ${plan.request}\n\nApproved plan:\n${plan.plan}`, channel, thread_ts: key, mode: "execute", log, usageId, queueNote: qm && qm.ts ? { ts: qm.ts, base: qText } : null });
        } catch (e) { log("va_build error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // "💬 Add feedback" on a plan → modal → re-research with the added context.
      boltApp.action("va_feedback", async ({ ack, body, client }) => {
        await ack();
        try {
          await client.views.open({
            trigger_id: body.trigger_id,
            view: {
              type: "modal", callback_id: "va_feedback_submit", private_metadata: body.actions[0].value,
              title: { type: "plain_text", text: "Add feedback" },
              submit: { type: "plain_text", text: "Re-research" }, close: { type: "plain_text", text: "Cancel" },
              blocks: [{ type: "input", block_id: "fb", label: { type: "plain_text", text: "Extra context / corrections for the plan" },
                element: { type: "plain_text_input", multiline: true, action_id: "fb", placeholder: { type: "plain_text", text: "e.g. use the existing FAQ page, add 5 questions, put it in the Help space…" } } }],
            },
          });
        } catch (e) { log("va_feedback error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      boltApp.view("va_feedback_submit", async ({ ack, body, view, client }) => {
        await ack();
        try {
          const key = view.private_metadata;
          const fb = (view.state.values.fb && view.state.values.fb.fb && view.state.values.fb.fb.value) || "";
          const raw = store.getMeta && store.getMeta(`plan:${key}`);
          if (!raw) return;
          const { request, channel } = JSON.parse(raw);
          const qText = `💬 <@${body.user.id}> added feedback — re-researching the plan…`;
          const qm = await client.chat.postMessage({ channel, thread_ts: key, text: qText });
          log(`va_feedback re-research for thread ${key}`);
          const usageId = usage.record({ source: "button", action: "va_feedback", user_id: body.user.id, user_name: body.user.name, channel, mode: "research", prompt: fb, thread_ts: key });
          enqueueAsk({ prompt: `${request}\n\nADDITIONAL CONTEXT / CORRECTION from the agent (weigh this heavily): ${fb}`, channel, thread_ts: key, mode: "research", log, usageId, queueNote: qm && qm.ts ? { ts: qm.ts, base: qText } : null });
        } catch (e) { log("va_feedback_submit error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Message shortcut "Ask Mio DA" (⋮ on any message). Slash commands can't see
      // threads, so this is how we act on a specific message/thread: pull the whole
      // thread and hand it to mio-da, posting the answer back into that thread.
      boltApp.shortcut("ask_mio_va", async ({ ack, shortcut, client }) => {
        await ack();
        try {
          const channel = shortcut.channel.id;
          const rootTs = (shortcut.message && (shortcut.message.thread_ts || shortcut.message.ts)) || shortcut.message_ts;
          let context = "";
          let linkHarvest = "";
          let threadImages = "";
          try {
            const rep = await client.conversations.replies({ channel, ts: rootTs, limit: 50 });
            linkHarvest = (rep.messages || []).map(attachLinks).filter(Boolean).join(" ");
            threadImages = await threadImagesBlock(client, channel, rootTs, { messages: rep.messages || [], log });
            context = (rep.messages || [])
              .map((m) => `${m.user ? "<@" + m.user + ">" : (m.username || "message")}: ${String(m.text || "").replace(/\s+/g, " ").trim()}`)
              .filter((l) => l.split(": ").slice(1).join(": ").length)
              .join("\n").slice(0, 6000);
          } catch (e) { context = String(shortcut.message && shortcut.message.text || "").slice(0, 4000); }
          if (!context) { await client.chat.postEphemeral({ channel, user: shortcut.user.id, text: "Nothing readable in that thread to analyze." }).catch(() => {}); return; }
          await client.chat.postMessage({ channel, thread_ts: rootTs, text: `:mag: *Mio DA* — <@${shortcut.user.id}> asked me to look at this thread.` });
          const prompt = [
            "A support agent ran me on this Slack thread. Review it and help: summarize the customer's issue or question, determine the accurate answer/resolution, and give a clear recommended reply or next steps. If a specific question is raised, answer it directly.",
            "", "--- THREAD ---", context, "--- END THREAD ---",
            ...(threadImages ? ["", threadImages] : []),
          ].join("\n");
          log(`ask_mio_va shortcut from ${shortcut.user.id} on thread ${rootTs}`);
          const linked = await fetchLinkedTickets(context, hubspot, log) +
            await fetchLinkedSlackThreads(`${context}\n${linkHarvest}`, slackReader, log, { skip: [`${channel}/${rootTs}`] });
          const usageId = usage.record({ source: "shortcut", action: "ask_mio_va", user_id: shortcut.user.id, user_name: shortcut.user.username, channel, mode: "answer", prompt: context, thread_ts: rootTs });
          enqueueAsk({ prompt: prompt + linked, channel, thread_ts: rootTs, log, usageId });
        } catch (e) { log("ask_mio_va shortcut error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // @Membership.io Digital Assistant <prompt> — mention the bot (in a thread or channel). It
      // reads the whole thread as context, does the analysis, and replies in-thread.
      // Named so the Coordinator can run the same flow (specialists.v2 below).
      const daMention = async ({ event, client }) => {
        try {
          // Ignore bots + edits — EXCEPT an allowlisted bot (e.g. Zyra's Refund Detective,
          // bot user U0BSF6GBPBR), which may query the DA for billing/usage/ticket data it
          // can't reach itself. Allowlist = DA_BOT_ALLOWLIST (comma-separated bot USER ids).
          const BOT_ALLOW = (process.env.DA_BOT_ALLOWLIST || "").split(",").map((s) => s.trim()).filter(Boolean);
          const fromAllowedBot = (!!event.bot_id || !!event.bot_profile) && BOT_ALLOW.includes(event.user);
          if (!fromAllowedBot && (event.bot_id || event.subtype)) return; // ignore other bots / edits
          const ask = String(event.text || "").replace(/<@[A-Z0-9]+>/g, "").trim(); // strip mentions → the prompt
          // A forwarded/shared Slack message rides in as an ATTACHMENT (author + text),
          // not as message text — so "@DA <forwarded message>" looks empty unless we
          // read attachments. Treat a bare forward as the request.
          const attachText = (m) => (m.attachments || []).map((a) => [a.author_name, a.title, a.text || a.fallback].filter(Boolean).join(" — ").replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
          const forwarded = attachText(event);
          const effectiveAsk = ask || forwarded;
          const channel = event.channel;
          const rootTs = event.thread_ts || event.ts;
          // V3 waitlist thread: "@DA stop | start | tally this up | <question>" belongs to the
          // waitlist module (src/waitlistReplies.js), not the support-request flow below.
          if (event.thread_ts && !fromAllowedBot) {
            const wl = require("./waitlistReplies");
            if (await wl.handleMention({ ...wl.depsFromEnv({ store, log }), web: client, channel, threadTs: event.thread_ts, user: event.user, text: effectiveAsk })) return;
          }
          // Guest-accessible channels (DA_EPHEMERAL_CHANNELS): a single-channel guest can't
          // DM the DA, so they @mention it here — but answers must stay PRIVATE to the asker.
          // Reply ephemerally ("Only visible to you"); the worker renders actions as text.
          const EPHEMERAL_CHANNELS = (process.env.DA_EPHEMERAL_CHANNELS || "").split(",").map((s) => s.trim()).filter(Boolean);
          const ephemeralUser = EPHEMERAL_CHANNELS.includes(channel) ? event.user : null;
          // Loop guard: cap how many times an allowlisted BOT can drive one thread, so a
          // bot that reacts to the DA's own replies can't spin forever. Humans are uncapped.
          // The DA never @mentions the bot back, so this only trips a bot that self-loops.
          if (fromAllowedBot) {
            const k = `botloop:${rootTs}`;
            const n = Number((store.getMeta && store.getMeta(k)) || 0) + 1;
            if (store.setMeta) store.setMeta(k, String(n));
            if (n > Number(process.env.DA_BOT_MAX_TURNS || 8)) { log(`allowlisted bot ${event.user} hit the per-thread cap on ${rootTs} — ignoring`); return; }
            log(`app_mention from ALLOWLISTED BOT ${event.user} on ${rootTs} (turn ${n})`);
          }
          // Immediate ack (before the thread + HubSpot fetches below). In an ephemeral
          // channel the ack is ephemeral too (can't be morphed later, so statusTs stays null).
          let statusTs = null;
          if (ephemeralUser) {
            try { await client.chat.postEphemeral({ channel, user: ephemeralUser, thread_ts: rootTs, text: "⏳ Requesting Mio DA… _(only visible to you)_" }); } catch {}
          } else {
            try { statusTs = (await client.chat.postMessage({ channel, thread_ts: rootTs, text: "⏳ Requesting Mio DA…" })).ts; } catch {}
          }
          // "@DA escalate this" in a ticket thread is the card's 🚨 Escalate to Success (Brandon, 2026-11-26: agents ping
          // the DA because the button is hidden under Slack's Show more). src/successEscalation.js escalateIntent decides
          // what counts; the "⏳ Requesting Mio DA…" line becomes the preview. Escalations off: the DA answers as usual.
          if (event.thread_ts && !fromAllowedBot && !ephemeralUser && statusTs) {
            const se = require("./successEscalation");
            if (se.escalateIntent(effectiveAsk)) {
              try {
                if (await se.fromMention({ client, channel, rootTs, user: event.user, ask: effectiveAsk, at: { channel, ts: statusTs }, hubspot, log })) {
                  usage.record({ source: "mention", action: "success_escalate", user_id: event.user, channel, mode: "escalate", prompt: effectiveAsk, thread_ts: rootTs });
                  return;
                }
              } catch (e) { log("success escalation from a mention: " + (e.data ? JSON.stringify(e.data) : e.message)); }
            }
          }

          // jira-audit capability: "@DA jira-audit" runs the SRCH desk-triage and posts
          // an interactive summary (per-category "See full list" → "Check Tickets" modal
          // → GitHub fix-history check). Server-side + deterministic; no LLM, no sandbox
          // build. See src/jiraAudit.js.
          if (/^\s*jira-audit\b/i.test(effectiveAsk)) {
            (async () => {
              try {
                const rows = await jiraAudit.runTriage();
                store.setMeta(`jiraaudit:${rootTs}`, JSON.stringify({ channel, thread_ts: rootTs, rows }));
                const blocks = jiraAudit.summaryBlocks(rows, rootTs);
                const text = `SRCH audit — ${rows.length} open tickets`;
                if (statusTs) {
                  await client.chat.update({ channel, ts: statusTs, text, blocks })
                    .catch(() => client.chat.postMessage({ channel, thread_ts: rootTs, text, blocks }));
                } else {
                  await client.chat.postMessage({ channel, thread_ts: rootTs, text, blocks });
                }
                log(`jira-audit summary posted for ${rootTs} (${rows.length} tickets)`);
              } catch (e) {
                log("jira-audit error: " + e.message);
                try { await client.chat.postMessage({ channel, thread_ts: rootTs, text: `jira-audit failed: ${e.message}` }); } catch {}
              }
            })();
            return;
          }

          // "@DA jira" — deterministic per-owner SRCH rundown (NO LLM, NO sandbox).
          // Groups the team's HubSpot-linked SRCH tickets by the SUPPORT PERSON who
          // owns them (owner of the linked HubSpot ticket, not the Jira assignee/dev).
          // Clickable Jira key + HubSpot "Ticket Link". See src/jiraRundown.js.
          // NB: keep AFTER the jira-audit branch so "jira-audit" never falls here.
          if (/^\s*jira\b/i.test(effectiveAsk)) {
            (async () => {
              try {
                const jiraRundown = require("./jiraRundown");
                const result = await jiraRundown.runRundown();
                const blocks = jiraRundown.rundownBlocks(result);
                const text = `SRCH rundown — ${result.total} tickets`;
                if (statusTs) {
                  await client.chat.update({ channel, ts: statusTs, text, blocks })
                    .catch(() => client.chat.postMessage({ channel, thread_ts: rootTs, text, blocks }));
                } else {
                  await client.chat.postMessage({ channel, thread_ts: rootTs, text, blocks });
                }
                log(`jira rundown posted for ${rootTs} (${result.total} linked / ${result.scanned} scanned)`);
              } catch (e) {
                log("jira rundown error: " + e.message);
                try { await client.chat.postMessage({ channel, thread_ts: rootTs, text: `jira rundown failed: ${e.message}` }); } catch {}
              }
            })();
            return;
          }

          // "@DA remember: <X>" — an explicit lesson. Distill + propose it for the
          // human Keep-gate; don't run a normal investigation. (docs/lessons-loop.md)
          if (/^\s*remember[:,]/i.test(effectiveAsk)) {
            const text = effectiveAsk.replace(/^\s*remember[:,]\s*/i, "").trim();
            if (!text) { try { await client.chat.postMessage({ channel, thread_ts: rootTs, text: "Remember what? Try `@DA remember: <the lesson>`." }); } catch {} return; }
            if (statusTs) { try { await client.chat.update({ channel, ts: statusTs, text: "📚 Distilling that into a lesson…" }); } catch {} }
            // Card replaces the status message in this thread; Keep-gate lives right here.
            proposeLesson({ client, channel, statusTs, original: "", correction: text, author: event.user, source: "remember", source_thread: rootTs });
            return;
          }

          // Fast paths that DON'T re-read the whole thread:
          const planRaw = (store.getMeta && store.getMeta(`plan:${rootTs}`)) || null;
          const chatSession = (store.getMeta && store.getMeta(`chatsession:${rootTs}`)) || null;
          // (1) "re-run / build it" on an approved plan → execute the stored plan
          //     (25-min build path, same as the ▶️ Build it button).
          if (planRaw && isRerunRequest(ask)) {
            let plan; try { plan = JSON.parse(planRaw); } catch { plan = { request: "", plan: planRaw }; }
            log(`app_mention from ${event.user} on ${rootTs} [execute]: ${ask.slice(0, 80)}`);
            const usageId = usage.record({ source: "mention", action: "app_mention", user_id: event.user, channel, mode: "execute", prompt: ask, thread_ts: rootTs });
            enqueueAsk({ prompt: `Original request: ${plan.request}\n\nApproved plan:\n${plan.plan}`, channel, thread_ts: rootTs, mode: "execute", log, statusTs, usageId });
            return;
          }
          // (2) Follow-up in an existing chat session → RESUME it. The model still
          //     holds the conversation up to its last answer, so we send the new message
          //     plus whatever was posted in the thread since then (src/threadUpdates.js):
          //     a "Customer replied" card, an escalation status, a teammate's note. When a
          //     customer replied, the ticket is re-read whole from HubSpot, because the card
          //     cuts each email at 1,200 characters. Before 2026-11-30 only the new line went,
          //     and the DA answered "reply that we're reviewing the request" blind to the
          //     customer's refund plea (Melissa Fairhurst, HS 51918636155).
          //     A build ask typed in a chat thread ("proceed with the build", "copy the hub and
          //     apply the css") skips the read-only desk resume and falls through to (3), which
          //     routes it to the build surface (research → plan → ▶️ Build it approval).
          if (chatSession && !wantsBuild(ask)) {
            log(`app_mention from ${event.user} on ${rootTs} [chat] (resume ${chatSession.slice(0, 8)}…): ${effectiveAsk.slice(0, 80)}`);
            const usageId = usage.record({ source: "mention", action: "app_mention", user_id: event.user, channel, mode: "chat", prompt: effectiveAsk, thread_ts: rootTs });
            const fresh = await threadFreshContext(client, channel, rootTs, { store, hubspot, skipTs: [event.ts, statusTs], log });
            // Images posted since the session last looked (e.g. a screenshot pasted with this ask).
            const newImages = await threadImagesBlock(client, channel, rootTs, { messages: fresh.messages, store, log });
            enqueueAsk({ prompt: require("./threadUpdates").resumePrompt({ ask: effectiveAsk, updates: fresh.updates, ticketWhole: fresh.ticketWhole, images: newImages }), channel, thread_ts: rootTs, mode: "chat", resume: chatSession, log, statusTs, usageId, ephemeralUser });
            return;
          }
          // (3) FIRST turn in this thread → read it once to seed context; the worker
          //     captures + stores a session id so later pings take path (2).
          let context = "";
          let linkHarvest = "";
          let threadImages = "";
          try {
            const rep = await client.conversations.replies({ channel, ts: rootTs, limit: 50 });
            linkHarvest = (rep.messages || []).map(attachLinks).filter(Boolean).join(" ");
            threadImages = await threadImagesBlock(client, channel, rootTs, { messages: rep.messages || [], store, log });
            context = (rep.messages || [])
              .filter((m) => m.ts !== statusTs) // drop our own "Requesting…" placeholder
              .map((m) => {
                const who = m.user ? "<@" + m.user + ">" : (m.username || "message");
                const t = String(m.text || "").replace(/<@[A-Z0-9]+>/g, "").replace(/\s+/g, " ").trim();
                const at = attachText(m); // forwarded/shared messages + link unfurls live here
                const body = [t, at].filter(Boolean).join(" | ");
                return body ? `${who}: ${body}` : "";
              })
              .filter(Boolean)
              .join("\n").slice(0, 6000);
          } catch {}
          let communityFull = "";
          try { const ph = store.communityPostForThread(rootTs); if (ph) communityFull = await fetchFullCommunityThread(scraper, ph); } catch (e) { log("community thread fetch failed: " + e.message); }
          // A ticket card's thread: the whole HubSpot conversation, first email to latest, with
          // its screenshots (Brandon, 2026-10-22: "start from the first message of the hubspot
          // ticket to the latest"). The cards only quote each message, cut off and undated.
          let ticketWhole = "";
          const threadTicket = store.ticketForThread ? store.ticketForThread(rootTs) : null;
          if (threadTicket && hubspot) {
            try {
              const x = await hubspot.fetchTicketExtras(threadTicket, { downloadDir: require("os").tmpdir() });
              const b = require("./ticketThread").block(threadTicket, x);
              if (b) ticketWhole = `--- HUBSPOT TICKET ${threadTicket}: this thread's ticket, read from HubSpot just now ---\n${b}\n--- END TICKET ---`;
              log(`app_mention: ticket ${threadTicket} read whole (${x.thread.length} emails, ${x.screenshots.length} screenshots)`);
            } catch (e) { log(`app_mention: ticket ${threadTicket} read failed: ${e.message}`); }
          }
          const linked = await fetchLinkedTickets(`${event.text}\n${context}`, hubspot, log, { skip: threadTicket ? [threadTicket] : [] }) +
            await fetchLinkedSlackThreads(`${event.text}\n${attachLinks(event)}\n${context}\n${linkHarvest}`, slackReader, log, { skip: [`${channel}/${rootTs}`] });
          const prompt = [
            effectiveAsk ? `A support agent mentioned me in this Slack thread and asked / forwarded: "${effectiveAsk}"` : `A support agent mentioned me in this Slack thread and wants an analysis.`,
            context ? `Use the thread below as context — summarize the issue, answer the question / do the analysis, and give a clear recommendation or next steps.`
                    : `Answer their request directly.`,
            ...(context ? ["", "--- THREAD ---", context, "--- END THREAD ---"] : []),
            ...(threadImages ? ["", threadImages] : []),
            ...(ticketWhole ? ["", ticketWhole] : []),
            ...(communityFull ? ["", "--- FULL COMMUNITY DISCUSSION (post + comments + replies) ---", communityFull, "--- END COMMUNITY DISCUSSION ---"] : []),
            linked,
          ].join("\n");
          const mode = (looksLikeBuild(effectiveAsk) || wantsBuild(ask)) ? "research" : "answer";
          log(`app_mention from ${event.user} on ${rootTs} [${mode}]: ${effectiveAsk.slice(0, 80)}`);
          const usageId = usage.record({ source: "mention", action: "app_mention", user_id: event.user, channel, mode, prompt: effectiveAsk, thread_ts: rootTs });
          enqueueAsk({ prompt, channel, thread_ts: rootTs, mode, log, statusTs, usageId, ephemeralUser });
        } catch (e) { log("app_mention error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      };
      boltApp.event("app_mention", mentionSeen.wrap(daMention));
      specialists.v2 = { name: "Mio V2 Digital Assistant", client: boltApp.client, ask: (event) => daMention({ event, client: boltApp.client }) };

      // Full message → open a modal with the complete ticket body (Slack has no
      // inline accordion; a click-to-open modal is the reliable "collapsible").
      boltApp.action("show_body", async ({ ack, body, client }) => {
        await ack();
        try {
          const ticketId = body.actions[0].value;
          let full = (store.getMeta && store.getMeta(`body:${ticketId}`)) || "";
          // Not stashed: open the window first and fill it in. Slack's trigger_id lasts 3 s, and a slow HubSpot
          // fetch before views.open failed with expired_trigger_id (2026-11-26).
          let viewId = null;
          if (!full && hubspot) {
            viewId = (await client.views.open({ trigger_id: body.trigger_id, view: loadingModal("Full message", "Loading the message…") })).view.id;
            try { full = cleanBody((await hubspot.fetchTicket(ticketId)).body); } catch {}
          }
          const blocks = bodyBlocks(full || "(no message body)");
          const view = {
            type: "modal", title: { type: "plain_text", text: "Full message" },
            close: { type: "plain_text", text: "Close" }, blocks,
          };
          const show = (v) => (viewId ? client.views.update({ view_id: viewId, view: v }) : client.views.open({ trigger_id: body.trigger_id, view: v }));
          try {
            await show(view);
          } catch (e) {
            // An unreachable image_url makes Slack reject the view — retry with
            // image blocks demoted to text labels.
            view.blocks = blocks.map((b) => b.type === "image"
              ? { type: "context", elements: [{ type: "mrkdwn", text: `🖼️ <${b.image_url}|attached image>` }] } : b);
            await show(view);
          }
        } catch (e) { log("show_body error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // V3 waitlist "Show more" -> the full cleaned reply in a modal (src/waitlistReplies.js).
      boltApp.action("waitlist_show_more", async ({ ack, body, client }) => {
        await ack();
        try {
          const raw = store.getMeta && store.getMeta(`waitlist:full:${body.actions[0].value}`);
          await client.views.open({ trigger_id: body.trigger_id, view: require("./waitlistReplies").modalView(raw ? JSON.parse(raw) : null) });
        } catch (e) { log("waitlist_show_more error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      // The modal's "Open ticket in HubSpot" is a link button; Slack still sends a payload to ack.
      boltApp.action("waitlist_open_ticket", async ({ ack }) => { await ack(); });

      // "Show full findings" → open a modal with the complete engineer investigation
      // (stored in meta by the engineer worker when it's too long for the thread).
      boltApp.action("show_findings", async ({ ack, body, client }) => {
        await ack();
        try {
          const key = body.actions[0].value;
          const full = (store.getMeta && store.getMeta(`findings:${key}`)) || "(full findings not found — they may have expired)";
          await client.views.open({ trigger_id: body.trigger_id, view: {
            type: "modal", title: { type: "plain_text", text: "Mio DA — full findings" },
            close: { type: "plain_text", text: "Close" }, blocks: bodyBlocks(full),
          } });
        } catch (e) { log("show_findings error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Escalate → open a modal listing the channels the DA is a member of; on
      // submit, post a THREAD header in the chosen channel + a dossier reply (with
      // any thread screenshots), then confirm back here. See src/escalate.js.
      boltApp.action("escalate", async ({ ack, body, client }) => {
        await ack();
        try {
          const escalate = require("./escalate");
          const thread_ts = (body.actions[0] && body.actions[0].value) || (body.message && (body.message.thread_ts || body.message.ts));
          await escalate.openModal({ client, trigger_id: body.trigger_id, sourceChannel: body.channel.id, thread_ts, user: body.user.id, log });
        } catch (e) { log("escalate open error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      boltApp.view("escalate_submit", async ({ ack, view, body, client }) => {
        // Picking #8-mio-success-questions runs the Success escalation workflow instead (when live).
        try { if (await require("./successEscalation").interceptOldEscalate({ ack, body, view, client, hubspot, log })) return; }
        catch (e) { log("success escalation intercept error: " + (e.data ? JSON.stringify(e.data) : e.message)); return; }
        await ack();
        try {
          const escalate = require("./escalate");
          const r = await escalate.runEscalation({ client, view, hubspot, log });
          log(`escalation posted → ${r.target} (${r.uploaded} image(s))`);
        } catch (e) {
          log("escalate submit error: " + (e.data ? JSON.stringify(e.data) : e.message));
          try { const meta = JSON.parse(view.private_metadata || "{}"); if (meta.sourceChannel && meta.thread_ts) await client.chat.postMessage({ channel: meta.sourceChannel, thread_ts: meta.thread_ts, text: `🚨 Escalation failed: ${e.message}` }); } catch {}
        }
      });

      // Success escalation workflow: card button, preview, post, decisions, HubSpot notes
      // (src/successEscalation.js; PRD "Digital Assistant | Success Escalation Workflow", 2026-11-23).
      try { require("./successEscalation").register(boltApp, { hubspot, log }); } catch (e) { log("success escalation failed to register: " + e.message); }

      // "🧪 Second opinion" → force a Codex review of a DA answer, with one revision
      // round (src/secondOpinion.js; the worker runs it, this only handles the click).
      require("./secondOpinion").register(boltApp, { log, usage, scheduleWorker });

      // Customer info → auto-lookup Chargebee by the sender's email, then let the
      // agent search by customer ID / another email (team member, different acct).
      // Open a loading modal fast (trigger_id is valid ~3s), then update with data.
      boltApp.action("customer_info", async ({ ack, body, client }) => {
        await ack();
        let viewId = null;
        try {
          const ticketId = body.actions[0].value;
          let email = (store.getMeta && store.getMeta(`sender:${ticketId}`)) || "";
          // Open first (Slack's trigger_id lasts 3 s; a slow HubSpot fetch before it failed with expired_trigger_id,
          // 2026-11-26), then find the sender's email if it wasn't stashed with the card.
          const opened = await client.views.open({
            trigger_id: body.trigger_id,
            view: customerModalView({ result: { kind: "loading" }, ticketId, query: email }),
          });
          viewId = opened.view.id;
          if (!email && hubspot) { try { email = (await hubspot.fetchTicket(ticketId)).senderEmail || ""; } catch {} }
          if (email && store.setMeta) store.setMeta(`sender:${ticketId}`, email);
          const result = email ? await createChargebeeClient().lookup({ email }) : { kind: "empty" };
          await client.views.update({ view_id: viewId, view: customerModalView({ result, ticketId, query: email }) });
        } catch (e) {
          const msg = e.data ? JSON.stringify(e.data) : e.message;
          log("customer_info error: " + msg);
          if (viewId) await client.views.update({ view_id: viewId, view: customerModalView({ result: { kind: "error", message: e.message }, query: "" }) }).catch(() => {});
        }
      });

      // "View" button on a multi-match row → open that customer in place.
      boltApp.action("cb_view", async ({ ack, body, client }) => {
        await ack();
        try {
          const id = body.actions[0].value;
          const ticketId = (body.view && body.view.private_metadata) || "";
          await client.views.update({ view_id: body.view.id, view: customerModalView({ result: { kind: "loading" }, ticketId, query: id }) });
          const result = await createChargebeeClient().lookup({ id });
          await client.views.update({ view_id: body.view.id, view: customerModalView({ result, ticketId, query: id }) });
        } catch (e) { log("cb_view error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Switch the modal into search mode (input + Search submit) on demand, so
      // the default display modal has no input and never shows Slack's leave prompt.
      boltApp.action("cb_search_open", async ({ ack, body, client }) => {
        await ack();
        try {
          const ticketId = (body.view && body.view.private_metadata) || "";
          const query = body.actions[0].value || "";
          await client.views.update({ view_id: body.view.id, view: customerModalView({ result: { kind: "empty" }, ticketId, query, mode: "search" }) });
        } catch (e) { log("cb_search_open error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Search submit → look up, return to display (view) mode so closing is clean.
      boltApp.view("customer_info_search", async ({ ack, body, view, client }) => {
        const ticketId = view.private_metadata || "";
        const q = ((view.state.values.q && view.state.values.q.q && view.state.values.q.q.value) || "").trim();
        await ack({ response_action: "update", view: customerModalView({ result: { kind: "loading" }, ticketId, query: q, mode: "view" }) });
        try {
          const result = !q ? { kind: "empty" } : await createChargebeeClient().lookup(/@/.test(q) ? { email: q } : { id: q });
          await client.views.update({ view_id: body.view.id, view: customerModalView({ result, ticketId, query: q, mode: "view" }) });
        } catch (e) {
          log("customer_info_search error: " + (e.data ? JSON.stringify(e.data) : e.message));
          await client.views.update({ view_id: body.view.id, view: customerModalView({ result: { kind: "error", message: e.message }, ticketId, query: q, mode: "view" }) }).catch(() => {});
        }
      });

      // Copy reply → post a thread-only (ephemeral) message with the reply in a
      // code block, which has Slack's native one-click copy icon. Only the
      // clicker sees it; nothing permanent is added to the thread.
      boltApp.action("copy_reply", async ({ ack, body, client }) => {
        await ack();
        try {
          const ticketId = body.actions[0].value;
          const raw = (store.getMeta && store.getMeta(`draft:${ticketId}`)) || "";
          const reply = stripMarkdown(extractReply(raw)).slice(0, 2800) || "(no draft yet — click Run DA first)";
          await client.chat.postEphemeral({
            channel: body.channel.id,
            user: body.user.id,
            thread_ts: body.message && (body.message.thread_ts || body.message.ts),
            text: "Copy-ready reply",
            blocks: [
              { type: "section", text: { type: "mrkdwn", text: "📋 *Copy-ready reply* — hover the block below and click the copy icon:" } },
              { type: "section", text: { type: "mrkdwn", text: "```\n" + reply + "\n```" } },
            ],
          });
        } catch (e) { log("copy_reply error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Add context → open a modal with a text box; submission re-runs mio-da.
      boltApp.action("add_context", async ({ ack, body, client }) => {
        await ack();
        try {
          const ticketId = body.actions[0].value;
          await client.views.open({
            trigger_id: body.trigger_id,
            view: {
              type: "modal", callback_id: "add_context_submit",
              private_metadata: ticketId,
              title: { type: "plain_text", text: "Add context" },
              submit: { type: "plain_text", text: "Re-run Mio DA" },
              close: { type: "plain_text", text: "Cancel" },
              blocks: [{
                type: "input", block_id: "ctx",
                label: { type: "plain_text", text: "What should Mio DA know or reconsider?" },
                element: { type: "plain_text_input", multiline: true, action_id: "ctx_input" },
              }],
            },
          });
        } catch (e) { log("add_context error: " + e.message); }
      });

      boltApp.view("add_context_submit", async ({ ack, body, view }) => {
        await ack();
        try {
          const ticketId = view.private_metadata;
          const context = (view.state.values.ctx.ctx_input.value || "").trim();
          if (!context) return;
          log(`Add-context re-run for ticket ${ticketId}`);
          enqueueDraft({ ticket: { id: ticketId }, slack: ticketSlack, store, log, extraContext: context, by: (body.user && (body.user.name || body.user.username)) || null, byId: (body.user && body.user.id) || null });
        } catch (e) { log("add_context_submit error: " + e.message); }
      });

      // "✅ Yes, draft it" under a thread answer that offered to write the reply →
      // produce the customer-facing reply from the stored thread context.
      boltApp.action("va_draft", async ({ ack, body, client }) => {
        await ack();
        try {
          const key = body.actions[0].value; // thread_ts
          const raw = store.getMeta && store.getMeta(`draftctx:${key}`);
          const channel = (raw && (() => { try { return JSON.parse(raw).channel; } catch { return null; } })()) || body.channel.id;
          if (!raw) { await client.chat.postEphemeral({ channel, user: body.user.id, thread_ts: key, text: "That thread's context expired — @mention me on the thread again and I'll re-read it." }).catch(() => {}); return; }
          const { prompt, resume } = JSON.parse(raw);
          const qText = `✍️ <@${body.user.id}> — drafting the customer reply…`;
          const qm = await client.chat.postMessage({ channel, thread_ts: key, text: qText });
          log(`va_draft for thread ${key}${resume ? " (resume)" : ""}`);
          const usageId = usage.record({ source: "button", action: "va_draft", user_id: body.user.id, user_name: body.user.name, channel, mode: "draft", prompt, thread_ts: key });
          const draftPrompt = await withFreshContext(prompt, { client, channel, rootTs: key, resume, store, hubspot, skipTs: [qm && qm.ts], log });
          enqueueAsk({ prompt: draftPrompt, channel, thread_ts: key, mode: "draft", resume: resume || undefined, log, usageId, queueNote: qm && qm.ts ? { ts: qm.ts, base: qText } : null });
        } catch (e) { log("va_draft error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // "🔁 Replicate this" under a thread answer → produce reproduction steps from
      // the same stored thread context.
      boltApp.action("va_replicate", async ({ ack, body, client }) => {
        await ack();
        try {
          const key = body.actions[0].value; // thread_ts
          const raw = store.getMeta && store.getMeta(`draftctx:${key}`);
          const channel = (raw && (() => { try { return JSON.parse(raw).channel; } catch { return null; } })()) || body.channel.id;
          if (!raw) { await client.chat.postEphemeral({ channel, user: body.user.id, thread_ts: key, text: "That thread's context expired — @mention me on the thread again and I'll re-read it." }).catch(() => {}); return; }
          const { prompt, resume } = JSON.parse(raw);
          const qText = `🔁 <@${body.user.id}> — reproducing this on the dev environment…`;
          const qm = await client.chat.postMessage({ channel, thread_ts: key, text: qText });
          log(`va_replicate for thread ${key}${resume ? " (resume)" : ""}`);
          const usageId = usage.record({ source: "button", action: "va_replicate", user_id: body.user.id, user_name: body.user.name, channel, mode: "replicate", prompt, thread_ts: key });
          const replPrompt = await withFreshContext(prompt, { client, channel, rootTs: key, resume, store, hubspot, skipTs: [qm && qm.ts], log });
          enqueueAsk({ prompt: replPrompt, channel, thread_ts: key, mode: "replicate", resume: resume || undefined, log, usageId, queueNote: qm && qm.ts ? { ts: qm.ts, base: qText } : null });
        } catch (e) { log("va_replicate error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // "💬 Add context" on a draft OR a repro-steps output → modal → re-run in the
      // SAME mode. Button value is "draft:<thread_ts>" or "replicate:<thread_ts>".
      boltApp.action("va_add_ctx", async ({ ack, body, client }) => {
        await ack();
        try {
          const isRepl = String(body.actions[0].value || "").startsWith("replicate:");
          await client.views.open({
            trigger_id: body.trigger_id,
            view: {
              type: "modal", callback_id: "va_add_ctx_submit", private_metadata: body.actions[0].value,
              title: { type: "plain_text", text: "Add context" },
              submit: { type: "plain_text", text: isRepl ? "Redo the steps" : "Draft the reply" }, close: { type: "plain_text", text: "Cancel" },
              blocks: [{ type: "input", block_id: "ctx", label: { type: "plain_text", text: isRepl ? "What should the repro steps include or reconsider?" : "What should the reply include or reconsider?" },
                element: { type: "plain_text_input", multiline: true, action_id: "ctx_input", placeholder: { type: "plain_text", text: isRepl ? "e.g. only happens on the paid tier, start from the register page…" : "e.g. mention we already refunded, keep it short, apologize for the delay…" } } }],
            },
          });
        } catch (e) { log("va_add_ctx error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      boltApp.view("va_add_ctx_submit", async ({ ack, body, view, client }) => {
        await ack();
        try {
          const meta = String(view.private_metadata || "");
          const i = meta.indexOf(":");
          const mode = i > 0 ? meta.slice(0, i) : "draft";
          const key = i > 0 ? meta.slice(i + 1) : meta;
          const ctx = ((view.state.values.ctx && view.state.values.ctx.ctx_input && view.state.values.ctx.ctx_input.value) || "").trim();
          const raw = store.getMeta && store.getMeta(`draftctx:${key}`);
          if (!raw) return;
          const { prompt, channel, resume } = JSON.parse(raw);
          const qText = `${mode === "replicate" ? "🔁" : "✍️"} <@${body.user.id}> added context — ${mode === "replicate" ? "redoing the steps" : "drafting the reply"}…`;
          const qm = await client.chat.postMessage({ channel, thread_ts: key, text: qText });
          log(`va_add_ctx re-run [${mode}] for thread ${key}${resume ? " (resume)" : ""}`);
          const label = mode === "replicate" ? "ADDITIONAL CONTEXT FOR THE REPRO STEPS" : "ADDITIONAL CONTEXT FOR THE REPLY";
          const usageId = usage.record({ source: "button", action: "va_add_ctx", user_id: body.user.id, user_name: body.user.name, channel, mode, prompt: ctx || prompt, thread_ts: key });
          const ctxPrompt = await withFreshContext(ctx ? `${prompt}\n\n${label} (weigh this heavily): ${ctx}` : prompt, { client, channel, rootTs: key, resume, store, hubspot, skipTs: [qm && qm.ts], log });
          enqueueAsk({ prompt: ctxPrompt, channel, thread_ts: key, mode, resume: resume || undefined, log, usageId, queueNote: qm && qm.ts ? { ts: qm.ts, base: qText } : null });
          // Lessons loop: the added context is a correction — try to distill it into a
          // standing lesson (human-gated). Fire-and-forget; never blocks the re-run.
          if (ctx) proposeLesson({ client, channel, original: prompt, correction: ctx, author: body.user.name, source: "add_ctx", source_thread: key });
        } catch (e) { log("va_add_ctx_submit error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // ── Lessons loop: Keep / Edit / Discard on a proposed lesson (docs/lessons-loop.md)
      const lessonOpt = (v) => ({ text: { type: "plain_text", text: v }, value: v });
      boltApp.action("lesson_keep", async ({ ack, body, client }) => {
        await ack();
        try {
          const id = Number(body.actions[0].value);
          store.setLessonStatus(id, "active");
          const row = store.getLesson(id);
          await client.chat.update({ channel: body.channel.id, ts: body.message.ts, text: `✅ Lesson kept`,
            blocks: [{ type: "section", text: { type: "mrkdwn", text: `✅ *Lesson kept* (scope: \`${row ? row.scope : "?"}\`) — now standing guidance.\n>${row ? row.lesson : ""}` } }] });
          log(`lesson #${id} kept by ${body.user && body.user.name}`);
        } catch (e) { log("lesson_keep error: " + e.message); }
      });
      boltApp.action("lesson_discard", async ({ ack, body, client }) => {
        await ack();
        try {
          const id = Number(body.actions[0].value);
          store.setLessonStatus(id, "retired");
          await client.chat.update({ channel: body.channel.id, ts: body.message.ts, text: "🗑️ Lesson discarded",
            blocks: [{ type: "section", text: { type: "mrkdwn", text: "🗑️ *Lesson discarded* — not saved." } }] });
          log(`lesson #${id} discarded by ${body.user && body.user.name}`);
        } catch (e) { log("lesson_discard error: " + e.message); }
      });
      boltApp.action("lesson_edit", async ({ ack, body, client }) => {
        await ack();
        try {
          const id = Number(body.actions[0].value);
          const row = store.getLesson(id); if (!row) return;
          await client.views.open({ trigger_id: body.trigger_id, view: {
            type: "modal", callback_id: "lesson_edit_submit", private_metadata: `${id}|${body.channel.id}|${body.message.ts}`,
            title: { type: "plain_text", text: "Edit lesson" }, submit: { type: "plain_text", text: "Keep" }, close: { type: "plain_text", text: "Cancel" },
            blocks: [
              { type: "input", block_id: "lz", label: { type: "plain_text", text: "Lesson" }, element: { type: "plain_text_input", action_id: "v", initial_value: row.lesson, multiline: true } },
              { type: "input", block_id: "tg", optional: true, label: { type: "plain_text", text: "Tags (comma-separated)" }, element: { type: "plain_text_input", action_id: "v", initial_value: row.tags || "" } },
              { type: "input", block_id: "sc", label: { type: "plain_text", text: "Scope" }, element: { type: "static_select", action_id: "v", initial_option: lessonOpt(row.scope || "desk"), options: ["desk", "engineer", "both"].map(lessonOpt) } },
            ],
          } });
        } catch (e) { log("lesson_edit error: " + e.message); }
      });
      boltApp.view("lesson_edit_submit", async ({ ack, body, view, client }) => {
        await ack();
        try {
          const [idS, ch, ts] = String(view.private_metadata).split("|");
          const id = Number(idS);
          const lesson = (view.state.values.lz.v.value || "").trim();
          const tags = (view.state.values.tg.v.value || "").trim();
          const scope = view.state.values.sc.v.selected_option.value;
          store.updateLesson(id, lesson, tags, scope);
          store.setLessonStatus(id, "active");
          await client.chat.update({ channel: ch, ts, text: "✅ Lesson kept",
            blocks: [{ type: "section", text: { type: "mrkdwn", text: `✅ *Lesson kept* (scope: \`${scope}\`) — edited + now standing guidance.\n>${lesson}` } }] });
          log(`lesson #${id} edited+kept by ${body.user && body.user.name}`);
        } catch (e) { log("lesson_edit_submit error: " + e.message); }
      });

      // "🔎 Investigate deeper" → the DA runs its own engineering-investigation
      // capability on this thread (Sentry / source / ticket / internal API, READ-ONLY)
      // and replies IN THE SAME THREAD as the DA. No separate Support Spy / Engineer
      // user, no cross-channel handoff — it is all Mio DA. Gated on ENGINEER_DIR.
      // ── jira-audit interactive handlers ─────────────────────────────────────
      boltApp.action(/^ja_list_/, async ({ ack, body, client }) => {
        await ack();
        try {
          const [auditId, cat] = String(body.actions[0].value).split("|");
          const raw = store.getMeta && store.getMeta(`jiraaudit:${auditId}`);
          if (!raw) { await client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, text: "That audit expired — re-run jira-audit." }).catch(() => {}); return; }
          const { channel, thread_ts, rows } = JSON.parse(raw);
          await client.chat.postMessage({ channel, thread_ts, text: `${cat} tickets`, blocks: jiraAudit.listBlocks(rows, cat, auditId) });
        } catch (e) { log("ja_list error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      boltApp.action("ja_check", async ({ ack, body, client }) => {
        await ack();
        try {
          const [auditId, cat] = String(body.actions[0].value).split("|");
          const raw = store.getMeta && store.getMeta(`jiraaudit:${auditId}`);
          if (!raw) return;
          const { rows } = JSON.parse(raw);
          await client.views.open({ trigger_id: body.trigger_id, view: jiraAudit.ticketModal(rows, cat, auditId, "check") });
        } catch (e) { log("ja_check error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      boltApp.action("ja_close", async ({ ack, body, client }) => {
        await ack();
        try {
          const [auditId, cat] = String(body.actions[0].value).split("|");
          const raw = store.getMeta && store.getMeta(`jiraaudit:${auditId}`);
          if (!raw) return;
          const { rows } = JSON.parse(raw);
          await client.views.open({ trigger_id: body.trigger_id, view: jiraAudit.ticketModal(rows, cat, auditId, "close") });
        } catch (e) { log("ja_close error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      boltApp.view("ja_check_submit", async ({ ack, body, view, client }) => {
        await ack();
        try {
          const [auditId, cat] = String(view.private_metadata).split("|");
          const raw = store.getMeta && store.getMeta(`jiraaudit:${auditId}`);
          if (!raw) return;
          const { channel, thread_ts } = JSON.parse(raw);
          const keys = jiraAudit.selectedKeys(view);
          if (!keys.length) { await client.chat.postMessage({ channel, thread_ts, text: "No tickets selected." }); return; }
          await client.chat.postMessage({ channel, thread_ts, text: `⏳ Checking ${keys.length} ${cat} ticket(s) against git history…` });
          const results = await jiraAudit.runGithubChecks(keys);
          const reproKeys = jiraAudit.reproTargets(results);
          await client.chat.postMessage({ channel, thread_ts, text: `GitHub check — ${cat}`, blocks: jiraAudit.checkResultBlocks(results, cat, reproKeys) });
          if (reproKeys.length) {
            await client.chat.postMessage({ channel, thread_ts, text: `🔬 Running live reproduction on ${reproKeys.length} unconfirmed ticket(s) — this takes a few minutes…` });
            const usageId = usage.record({ source: "button", action: "ja_repro", user_id: body.user && body.user.id, user_name: body.user && body.user.name, channel, mode: "research", prompt: `repro ${reproKeys.join(", ")}`, thread_ts });
            enqueueAsk({ prompt: jiraAudit.reproPrompt(reproKeys), channel, thread_ts, mode: "research", log, usageId });
          }
          log(`jira-audit checked ${keys.length} ${cat}; repro ${reproKeys.length}`);
        } catch (e) { log("ja_check_submit error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      boltApp.view("ja_close_submit", async ({ ack, body, view, client }) => {
        await ack();
        try {
          const [auditId, cat] = String(view.private_metadata).split("|");
          const raw = store.getMeta && store.getMeta(`jiraaudit:${auditId}`);
          if (!raw) return;
          const { channel, thread_ts } = JSON.parse(raw);
          const keys = jiraAudit.selectedKeys(view);
          if (!keys.length) { await client.chat.postMessage({ channel, thread_ts, text: "No tickets selected." }); return; }
          await client.chat.postMessage({ channel, thread_ts, text: `🔒 <@${body.user.id}> closing ${keys.length} ${cat} ticket(s) in Jira…` });
          const results = await jiraAudit.runJiraClose(keys);
          await client.chat.postMessage({ channel, thread_ts, text: `Close results — ${cat}`, blocks: jiraAudit.closeResultBlocks(results, cat) });
          log(`jira-audit closed ${results.filter(r=>r.ok).length}/${keys.length} ${cat} by ${body.user.id}`);
        } catch (e) { log("ja_close_submit error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      // ────────────────────────────────────────────────────────────────────────

      boltApp.action("da_investigate", async ({ ack, body, client }) => {
        await ack();
        try {
          const key = body.actions[0].value;            // DA thread_ts
          const srcChannel = body.channel.id;
          if (!process.env.ENGINEER_DIR) {
            await client.chat.postEphemeral({ channel: srcChannel, user: body.user.id, thread_ts: key, text: "Deeper investigation isn't enabled on this server yet — set ENGINEER_DIR (and SENTRY_ORG + a GitHub token) on the server." }).catch(() => {});
            return;
          }
          // Read the thread → the issue context the DA investigates: its own prior
          // findings (in message BLOCKS), the customer's forwarded message
          // (attachments), and text; status noise filtered out.
          let ctx = "";
          try {
            const rep = await client.conversations.replies({ channel: srcChannel, ts: key, limit: 40 });
            ctx = (rep.messages || [])
              .filter((m) => !/Requesting Mio DA|Mio DA is working|Mio DA finished|Getting screenshots|Mio DA is investigating/i.test(String(m.text || "")))
              .map((m) => {
                const who = m.user ? "<@" + m.user + ">" : (m.username || "message");
                let t = String(m.text || "").replace(/\s+/g, " ").trim();
                if (/^Mio DA( draft| replication steps)?$/i.test(t)) t = ""; // fallback text; real content is in blocks
                const bt = blockText(m); // ← the DA's actual answer / findings
                const at = (m.attachments || []).map((a) => [a.author_name, a.text || a.fallback].filter(Boolean).join(": ").replace(/\s+/g, " ").trim()).filter(Boolean).join(" | ");
                const c = [t, bt, at].filter(Boolean).join("\n").trim();
                return c ? `${who}:\n${c}` : "";
              }).filter(Boolean).join("\n\n").slice(0, 9000);
          } catch {}
          // The DA investigates deeper in THIS thread and posts findings as itself.
          const s = await client.chat.postMessage({ channel: srcChannel, thread_ts: key, text: "🔎 Mio DA is investigating this deeper…" }).catch(() => null);
          const usageId = usage.record({ source: "button", action: "da_investigate", user_id: body.user.id, user_name: body.user.name, channel: srcChannel, mode: "engineer", prompt: ctx, thread_ts: key });
          enqueueEngineer({ channel: srcChannel, thread_ts: key, input: ctx || "(couldn't read the thread — investigate from any Sentry / ticket references above)", statusTs: s && s.ts, log, usageId });
          log(`da_investigate spawned for thread ${key}`);
        } catch (e) { log("da_investigate error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Spam controls on ticket cards: one-click 🚫 Mark as Spam / ↩️ Undo / ✅ Not spam
      // (src/spamActions.js). Replaced the reason/category form on 2026-09-28: nobody
      // marked anything through it after 2026-09-15, so the filter stopped learning.
      require("./spamActions").register(boltApp, { store, log, usage });
      // ↩️ Reopen on ticket-watch auto-closes (src/ticketWatch.js).
      require("./ticketWatch").register(boltApp, { hsTickets: require("./hubspotTickets").createHubspotTickets(), log });
      // Escalation watch (src/escalationWatch.js, src/enterpriseWatch.js): the "Why not needed?"
      // dropdown on warnings, in the DA channel or (ESCALATION_WATCH=test) Brandon's DM, and the
      // Enterprise cards' Run DA. Inert until a warning or card exists.
      {
        const escw = require("./escalationWatch");
        const DA = process.env.SLACK_TICKET_CHANNEL;
        const testDm = process.env.ESCALATION_TEST_DM || null;
        const { findEscalation, createSlackSearch } = require("./escalation");
        const searchSlack = createSlackSearch();
        const escChannels = new Set(require("./escalate").escalateTargets().map((c) => c.id));
        const hsT = require("./hubspotTickets").createHubspotTickets();
        escw.register(boltApp, { store, log, daChannel: DA, channels: [DA, testDm].filter(Boolean),
          findLinked: (ref, st) => escw.findForRef(ref, st, {
            search: (o) => findEscalation({ searchSlack, ownChannel: DA, channels: escChannels, ...o }),
            fetchTicket: (id) => hubspot.fetchTicket(id), customerEmail: (id) => hsT.customerEmail(id),
            readDaThread: async (id) => { const ts = store.get("ticket", id); return ts ? ((await boltApp.client.conversations.replies({ channel: DA, ts, limit: 200 })).messages || []) : []; },
          }) });
        boltApp.action("ent_open", async ({ ack }) => { await ack(); }); // a link button: nothing to do
        boltApp.action("ent_run_da", async ({ ack, body }) => {
          await ack();
          try {
            const channel = body.channel && body.channel.id;
            if (channel !== DA && channel !== testDm) return;
            const link = body.actions[0].value, thread_ts = body.message.thread_ts || body.message.ts;
            let statusTs = null;
            try { statusTs = (await boltApp.client.chat.postMessage({ channel, thread_ts, text: "⏳ Requesting Mio DA…" })).ts; } catch {}
            // The client's whole Slack thread, read with the user token (the way a forwarded thread is).
            const linked = await fetchLinkedSlackThreads(link, slackReader, log);
            const prompt = ["An Enterprise client wrote in their Slack Connect channel. Read the whole thread below, investigate their account and the issue, and draft a reply for the team to post.", linked].join("\n");
            const usageId = usage.record({ source: "enterprise", action: "ent_run_da", user_id: body.user.id, channel, mode: "answer", prompt: link, thread_ts });
            log(`ent_run_da by ${body.user.id} on ${link}`);
            enqueueAsk({ prompt, channel, thread_ts, mode: "answer", log, statusTs, usageId });
          } catch (e) { log("ent_run_da error: " + e.message); }
        });
      }
      // 📝 Weekly update draft: feeling picker, Approve (opens the prefilled form), feedback (src/weekly/slackActions.js).
      require("./weekly/slackActions").register(boltApp, { store, log });

      // "🔕 Unsubscribe from Community" — the sender wrote in asking to stop
      // getting community notification emails. Drives the same opt-out flow the
      // public page uses (mio-unsubscribe worker on 127.0.0.1, which is the only
      // component holding the membership.io token) across both community hubs.
      boltApp.action("unsub_community", async ({ ack, body, client }) => {
        await ack();
        const channel = body.channel && body.channel.id;
        const ts = body.message && (body.message.thread_ts || body.message.ts);
        try {
          const ticketId = body.actions[0].value;
          const email = ((store.getMeta && store.getMeta(`sender:${ticketId}`)) || "").trim();
          const who = body.user && body.user.id;
          if (!email) {
            await client.chat.postEphemeral({ channel, user: who, thread_ts: ts, text: "I don't have a sender email stored for that ticket — open it in HubSpot and unsubscribe them from the opt-out page." }).catch(() => {});
            return;
          }
          const usageId = usage.record({ source: "button", action: "unsub_community", user_id: who, user_name: body.user && body.user.name, channel, mode: "unsubscribe", prompt: email, thread_ts: ts });
          await client.chat.postMessage({ channel, thread_ts: ts, text: `🔔 <@${who}> — toggling community notifications for \`${email}\`…` }).catch(() => {});
          const t0 = Date.now();
          const r = await unsub.toggle(email, { log });
          await client.chat.postMessage({ channel, thread_ts: ts, text: unsub.formatToggle(email, r, who) }).catch(() => {});
          const ok = (r.results || []).some((x) => x.status === "ok");
          usage.finish(usageId, { status: ok ? "ok" : "error", duration_ms: Date.now() - t0, error: ok ? null : ((r.results || []).find((x) => x.error) || {}).error });
          log(`unsub_community toggle ${email} by ${who}: enabled=${r.enabled} ${(r.results || []).map((x) => x.label + "=" + x.status).join(", ")}`);
        } catch (e) {
          log("unsub_community error: " + (e.data ? JSON.stringify(e.data) : e.message));
          if (channel) await client.chat.postMessage({ channel, thread_ts: ts, text: `🔔 Toggle failed: ${String(e.message).slice(0, 160)}` }).catch(() => {});
        }
      });

      // One-way "Unsubscribe from all emails" (HubSpot portal-wide opt-out). NOT a
      // toggle: HubSpot blocks programmatic re-subscribe, so this only opts OUT and
      // reports if they were already out (re-subscribe is the contact's own action).
      boltApp.action("unsub_email", async ({ ack, body, client }) => {
        await ack();
        const channel = body.channel && body.channel.id;
        const ts = body.message && (body.message.thread_ts || body.message.ts);
        try {
          const ticketId = body.actions[0].value;
          const email = ((store.getMeta && store.getMeta(`sender:${ticketId}`)) || "").trim();
          const who = body.user && body.user.id;
          if (!email) {
            await client.chat.postEphemeral({ channel, user: who, thread_ts: ts, text: "I don't have a sender email stored for that ticket — open it in HubSpot to unsubscribe them." }).catch(() => {});
            return;
          }
          if (!process.env.HUBSPOT_TOKEN) {
            await client.chat.postEphemeral({ channel, user: who, thread_ts: ts, text: "HubSpot isn't configured on this box, so I can't change email subscriptions from here." }).catch(() => {});
            return;
          }
          const usageId = usage.record({ source: "button", action: "unsub_email", user_id: who, user_name: body.user && body.user.name, channel, mode: "unsubscribe", prompt: email, thread_ts: ts });
          await client.chat.postMessage({ channel, thread_ts: ts, text: `🚫 <@${who}> — unsubscribing \`${email}\` from all HubSpot email…` }).catch(() => {});
          const t0 = Date.now();
          const he = require("./hubspotEmail").createHubspotEmail();
          const res = await he.unsubscribeAll(email);
          const by = ` _(by <@${who}>)_`;
          // Every brand (North Results and membership.io) is checked and opted out separately: the old
          // portal-wide call only covered North Results (Zyra, 2026-11-13).
          const brands = (res.status && res.status.brands) || [];
          const names = brands.map((b) => b.name).join(" and ");
          const stillIn = brands.filter((b) => !b.out && !(res.fallback || []).includes(b.name)).map((b) => b.name);
          const oneWay = "\n⚠️ One-way: HubSpot blocks re-subscribe by API, so if they want back in it has to be their own opt-in.";
          const msg = res.alreadyOut
            ? `🚫 *Already unsubscribed*: \`${email}\` was already opted out of all HubSpot email in every brand (${names}), no change. Re-subscribing can only be done by the contact themselves (a preferences page), not from here.`
            : stillIn.length
              ? `⚠️ *Partly unsubscribed*: \`${email}\` is opted out of ${brands.filter((b) => b.out).map((b) => b.name).join(" and ") || "nothing yet"}, but not ${stillIn.join(" and ")}${by}. ${(res.blocked || []).length ? `The DA's HubSpot access can't change ${res.blocked.join(" and ")} email preferences yet, so unsubscribe them by hand: their contact in HubSpot → Communication subscriptions → ${res.blocked.join(" and ")}.` : "Check their email preferences in HubSpot."}`
              : `✅ *Unsubscribed from all emails*: \`${email}\` is now opted out of all HubSpot email in every brand (${names})${by}.${res.fallback && res.fallback.length ? ` (${res.fallback.join(" and ")}: done email type by email type.)` : ""}${oneWay}`;
          await client.chat.postMessage({ channel, thread_ts: ts, text: msg }).catch(() => {});
          usage.finish(usageId, { status: "ok", duration_ms: Date.now() - t0 });
          log(`unsub_email ${email} by ${who}: ${res.alreadyOut ? "already_out" : "unsubscribed"}`);
        } catch (e) {
          log("unsub_email error: " + (e.data ? JSON.stringify(e.data) : e.message));
          if (channel) await client.chat.postMessage({ channel, thread_ts: ts, text: `🚫 Email unsubscribe failed: ${String(e.message).slice(0, 160)}` }).catch(() => {});
        }
      });


      watchdog.add("DA", boltApp);
      watchdog.audit({
        name: "DA", web: boltApp.client, guard: mentionSeen, bot: () => boltApp.client.auth.test(),
        replay: (channel, m) => mentionSeen.wrap(daMention)({ event: { type: "app_mention", channel, user: m.user, text: m.text, ts: m.ts, thread_ts: m.thread_ts, files: m.files, attachments: m.attachments, blocks: m.blocks }, client: boltApp.client }),
      });
      await boltApp.start();
      try { require("./ops/publisher").start({ app: boltApp, log }); } catch (e) { log("ops publisher failed to start: " + e.message); }
      log("Run DA button listener active (Socket Mode)");
    } catch (e) {
      log("Socket Mode button listener failed to start: " + e.message);
    }
  }

  // Community cards are posted by the SEPARATE community bot, so their button
  // clicks route to the COMMUNITY app's Socket Mode — not the DA app above. Run a
  // second listener for it (needs the community app's own app-level token +
  // Interactivity/Socket Mode enabled). "🤖 Ask DA" runs the DA's usual answer
  // process on the post and replies in-thread AS THE DA (enqueueAsk → askWorker
  // posts with SLACK_BOT_TOKEN). Gated so it no-ops until the token is set.
  if (process.env.SLACK_COMMUNITY_APP_TOKEN && process.env.SLACK_COMMUNITY_BOT_TOKEN && process.env.SLACK_BUTTONS !== "0") {
    try {
      const { App } = require("@slack/bolt");
      const communityApp = new App({
        token: process.env.SLACK_COMMUNITY_BOT_TOKEN, appToken: process.env.SLACK_COMMUNITY_APP_TOKEN,
        socketMode: true, logLevel: "error",
      });
      communityApp.action("ask_da", async ({ ack, body }) => {
        await ack();
        try {
          const channel = body.channel.id;
          const msg = body.message || {};
          const threadTs = msg.thread_ts || msg.ts;
          // Recover the post's title/author/body from the card blocks (they live
          // inside the colored attachment).
          const blocks = (msg.blocks && msg.blocks.length) ? msg.blocks
            : (msg.attachments && msg.attachments[0] && msg.attachments[0].blocks) || [];
          let title = "", bodyText = "", author = "";
          for (const b of blocks) {
            if (b.type === "header" && b.text && !title) title = String(b.text.text || "").trim();
            else if (b.type === "section" && b.text && !bodyText) bodyText = String(b.text.text || "").replace(/^>\s?/gm, "").trim();
            else if (b.type === "context" && b.elements) {
              const t = b.elements.map((e) => e.text || "").join(" ");
              if (/👤/.test(t) && !author) author = t.replace(/.*👤\s*/, "").trim();
            }
          }
          const askId = (body.actions && body.actions[0] && body.actions[0].value) || "";
          let fullBody = "";
          if (askId && askId !== "community" && store.getMeta) fullBody = store.getMeta("cbody:" + askId) || "";
          if (askId && askId !== "community") { try { const ft = await fetchFullCommunityThread(scraper, askId); if (ft && ft.length > fullBody.length) fullBody = ft; } catch {} }
          const effectiveBody = (fullBody && fullBody.length > bodyText.length) ? fullBody : bodyText;
          const post = [title && `Title: ${title}`, author && `Posted by: ${author}`, effectiveBody].filter(Boolean).join("\n")
            || "(the post content is in the thread above)";

          // Attachments (screenshots/videos/files) are NOT in the feed body — they
          // live only on the show endpoint's `attachments` relation. Fetch them, post
          // the images into the thread so a human can see them, and hand the DA the
          // local file paths so it can READ (see) them instead of guessing. Segment-
          // gated spaces 404 for the bot until the scraper account has segment access.
          let attachNote = "";
          if (askId && askId !== "community") {
            try {
              const at = await scraper.fetchAttachments(askId);
              if (at.ok && at.attachments.length) {
                const os = require("os");
                const localPaths = [];
                for (const a of at.attachments.filter((x) => x.isImage)) {
                  try {
                    const p = path.join(os.tmpdir(), `capost-${askId}-${a.id}.png`);
                    await scraper.downloadAttachment(a, p);
                    localPaths.push({ a, p });
                  } catch (e2) { log("attachment download failed (" + a.id + "): " + e2.message); }
                }
                // Post ALL images as ONE consolidated message (not one per image).
                if (localPaths.length) {
                  const names = localPaths.map(({ a }) => a.fileName).join(", ");
                  const comment = `📎 ${localPaths.length} attachment${localPaths.length > 1 ? "s" : ""} on this post: *${names}*`;
                  try { await slack.uploadImages({ files: localPaths.map(({ a, p }) => ({ path: p, title: a.fileName })), thread_ts: threadTs, comment }); }
                  catch (e2) { log("attachment upload failed: " + e2.message); }
                }
                if (localPaths.length) {
                  attachNote += "\n\nATTACHMENTS ON THIS POST — the member included these image(s). Use the Read tool on each path below to SEE the screenshot before answering; never claim the post has no attachments:\n"
                    + localPaths.map(({ a, p }) => `- ${p}  (${a.fileName})`).join("\n");
                }
                const others = at.attachments.filter((x) => !x.isImage);
                if (others.length) attachNote += "\nNon-image attachments (link only): " + others.map((a) => `${a.fileName} [${a.type}] ${a.url}`).join(", ");
                log(`Ask DA: surfaced ${localPaths.length} image + ${others.length} other attachment(s) for ${askId}`);
              } else if (at.gated) {
                attachNote += "\n\nNOTE: this post is in a segment-gated space; the community bot can't fetch its attachments (they exist but access is blocked). Do NOT claim the post has no attachments — say they couldn't be retrieved due to space access.";
                try { await slack.post({ thread_ts: threadTs, text: "🔒 This post has attachments in a segment-gated space the bot can't open yet, so I can't pull them in. (Grant the scraper account segment access to enable this.)" }); } catch {}
                log(`Ask DA: attachments gated for ${askId}`);
              }
            } catch (e) { log("ask_da attachments error: " + e.message); }
          }
          const postFull = post + attachNote;

          log(`Ask DA clicked on community thread ${threadTs}`);
          // "community" mode answers the member's post plainly — no draft/post offer.
          const usageId = usage.record({ source: "community", action: "ask_da", user_id: body.user && body.user.id, user_name: body.user && body.user.name, channel, mode: "community", prompt: postFull, thread_ts: threadTs });
          enqueueAsk({ prompt: postFull, channel, thread_ts: threadTs, mode: "community", log, usageId });
        } catch (e) { log("ask_da handler error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });
      // 📄 Full message → the untruncated post body, stashed under cbody:<hash>
      // when the card was posted. Mirrors the ticket card's show_body button.
      communityApp.action("show_post_body", async ({ ack, body, client }) => {
        await ack();
        try {
          const postHash = body.actions[0].value;
          let full = (store.getMeta && store.getMeta(`cbody:${postHash}`)) || "";
          let viewId = null;
          if (!full) { // open first, then fetch (Slack's trigger_id lasts 3 s)
            viewId = (await client.views.open({ trigger_id: body.trigger_id, view: loadingModal("Full message", "Loading the post…") })).view.id;
            try { const d = await scraper.fetchDiscussion(postHash); full = (d && d.bodyText) || ""; } catch {}
          }
          const view = {
            type: "modal", title: { type: "plain_text", text: "Full message" },
            close: { type: "plain_text", text: "Close" },
            blocks: bodyBlocks(full || "(no message body)"),
          };
          await (viewId ? client.views.update({ view_id: viewId, view }) : client.views.open({ trigger_id: body.trigger_id, view }));
        } catch (e) { log("show_post_body error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      watchdog.add("community", communityApp);
      await communityApp.start();
      log("Ask DA button listener active (community Socket Mode)");
    } catch (e) {
      log("Community Socket Mode listener failed to start: " + e.message);
    }
  } else if (process.env.SLACK_COMMUNITY_BOT_TOKEN && process.env.SLACK_BUTTONS !== "0") {
    log("Ask DA button present on community cards but inactive — set SLACK_COMMUNITY_APP_TOKEN (enable Socket Mode + Interactivity on the community app)");
  }

  // ── Success Bot — a SEPARATE Slack app (mio_success_helper), not the DA.
  // Own Socket Mode connection, own poller over the Mio - Customer Success
  // pipeline, own action handlers: a button this app posts comes back on THIS
  // app's socket, so boltApp's handlers can never serve it. No-ops entirely
  // unless both tokens are set, so DA is unaffected when they're absent.
  // SUCCESS_BOT=0 switches off both Success surfaces: this app (and its Customer Success
  // pipeline cards) and the DFY-inquiry "Generate Response" cards. Brandon, 2026-10-13: not
  // sure it should be deployed, so off indefinitely.
  if (process.env.SUCCESS_BOT === "0") log("Success Bot off (SUCCESS_BOT=0)");
  else if (process.env.SLACK_SUCCESS_BOT_TOKEN && process.env.SLACK_SUCCESS_APP_TOKEN) {
    try {
      const { App } = require("@slack/bolt");
      const { buildTicketCard } = require("./successCard");
      const { unseenTickets, nextWatermark, seedWatermark } = require("./successPoll");
      const SUCCESS_PIPELINE = process.env.SUCCESS_PIPELINE_ID || "27082084";
      const SUCCESS_CHANNEL = process.env.SLACK_SUCCESS_CHANNEL || process.env.SLACK_CHANNEL || "#mio-da";
      const SUCCESS_POLL_MS = Number(process.env.SUCCESS_POLL_INTERVAL_MS || 120000);
      const WM_KEY = "success:pollwatermark";

      const successApp = new App({
        token: process.env.SLACK_SUCCESS_BOT_TOKEN,
        appToken: process.env.SLACK_SUCCESS_APP_TOKEN,
        socketMode: true, logLevel: "error",
      });
      const successSlack = createSlackClient({ token: process.env.SLACK_SUCCESS_BOT_TOKEN, channel: SUCCESS_CHANNEL, dryRun: DRY_RUN, log });

      // One /mio-success run. Shared by the card button and app_mention.
      // SUCCESS_AS_BOT makes successRunner post under this app's identity.
      const runSuccessFor = ({ inquiryText, channel, threadTs, userId, source }) => {
        const usageId = usage.record({
          source, action: "success", user_id: userId, channel, mode: "success",
          prompt: String(inquiryText).slice(0, 500), thread_ts: threadTs,
        });
        const { spawn } = require("child_process");
        const args = [path.join(__dirname, "successRunner.js"), channel, threadTs, inquiryText, userId || "", ""];
        log(`spawning success runner in ${channel} for ${threadTs} (${source})…`);
        const child = spawn(process.execPath, args, {
          cwd: path.join(__dirname, ".."),
          env: { ...process.env, MIODA_USAGE_ID: String(usageId), SUCCESS_AS_BOT: "1" },
          stdio: "inherit",
        });
        child.on("exit", (code) => { log(`success runner exited (${code})`); if (usageId && code !== 0) usage.finish(usageId, { status: "error", error: `worker exited ${code}` }); });
        child.on("error", (e) => { log(`success runner spawn error: ${e.message}`); if (usageId) usage.finish(usageId, { status: "error", error: e.message }); });
      };

      successApp.event("app_mention", async ({ event, client }) => {
        try {
          if (event.bot_id || event.subtype) return;
          const ask = String(event.text || "").replace(/<@[A-Z0-9]+>/g, "").trim();
          const channel = event.channel;
          const rootTs = event.thread_ts || event.ts;
          // Inside a thread the INQUIRY is the parent message and the mention text
          // is an instruction ABOUT it ("try again", "handle this"). Reading the
          // parent is what channels:history/groups:history buys us. Treating the
          // mention text as the inquiry drafted a reply to the words "Try again".
          let parentText = "";
          if (event.thread_ts) {
            try {
              const rep = await client.conversations.replies({ channel, ts: rootTs, limit: 1 });
              parentText = String((rep.messages && rep.messages[0] && rep.messages[0].text) || "").trim();
            } catch (e) { log("success app_mention thread read failed: " + (e.data ? JSON.stringify(e.data) : e.message)); }
          }
          const inquiryText = parentText
            ? (ask ? `${parentText}\n\n[Note from <@${event.user}>: ${ask}]` : parentText)
            : ask;
          if (!inquiryText) {
            await client.chat.postMessage({ channel, thread_ts: rootTs, text: "Paste the inquiry, or mention me in the thread under it, and I'll verify the plan and stage the ticket." }).catch(() => {});
            return;
          }
          // Keyed on THIS mention, not the thread root. Slack can redeliver an
          // event, which is what the guard is for; keying on the root instead made
          // every thread one-shot forever and needed a manual DB clear to retry.
          if (successState.isGenerated(store, event.ts)) return;
          successState.markGenerated(store, event.ts);
          runSuccessFor({ inquiryText, channel, threadTs: rootTs, userId: event.user, source: "mention" });
        } catch (e) { log("success app_mention error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      successApp.action("gen_success_from_ticket", async ({ ack, body }) => {
        await ack();
        try {
          const ticketId = body.actions[0].value;
          const channel = body.channel.id;
          if (successState.isGenerated(store, ticketId)) return;
          successState.markGenerated(store, ticketId);
          const t = await hubspot.fetchTicket(ticketId);
          const inquiryText = [t.subject, t.senderEmail && `Email: ${t.senderEmail}`, t.body].filter(Boolean).join("\n");
          runSuccessFor({ inquiryText, channel, threadTs: body.message.ts, userId: body.user.id, source: "button" });
        } catch (e) { log("gen_success_from_ticket error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Full draft in a modal. Reads success:preview:<id> (plain text), which the
      // Create Ticket handler does NOT burn, so the draft stays readable after filing.
      successApp.action("success_show_draft", async ({ ack, body, client }) => {
        await ack();
        try {
          const full = store.getMeta("success:preview:" + body.actions[0].value) || "";
          await client.views.open({
            trigger_id: body.trigger_id,
            view: {
              type: "modal", title: { type: "plain_text", text: "Draft reply" },
              close: { type: "plain_text", text: "Close" },
              blocks: bodyBlocks(full || "(that draft is no longer available)"),
            },
          });
        } catch (e) { log("success_show_draft error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // The ONLY path that writes to HubSpot. Files the draft a human just read in
      // Slack, verbatim from the stash, so what was approved is what gets filed.
      successApp.action("success_create_ticket", async ({ ack, body, client }) => {
        await ack();
        const channel = body.channel.id;
        const threadTs = body.message.thread_ts || body.message.ts;
        const key = "success:draft:" + body.actions[0].value;
        try {
          const raw = store.getMeta(key);
          if (!raw) {
            await client.chat.postMessage({ channel, thread_ts: threadTs, text: "⚠️ That draft is gone (already filed, or the box restarted). Mention me again to regenerate it." }).catch(() => {});
            return;
          }
          // Burn the stash BEFORE the writes so a double-click cannot file twice.
          store.setMeta(key, "");
          const { draft, meta } = JSON.parse(raw);
          await client.chat.update({
            channel, ts: body.message.ts, text: "⏳ Creating the ticket…",
            blocks: [{ type: "section", text: { type: "mrkdwn", text: `⏳ *Creating the ticket…* _(<@${body.user.id}>)_` } }],
          }).catch(() => {});

          const email = (meta && meta.contactEmail) || "";
          const contactId = email ? await hubspot.findContactIdByEmail(email).catch(() => null) : null;
          const ticket = await hubspot.createTicket({
            subject: (meta && meta.subject) || "DFY / services inquiry",
            pipelineId: SUCCESS_PIPELINE,
            stageId: process.env.SUCCESS_STAGE_ID || "61841189",
            ownerId: process.env.SUCCESS_OWNER_ID || "304087471",
            contactId,
          });
          let noteWarn = "";
          try { await hubspot.createNote({ body: draft, ticketId: ticket.id, contactId }); }
          catch (e) { noteWarn = " (the draft note failed to attach, paste it by hand)"; log("success note create failed: " + e.message); }

          const whoLine = contactId ? `for *${email}*` : (email ? `for *${email}* (no matching contact found, ticket is unlinked)` : "(no contact)");
          await client.chat.update({
            channel, ts: body.message.ts, text: "✅ Ticket created",
            blocks: [{ type: "section", text: { type: "mrkdwn", text: `✅ *Ticket created* ${whoLine} by <@${body.user.id}>${noteWarn}\n👉 <${ticket.url}>` } }],
          }).catch(() => {});
          log(`success ticket created ${ticket.id} for ${email || "(no contact)"}${noteWarn ? " [note failed]" : ""}`);
        } catch (e) {
          const detail = e.response ? `${e.response.status} ${JSON.stringify(e.response.data).slice(0, 200)}` : e.message;
          log("success_create_ticket error: " + detail);
          await client.chat.postMessage({ channel, thread_ts: threadTs, text: `⚠️ Couldn't create the ticket: ${String(e.message).slice(0, 150)}` }).catch(() => {});
        }
      });

      successApp.action("success_show_body", async ({ ack, body, client }) => {
        await ack();
        try {
          // Open first, then fetch (Slack's trigger_id lasts 3 s).
          const viewId = (await client.views.open({ trigger_id: body.trigger_id, view: loadingModal("Full message", "Loading the message…") })).view.id;
          let text = "(no message body)";
          try { text = (await hubspot.fetchTicket(body.actions[0].value)).body || text; } catch (e) { text = `Couldn't load the message from HubSpot (${e.message}). Try again in a minute.`; }
          await client.views.update({ view_id: viewId, view: { type: "modal", title: { type: "plain_text", text: "Full message" }, close: { type: "plain_text", text: "Close" }, blocks: bodyBlocks(text) } });
        } catch (e) { log("success_show_body error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Mirrors boltApp's customer_info handler. Duplicated rather than extracted:
      // sharing would mean editing the DA's live path for no behavioural gain.
      successApp.action("success_plan", async ({ ack, body, client }) => {
        await ack();
        let viewId = null;
        try {
          const ticketId = body.actions[0].value;
          let email = (store.getMeta && store.getMeta(`sender:${ticketId}`)) || "";
          // Open first (Slack's trigger_id lasts 3 s; a slow HubSpot fetch before it failed with expired_trigger_id,
          // 2026-11-26), then find the sender's email if it wasn't stashed with the card.
          const opened = await client.views.open({
            trigger_id: body.trigger_id,
            view: customerModalView({ result: { kind: "loading" }, ticketId, query: email }),
          });
          viewId = opened.view.id;
          if (!email && hubspot) { try { email = (await hubspot.fetchTicket(ticketId)).senderEmail || ""; } catch {} }
          if (email && store.setMeta) store.setMeta(`sender:${ticketId}`, email);
          const result = email ? await createChargebeeClient().lookup({ email }) : { kind: "empty" };
          await client.views.update({ view_id: viewId, view: customerModalView({ result, ticketId, query: email }) });
        } catch (e) {
          log("success_plan error: " + (e.data ? JSON.stringify(e.data) : e.message));
          if (viewId) await client.views.update({ view_id: viewId, view: customerModalView({ result: { kind: "error", message: e.message }, query: "" }) }).catch(() => {});
        }
      });

      const successTick = async () => {
        try {
          if (!hubspot) return;
          let wm = store.getMeta(WM_KEY);
          if (!wm) {
            wm = seedWatermark();
            store.setMeta(WM_KEY, wm);
            log(`success poller seeded watermark at ${wm} (existing backlog intentionally skipped)`);
            return;
          }
          const tickets = await hubspot.fetchTicketsSince(wm, { cap: 100, pipelineId: SUCCESS_PIPELINE });
          for (const t of unseenTickets(tickets, (id) => successState.isCarded(store, id))) {
            await successSlack.post(buildTicketCard(t));
            successState.markCarded(store, String(t.id));
            if (t.senderEmail && store.setMeta) store.setMeta(`sender:${t.id}`, t.senderEmail);
            log(`success carded ticket ${t.id}`);
          }
          store.setMeta(WM_KEY, nextWatermark(wm, tickets));
        } catch (e) { log("success poll error: " + (e.response ? e.response.status : e.message)); }
      };

      watchdog.add("success", successApp);
      await successApp.start();
      setInterval(successTick, SUCCESS_POLL_MS);
      log(`Success Bot active (pipeline ${SUCCESS_PIPELINE} → ${SUCCESS_CHANNEL}, every ${SUCCESS_POLL_MS}ms)`);
    } catch (e) {
      log("Success Bot failed to start: " + e.message);
    }
  }

  // ── V3 Digital Assistant: a SEPARATE Slack app for Mio V3 (member.dev) questions.
  // Own socket, own worker pool (V3_CONCURRENCY, default 1, so the DA's slots are
  // untouched), own knowledge folder (v3desk/, read-only tools, no V2 credentials).
  // No-op unless both tokens are set. Design: docs/plans/2026-10-23-v3-assistant-design.md
  if (process.env.V3_ASSISTANT === "0") log("V3 assistant off (V3_ASSISTANT=0)");
  else if (process.env.SLACK_V3_BOT_TOKEN && process.env.SLACK_V3_APP_TOKEN) {
    try {
      const { App } = require("@slack/bolt");
      const { WebClient } = require("@slack/web-api");
      const v3m = require("./v3Mention");
      const { buildV3Prompt, V3_DIR } = require("./v3Prompt");
      const slackImages = require("./slackImages");
      const V3_BASE = "⏳ Checking V3…";
      // Screenshots live INSIDE the knowledge folder so claude's Read stays in its cwd.
      const V3_IMAGES = path.join(V3_DIR, ".attachments");
      const v3App = new App({ token: process.env.SLACK_V3_BOT_TOKEN, appToken: process.env.SLACK_V3_APP_TOKEN, socketMode: true, logLevel: "error" });
      const v3Web = new WebClient(process.env.SLACK_V3_BOT_TOKEN);
      // ⏹ Cancel on a V3 run: the DA's button (src/runControl.js) with its own registry, since the
      // V3 app has its own pool and gets its own button clicks. The worker keeps the button on its
      // status message (slackClient.update reads MIODA_RUN_ID / MIODA_STATUS_TS).
      const v3Runs = runControl.createRegistry();
      const v3Pool = require("./workerPool").createPool({
        max: Math.max(1, Number(process.env.V3_CONCURRENCY || 1)),
        log: (msg) => log(`[v3] ${msg}`),
        note: ({ channel, ts, runId }, text) => {
          if (DRY_RUN) return Promise.resolve();
          const run = runId ? v3Runs.get(runId) : null;
          return Promise.resolve(run && run.ui).catch(() => {}).then(() => v3Web.chat.update({ channel, ts, text, ...(run ? { blocks: runControl.withControls({ text }, runId) } : {}) }));
        },
      });
      // A run is over (answered, failed or cancelled): take the button off, keeping the worker's last text.
      const endV3Run = async (run) => {
        if (!run || run.ended) return;
        run.ended = true;
        v3Runs.end(run.id);
        if (run.cancelledBy || DRY_RUN || !run.statusTs) return; // Cancel already rewrote the message
        await new Promise((r) => setTimeout(r, 1500)); // let the worker's last edit land first
        try {
          const r = await v3Web.conversations.replies({ channel: run.channel, ts: run.threadTs, oldest: run.statusTs, latest: run.statusTs, inclusive: true, limit: 5 });
          const m = (r.messages || []).find((x) => x.ts === run.statusTs);
          if (!m || !runControl.hasControls(m.blocks)) return;
          await v3Web.chat.update({ channel: run.channel, ts: run.statusTs, text: m.text || " ", blocks: runControl.withoutControls(m.blocks) || sectionOf(m.text) });
        } catch (e) { log(`[v3] run ${run.id}: couldn't take the Cancel button off: ${e.data ? e.data.error : e.message}`); }
      };

      const V3_FAIL_TEXT = "⚠️ I couldn't answer that right now. Try again in a few minutes.";
      const spawnV3 = ({ channel, rootTs, prompt, statusTs, resume, usageId }) => {
        const run = v3Runs.add({ kind: "v3", channel, threadTs: rootTs, statusTs: statusTs || null, usageId: usageId || null });
        // The button goes on the status message straight away, while the run waits or works.
        run.ui = statusTs && !DRY_RUN
          ? v3Web.chat.update({ channel, ts: statusTs, text: V3_BASE, blocks: runControl.withControls({ text: V3_BASE }, run.id) }).catch((e) => log(`[v3] run ${run.id}: couldn't add the Cancel button: ${e.data ? e.data.error : e.message}`))
          : Promise.resolve();
        return v3Pool.schedule(false, (done) => {
        const startedAt = Date.now();
        const failNote = () => {
          if (statusTs && !DRY_RUN && !run.cancelledBy) v3Web.chat.update({ channel, ts: statusTs, text: V3_FAIL_TEXT, blocks: sectionOf(V3_FAIL_TEXT) }).catch(() => {});
          // A Coordinator "both" run waits on this key; a crashed worker never writes it (unless it already did).
          try {
            const prev = JSON.parse(store.getMeta(`v3answer:${rootTs}`) || "null");
            if (!prev || Number(prev.at) < startedAt) store.setMeta(`v3answer:${rootTs}`, JSON.stringify({ at: Date.now(), ok: false, error: run.cancelledBy ? "cancelled" : "worker failed" }));
          } catch {}
        };
        // Release the pool slot exactly once: Node can fire 'exit' after 'error', and a double
        // done() drives the pool's active count negative.
        let ended = false;
        const end = () => { if (ended) return; ended = true; done(); };
        try {
          const { spawn } = require("child_process");
          const args = [path.join(__dirname, "v3Worker.js"), channel, rootTs, prompt, statusTs || "", resume || ""];
          log(`[v3] spawning worker in ${channel} for ${rootTs}${resume ? " (resume)" : ""}…`);
          const child = spawn(process.execPath, args, {
            cwd: path.join(__dirname, ".."),
            env: { ...process.env, MIODA_USAGE_ID: usageId ? String(usageId) : "", MIODA_RUN_ID: run.id, MIODA_STATUS_TS: statusTs || "" },
            stdio: "inherit",
          });
          v3Runs.started(run.id, child);
          // Listener bodies can throw (usage.finish hits SQLite); the slot is still released.
          child.on("exit", (code) => {
            try {
              log(`[v3] worker exited (${code})${run.cancelledBy ? " (cancelled)" : ""}`);
              if (run.cancelledBy) { if (usageId) usage.finish(usageId, { status: "cancelled", error: `cancelled by ${run.cancelledBy}` }); failNote(); }
              else if (code !== 0) { if (usageId) usage.finish(usageId, { status: "error", error: `worker exited ${code}` }); failNote(); }
            } catch (e) { log(`[v3] exit handler failed: ${e.message}`); } finally { endV3Run(run); end(); }
          });
          child.on("error", (e) => {
            try {
              log(`[v3] spawn error: ${e.message}`);
              if (usageId) usage.finish(usageId, { status: "error", error: e.message });
              failNote();
            } catch (e2) { log(`[v3] error handler failed: ${e2.message}`); } finally { endV3Run(run); end(); }
          });
        } catch (e) {
          try {
            log(`[v3] spawn failed: ${e.message}`);
            if (usageId) usage.finish(usageId, { status: "error", error: e.message });
            failNote();
          } catch (e2) { log(`[v3] spawn-failure handler failed: ${e2.message}`); } finally { endV3Run(run); end(); }
        }
        }, statusTs ? { channel, ts: statusTs, base: V3_BASE, runId: run.id } : null, run.id);
      };

      // ⏹ Cancel on a V3 run: drop it if it's still waiting, or stop the worker and its claude run.
      v3App.action(runControl.ACTION_ID, async ({ ack, body, client }) => {
        await ack();
        try {
          const runId = body.actions && body.actions[0] && body.actions[0].value;
          const who = body.user && body.user.id;
          const channel = body.channel && body.channel.id;
          const msg = body.message || {};
          const run = v3Runs.get(runId);
          if (!run || run.ended) {
            if (msg.ts && runControl.hasControls(msg.blocks)) await client.chat.update({ channel, ts: msg.ts, text: msg.text || " ", blocks: runControl.withoutControls(msg.blocks) || sectionOf(msg.text) }).catch(() => {});
            await client.chat.postEphemeral({ channel, user: who, thread_ts: msg.thread_ts, text: "That run already finished." }).catch(() => {});
            return;
          }
          if (run.cancelledBy) return;
          run.cancelledBy = who;
          const wasRunning = run.state === "running";
          const text = runControl.cancelledText(run, who);
          if (!wasRunning) {
            v3Pool.cancel(run.id);
            if (run.usageId) usage.finish(run.usageId, { status: "cancelled", error: `cancelled by ${who}` });
            try { store.setMeta(`v3answer:${run.threadTs}`, JSON.stringify({ at: Date.now(), ok: false, error: "cancelled" })); } catch {}
            endV3Run(run);
          } else if (run.child && run.child.pid) {
            const pids = procTree.killTree(run.child.pid);
            log(`[v3] run ${run.id}: stopping ${pids.length} process(es)`);
            await new Promise((r) => setTimeout(r, 1500)); // its last in-flight edit lands before ours
          }
          await client.chat.update({ channel: run.channel || channel, ts: run.statusTs || msg.ts, text, blocks: sectionOf(text) }).catch((e) => log(`[v3] cancel note failed: ${e.data ? e.data.error : e.message}`));
          log(`[v3] run ${run.id} cancelled by ${who} while ${wasRunning ? "running" : "queued"}`);
        } catch (e) { log("[v3] run_cancel error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      // Named so the Coordinator can run the same flow (specialists.v3 below).
      const v3Mention = async ({ event, client }) => {
        try {
          const m = v3m.parseMention(event);
          if (!m) return;
          client.reactions.add({ channel: m.channel, timestamp: event.ts, name: "eyes" }).catch(() => {});
          let statusTs = null;
          try { statusTs = (await client.chat.postMessage({ channel: m.channel, thread_ts: m.rootTs, text: V3_BASE })).ts; } catch {}
          // A follow-up resumes the thread's claude session; the first turn reads the thread once.
          const resume = (store.getMeta && store.getMeta(v3m.sessionKey(m.rootTs))) || "";
          let messages = [];
          if (!resume && m.inThread) {
            try { messages = (await client.conversations.replies({ channel: m.channel, ts: m.rootTs, limit: 50 })).messages || []; }
            catch (e) { log("[v3] thread read failed: " + e.message); }
          }
          const ask = m.ask.slice(0, 4000);
          const imagePaths = await slackImages.downloadImages(slackImages.imageFilesFrom([event, ...messages]), { token: process.env.SLACK_V3_BOT_TOKEN, dir: V3_IMAGES }).catch(() => []);
          const prompt = buildV3Prompt({ ask, followUp: Boolean(resume), threadText: v3m.threadText(messages, { skipTs: [statusTs, event.ts] }), imagePaths });
          log(`[v3] app_mention from ${m.user} on ${m.rootTs}${resume ? " (resume)" : ""}: ${ask.slice(0, 80)}`);
          const usageId = usage.record({ source: "v3", action: "app_mention", user_id: m.user, channel: m.channel, mode: resume ? "chat" : "answer", prompt: ask, thread_ts: m.rootTs });
          spawnV3({ channel: m.channel, rootTs: m.rootTs, prompt, statusTs, resume, usageId }).catch((e) => log("[v3] schedule failed: " + e.message));
        } catch (e) { log("[v3] app_mention error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      };
      v3App.event("app_mention", v3Mention);
      specialists.v3 = { name: "member.dev Digital Assistant", client: v3App.client, ask: (event) => v3Mention({ event, client: v3App.client }) };

      v3App.action("v3_helpful", async ({ ack, body, client }) => {
        await ack();
        try {
          if (store.setMeta) store.setMeta(`v3fb:${body.message.ts}`, `up:${body.user.id}`);
          await client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, thread_ts: body.message.thread_ts || body.message.ts, text: "👍 Thanks, noted." });
        } catch (e) { log("[v3] helpful failed: " + e.message); }
      });

      v3App.action("v3_wrong", async ({ ack, body, client }) => {
        await ack();
        try {
          await client.views.open({ trigger_id: body.trigger_id, view: v3m.correctionModal({ channel: body.channel.id, answerTs: body.message.ts, threadTs: body.message.thread_ts || body.message.ts }) });
        } catch (e) { log("[v3] correction modal failed: " + e.message); }
      });

      // A correction goes to Brandon (DA thread in #mio-agent-logs) to fold into v3desk/v3-facts.md.
      v3App.view("v3_correction", async ({ ack, body, view, client }) => {
        await ack();
        try {
          const meta = JSON.parse(view.private_metadata || "{}");
          const text = v3m.correctionText(view);
          if (!text) return;
          const row = { ...meta, at: new Date().toISOString(), user: body.user.id, correction: text };
          try {
            const fs = require("fs");
            const file = path.join(__dirname, "..", "data", "v3-corrections.jsonl");
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.appendFileSync(file, JSON.stringify(row) + "\n");
          } catch (e) { log("[v3] correction file write failed: " + e.message); }
          let link = "";
          try { link = (await client.chat.getPermalink({ channel: meta.channel, message_ts: meta.answerTs })).permalink; } catch {}
          try { require("./ops/events").emit({ agent: "da", level: "info", text: v3m.correctionAlert({ user: body.user.id, link, text }) }); }
          catch (e) { log("[v3] correction alert failed: " + e.message); }
          try { await client.chat.postEphemeral({ channel: meta.channel, user: body.user.id, thread_ts: meta.threadTs, text: "Thanks. Brandon will review it and update my V3 notes." }); }
          catch (e) { log("[v3] correction thanks failed: " + e.message); }
        } catch (e) { log("[v3] correction save failed: " + e.message); }
      });

      // Notes update drafts (src/v3Drafts.js): the v3Jira job posts them in the V3 bot's thread in
      // #mio-agent-logs; Keep writes the edit into v3desk/ and commits it, Edit opens the wording
      // first, Discard drops it. The card is updated in place with who did what.
      const v3Drafts = require("./v3Drafts");
      const updateDraftCard = (client, channel, ts, d) => client.chat.update({ channel, ts, text: `Notes update draft: ${d.key} (${d.status})`, blocks: v3Drafts.cardBlocks(d) });
      const draftFail = (client, body, e) => client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, thread_ts: body.message.thread_ts || body.message.ts, text: `⚠️ ${String(e.message || e).slice(0, 200)}` }).catch(() => {});

      v3App.action("v3_draft_keep", async ({ ack, body, client }) => {
        await ack();
        try {
          const d = v3Drafts.keepDraft({ id: body.actions[0].value, user: body.user.id });
          await updateDraftCard(client, body.channel.id, body.message.ts, d);
          log(`[v3] draft ${d.id} (${d.key}) kept by ${body.user.id}${d.sha ? `, committed ${d.sha}` : ""}${d.commitError ? `, NOT committed: ${d.commitError}` : ""}`);
        } catch (e) { log("[v3] draft keep failed: " + e.message); await draftFail(client, body, e); }
      });

      v3App.action("v3_draft_discard", async ({ ack, body, client }) => {
        await ack();
        try {
          const d = v3Drafts.discardDraft({ id: body.actions[0].value, user: body.user.id });
          await updateDraftCard(client, body.channel.id, body.message.ts, d);
        } catch (e) { log("[v3] draft discard failed: " + e.message); await draftFail(client, body, e); }
      });

      v3App.action("v3_draft_edit", async ({ ack, body, client }) => {
        await ack();
        try {
          const d = v3Drafts.loadDraft(body.actions[0].value);
          if (d.status !== "pending") return;
          await client.views.open({ trigger_id: body.trigger_id, view: {
            type: "modal", callback_id: "v3_draft_edit_submit",
            title: { type: "plain_text", text: "Edit the note update" },
            submit: { type: "plain_text", text: "Keep" },
            private_metadata: JSON.stringify({ id: d.id, channel: body.channel.id, ts: body.message.ts }),
            blocks: d.edits.map((e, i) => ({
              type: "input", block_id: `edit_${i}`,
              label: { type: "plain_text", text: `${e.file}:${e.line}`.slice(0, 150) },
              element: { type: "plain_text_input", action_id: "text", multiline: true, initial_value: e.new.slice(0, 3000) },
            })),
          } });
        } catch (e) { log("[v3] draft edit modal failed: " + e.message); await draftFail(client, body, e); }
      });

      v3App.view("v3_draft_edit_submit", async ({ ack, body, view, client }) => {
        const meta = JSON.parse(view.private_metadata || "{}");
        const values = view.state.values || {};
        const texts = Object.keys(values).sort((a, b) => Number(a.split("_")[1]) - Number(b.split("_")[1])).map((k) => String(values[k].text.value || "").replace(/\s*\n\s*/g, " ").trim());
        let d;
        try { d = v3Drafts.keepDraft({ id: meta.id, user: body.user.id, newTexts: texts }); }
        catch (e) { await ack({ response_action: "errors", errors: { edit_0: String(e.message).slice(0, 150) } }); return; }
        await ack();
        try {
          await updateDraftCard(client, meta.channel, meta.ts, d);
          log(`[v3] draft ${d.id} (${d.key}) edited and kept by ${body.user.id}${d.sha ? `, committed ${d.sha}` : ""}`);
        } catch (e) { log("[v3] draft card update failed: " + e.message); }
      });

      // Race a timeout so a hung Socket Mode handshake can never block the rest of the DA's startup.
      watchdog.add("V3", v3App);
      await Promise.race([v3App.start(), new Promise((_, rej) => setTimeout(() => rej(new Error("start timed out after 30s")), 30000).unref())]);
      log(`V3 assistant active (concurrency ${Math.max(1, Number(process.env.V3_CONCURRENCY || 1))})`);
    } catch (e) {
      if (/start timed out/.test(e.message)) log("V3 assistant start timed out after 30s (may still connect)");
      else log("V3 assistant failed to start: " + e.message);
    }
  }

  // ── Coordinator (*Membership.io Digital Assistant*): ONE front door for support. It decides
  // V2 / V3 / both and hands the question to the specialists above in the same thread, where
  // they answer under their own names; for both it adds a V2 vs V3 comparison. It holds no
  // platform knowledge. No-op unless both tokens are set; ROUTER_BOT=0 turns it off.
  // Design: docs/plans/2026-10-27-combined-router-design.md
  if (process.env.ROUTER_BOT === "0") log("Coordinator off (ROUTER_BOT=0)");
  else if (process.env.SLACK_ROUTER_BOT_TOKEN && process.env.SLACK_ROUTER_APP_TOKEN) {
    try {
      const { App } = require("@slack/bolt");
      const router = require("./router");
      const routerApp = new App({ token: process.env.SLACK_ROUTER_BOT_TOKEN, appToken: process.env.SLACK_ROUTER_APP_TOKEN, socketMode: true, logLevel: "error" });
      const routerDeps = router.depsFromEnv({ client: routerApp.client, store, log: (msg) => log(`[router] ${msg}`), specialists, usageRows: usage.rangeRows });
      routerApp.event("app_mention", async ({ event }) => {
        router.handleMention({ event, deps: routerDeps }).catch((e) => log("[router] mention failed: " + (e.data ? JSON.stringify(e.data) : e.message)));
      });
      // The specialists' bot user ids: a message that @mentions one of them directly is left to it.
      for (const s of Object.values(specialists)) s.client.auth.test().then((a) => { s.userId = a.user_id; }).catch((e) => log(`[router] ${s.name} auth.test failed: ${e.message}`));
      watchdog.add("Coordinator", routerApp);
      await Promise.race([routerApp.start(), new Promise((_, rej) => setTimeout(() => rej(new Error("start timed out after 30s")), 30000).unref())]);
      log(`Coordinator active (specialists: ${Object.keys(specialists).join(", ") || "none"})`);
    } catch (e) {
      if (/start timed out/.test(e.message)) log("Coordinator start timed out after 30s (may still connect)");
      else log("Coordinator failed to start: " + e.message);
    }
  }

  log(`mio-surface-server starting (dryRun=${DRY_RUN}, interval=${POLL_INTERVAL_MS}ms, community=${process.env.SLACK_COMMUNITY_CHANNEL || process.env.SLACK_CHANNEL || "#mio-da"}, tickets=${hubspot ? (process.env.SLACK_TICKET_CHANNEL || process.env.SLACK_CHANNEL || "#mio-da") : "off"})`);
  const tick = async () => {
    try {
      await pollOnce({ scraper, slack, store, alerts, directory, watchMap: communityWatchMap });
    } catch (e) {
      log("community poll error:", e.message);
    }
    if (hubspot) {
      try {
        await pollTicketsOnce({ hubspot, slack: ticketSlack, store, chargebee });
      } catch (e) {
        log("ticket poll error:", e.message);
      }
      // After-hours auto DA (src/autoRun.js): off shift, queue waiting Support tickets once each.
      if (process.env.AUTO_DA !== "off") {
        try {
          await require("./autoRun").tick({
            hubspot, store, log,
            enqueue: (t, trigger) => enqueueDraft({ ticket: { id: String(t.id) }, store, log, auto: { trigger, afterHours: true } }),
            dropQueued: () => workerPool.dropBackground(),
          });
        } catch (e) { log("auto DA tick error:", e.message); }
      }
      // 9 AM summary on weekdays (once a day): what the after-hours DA did since the last one.
      // Dry mode logs it instead of posting.
      try {
        const ar = require("./autoRun");
        const now = new Date(), day = ar.etDay(now);
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(now).map((x) => [x.type, x.value]));
        if (!["Sat", "Sun"].includes(parts.weekday) && Number(parts.hour) >= 9 && store.getMeta("autorun:summary_day") !== day && ar.mode() !== "off") {
          const since = store.getMeta("autorun:summary_day") || ar.etDay(new Date(Date.now() - 864e5));
          const after = Date.parse(store.getMeta("autorun:summary_at") || "") || 0;
          const entries = [];
          for (let d = new Date(`${since}T12:00:00Z`); ar.etDay(d) <= day; d = new Date(d.getTime() + 864e5)) {
            try { entries.push(...JSON.parse(store.getMeta(`autorun:log:${ar.etDay(d)}`) || "[]").filter((e) => Date.parse(e.at) > after)); } catch {}
          }
          const text = ar.summaryText(entries, { label: parts.weekday === "Mon" ? "Over the weekend" : "Overnight" });
          if (ar.mode() === "dry") log(`[dry] 9 AM summary: ${text.replace(/\n/g, " | ")}`);
          else await ticketSlack.post({ text });
          store.setMeta("autorun:summary_day", day);
          store.setMeta("autorun:summary_at", now.toISOString());
        }
      } catch (e) { log("auto DA summary error:", e.message); }
      // Ticket watch: escalation notes, thank-you auto-close, SLA pings + 4h re-pings,
      // six mapped owners, Mon-Fri 8-6 ET (src/ticketWatch.js; replaces pollSlaOnce).
      // TICKET_WATCH_START (ISO time) holds the whole pass until then.
      const watchFrom = Date.parse(process.env.TICKET_WATCH_START || "") || 0;
      if (slaMapping && process.env.SLA_ALERTS !== "0" && process.env.TICKET_WATCH !== "0" && Date.now() >= watchFrom) {
        try {
          const tw = require("./ticketWatch");
          await tw.runTicketWatch(tw.depsFromEnv({ hubspot, slack: ticketSlack, store, mapping: slaMapping, log }));
        } catch (e) {
          log("ticket watch error:", e.message);
        }
      }
      // Weekly Bug Report Request (C069EHJBV8W) → threaded reply (src/bugReport.js).
      if (process.env.BUG_REPORT !== "0") {
        try {
          const br = require("./bugReport");
          await br.pollBugReportOnce(br.depsFromEnv({ store, log }));
        } catch (e) {
          log("bug report poll error:", e.message);
        }
      }
      // V3 waitlist replies -> one Slack thread (src/waitlistReplies.js). Deliberately NOT
      // awaited: the first-run backfill takes ~15 min and must not hold up the other polls.
      // Its own in-flight guard stops overlapping ticks from double-posting.
      if (process.env.WAITLIST_REPLIES !== "0" && process.env.WAITLIST_CHANNEL) {
        const wl = require("./waitlistReplies");
        wl.pollWaitlistOnce(wl.depsFromEnv({ store, log })).catch((e) => log("waitlist poll error:", e.message));
      }
    }
    // Enterprise channels (src/enterpriseWatch.js): a card per conversation and the escalation
    // warnings, every pass, all hours. Off unless ESCALATION_WATCH is set; in test mode everything
    // goes to ESCALATION_TEST_DM instead of the DA channel.
    {
      const m = require("./escalationWatch").mode();
      const out = m === "test" ? process.env.ESCALATION_TEST_DM : process.env.SLACK_TICKET_CHANNEL;
      if (m !== "off" && out) {
        try {
          const { createSlackSearch, findEscalation } = require("./escalation");
          const searchSlack = createSlackSearch();
          const escChannels = new Set(require("./escalate").escalateTargets().map((c) => c.id));
          const ew = require("./enterpriseWatch");
          const r = await ew.tick({ call: ew.slackCall(), store, log, daChannel: out, read: require("./escalationRead").read,
            findEscalation: (o) => findEscalation({ searchSlack, ownChannel: process.env.SLACK_TICKET_CHANNEL, channels: escChannels, ...o }) });
          if (r.posts) log(`enterprise watch: ${r.posts} post(s)${m === "test" ? " to the test DM" : ""}`);
        } catch (e) {
          log("enterprise watch error:", e.message);
        }
      }
    }
  };
  await tick();
  if (process.env.RUN_ONCE === "1") {
    await drainWorkers(); // let any in-flight mio-da workers finish before exit
    log("RUN_ONCE: single poll complete. Exiting.");
    store.close();
    return;
  }
  setInterval(tick, POLL_INTERVAL_MS);
  // Content-analytics exports (src/exportPipeline.js): check running jobs every 30 s and post the
  // CSV in the thread they were asked in.
  {
    const xp = require("./exportPipeline");
    const { createSlackClient } = require("./slackClient");
    setInterval(() => { xp.tick({ store, slackFor: (ch) => createSlackClient({ channel: ch }), log }).catch(() => {}); }, Number(process.env.EXPORT_TICK_MS || 30000));
  }
}

if (require.main === module) main();

module.exports = { pollOnce, pollTicketsOnce, pollSlaOnce, parseUserMapping, buildSnapshot, seed, enqueueDraft, extractReply, stripMarkdown, looksLikeBuild, isRerunRequest };
