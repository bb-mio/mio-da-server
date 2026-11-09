// ticketWatch — one pass over open tickets (six mapped owners only): note
// escalations, auto-close thank-you reopens (shadow mode first), and SLA pings
// (75% warning, breach, re-ping every 4 business hours) plus a "customer waiting"
// ping per unanswered stretch. Replaces pollSlaOnce.
// Design: docs/plans/2026-09-29-ticket-watch-design.md
const sla = require("./sla");

const REPING_HOURS = Number(process.env.SLA_REPING_BUSINESS_HOURS || 4);
const WAITING_BUSINESS_MINUTES = Number(process.env.TICKET_WAITING_BUSINESS_MINUTES || 60);

// Pure: what should happen to this ticket now? Returns { actions, state }.
// Order matters: escalated → nothing else; a thank-you close → no SLA ping.
function decide({ ticket, state = {}, now, escalation = null, emails = [], thankYou = null, slaRes = null, autoclose = "shadow" }) {
  const next = { ...state };
  const actions = [];

  if (escalation) {
    // Escalated tickets never get SLA pings. Only an escalation found in Slack is
    // news worth a post: the dev stage and the DA's own "🚨 Escalated to" line are
    // already visible (the first dry run would have posted 20 such notes).
    if (!state.escalated && escalation.source === "slack") actions.push({ type: "escalated", ...escalation });
    next.escalated = escalation.where;
    return { actions, state: next };
  }

  const ourCourt = sla.stageIsOurCourt(ticket.stageName);
  if (ourCourt && autoclose !== "off") {
    const latest = emails[emails.length - 1], before = emails[emails.length - 2];
    if (latest && latest.inbound && before && !before.inbound && thankYou && thankYou.match && state.closedEmailId !== latest.id) {
      actions.push({ type: autoclose === "on" ? "close" : "shadow-close", emailId: latest.id, quote: thankYou.text, fromStage: ticket.stageId, second: thankYou.second });
      next.closedEmailId = latest.id;
      return { actions, state: next };
    }
  }

  if (!ourCourt || !slaRes) {
    if (state.sla) { next.sla = ""; next.lastPingAt = null; }
    return { actions, state: next };
  }
  const stamp = now.toISOString();
  if (slaRes.status === "breached") {
    if (state.sla !== "breached") {
      actions.push({ type: "sla", level: "breached", res: slaRes }); next.sla = "breached"; next.lastPingAt = stamp;
    } else if (state.lastPingAt && sla.toEst(now) >= sla.businessHoursDeadline(state.lastPingAt, REPING_HOURS)) {
      actions.push({ type: "sla", level: "reping", res: slaRes }); next.lastPingAt = stamp;
    }
  } else if (slaRes.status === "warning") {
    if (!state.sla) { actions.push({ type: "sla", level: "warning", res: slaRes }); next.sla = "warning"; next.lastPingAt = stamp; }
  } else if (state.sla) {
    next.sla = ""; next.lastPingAt = null; // customer replied: clock restarted
  }

  // A customer message waiting on us pings the owner once per unanswered stretch
  // (their first message after our last reply), whatever the SLA says (Brandon,
  // 2026-09-30), once they've waited WAITING_BUSINESS_MINUTES (a ping 4 minutes
  // after Karen Monroe wrote was "way too soon"). An SLA ping in the same pass
  // covers it; a thank-you needs no reply.
  const w = waitingStretch(emails);
  if (w && w.first.id !== state.waitingFor && !(thankYou && thankYou.match) && waitedBusinessMinutes(w.first.ts, now) >= WAITING_BUSINESS_MINUTES) {
    if (!actions.length) actions.push({ type: "waiting", ...w, res: slaRes });
    next.waitingFor = w.first.id;
  }
  return { actions, state: next };
}

// A customer's new email on a mapped owner's ticket goes into the ticket's thread, with a Run
// DA button (Brandon, 2026-10-22: "post the customer's reply with the Run DA button in the same
// thread"). The trigger is the ticket's hs_last_message_received_at moving past what was last
// checked, so emails are read only for tickets something new arrived on. The first pass after
// rollout only records where each ticket stands: old replies aren't posted. Thank-yous aren't
// posted (the close note quotes them). If HubSpot's time moved but the email isn't readable
// yet, the check repeats for REPLY_RETRIES passes before moving on.
const REPLY_RETRIES = 6;
function replyActions({ ticket, state = {}, emails = [], fetched = false, now = new Date() }) {
  const next = { ...state };
  const lastAt = Date.parse(ticket.lastCustomerResponseAt) || 0;
  // Seen up to now: a ticket without a reply time yet won't later post its older emails.
  if (state.replySeenAt == null) { next.replySeenAt = Math.max(lastAt, now.getTime()); next.replyCheckedAt = lastAt; return { actions: [], state: next }; }
  if (!fetched) return { actions: [], state: next };
  const inbound = emails.filter((e) => e.inbound && e.ts);
  const fresh = inbound.filter((e) => e.ts > state.replySeenAt && !(isThankYouOnly(e.text) || {}).match);
  const newestSeen = Math.max(0, ...inbound.map((e) => e.ts));
  next.replySeenAt = Math.max(state.replySeenAt, newestSeen);
  // Seen the email that moved HubSpot's time (5 min slack), or tried long enough: done with it.
  const caughtUp = newestSeen >= lastAt - 5 * 60e3 || (state.replyRetries || 0) + 1 >= REPLY_RETRIES;
  next.replyCheckedAt = caughtUp ? lastAt : state.replyCheckedAt;
  next.replyRetries = caughtUp ? 0 : (state.replyRetries || 0) + 1;
  return { actions: fresh.length ? [{ type: "replied", emails: fresh.slice(-3), count: fresh.length }] : [], state: next };
}
const replyDue = (ticket, state) => state.replySeenAt != null && (Date.parse(ticket.lastCustomerResponseAt) || 0) > (state.replyCheckedAt ?? state.replySeenAt);

const waitedBusinessMinutes = (ts, now) => (Number.isFinite(ts) ? sla.businessMinutesBetween(sla.toEst(new Date(ts)), sla.toEst(now)) : 0);

// The customer's messages since our last reply (emails oldest-first), or null.
function waitingStretch(emails) {
  let i = emails.length;
  while (i > 0 && emails[i - 1].inbound) i--;
  const run = emails.slice(i);
  return run.length ? { first: run[0], latest: run[run.length - 1], count: run.length } : null;
}

function mentionFor(ticket, mapping = {}) {
  const id = ticket.ownerEmail && mapping[String(ticket.ownerEmail).toLowerCase()];
  return id ? `<@${id}>` : "";
}
const quoteOf = (s, n = 300) => String(s || "").slice(0, n).split("\n").map((l) => `> ${l}`).join("\n");
const REPLY_CHARS = 1200;
const etTime = (ts) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ts);
const hubspotUrl = (id) => `https://app.hubspot.com/contacts/${process.env.HUBSPOT_PORTAL_ID || "23365482"}/record/0-5/${id}`;
const agrees = (a) => (a.second != null ? ` Jev agrees (${Math.round(a.second * 100)}%).` : "");
const overdue = (m) => (m < 60 ? `${m}m overdue` : `${Math.floor(m / 60)}h ${m % 60}m overdue`);

// Slack only notifies on mentions in `text`, so the mention always lives there.
function messageFor(action, { ticket, mention }) {
  switch (action.type) {
    case "escalated":
      return { text: `📌 *Escalated* in ${action.where}${action.link ? ` (<${action.link}|view>)` : ""}. SLA pings are paused for this ticket.` };
    case "shadow-close":
      return { text: `🧪 *Would close as resolved* (test mode, nothing changed in HubSpot). The customer's latest reply looks like a thank-you.${agrees(action)}\n${quoteOf(action.quote)}` };
    case "close": {
      const text = `✅ *Closed as resolved* ${mention}: the customer's latest reply was a thank-you.${agrees(action)}\n${quoteOf(action.quote)}`;
      return { text, blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "↩️ Reopen", emoji: true }, action_id: "ticket_reopen", value: `${ticket.id}|${action.fromStage}` }] },
      ] };
    }
    case "waiting": {
      const when = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(action.first.ts);
      const what = action.count === 1 ? `a message from ${when} ET is` : `${action.count} messages, the first from ${when} ET, are`;
      const due = action.res ? ` SLA ${action.res.status === "breached" ? "was due" : "due"} *${sla.fmtEst(action.res.deadlineEst)}*.` : "";
      const said = stripReply(action.latest.text); // empty for an HTML-only email: no quote line
      return { text: `💬 *Customer waiting* ${mention}: ${what} waiting for a reply.${due}${said ? `\n${quoteOf(said)}` : ""}` };
    }
    case "replied": {
      const more = action.count > action.emails.length ? ` (${action.count} new emails; the last ${action.emails.length} below)` : action.count > 1 ? ` (${action.count} new emails)` : "";
      const parts = action.emails.map((e) => {
        const said = stripReply(e.text);
        const files = e.attachments ? ` · 📎 ${e.attachments} attachment${e.attachments > 1 ? "s" : ""}` : "";
        const body = said ? quoteOf(said.length > REPLY_CHARS ? `${said.slice(0, REPLY_CHARS)}…` : said, REPLY_CHARS + 1) : "> (no plain-text body: open it in HubSpot)";
        return `*${etTime(e.ts)} ET*${e.from ? ` · ${e.from}` : ""}${files}\n${body}`;
      });
      const text = `💬 *Customer replied* ${mention}${more}\n${parts.join("\n\n")}`.slice(0, 2900);
      return { text, blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "actions", elements: [
          { type: "button", style: "primary", text: { type: "plain_text", text: "🤖 Run DA", emoji: true }, action_id: "run_va", value: String(ticket.id) },
          { type: "button", text: { type: "plain_text", text: "Open in HubSpot", emoji: true }, url: hubspotUrl(ticket.id) },
        ] },
      ] };
    }
    case "sla": {
      const r = { ...action.res, mention };
      if (action.level === "warning") return { text: sla.warningReply(r) };
      if (action.level === "breached") return { text: sla.breachReply(r) };
      return { text: `⏰ *Still past SLA* ${mention}: this ${sla.PRIORITY_LABEL[r.priority]} ticket was due *${sla.fmtEst(r.deadlineEst)}* (${r.overdueBusinessMinutes != null ? sla.fmtOverdueBusiness(r.overdueBusinessMinutes) : overdue(r.overdueMinutes)}). I'll remind again in ${REPING_HOURS} business hours unless it's answered or escalated.` };
    }
    default:
      throw new Error(`unknown action ${action.type}`);
  }
}

const { canPostNow } = require("./opsHours");
const { findEscalation } = require("./escalation");
const { isThankYouOnly, stripReply } = require("./thankYou");

// State per ticket in meta `watch:<id>`. The old pass used `sla:<id>` (a bare
// status); read it once so tickets it already pinged aren't pinged again, and
// start their re-ping clock at rollout.
function loadState(store, id, now) {
  let s = {};
  try { s = JSON.parse(store.getMeta(`watch:${id}`) || "{}"); } catch {}
  if (!("sla" in s)) {
    const legacy = store.getMeta(`sla:${id}`) || "";
    s.sla = legacy;
    if (legacy) s.lastPingAt = now.toISOString();
  }
  return s;
}
const saveState = (store, id, s) => store.setMeta(`watch:${id}`, JSON.stringify(s));

async function runTicketWatch({
  hubspot, hsTickets, slack, store, mapping = {}, readThread = async () => [], searchSlack = null, ownChannel = "",
  escalationChannels = null, postCard = null, log = () => {}, now = new Date(), autoclose = process.env.TICKET_AUTOCLOSE || "shadow", canPost = canPostNow,
  isSpam = async () => false, secondOpinion = async (thankYou) => thankYou, replyPosts = process.env.TICKET_REPLY_POSTS !== "0",
  escalation = null,
}) {
  if (!canPost(now)) return { skipped: "outside hours", posts: 0 };
  const open = await hubspot.fetchOpenTickets({ cap: 500 });
  let posts = 0;
  for (const t of open) {
    const mention = mentionFor(t, mapping);
    if (!mention) continue; // the six mapped owners only (Brandon, 2026-09-29)
    try {
      const state = loadState(store, t.id, now);
      let thread_ts = store.get("ticket", t.id) || null;
      const threadMessages = thread_ts ? await readThread(thread_ts) : [];
      let escalation = await findEscalation({ ticket: t, threadMessages, ownChannel });
      const ourCourt = sla.stageIsOurCourt(t.stageName);

      let emails = [], thankYou = null;
      if (ourCourt && !escalation) { // thank-you close and the "customer waiting" ping both read these
        emails = await hsTickets.emails(t.id, 10);
        const latest = emails[emails.length - 1];
        if (latest && latest.inbound) thankYou = isThankYouOnly(latest.text);
        // A close needs Jev to agree it is only a thank-you (src/jevTriage.js). Asked once
        // per reply, and not for one already handled.
        if (thankYou && thankYou.match && state.closedEmailId !== latest.id) thankYou = await secondOpinion(thankYou, thankYou.text, { store, emailId: latest.id, log }); // the reply without quoted history
      }
      // A new customer email (any stage, escalated or not): read the emails if they weren't.
      const replyCheck = replyPosts && replyDue(t, state);
      if (replyCheck && !emails.length) emails = await hsTickets.emails(t.id, 10);
      const replies = replyPosts ? replyActions({ ticket: t, state, emails, fetched: replyCheck, now }) : { actions: [], state };
      let slaRes = null;
      if (ourCourt) {
        const pr = sla.mapPriority(t.priority);
        const acv = pr === sla.Priority.P1 || pr === sla.Priority.P2 ? await hubspot.fetchTierAcv(t.id).catch(() => null) : null;
        slaRes = sla.slaStatusFor({ createdAt: t.createdAt, lastCustomerResponseAt: t.lastCustomerResponseAt, hsPriority: t.priority, acv }, now);
      }

      let d = decide({ ticket: t, state: replies.state, now, escalation, emails, thankYou, slaRes, autoclose });
      // Slack search is rate-limited: only look when an owner ping is about to go out.
      if (!escalation && searchSlack && d.actions.some((a) => a.type === "sla" || a.type === "waiting")) {
        escalation = await findEscalation({ ticket: t, searchSlack, ownChannel, channels: escalationChannels });
        if (escalation) d = decide({ ticket: t, state: replies.state, now, escalation, emails, thankYou, slaRes, autoclose });
      }
      d = { ...d, actions: [...replies.actions, ...d.actions] }; // the reply itself first, then any ping about it
      // A ticket marked as spam gets no "customer waiting" ping and no reply post (SLA
      // pings still go out). Marked, not auto-detected: on 2026-09-30 the detector flagged
      // a real customer asking about Google's SEO tags. The stretch stays recorded.
      if (d.actions.some((a) => a.type === "waiting" || a.type === "replied") && await isSpam(t)) {
        d = { ...d, actions: d.actions.filter((a) => a.type !== "waiting" && a.type !== "replied") };
        log(`ticket watch: waiting ping and reply post skipped for spam ${t.id}`);
      }
      if (!d.actions.length) { saveState(store, t.id, d.state); continue; }

      if (!thread_ts && postCard) { await postCard(t); thread_ts = store.get("ticket", t.id) || null; }
      if (!thread_ts) { log(`ticket watch: no thread for ${t.id}, skipped`); continue; }
      for (const a of d.actions) {
        if (a.type === "close") {
          const closed = await hsTickets.closedStageFor(t.pipelineId);
          if (!closed) throw new Error(`no closed stage for pipeline ${t.pipelineId}`);
          await hsTickets.setStage(t.id, closed); // before posting: never announce a close that didn't happen
        }
        // unfurl:false — a Slack permalink (escalation note) would otherwise preview the
        // linked message, which Slack shows as "Part of this message can't be shown here".
        await slack.post({ ...messageFor(a, { ticket: t, mention }), thread_ts, unfurl: false });
        posts++;
        log(`ticket watch: ${a.type}${a.level ? ":" + a.level : ""} on ${t.id} (${t.ownerEmail})`);
      }
      saveState(store, t.id, d.state); // only after every post succeeded
    } catch (e) {
      log(`ticket watch: ${t.id} skipped (${e.message})`);
    }
  }
  // Escalation watch (src/escalationWatch.js): mapped owners' and unassigned Support tickets.
  if (escalation) {
    posts += await require("./escalationWatch").ticketPass({ open, mapping, mentionFor, store, slack, readThread, postCard, log, ...escalation })
      .catch((e) => { log(`escalation watch error: ${e.message}`); return 0; });
  }
  return { posts };
}

// ↩️ Reopen on an auto-close. closedEmailId stays in state, so the same
// thank-you is never auto-closed again after a human reopens it.
function register(boltApp, { hsTickets, log = () => {} }) {
  boltApp.action("ticket_reopen", async ({ ack, body, client }) => {
    await ack();
    const [ticketId, stageId] = String((body.actions && body.actions[0] && body.actions[0].value) || "").split("|");
    const by = body.user && body.user.id, channel = body.channel && body.channel.id, msg = body.message || {};
    try {
      await hsTickets.setStage(ticketId, stageId);
      const note = `↩️ Reopened by <@${by}>`;
      await client.chat.update({ channel, ts: msg.ts, text: `${msg.text || ""}\n${note}`,
        blocks: [...(msg.blocks || []).filter((b) => b.type !== "actions"), { type: "context", elements: [{ type: "mrkdwn", text: note }] }] });
      log(`ticket_reopen ${ticketId} -> ${stageId} by ${by}`);
    } catch (e) {
      log(`ticket_reopen error: ${e.message}`);
      if (channel && by) await client.chat.postEphemeral({ channel, user: by, thread_ts: msg.thread_ts || msg.ts, text: `Couldn't reopen: ${String(e.message).slice(0, 150)}` }).catch(() => {});
    }
  });
}

function parseMapping(raw) {
  try {
    const obj = JSON.parse(String(raw || "{}").replace(/^'|'$/g, ""));
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v]));
  } catch { return {}; }
}

// Real dependencies for index.js (keeps the index.js hunk to a few lines).
// Marked with the card's Mark as Spam button (one click; also trains the filter).
function spamCheck(store) {
  return async (t) => Boolean(store.getSpamMark && store.getSpamMark(t.id));
}

function depsFromEnv({ hubspot, slack, store, mapping, log }) {
  const { WebClient } = require("@slack/web-api");
  const { createHubspotTickets } = require("./hubspotTickets");
  const { handleTicketEvent } = require("./ticket");
  const bot = new WebClient(process.env.SLACK_BOT_TOKEN);
  const ownChannel = process.env.SLACK_TICKET_CHANNEL;
  const readThread = async (ts) => ((await bot.conversations.replies({ channel: ownChannel, ts, limit: 200 })).messages || []);
  // User-token search, newest first (src/escalation.js); null without a user token.
  const searchSlack = process.env.TICKET_ESCALATION_SEARCH !== "0" ? require("./escalation").createSlackSearch() : null;
  // Only the Escalate button's channels count as escalations (bot feeds that
  // auto-post every ticket, like #mio-hubspot-assist, would fake one).
  const escalationChannels = new Set(require("./escalate").escalateTargets().map((c) => c.id));
  const hsTickets = createHubspotTickets();
  // Escalation watch: built only when ESCALATION_WATCH is on or dry, so off costs nothing.
  const esc = require("./escalationWatch");
  const escalation = esc.mode() === "off" ? null : {
    hsTickets, read: require("./escalationRead").read,
    findEscalation: (o) => findEscalation({ searchSlack, ownChannel, channels: escalationChannels, ...o }),
    dm: esc.mode() === "test" ? esc.createTestDm() : null, // test mode: every post to Brandon's DM
  };
  return { hubspot, hsTickets, slack, store, mapping, readThread, searchSlack, ownChannel,
    escalationChannels, postCard: (t) => handleTicketEvent(t, { slack, store }), log, isSpam: spamCheck(store),
    secondOpinion: require("./jevTriage").secondOpinion, escalation };
}

module.exports = { decide, replyActions, messageFor, mentionFor, runTicketWatch, register, depsFromEnv, parseMapping };

if (require.main === module) {
  require("./env");
  const argv = process.argv.slice(2);
  if (!argv.includes("--dry-run")) { console.log("usage: node src/ticketWatch.js --dry-run [--autoclose=on|shadow|off] [--at=<ISO time to simulate>]"); process.exit(2); }
  (async () => {
    const path = require("path");
    const { createHubspotClient } = require("./hubspotClient");
    const { createStore } = require("./store");
    const real = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
    const mem = new Map();
    const store = { get: (s, id) => real.get(s, id), set: () => {}, getMeta: (k) => (mem.has(k) ? mem.get(k) : real.getMeta(k)), setMeta: (k, v) => mem.set(k, v),
      getSpamMark: (id) => real.getSpamMark(id) }; // read-only, for the spam check
    const deps = depsFromEnv({ hubspot: createHubspotClient(), slack: null, store, mapping: parseMapping(process.env.SLACK_USER_MAPPING), log: () => {} });
    const slack = { post: async (m) => { console.log(`\n[thread ${m.thread_ts}]\n${m.text}`); return { ts: "dry" }; } };
    const autoclose = (argv.find((a) => a.startsWith("--autoclose=")) || "--autoclose=shadow").split("=")[1];
    const at = argv.find((a) => a.startsWith("--at="));
    const now = at ? new Date(at.slice(5)) : new Date();
    if (at) console.log(`simulating ${now.toISOString()}`);
    const r = await runTicketWatch({ ...deps, slack, store, postCard: null, canPost: () => true, autoclose, now,
      hsTickets: { ...deps.hsTickets, setStage: async () => {} }, log: (s) => console.log("  ·", s) });
    console.log(`\n${r.posts} post(s) would go out. Nothing was posted, closed or saved.`);
    real.close();
  })().catch((e) => { console.error("dry run failed:", e.message); process.exit(1); });
}
