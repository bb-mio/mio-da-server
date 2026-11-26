"use strict";
// successEscalation: the Success escalation workflow (PRD "Digital Assistant | Success Escalation
// Workflow" v1.0, Success Operations, 2026-11-23; Brandon: "Agree with the PRD and fill in the gaps").
//
//   ticket card "🚨 Escalate to Success" (or the thread Escalate button → #8-mio-success-questions)
//   → preview modal: HubSpot + Chargebee + Stripe (Membership.io, TME, North Results) facts, the Success
//     template, editable fields, data warnings, a required account-match check when ambiguous → Post / Cancel
//   → ONE message in #8-mio-success-questions with Approve Refund / Deny Refund / Other
//   → anyone decides in modals (Brandon, 2026-11-25: "This can be approved by anyone for openness"; every
//     decision names who made it). Approve: the charge (grouped by where it's refunded) + full/partial
//     amount; deny: reason; other: category + response. Stale or conflicting clicks are refused; changing a
//     decision needs a reason.
//   → on approval the agent who escalated is pinged: "Approved - Refund here: <link>", the Chargebee invoice
//     for a membership.io plan payment, the Stripe payment for everything else
//   → the message, the source thread's status line, the ticket card and a private HubSpot note update.
// Never moves money, never writes to the customer, never changes a plan (PRD 11, out of scope).
//
// The mode is a switch on the DA's status message in #mio-agent-logs (successMode.js; .env SUCCESS_ESCALATION is
// only the fallback). "test" = only test cards posted by the CLI work, everything goes to the tester's DMs and
// HubSpot notes aren't written; "on" = the card button and the thread Escalate routing are live.
// SUCCESS_ESCALATION_CHANNEL (default #8-mio-success-questions).
//
//   node src/successEscalation.js test-card <ticketId> [--user <slackId>]   a test ticket card in the user's DM
//   node src/successEscalation.js test-post <ticketId> [--user <slackId>]   a test escalation posted straight to the DM
const crypto = require("crypto");
const { openStore, STATUS } = require("./successStore");
const facts = require("./successFacts");
const draft = require("./successDraft");

const TARGET = () => process.env.SUCCESS_ESCALATION_CHANNEL || "C075KKQHSHW";
const MODE = () => require("./successMode").mode(); // "on" or "test": the switch in #mio-agent-logs
const NOTE_RETRY_MS = 5 * 60 * 1000;
const MAX_NOTE_TRIES = 10;
const LOADING = "Gathering the HubSpot ticket, Chargebee billing and Stripe history (Membership.io, TME, North Results). This takes up to a minute.";
const newId = () => `ESC-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

let _store = null;
const store = () => _store || (_store = openStore());
function useStore(s) { _store = s; }

function cardButton(ticketId, { test = false } = {}) {
  return { type: "button", text: { type: "plain_text", text: "🚨 Escalate to Success", emoji: true }, action_id: "success_escalate", value: test ? JSON.stringify({ t: String(ticketId), test: 1 }) : String(ticketId) };
}
function parseValue(v) {
  try { const j = JSON.parse(v); if (j && j.t) return { ticketId: String(j.t), test: !!j.test }; } catch {}
  return { ticketId: String(v), test: false };
}

function makeDeps({ hubspot, log = () => {} } = {}) {
  return {
    hubspot, log,
    cb: require("./billingVault").hasChargebee() ? require("./chargebeeClient").createChargebeeClient() : null,
    assess: (email, o) => require("./clientValue").assess(email, o),
    // Membership.io Stripe (Creator Lab, workshops, V3), read through the billing vault; 30 s at most.
    mio: require("./billingVault").on() ? (emails) => { const ms = require("./mioStripe"); return ms.facts(emails, { detail: true, get: ms.makeGet({ deadline: Date.now() + 30000 }) }); } : null,
    // Usage: Nova (team, hubs, members), PostHog (app activity), HubSpot (earlier tickets); all read-only.
    usage: (args) => require("./successUsage").usageFacts(args, { hs: process.env.HUBSPOT_TOKEN ? require("./clientValue").hsClient() : null }),
    // Features: their setup, read as the team's owner through owner-read (Nova, allowlisted GETs, audit-logged).
    features: (args) => require("./successFeatures").featureFacts(args),
    narrate: (args) => draft.narrate(args, { log }),
    createNote: hubspot && hubspot.createNote ? (o) => hubspot.createNote(o) : null,
    alert: (level, text) => { try { require("./ops/events").emit({ agent: "da", level, text }); } catch {} },
  };
}

// ---- who may do what (PRD 3, 8) ----
// Anyone may decide, openly (Brandon, 2026-11-25); the post, the thread and the HubSpot note name who did.
function canDecide(esc, user) {
  return esc && user ? null : "I can't tell who's deciding this escalation.";
}
function canReopen(esc, user) {
  if (esc.status !== "more_info") return "Only an escalation waiting on more information can be re-opened.";
  return user ? null : "I can't tell who's re-opening this escalation.";
}

const names = new Map();
async function nameOf(client, id) {
  if (!id) return "";
  if (names.has(id)) return names.get(id);
  let n = id;
  try { const u = (await client.users.info({ user: id })).user; n = (u.profile && (u.profile.real_name || u.profile.display_name)) || u.real_name || u.name || id; } catch {}
  names.set(id, n);
  return n;
}

// The HubSpot ticket and the DA's own analysis in a Slack thread (for the thread Escalate button).
const STATUS_NOISE = /^(⏳|🔎|📸|🚨|✅ \*Mio DA finished|Requesting Mio DA|Mio DA is investigating|Mio DA — findings|Capturing the live hub|Escalated to)/i;
async function fromThread(client, channel, ts) {
  try {
    const msgs = (await client.conversations.replies({ channel, ts, limit: 200 })).messages || [];
    const me = await client.auth.test();
    const all = msgs.map((m) => `${m.text || ""} ${(m.attachments || []).map((a) => `${a.title || ""} ${a.text || ""} ${a.title_link || ""} ${JSON.stringify(a.blocks || "")}`).join(" ")} ${JSON.stringify(m.blocks || "")}`).join("\n");
    const hs = all.match(/app\.hubspot\.com\/contacts\/\d+\/(?:ticket|record\/0-5)\/(\d+)/i);
    const dossier = msgs.filter((m) => m.bot_id === me.bot_id || m.user === me.user_id).map((m) => String(m.text || "").trim()).filter((t) => t && !STATUS_NOISE.test(t)).join("\n\n").slice(0, 6000);
    return { ticketId: hs ? hs[1] : null, dossier };
  } catch { return { ticketId: null, dossier: "" }; }
}

async function targetFor(client, esc) {
  if (!esc.test) return TARGET();
  return (await client.conversations.open({ users: esc.initiator })).channel.id;
}

// ---- preview (PRD 4 steps 2-6, PRD 6) ----
async function openFlow({ client, trigger_id, ticketId, test, user, card, source, d }) {
  const opened = await client.views.open({ trigger_id, view: draft.loadingView(LOADING) });
  const viewId = opened.view.id;
  const existing = store().forTicket(ticketId, test);
  if (existing) return client.views.update({ view_id: viewId, view: draft.duplicateView({ existing, ticketId, test, card, source }) });
  return buildPreview({ client, viewId, ticketId, test, user, card, source, mode: "new", d });
}

async function buildPreview({ client, viewId, ticketId, test, user, card, source, mode, existing = null, newReason = "", dossier = null, d }) {
  try {
    if (dossier == null && source && source.channel) dossier = (await fromThread(client, source.channel, source.ts)).dossier;
    const f = await facts.gatherFacts({ ticketId, hubspot: d.hubspot, cb: d.cb, assess: d.assess, mio: d.mio, usage: d.usage, features: d.features, log: d.log });
    const nd = await d.narrate({ facts: f, dossier: dossier || "", note: newReason });
    const draftId = crypto.randomUUID();
    store().saveDraft(draftId, { ticketId, test, user, card: card || null, source: source || null, mode, existingId: existing ? existing.id : null, newReason: newReason || null, facts: f, draft: nd });
    const where = test ? "your DMs (test)" : `<#${TARGET()}>`;
    const preview = { id: existing ? existing.id : null, test, facts: f, draft: nd, initiator: user, status: "pending_review", created_at: Date.now(), snapshot_at: f.at };
    await client.views.update({ view_id: viewId, view: draft.previewView({ draftId, esc: preview, where, mode: mode === "update" ? "update" : "new" }) });
  } catch (e) {
    d.log(`success escalation preview failed for ${ticketId}: ${e.data ? JSON.stringify(e.data) : e.message}`);
    await client.views.update({ view_id: viewId, view: draft.messageView(`⚠️ Couldn't build the escalation: ${e.message}\n\nNothing was posted. Try again in a minute.`) }).catch(() => {});
  }
}

// ---- post (PRD 4 step 7) ----
async function postEscalation(client, esc, d) {
  let r;
  try {
    const channel = await targetFor(client, esc);
    r = await client.chat.postMessage({ channel, ...draft.postMessage(esc, []), unfurl_links: false });
  } catch (e) {
    store().remove(esc.id);
    const err = e.data ? e.data.error : e.message;
    d.log(`success escalation post failed (${esc.id}): ${err}`);
    const tell = esc.source_channel ? { channel: esc.source_channel, thread_ts: esc.source_ts } : { channel: (await client.conversations.open({ users: esc.initiator }).catch(() => ({ channel: {} }))).channel.id };
    if (tell.channel) await client.chat.postMessage({ ...tell, text: `🚨 The Success escalation couldn't be posted (${err === "not_in_channel" ? `I'm not a member of <#${TARGET()}>` : err}). Nothing was posted; click Escalate again.` }).catch(() => {});
    return null;
  }
  let permalink = null;
  try { permalink = (await client.chat.getPermalink({ channel: r.channel, message_ts: r.ts })).permalink; } catch {}
  store().setFields(esc.id, { target_channel: r.channel, message_ts: r.ts, permalink });
  const posted = store().get(esc.id);
  if (posted.replaces) {
    const old = store().get(posted.replaces);
    if (old && old.message_ts) await client.chat.postMessage({ channel: old.target_channel, thread_ts: old.message_ts, text: `➡️ Replaced by a new escalation${permalink ? ` (<${permalink}|${posted.id}>)` : ` ${posted.id}`} from <@${posted.initiator}>. Reason: ${posted.new_reason || "not given"}` }).catch(() => {});
  }
  await syncStatus(client, posted, d);
  await writeNote(client, posted, "posted", null, d);
  d.log(`success escalation ${posted.id} posted for ticket ${posted.ticket_id}${posted.test ? " (test)" : ""}`);
  return posted;
}

async function refreshPost(client, esc) {
  if (!esc.message_ts) return;
  await client.chat.update({ channel: esc.target_channel, ts: esc.message_ts, ...draft.postMessage(esc, store().decisions(esc.id)) });
}

// The status line in the source thread, and on the ticket card itself (PRD 6, 9).
async function syncStatus(client, esc, d) {
  const s = STATUS[esc.status] || { label: esc.status, emoji: "" };
  const text = `🚨 Success escalation ${esc.id}: ${s.emoji} *${s.label}*${esc.permalink ? ` · <${esc.permalink}|View escalation>` : ""}`;
  if (esc.source_channel && esc.source_ts) {
    try {
      if (esc.status_ts) await client.chat.update({ channel: esc.source_channel, ts: esc.status_ts, text });
      else { const r = await client.chat.postMessage({ channel: esc.source_channel, thread_ts: esc.source_ts, text }); store().setFields(esc.id, { status_ts: r.ts }); }
    } catch (e) { d.log(`success status line (${esc.id}): ${e.data ? e.data.error : e.message}`); }
  }
  if (esc.card_channel && esc.card_ts) {
    try { await updateCard(client, esc.card_channel, esc.card_ts, text); } catch (e) { d.log(`success card status (${esc.id}): ${e.data ? e.data.error : e.message}`); }
  }
}

function withStatusBlock(blocks, text) {
  const out = (blocks || []).filter((b) => b.block_id !== "succ_status");
  const at = out.map((b) => b.type).lastIndexOf("actions");
  const block = { type: "context", block_id: "succ_status", elements: [{ type: "mrkdwn", text }] };
  if (at < 0) out.push(block); else out.splice(at, 0, block);
  return out;
}
async function updateCard(client, channel, ts, text) {
  const h = await client.conversations.history({ channel, latest: ts, oldest: ts, inclusive: true, limit: 1 });
  const msg = (h.messages || [])[0];
  if (!msg) return;
  const att = (msg.attachments || [])[0];
  if (att && att.blocks) {
    const a = { color: att.color, fallback: att.fallback, blocks: withStatusBlock(att.blocks, text) };
    await client.chat.update({ channel, ts, text: msg.text || "", attachments: [a, ...(msg.attachments || []).slice(1)] });
  } else {
    await client.chat.update({ channel, ts, text: msg.text || "", blocks: withStatusBlock(msg.blocks, text) });
  }
}

// ---- HubSpot private notes, written once each, retried (PRD 9) ----
async function writeNote(client, esc, kind, dec, d) {
  const ids = [esc.initiator, dec && dec.actor].filter(Boolean);
  const nm = {};
  for (const id of ids) nm[id] = await nameOf(client, id);
  // In Slack, one line per note (Brandon, 2026-11-26: 'Reduce the hubspot note messaging to "Note sent to Hubspot -
  // Open ticket"'). A test escalation writes nothing, and says so.
  if (esc.test) {
    await client.chat.postMessage({ channel: esc.target_channel, thread_ts: esc.message_ts, text: `📝 Test: note not sent to HubSpot - <${esc.facts.ticket.url}|Open ticket>`, unfurl_links: false }).catch((e) => d.log(`test note post: ${e.message}`));
    return;
  }
  const body = draft.noteHtml(kind, esc, { decision: dec, names: nm });
  const key = `${esc.id}:${kind}${dec ? `:${dec.id}` : ""}`;
  if (!store().queueNote({ key, escalation_id: esc.id, ticket_id: esc.ticket_id, contact_id: esc.contact_id, body })) return;
  await flushNote(key, d, client);
}
async function flushNote(key, d, client = d.client) {
  const n = store().note(key);
  if (!n || n.status !== "pending" || !d.createNote) return;
  try {
    const r = await d.createNote({ body: n.body, ticketId: n.ticket_id });
    store().markNote(key, { ok: true, hubspotId: r && r.id });
    const esc = client && store().get(n.escalation_id);
    if (esc && esc.message_ts) await client.chat.postMessage({ channel: esc.target_channel, thread_ts: esc.message_ts, text: `📝 Note sent to HubSpot - <${esc.facts.ticket.url}|Open ticket>`, unfurl_links: false }).catch((e) => d.log(`note line (${esc.id}): ${e.message}`));
  } catch (e) {
    store().markNote(key, { ok: false, error: e.message });
    const after = store().note(key);
    d.log(`HubSpot note ${key} failed (${after.tries}/${MAX_NOTE_TRIES}): ${e.message}`);
    if (after.tries >= MAX_NOTE_TRIES) d.alert("fail", `[DA] Success escalation ${n.escalation_id}: the HubSpot note for ticket ${n.ticket_id} failed ${MAX_NOTE_TRIES} times (${e.message}). Slack is up to date; add the note by hand.`);
  }
}
async function retryNotes(d) { for (const n of store().pendingNotes(MAX_NOTE_TRIES)) await flushNote(n.key, d); }

// ---- decisions (PRD 8) ----
async function afterDecision(client, esc, dec, d) {
  try { await refreshPost(client, esc); } catch (e) { d.log(`success post update (${esc.id}): ${e.data ? e.data.error : e.message}`); }
  // Who's pinged: an approval always pings the agent who escalated (they process it); a re-open pings whoever
  // asked for more information; anything else pings the agent unless they decided it themselves.
  let ping = null;
  if (dec.action === "approve") ping = esc.initiator;
  else if (dec.action === "reopen") {
    const asker = store().decisions(esc.id).filter((x) => x.status_to === "more_info").slice(-1)[0];
    if (!esc.test && asker && asker.actor !== dec.actor) ping = asker.actor;
  } else if (esc.initiator !== dec.actor) ping = esc.initiator;
  await client.chat.postMessage({ channel: esc.target_channel, thread_ts: esc.message_ts, text: draft.decisionReply(dec, ping), unfurl_links: false }).catch((e) => d.log(`success decision reply (${esc.id}): ${e.message}`));
  await syncStatus(client, esc, d);
  await writeNote(client, esc, dec.action === "update" ? "updated" : "decision", dec, d);
}

const firstInput = (view) => ((view.blocks || []).find((b) => b.type === "input") || {}).block_id;

function register(app, { hubspot, log = () => {}, overrides = {} } = {}) {
  const d = Object.assign(makeDeps({ hubspot, log }), overrides); // overrides: tests replace alert (no ops posts)
  d.client = app.client; // so a note written on a retry still says so in the thread

  app.action("success_escalate", async ({ ack, body, client }) => {
    await ack();
    const { ticketId, test } = parseValue(body.actions[0].value);
    try {
      if (!test && MODE() !== "on") { await client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, text: "Success escalations aren't switched on yet." }); return; }
      const card = { channel: body.channel.id, ts: body.message.ts };
      const source = { channel: body.channel.id, ts: body.message.thread_ts || body.message.ts };
      await openFlow({ client, trigger_id: body.trigger_id, ticketId, test, user: body.user.id, card, source, d });
    } catch (e) { log(`success_escalate error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });

  app.view("success_dup", async ({ ack, body, view, client }) => {
    const m = JSON.parse(view.private_metadata || "{}");
    const vals = view.state.values;
    const choice = vals.f_choice.v.selected_option.value;
    const reason = String((vals.f_new_reason && vals.f_new_reason.v.value) || "").trim();
    if (choice === "new" && !reason) { await ack({ response_action: "errors", errors: { f_new_reason: "Say why a new escalation is needed." } }); return; }
    await ack({ response_action: "update", view: draft.loadingView(LOADING) });
    await buildPreview({ client, viewId: body.view.id, ticketId: m.ticketId, test: m.test, user: body.user.id, card: m.card, source: m.source, mode: choice === "new" ? "replace" : "update", existing: store().get(m.existingId), newReason: choice === "new" ? reason : "", d });
  });

  app.view("success_post", async ({ ack, body, view, client }) => {
    const { draftId } = JSON.parse(view.private_metadata || "{}");
    const dr = draftId ? store().getDraft(draftId) : null;
    if (!dr) { await ack({ response_action: "errors", errors: { f_issue: "This preview expired. Close it and click Escalate again." } }); return; }
    const vals = view.state.values;
    const val = (b) => String((vals[b] && vals[b].v && vals[b].v.value) || "").trim();
    const edited = { ...dr.draft, issue: val("f_issue"), request: val("f_request"), reason: val("f_reason"), review_requested: val("f_review") };
    await ack();
    const user = body.user.id;
    try {
      if (dr.mode === "update") {
        const old = store().get(dr.existingId);
        store().setFields(old.id, { facts: dr.facts, draft: edited, snapshot_at: dr.facts.at });
        const t = store().transition(old.id, old.version, old.status, { actor: user, action: "update", comment: val("f_update_reason") || "refreshed the customer and billing data" });
        if (t.ok) await afterDecision(client, t.esc, store().decisions(old.id).slice(-1)[0], d);
        return;
      }
      const { created, esc } = store().create({
        id: newId(), draft_id: draftId, ticket_id: dr.ticketId, test: dr.test, initiator: user, created_at: Date.now(), snapshot_at: dr.facts.at,
        source_channel: dr.source && dr.source.channel, source_ts: dr.source && dr.source.ts, card_channel: dr.card && dr.card.channel, card_ts: dr.card && dr.card.ts,
        customer_email: dr.facts.email, contact_id: dr.facts.contact && dr.facts.contact.id, matched_ids: dr.facts.matched, facts: dr.facts, draft: edited,
        replaces: dr.mode === "replace" ? dr.existingId : null, new_reason: dr.newReason,
      });
      if (!created && esc.message_ts) return; // a double submit: already posted
      await postEscalation(client, esc, d);
    } catch (e) { log(`success_post error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });

  for (const kind of ["approve", "deny", "other", "reopen"]) {
    app.action(`succ_${kind}`, async ({ ack, body, client }) => {
      await ack();
      const user = body.user.id, channel = body.channel && body.channel.id;
      try {
        const esc = store().get(body.actions[0].value);
        const why = !esc ? "I can't find this escalation." : kind === "reopen" ? canReopen(esc, user) : canDecide(esc, user);
        if (why) { await client.chat.postEphemeral({ channel, user, text: why }); return; }
        const last = store().decisions(esc.id).filter((x) => !["update", "reopen"].includes(x.action)).slice(-1)[0];
        await client.views.open({ trigger_id: body.trigger_id, view: draft.decisionView({ kind, esc, version: esc.version, current: last ? await nameOf(client, last.actor) : null }) });
      } catch (e) { log(`succ_${kind} error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
    });
  }

  // The on/off switch on the DA's status message in #mio-agent-logs (drawn by src/ops/status.js). Only the people who
  // look after the DA may press it (ops repos.js canPress); the change is told in the DA's thread there, and the
  // message is redrawn at once (the ops publisher redraws it on its next tick too).
  app.action("ops_escalations", async ({ ack, body, action, client }) => {
    await ack();
    const user = body.user && body.user.id, channel = body.channel && body.channel.id;
    try {
      if (!require("./ops/repos").canPress(user, "da")) {
        await client.chat.postEphemeral({ channel, user, text: "Not allowed. Only the people who look after Mio DA can switch Success escalations." });
        return;
      }
      let v = {};
      try { v = JSON.parse(action.value || "{}") || {}; } catch {}
      const to = v.to === "on" ? "on" : "test";
      const name = await nameOf(client, user);
      require("./successMode").set(to, name);
      log(`Success escalations switched ${to} by ${name} (${user})`);
      d.alert("info", to === "on"
        ? `🚨 Success escalations turned *on* by ${name}: new ticket cards get 🚨 Escalate to Success, and escalations post in <#${TARGET()}>.`
        : `🧪 Success escalations back to *test mode* by ${name}: nothing posts in <#${TARGET()}>; escalations already there keep working.`);
      if (body.message && channel) await client.chat.update({ channel, ts: body.message.ts, text: body.message.text || "", blocks: require("./ops/status").withEscalations(body.message.blocks, to) });
    } catch (e) { log(`ops_escalations error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });

  // "Open in HubSpot" is a link button; Slack still sends the click, and an unanswered one shows a warning.
  app.action("succ_open_hubspot", async ({ ack }) => { await ack(); });

  app.view("succ_decision", async ({ ack, body, view, client }) => {
    const m = JSON.parse(view.private_metadata || "{}");
    const user = body.user.id;
    const esc = store().get(m.id);
    const at = firstInput(view);
    const refuse = (msg) => ack({ response_action: "errors", errors: { [at]: msg.replace(/<@([A-Z0-9]+)>/g, "an approver") } });
    if (!esc) { await refuse("I can't find this escalation."); return; }
    const why = m.kind === "reopen" ? canReopen(esc, user) : canDecide(esc, user);
    if (why) { await refuse(why); return; }
    const r = draft.readDecision(m.kind, view.state.values, esc);
    if (r.errors) { await ack({ response_action: "errors", errors: r.errors }); return; }
    if (esc.version !== m.version) { await refuse(`This escalation changed since you opened this (now: ${STATUS[esc.status].label}). Close this and click again.`); return; }
    const t = store().transition(esc.id, m.version, r.decision.status_to, { ...r.decision, actor: user });
    if (!t.ok) { await refuse("Someone else just decided this. Close this and click again."); return; }
    await ack();
    try { await afterDecision(client, t.esc, store().decisions(esc.id).slice(-1)[0], d); } catch (e) { log(`succ_decision follow-up error: ${e.message}`); }
  });

  const timer = setInterval(() => { retryNotes(d).catch((e) => log(`HubSpot note retry: ${e.message}`)); }, NOTE_RETRY_MS);
  if (timer.unref) timer.unref();
  log(`Success escalations: ${MODE() === "on" ? `live → ${TARGET()}` : "test mode (the switch is on the DA's status message in #mio-agent-logs)"}, anyone can decide`);
  return d;
}

// The thread "🚨 Escalate" modal: picking #8-mio-success-questions runs this workflow (when live).
async function interceptOldEscalate({ ack, body, view, client, hubspot, log = () => {} }) {
  if (MODE() !== "on") return false;
  const sel = view.state && view.state.values && view.state.values.esc_channel_block && view.state.values.esc_channel_block.esc_channel;
  const target = sel && ((sel.selected_option && sel.selected_option.value) || sel.selected_conversation);
  if (target !== TARGET()) return false;
  const meta = JSON.parse(view.private_metadata || "{}");
  await ack({ response_action: "update", view: draft.loadingView(LOADING) });
  const d = makeDeps({ hubspot, log });
  const { ticketId, dossier } = await fromThread(client, meta.sourceChannel, meta.thread_ts);
  if (!ticketId) { await client.views.update({ view_id: body.view.id, view: draft.messageView("No HubSpot ticket is linked in this thread, and a Success escalation needs one. Use the ticket card's 🚨 Escalate to Success button.") }); return true; }
  const source = { channel: meta.sourceChannel, ts: meta.thread_ts };
  const existing = store().forTicket(ticketId, false);
  if (existing) await client.views.update({ view_id: body.view.id, view: draft.duplicateView({ existing, ticketId, test: false, card: null, source }) });
  else await buildPreview({ client, viewId: body.view.id, ticketId, test: false, user: body.user.id, card: null, source, mode: "new", dossier, d });
  return true;
}

// ---- CLI: test escalations in a DM ----
async function cli(argv) {
  require("./env");
  const [cmd, ticketId] = argv;
  const ui = argv.indexOf("--user");
  const user = ui >= 0 ? argv[ui + 1] : "U07EHN238HZ";
  if (!["test-card", "test-post"].includes(cmd) || !ticketId) { console.error("usage: node src/successEscalation.js test-card|test-post <ticketId> [--user <slackId>]"); process.exit(2); }
  const { WebClient } = require("@slack/web-api");
  const client = new WebClient(process.env.SLACK_BOT_TOKEN, { timeout: 30000 });
  const hubspot = require("./hubspotClient").createHubspotClient();
  const im = (await client.conversations.open({ users: user })).channel.id;
  if (cmd === "test-card") {
    const t = await hubspot.fetchTicket(ticketId);
    const r = await client.chat.postMessage({
      channel: im, text: `🧪 Test ticket card: ${t.subject}`, unfurl_links: false,
      blocks: [
        { type: "header", text: { type: "plain_text", text: draft.clip(`🧪 Test ticket card: ${t.subject || ticketId}`, 150), emoji: true } },
        { type: "context", elements: [{ type: "mrkdwn", text: `From ${t.senderName || ""} ${t.senderEmail ? `<mailto:${t.senderEmail}|${t.senderEmail}>` : ""} · ${t.stageName || ""} · ticket ${ticketId}. A copy of a real ticket card for testing; the escalation stays in this DM and nothing is written to HubSpot.` }] },
        { type: "actions", elements: [cardButton(ticketId, { test: true }), { type: "button", text: { type: "plain_text", text: "Open in HubSpot" }, url: t.url }] },
      ],
    });
    console.log(`test card posted in ${im} (${r.ts})`);
  } else {
    const d = makeDeps({ hubspot, log: (m) => console.log(m) });
    const f = await facts.gatherFacts({ ticketId, hubspot, cb: d.cb, assess: d.assess, mio: d.mio, usage: d.usage, features: d.features, log: d.log });
    const nd = await d.narrate({ facts: f, dossier: "" });
    const { esc } = store().create({ id: newId(), draft_id: crypto.randomUUID(), ticket_id: ticketId, test: true, initiator: user, created_at: Date.now(), snapshot_at: f.at, customer_email: f.email, contact_id: f.contact && f.contact.id, matched_ids: f.matched, facts: f, draft: nd });
    const posted = await postEscalation(client, esc, d);
    console.log(posted ? `test escalation ${posted.id} posted in ${posted.target_channel}: ${posted.permalink}` : "post failed");
    if (f.warnings.length) console.log("warnings:", f.warnings);
  }
  process.exit(0);
}

if (require.main === module) cli(process.argv.slice(2)).catch((e) => { console.error("FAILED", e.data ? JSON.stringify(e.data) : e.message); process.exit(1); });

module.exports = { register, interceptOldEscalate, cardButton, parseValue, canDecide, canReopen, withStatusBlock, postEscalation, afterDecision, writeNote, retryNotes, flushNote, useStore, makeDeps, MODE, TARGET };
