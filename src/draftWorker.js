// Standalone worker: draft one ticket in its own process so the heavy claude
// stream never starves the server's event loop. Invoked as:
//   node draftWorker.js <ticketId> [thread_ts]
require("./env");
require("./runControl").workerInit(); // the Cancel button stops this run cleanly (src/runControl.js)
const shots = require("./shots");
shots.startRun(); // this run's screenshot folder, handed to the DA's tools (src/shots.js)
process.on("exit", () => shots.finish());

const path = require("path");
const { createHubspotClient } = require("./hubspotClient");
const { createSlackClient } = require("./slackClient");
const { createStore } = require("./store");
const { classifyTicket } = require("./classifier");
const { runDraftAndPost } = require("./draft");

const log = (...a) => console.log(new Date().toISOString(), "[draft-worker]", ...a);

(async () => {
  const ticketId = process.argv[2];
  let thread_ts = process.argv[3] || null;
  const extraContext = process.argv[4] || null; // optional: agent-supplied context for a re-run
  const statusTs = process.argv[5] || null;      // optional: pre-posted "Requesting…" msg to morph
  if (!ticketId) { log("usage: draftWorker.js <ticketId> [thread_ts] [extraContext] [statusTs]"); process.exit(1); }

  const store = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
  if (!thread_ts) thread_ts = store.get("ticket", ticketId);

  const hubspot = createHubspotClient({});
  const startedAt = new Date().toISOString(); // a finished run covers the messages it read (autoRun.covered)
  const ticket = await hubspot.fetchTicket(ticketId);
  // An automatic (after-hours) run checks again just before it starts: still off shift, still
  // open, still waiting on us (src/autoRun.js). Skips go in the day log for the 9 AM summary.
  if (process.env.MIODA_AUTO_RUN === "1") {
    const ar = require("./autoRun");
    let open = null;
    try { open = await hubspot.searchOpenSupport(); } catch (e) { log(`auto run recheck failed for ${ticketId}: ${e.message}`); }
    const fresh = open && open.find((t) => String(t.id) === String(ticketId));
    const why = !ar.isOn() ? "the shift started" : ar.isSpam(store, ticketId) ? "spam" : !open ? "HubSpot search failed" : !fresh ? "closed or moved" : !ar.waitingOnUs(fresh) ? "an agent answered" : ar.covered(store, fresh) ? "already run for this message" : null;
    if (why) {
      ar.logOutcome(store, { ticketId, subject: ticket.subject, status: open ? "skipped" : "failed", reason: why, url: ticket.url });
      log(`auto run skipped for ${ticketId}: ${why}`); store.close(); process.exit(0);
    }
  }
  // Pull the FULL ticket the way /engineer does: customer email + email thread +
  // downloaded screenshots/attachments. The DA should almost never lack an id/URL.
  try {
    const os = require("os");
    let x = await hubspot.fetchTicketExtras(ticketId, { downloadDir: os.tmpdir() });
    // HubSpot links a form ticket to its contact some minutes after it opens (Cynthia Maugard's
    // Custom Export form, 2026-11-06: read 4 minutes in, sender=?, and the DA said "no customer
    // email"). A ticket under 30 minutes old with no sender yet reads again, up to 4 times, 45 s apart.
    const opened = Date.parse(ticket.createdAt || "") || 0;
    for (let i = 0; i < 4 && !x.senderEmail && opened && Date.now() - opened < 30 * 60e3; i++) {
      log(`ticket ${ticketId}: no contact linked yet, reading again in 45 s (${i + 1}/4)`);
      await new Promise((r) => setTimeout(r, 45000));
      x = await hubspot.fetchTicketExtras(ticketId, { downloadDir: os.tmpdir() });
    }
    if (!x.senderEmail) ticket.body = [ticket.body || "", "== CUSTOMER EMAIL ==\n(not linked on the ticket in HubSpot yet. Don't say the customer gave no email: say the contact isn't linked yet and to check the ticket's Contacts card.)"].join("\n\n");
    // The whole conversation, first email to latest, dated (src/ticketThread.js).
    const more = require("./ticketThread").block(ticketId, x);
    ticket.body = [ticket.body || "", more].filter(Boolean).join("\n\n");
    log(`ticket ${ticketId}: sender=${x.senderEmail || "?"} thread=${x.thread.length} history=${(x.contactHistory || []).length} screenshots=${x.screenshots.length}`);
  } catch (e) { log(`ticket extras failed for ${ticketId}: ${e.message}`); }
  const jt = require("./jevTriage");
  ticket.type = jt.storedType(store, ticketId) || classifyTicket(ticket); // Jev's type from the poll, when confident
  const known = jt.storedCase(store, ticketId); // a common case Jev matched: its playbook goes in with the ticket
  const context = [extraContext, known && require("./commonCases").playbook(known)].filter(Boolean).join("\n\n") || null;
  const slack = createSlackClient({ channel: process.env.SLACK_TICKET_CHANNEL });

  // The value/caution line for the HubSpot note (clientValue.js, as on the ticket card), as plain text.
  if (ticket.senderEmail && process.env.CLIENT_VALUE_CARD !== "0") {
    let timer;
    try {
      const cv = require("./clientValue");
      const a = await Promise.race([
        cv.assess(ticket.senderEmail.trim(), { ticket, log, stripeBudgetMs: Number(process.env.STRIPE_BUDGET_RUN_MS || 40000) }),
        // A run takes minutes, so the note can wait longer than the card (20 s timed out twice on 2026-11-06).
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timed out")), Number(process.env.CLIENT_VALUE_NOTE_TIMEOUT_MS || 60000)); }),
      ]);
      ticket._valueLine = String(cv.cardLine(a) || "").replace(/\*/g, "").replace(/<([^|>]+)\|([^>]+)>/g, "$2");
    } catch (e) { log(`value line failed: ${e.message}`); }
    finally { clearTimeout(timer); }
  }

  const outcome = await runDraftAndPost({ ticket, slack, store, thread_ts, log, extraContext: context, statusTs });
  if (outcome && outcome.status === "ok") store.setMeta(`autorun:ran:${ticketId}`, startedAt);
  if (process.env.MIODA_AUTO_RUN === "1") require("./autoRun").logOutcome(store, {
    ticketId, subject: ticket.subject, url: ticket.url,
    status: outcome && outcome.status === "failed" ? "failed" : outcome && outcome.status === "timeout" ? "timeout" : "ok",
    reason: (outcome && (outcome.error || outcome.noteError)) || undefined,
    caution: /^(🔴|🟠|⚠️)/.test(ticket._valueLine || ""),
  });
  store.close();
  process.exit(0);
})().catch((e) => { log("worker error:", e.message); process.exit(1); });
