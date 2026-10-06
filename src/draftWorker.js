// Standalone worker: draft one ticket in its own process so the heavy claude
// stream never starves the server's event loop. Invoked as:
//   node draftWorker.js <ticketId> [thread_ts]
require("./env");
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
  const ticket = await hubspot.fetchTicket(ticketId);
  // Pull the FULL ticket the way /engineer does: customer email + email thread +
  // downloaded screenshots/attachments. The DA should almost never lack an id/URL.
  try {
    const os = require("os");
    const x = await hubspot.fetchTicketExtras(ticketId, { downloadDir: os.tmpdir() });
    const parts = [ticket.body || ""];
    if (x.senderEmail) parts.push(`\n\n== CUSTOMER EMAIL (ticket sender) ==\n${x.senderEmail}\n(resolve their whole account from this via the Nova email→user→team→hubs traversal — you do NOT need an id from the ticket text)`);
    if (x.thread && x.thread.length) parts.push(`\n\n== EMAIL THREAD (this ticket) ==\n` + x.thread.map((m) => `[${m.direction || "?"} · ${m.from}]\n${m.text}`).join("\n---\n"));
    if (x.contactHistory && x.contactHistory.length) {
      const iso = (ts) => { try { return new Date(ts).toISOString().slice(0, 10); } catch { return "?"; } };
      parts.push(`\n\n== THIS CONTACT'S EARLIER EMAILS (OTHER threads — a cancellation, refund, or prior support reply often lives HERE, not in the ticket above) ==\nRead this as a timeline. A billing/cancellation dispute is NOT resolved until you've checked here: "remove me from the program/coaching" is a REAL cancellation request even if it's on another thread and even if it's not the membership.io subscription itself.\n` +
        x.contactHistory.map((m) => `[${iso(m.ts)} · ${m.direction || "?"} · ${m.from}] ${m.subject || ""}\n${m.text}`).join("\n---\n"));
    }
    if (x.screenshots && x.screenshots.length) parts.push(`\n\n== SCREENSHOTS — READ each of these image files (they show the actual screen / hub URL / broken step) ==\n` + x.screenshots.join("\n"));
    if (x.attachments && x.attachments.length) parts.push(`\n\n== ATTACHMENTS ==\n` + x.attachments.map((a) => `${a.name}: ${a.path}`).join("\n"));
    ticket.body = parts.join("");
    log(`ticket ${ticketId}: sender=${x.senderEmail || "?"} thread=${x.thread.length} history=${(x.contactHistory || []).length} screenshots=${x.screenshots.length}`);
  } catch (e) { log(`ticket extras failed for ${ticketId}: ${e.message}`); }
  const jt = require("./jevTriage");
  ticket.type = jt.storedType(store, ticketId) || classifyTicket(ticket); // Jev's type from the poll, when confident
  const known = jt.storedCase(store, ticketId); // a common case Jev matched: its playbook goes in with the ticket
  const context = [extraContext, known && require("./commonCases").playbook(known)].filter(Boolean).join("\n\n") || null;
  const slack = createSlackClient({ channel: process.env.SLACK_TICKET_CHANNEL });

  await runDraftAndPost({ ticket, slack, store, thread_ts, log, extraContext: context, statusTs });
  store.close();
  process.exit(0);
})().catch((e) => { log("worker error:", e.message); process.exit(1); });
