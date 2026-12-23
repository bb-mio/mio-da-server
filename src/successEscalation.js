"use strict";
// successEscalation: the Success escalation workflow (PRD "Digital Assistant | Success Escalation
// Workflow" v1.0, Success Operations, 2026-11-23; Brandon: "Agree with the PRD and fill in the gaps").
//
//   ticket card "🚨 Escalate to Success" (or the thread Escalate button → #8-mio-success-questions)
//   → the preview as a REPLY in the card's thread, no popup (Brandon, 2026-11-26: "move it to a reply in the message so
//     that the Support agent is not interrupted by a Slack popup"): HubSpot + Chargebee + Stripe (Membership.io, TME,
//     North Results) facts, usage and features, the Success template, data warnings → Post / ✏️ Edit first (the form,
//     on request) / Cancel; an ambiguous account match is confirmed on Post. Already escalated: Update / New / Leave it.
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
// The check-mark sweep (Brandon, 2026-12-21): Karleigh's ✅ on a still-open escalation means it was handled another
// way, and its bar turns blue. Read from the posts' reactions (the bot has history scopes, not reactions:read).
const CHECK_POLL_MS = Number(process.env.SUCCESS_CHECK_POLL_MS || 2 * 60 * 1000);
const CHECK_WINDOW_MS = 60 * 86400000;
const CHECK_NAMES = ["white_check_mark", "heavy_check_mark", "ballot_box_with_check"];
const CHECKERS = () => String(process.env.SUCCESS_CHECK_USERS || "U044W8RLJ0K").split(",").map((s) => s.trim()).filter(Boolean);
// Decisions written as thread replies (Brandon, 2026-12-22: "can be marked according to comment + check mark ... use a
// touch of Grok"): the same sweep reads the threads of open escalations; a new reply from a checker is read by Grok
// (successReplies.js) and recorded as their decision. SUCCESS_REPLY_READ=0 turns it off. Every decision read this way
// gets the usual thread reply, however late it's read: an approval pings the agent with direct refund and cancel links
// (Brandon, 2026-12-23). Only the CLI backfill marks quietly. A Grok failure is retried 10 minutes later.
const READ_REPLIES = () => process.env.SUCCESS_REPLY_READ !== "0";
const REPLY_RETRY_MS = 10 * 60 * 1000;
const LOADING = "Gathering the ticket, the billing (Chargebee, Stripe) and their usage. This takes about a minute; you can keep working, the preview appears here.";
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
    // The paying account when the sender's own has no live plan: an assistant, a VA, another address at the company
    // (successAccount.js). Read with the same Chargebee client as the rest of the facts (gatherFacts passes it).
    payer: (email, own, cb, ctx) => require("./successAccount").payingAccount({ email, own, ...ctx }, {
      cb, hs: process.env.HUBSPOT_TOKEN ? require("./clientValue").hsClient() : null, nova: require("./lookup").novaRo,
      extract: require("./successAccount").defaultExtract, log,
    }),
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
// Gather the facts, write the narrative, keep the draft. `preview` is where its thread reply is, when it has one.
async function prepare({ client, ticketId, test, user, card, source, mode, existing = null, newReason = "", dossier = null, preview = null, d }) {
  if (dossier == null && source && source.channel) dossier = (await fromThread(client, source.channel, source.ts)).dossier;
  const f = await facts.gatherFacts({ ticketId, hubspot: d.hubspot, cb: d.cb, assess: d.assess, mio: d.mio, usage: d.usage, features: d.features, payer: d.payer, dossier: dossier || "", log: d.log });
  const nd = await d.narrate({ facts: f, dossier: dossier || "", note: newReason });
  const draftId = crypto.randomUUID();
  store().saveDraft(draftId, { ticketId, test, user, card: card || null, source: source || null, mode, existingId: existing ? existing.id : null, newReason: newReason || null, facts: f, draft: nd, preview });
  const where = test ? "your DMs (test)" : `<#${TARGET()}>`;
  const esc = { id: existing ? existing.id : null, test, facts: f, draft: nd, initiator: user, status: "pending_review", created_at: Date.now(), snapshot_at: f.at };
  return { draftId, esc, where };
}

// The preview in a modal: only behind "✏️ Edit first" now (the form for changing the wording).
const draftEsc = (dr) => ({ id: dr.existingId || null, test: dr.test, facts: dr.facts, draft: dr.draft, initiator: dr.user, status: "pending_review", created_at: Date.now(), snapshot_at: dr.facts.at });
const whereOf = (test) => (test ? "your DMs (test)" : `<#${TARGET()}>`);

// The preview as a reply in the card's thread. `at` is that reply (it shows the loading line first).
const replace = (client, at, msg) => client.chat.update({ channel: at.channel, ts: at.ts, blocks: [], attachments: [], ...msg });
async function threadPreview({ client, at, d, ...args }) {
  try {
    const { draftId, esc, where } = await prepare({ client, ...args, preview: at, d });
    await replace(client, at, draft.previewReply({ draftId, esc, where, mode: args.mode === "update" ? "update" : "new" }));
  } catch (e) {
    d.log(`success escalation preview failed for ${args.ticketId}: ${e.data ? JSON.stringify(e.data) : e.message}`);
    await replace(client, at, { text: `⚠️ Couldn't build the Success escalation (${e.data ? e.data.error : e.message}). Nothing was posted; click 🚨 Escalate to Success again in a minute.` }).catch(() => {});
  }
}
async function startInThread({ client, ticketId, test, user, card, source, mode = "new", existing = null, newReason = "", dossier = null, d }) {
  const r = await client.chat.postMessage({ channel: source.channel, thread_ts: source.ts, text: `⏳ <@${user}> is escalating this to Success. ${LOADING}`, unfurl_links: false });
  await threadPreview({ client, at: { channel: r.channel, ts: r.ts }, ticketId, test, user, card, source, mode, existing, newReason, dossier, d });
}
// Already escalated: say so in the thread, with Update / New / Leave it.
async function duplicateInThread({ client, existing, ticketId, test, card, source }) {
  const value = JSON.stringify({ t: String(ticketId), test: test ? 1 : 0, e: existing.id, card: card || null, source });
  await client.chat.postMessage({ channel: source.channel, thread_ts: source.ts, unfurl_links: false, ...draft.duplicateReply({ existing, value }) });
}

// The escalation this preview already became, if it was posted (a double click, or Post in the thread and the form).
const postedFrom = (dr, draftId) => { const e = dr.mode === "update" ? null : store().forTicket(dr.ticketId, dr.test); return e && e.draft_id === draftId ? e : null; };

// Post (or, for an update, apply) a kept draft. The thread preview, when there is one, becomes the status line.
async function submitDraft({ client, draftId, dr, edited, user, updateReason = "", d }) {
  if (dr.mode === "update") {
    const old = store().get(dr.existingId);
    store().setFields(old.id, { facts: dr.facts, draft: edited, snapshot_at: dr.facts.at });
    const t = store().transition(old.id, old.version, old.status, { actor: user, action: "update", comment: updateReason || "refreshed the customer and billing data" });
    if (t.ok) await afterDecision(client, t.esc, store().decisions(old.id).slice(-1)[0], d);
    if (dr.preview) await replace(client, dr.preview, { text: `🔄 <@${user}> updated the Success escalation with fresh data${old.permalink ? ` · <${old.permalink}|View escalation>` : ""}.` }).catch(() => {});
    return t.ok ? store().get(old.id) : null;
  }
  const { created, esc } = store().create({
    id: newId(), draft_id: draftId, ticket_id: dr.ticketId, test: dr.test, initiator: user, created_at: Date.now(), snapshot_at: dr.facts.at,
    source_channel: dr.source && dr.source.channel, source_ts: dr.source && dr.source.ts, card_channel: dr.card && dr.card.channel, card_ts: dr.card && dr.card.ts,
    customer_email: dr.facts.email, contact_id: dr.facts.contact && dr.facts.contact.id, matched_ids: dr.facts.matched, facts: dr.facts, draft: edited,
    replaces: dr.mode === "replace" ? dr.existingId : null, new_reason: dr.newReason,
  });
  if (!created) return esc; // a second submit of the same preview (double click, or the form after the thread): never posts twice
  if (dr.preview && dr.source && dr.preview.channel === dr.source.channel) store().setFields(esc.id, { status_ts: dr.preview.ts });
  return postEscalation(client, store().get(esc.id), d);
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
      if (esc.status_ts) await client.chat.update({ channel: esc.source_channel, ts: esc.status_ts, text, blocks: [], attachments: [] }); // (the preview reply, when it was one)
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

// Who ticked a post: a checker's check mark (a test escalation's initiator counts too, so it can be tried in a DM).
function checkedBy(esc, reactions) {
  const who = [...CHECKERS(), ...(esc.test ? [esc.initiator] : [])];
  for (const r of reactions || []) if (CHECK_NAMES.includes(r.name)) { const u = (r.users || []).find((x) => who.includes(x)); if (u) return u; }
  return null;
}
// Read the reactions on open escalations' posts (one history read per channel and page) and re-color the ones whose
// check mark came or went.
// Then, for posts whose thread has a reply not read yet, what the decider wrote there (readReplies).
async function sweepChecks(client, d, now = Date.now(), { replies = READ_REPLIES(), quiet = false, dry = false, classify, results = null, only = null } = {}) {
  const open = store().openPosted(now - CHECK_WINDOW_MS).filter((e) => !only || e.id === only);
  const byChannel = {};
  for (const e of open) (byChannel[e.target_channel] = byChannel[e.target_channel] || []).push(e);
  let changed = 0;
  for (const [channel, list] of Object.entries(byChannel)) {
    const tss = list.map((e) => Number(e.message_ts));
    const reactions = {}, threads = {};
    let cursor;
    try {
      for (let page = 0; page < 10; page++) {
        const h = await client.conversations.history({ channel, oldest: String(Math.min(...tss) - 1), latest: String(Math.max(...tss) + 1), inclusive: true, limit: 200, ...(cursor ? { cursor } : {}) });
        for (const m of h.messages || []) { reactions[m.ts] = m.reactions || []; threads[m.ts] = { count: m.reply_count || 0, latest: m.latest_reply || null }; }
        cursor = h.response_metadata && h.response_metadata.next_cursor;
        if (!h.has_more || !cursor) break;
      }
    } catch (e) { d.log(`success check sweep ${channel}: ${e.data ? e.data.error : e.message}`); continue; }
    for (const e of list) {
      if (!(e.message_ts in reactions)) continue; // not read (deleted, or beyond the pages): leave it as it is
      const by = checkedBy(e, reactions[e.message_ts]);
      if ((by || null) === (e.checked_by || null) || dry) continue;
      store().setFields(e.id, { checked_by: by, checked_at: by ? now : null });
      try { await refreshPost(client, store().get(e.id)); changed++; d.log(`success escalation ${e.id}: ${by ? `checked by ${by}, bar blue` : "check mark removed, bar back to its status"}`); }
      catch (err) { d.log(`success check re-color ${e.id}: ${err.data ? err.data.error : err.message}`); }
    }
    if (!replies) continue;
    for (const e of list) {
      const t = threads[e.message_ts];
      if (!t || !t.count || (e.reply_read_ts && t.latest && Number(t.latest) <= Number(e.reply_read_ts))) continue;
      try {
        const r = await readReplies(client, d, store().get(e.id), { now, quiet, dry, ...(classify ? { classify } : {}) });
        if (results) results.push({ id: e.id, ...r });
        if (r.outcome === "marked") changed++;
      } catch (err) { d.log(`success reply read ${e.id}: ${err.data ? err.data.error : err.message}`); }
    }
  }
  return changed;
}

// ---- decisions written as thread replies (successReplies.js) ----
const replyRetry = new Map();
let botUser = null;
async function botUserId(client) {
  if (!botUser) { try { botUser = (await client.auth.test()).user_id; } catch {} }
  return botUser;
}
// Read one open escalation's thread. A new reply from a decider → Grok's reading → their decision, recorded like a
// click (via "thread"). → { outcome, verdict?, dec?, at? }. Nothing is written on a dry run.
async function readReplies(client, d, e, { now = Date.now(), quiet = false, dry = false, classify = (x) => require("./successReplies").classify(x) } = {}) {
  if ((replyRetry.get(e.id) || 0) > now) return { outcome: "waiting to retry" };
  const sr = require("./successReplies");
  const msgs = [];
  let cursor;
  for (let page = 0; page < 5; page++) {
    const r = await client.conversations.replies({ channel: e.target_channel, ts: e.message_ts, limit: 200, ...(cursor ? { cursor } : {}) });
    msgs.push(...(r.messages || []));
    cursor = r.response_metadata && r.response_metadata.next_cursor;
    if (!r.has_more || !cursor) break;
  }
  const me = await botUserId(client);
  const replies = msgs.filter((m) => m.ts !== e.message_ts);
  const newest = replies.reduce((a, m) => (Number(m.ts) > Number(a || 0) ? m.ts : a), e.reply_read_ts || null);
  const markRead = () => { if (!dry && newest && newest !== e.reply_read_ts) store().setFields(e.id, { reply_read_ts: newest }); };
  const deciders = [...CHECKERS(), ...(e.test ? [e.initiator] : [])];
  const people = replies.filter((m) => m.user && m.user !== me && String(m.text || "").trim());
  const fresh = people.filter((m) => deciders.includes(m.user) && Number(m.ts) > Number(e.reply_read_ts || 0));
  if (!fresh.length) { markRead(); return { outcome: "no new reply from the decider" }; }

  const nm = {};
  for (const m of people) for (const id of [m.user, ...[...String(m.text).matchAll(/<@([A-Z0-9]+)/g)].map((x) => x[1])]) if (!(id in nm)) nm[id] = await nameOf(client, id);
  const lines = people.map((m, i) => ({ n: i + 1, ts: m.ts, user: m.user, raw: m.text, who: nm[m.user] || m.user, decider: deciders.includes(m.user), isNew: fresh.includes(m), at: draft.etTime(Number(m.ts) * 1000), text: sr.plainText(m.text, (id) => nm[id] || "someone") }));
  const cb = e.facts && e.facts.chargebee;
  const r = await classify({
    request: { type: (e.draft && e.draft.request_type) || "", downgradeTo: e.draft && e.draft.downgrade_to, issue: e.draft && e.draft.issue, review: draft.templateParts(e).review, plan: cb && cb.ok && cb.plan ? cb.plan.label : "" },
    charges: draft.replyCandidates(e).map((c) => c.text),
    checked: !!(e.checked_by && deciders.includes(e.checked_by)),
    status: (STATUS[e.status] || {}).label,
    lines,
  });
  if (r.error) {
    replyRetry.set(e.id, now + REPLY_RETRY_MS);
    d.log(`success escalation ${e.id}: the decider's reply wasn't read (${r.error}); trying again in 10 minutes`);
    return { outcome: "not read", error: r.error };
  }
  replyRetry.delete(e.id);
  const v = r.verdict;
  // The reply the decision rests on: the one Grok named if it's the decider's, else their newest.
  const at = lines.find((l) => l.n === v.message && l.decider) || [...lines].reverse().find((l) => l.isNew);
  const sure = v.confidence >= sr.MIN_CONFIDENCE();
  const dec = sure ? draft.replyDecision(v, e, { text: at.text }) : null;
  const base = { verdict: v, at: { ts: at.ts, who: at.who, text: at.text } };
  if (!dec) {
    markRead();
    d.log(`success escalation ${e.id}: ${at.who}'s reply read, ${!sure ? `not sure enough to mark (${v.decision}, ${v.confidence}%)` : "no decision yet"}: ${v.summary}`);
    return { outcome: sure ? "no decision" : "unsure", ...base };
  }
  if (dec.status_to === e.status) { markRead(); return { outcome: "unchanged", ...base, dec }; }
  if (dry) return { outcome: "would mark", ...base, dec, quiet };
  const t = store().transition(e.id, e.version, dec.status_to, { ...dec, actor: at.user, via_ts: at.ts });
  if (!t.ok) return { outcome: "changed meanwhile", ...base };
  markRead();
  const record = store().decisions(e.id).slice(-1)[0];
  const silent = quiet;
  if (silent) {
    try { await refreshPost(client, t.esc); } catch (err) { d.log(`success post update (${e.id}): ${err.data ? err.data.error : err.message}`); }
    await syncStatus(client, t.esc, d);
  } else await afterDecision(client, t.esc, record, d, { mentioned: new RegExp(`<@${e.initiator}[|>]`).test(at.raw || "") });
  d.log(`success escalation ${e.id}: ${(STATUS[dec.status_to] || {}).label} from ${at.who}'s reply in the thread (Grok ${v.confidence}%${silent ? ", marked quietly" : ""}): ${v.summary}`);
  return { outcome: "marked", ...base, dec, quiet: silent };
}

// ---- decisions (PRD 8) ----
async function afterDecision(client, esc, dec, d, { mentioned = false } = {}) {
  try { await refreshPost(client, esc); } catch (e) { d.log(`success post update (${esc.id}): ${e.data ? e.data.error : e.message}`); }
  // Who's pinged: an approval always pings the agent who escalated (they process it); a re-open pings whoever
  // asked for more information; anything else pings the agent unless they decided it themselves.
  let ping = null;
  if (dec.action === "approve") ping = esc.initiator;
  else if (dec.action === "reopen") {
    const asker = store().decisions(esc.id).filter((x) => x.status_to === "more_info").slice(-1)[0];
    if (!esc.test && asker && asker.actor !== dec.actor) ping = asker.actor;
  } else if (esc.initiator !== dec.actor) ping = esc.initiator;
  // Read from the decider's reply: an agent that reply already @-mentions has been told, unless it's an approval (this
  // reply carries the refund link). The decider is named, not pinged: it's their own reply.
  if (dec.via === "thread" && mentioned && dec.action !== "approve") ping = null;
  const who = dec.via === "thread" ? await nameOf(client, dec.actor) : null;
  await client.chat.postMessage({ channel: esc.target_channel, thread_ts: esc.message_ts, text: draft.decisionReply(dec, ping, who ? (id) => (id === dec.actor ? who : id) : null), unfurl_links: false }).catch((e) => d.log(`success decision reply (${esc.id}): ${e.message}`));
  await syncStatus(client, esc, d);
  await writeNote(client, esc, dec.action === "update" ? "updated" : "decision", dec, d);
}

const firstInput = (view) => ((view.blocks || []).find((b) => b.type === "input") || {}).block_id;

function register(app, { hubspot, log = () => {}, overrides = {} } = {}) {
  const d = Object.assign(makeDeps({ hubspot, log }), overrides); // overrides: tests replace alert (no ops posts)
  d.client = app.client; // so a note written on a retry still says so in the thread

  // The ticket card's button: no popup; the preview arrives as a reply in the card's thread.
  app.action("success_escalate", async ({ ack, body, client }) => {
    await ack();
    const { ticketId, test } = parseValue(body.actions[0].value);
    try {
      if (!test && MODE() !== "on") { await client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, text: "Success escalations aren't switched on yet." }); return; }
      const card = { channel: body.channel.id, ts: body.message.ts };
      const source = { channel: body.channel.id, ts: body.message.thread_ts || body.message.ts };
      const existing = store().forTicket(ticketId, test);
      if (existing) await duplicateInThread({ client, existing, ticketId, test, card, source });
      else await startInThread({ client, ticketId, test, user: body.user.id, card, source, d });
    } catch (e) { log(`success_escalate error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });

  // The thread preview's buttons. Only the agent who started it may post, edit or cancel it.
  const tell = (client, body, text) => client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, text, ...(body.message && body.message.thread_ts ? { thread_ts: body.message.thread_ts } : {}) }).catch(() => {});
  const ownDraft = async (client, body) => {
    const dr = store().getDraft(body.actions[0].value);
    if (!dr) { await tell(client, body, "This preview expired. Click 🚨 Escalate to Success again."); return null; }
    if (dr.user !== body.user.id) { await tell(client, body, `Only <@${dr.user}>, who started this escalation, can post, edit or cancel it.`); return null; }
    return dr;
  };
  app.action("succ_preview_post", async ({ ack, body, client }) => {
    await ack();
    try {
      const dr = await ownDraft(client, body);
      if (!dr) return;
      if (!dr.test && MODE() !== "on") { await tell(client, body, "Success escalations are switched off, so nothing was posted."); return; }
      const already = postedFrom(dr, body.actions[0].value);
      if (already) { await tell(client, body, `Already posted${already.permalink ? `: <${already.permalink}|View escalation>` : "."}`); return; }
      const at = { channel: body.channel.id, ts: body.message.ts };
      await replace(client, at, { text: dr.mode === "update" ? "⏳ Updating the Success escalation…" : "⏳ Posting the Success escalation…" }).catch(() => {}); // the buttons go: no second click
      const done = await submitDraft({ client, draftId: body.actions[0].value, dr: { ...dr, preview: dr.preview || at }, edited: dr.draft, user: body.user.id, d });
      if (!done) await replace(client, at, { text: "⚠️ The Success escalation wasn't posted (the reason is just below). Click 🚨 Escalate to Success again." }).catch(() => {});
    } catch (e) { log(`succ_preview_post error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });
  app.action("succ_preview_edit", async ({ ack, body, client }) => {
    await ack();
    try {
      const dr = await ownDraft(client, body);
      if (!dr) return;
      await client.views.open({ trigger_id: body.trigger_id, view: draft.previewView({ draftId: body.actions[0].value, esc: draftEsc(dr), where: whereOf(dr.test), mode: dr.mode === "update" ? "update" : "new" }) });
    } catch (e) { log(`succ_preview_edit error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });
  app.action("succ_preview_cancel", async ({ ack, body, client }) => {
    await ack();
    try {
      if (!(await ownDraft(client, body))) return;
      await replace(client, { channel: body.channel.id, ts: body.message.ts }, { text: `✖️ <@${body.user.id}> cancelled the Success escalation. Nothing was posted.` });
    } catch (e) { log(`succ_preview_cancel error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });

  // Already escalated, in the thread: refresh it here, start a new one (a reason, in a small form), or leave it.
  const dupOf = (body) => { try { const m = JSON.parse(body.actions[0].value); return m && m.e ? { ...m, existing: store().get(m.e), at: { channel: body.channel.id, ts: body.message.ts } } : null; } catch { return null; } };
  app.action("succ_dup_update", async ({ ack, body, client }) => {
    await ack();
    try {
      const m = dupOf(body);
      if (!m || !m.existing) { await tell(client, body, "I can't find that escalation any more. Click 🚨 Escalate to Success again."); return; }
      await replace(client, m.at, { text: `⏳ <@${body.user.id}> is refreshing the Success escalation. ${LOADING}` });
      const dossier = m.n && m.source ? [(await fromThread(client, m.source.channel, m.source.ts)).dossier, `THE AGENT ASKED: ${m.n}`].filter(Boolean).join("\n\n") : null;
      await threadPreview({ client, at: m.at, ticketId: m.t, test: !!m.test, user: body.user.id, card: m.card, source: m.source, mode: "update", existing: m.existing, dossier, d });
    } catch (e) { log(`succ_dup_update error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });
  app.action("succ_dup_new", async ({ ack, body, client }) => {
    await ack();
    try {
      const m = dupOf(body);
      if (!m || !m.existing) { await tell(client, body, "I can't find that escalation any more. Click 🚨 Escalate to Success again."); return; }
      await client.views.open({ trigger_id: body.trigger_id, view: draft.duplicateView({ existing: m.existing, ticketId: m.t, test: !!m.test, card: m.card, source: m.source, at: m.at, choice: "new" }) });
    } catch (e) { log(`succ_dup_new error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });
  app.action("succ_dup_cancel", async ({ ack, body, client }) => {
    await ack();
    try {
      const m = dupOf(body);
      const e = m && m.existing;
      await replace(client, { channel: body.channel.id, ts: body.message.ts }, { text: `👍 Left as is${e && e.permalink ? `: <${e.permalink}|View escalation>` : ""}.` });
    } catch (e) { log(`succ_dup_cancel error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });

  // The "Already escalated" form (from New escalation…, or the thread Escalate route): it closes at once and the
  // preview comes in the thread.
  app.view("success_dup", async ({ ack, body, view, client }) => {
    const m = JSON.parse(view.private_metadata || "{}");
    const vals = view.state.values;
    const choice = vals.f_choice.v.selected_option.value;
    const reason = String((vals.f_new_reason && vals.f_new_reason.v.value) || "").trim();
    if (choice === "new" && !reason) { await ack({ response_action: "errors", errors: { f_new_reason: "Say why a new escalation is needed." } }); return; }
    await ack();
    try {
      const args = { ticketId: m.ticketId, test: m.test, user: body.user.id, card: m.card, source: m.source, mode: choice === "new" ? "replace" : "update", existing: store().get(m.existingId), newReason: choice === "new" ? reason : "", d };
      if (m.at) {
        await replace(client, m.at, { text: `⏳ <@${body.user.id}> is ${choice === "new" ? "starting a new" : "refreshing the"} Success escalation. ${LOADING}` });
        await threadPreview({ client, at: m.at, ...args });
      } else await startInThread({ client, ...args });
    } catch (e) { log(`success_dup error: ${e.data ? JSON.stringify(e.data) : e.message}`); }
  });

  // The ✏️ Edit first form: post with the edited wording.
  app.view("success_post", async ({ ack, body, view, client }) => {
    const { draftId } = JSON.parse(view.private_metadata || "{}");
    const dr = draftId ? store().getDraft(draftId) : null;
    if (!dr) { await ack({ response_action: "errors", errors: { f_issue: "This preview expired. Close it and click Escalate again." } }); return; }
    const vals = view.state.values;
    const val = (b) => String((vals[b] && vals[b].v && vals[b].v.value) || "").trim();
    const edited = { ...dr.draft, issue: val("f_issue"), request: val("f_request"), reason: val("f_reason"), review_requested: val("f_review") };
    await ack();
    try {
      if (postedFrom(dr, draftId)) return; // already posted from the thread
      if (dr.preview) await replace(client, dr.preview, { text: dr.mode === "update" ? "⏳ Updating the Success escalation…" : "⏳ Posting the Success escalation…" }).catch(() => {});
      const done = await submitDraft({ client, draftId, dr, edited, user: body.user.id, updateReason: val("f_update_reason"), d });
      if (!done && dr.preview) await replace(client, dr.preview, { text: "⚠️ The Success escalation wasn't posted (the reason is just below). Click 🚨 Escalate to Success again." }).catch(() => {});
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
  if (app.client && CHECK_POLL_MS > 0) {
    // One sweep at a time: reading replies waits on Grok (about 30 s each), longer than the gap between sweeps.
    let busy = false;
    const sweep = async () => {
      if (busy) return;
      busy = true;
      try { await sweepChecks(app.client, d); } catch (e) { log(`success check sweep: ${e.message}`); } finally { busy = false; }
    };
    const first = setTimeout(sweep, 30000), checks = setInterval(sweep, CHECK_POLL_MS);
    if (first.unref) first.unref();
    if (checks.unref) checks.unref();
  }
  log(`Success escalations: ${MODE() === "on" ? `live → ${TARGET()}` : "test mode (the switch is on the DA's status message in #mio-agent-logs)"}, anyone can decide`);
  return d;
}

// The thread "🚨 Escalate" modal: picking #8-mio-success-questions runs this workflow (when live). The form closes at
// once and, as with the card button, the preview comes as a reply in that thread (no loading popup).
async function interceptOldEscalate({ ack, body, view, client, hubspot, log = () => {} }) {
  if (MODE() !== "on") return false;
  const sel = view.state && view.state.values && view.state.values.esc_channel_block && view.state.values.esc_channel_block.esc_channel;
  const target = sel && ((sel.selected_option && sel.selected_option.value) || sel.selected_conversation);
  if (target !== TARGET()) return false;
  const meta = JSON.parse(view.private_metadata || "{}");
  await ack();
  const d = makeDeps({ hubspot, log });
  const source = { channel: meta.sourceChannel, ts: meta.thread_ts };
  const { ticketId, dossier } = await fromThread(client, source.channel, source.ts);
  if (!ticketId) { await client.chat.postEphemeral({ channel: source.channel, user: body.user.id, thread_ts: source.ts, text: "No HubSpot ticket is linked in this thread, and a Success escalation needs one. Use the ticket card's 🚨 Escalate to Success button." }).catch(() => {}); return true; }
  const existing = store().forTicket(ticketId, false);
  if (existing) await duplicateInThread({ client, existing, ticketId, test: false, card: null, source });
  else await startInThread({ client, ticketId, test: false, user: body.user.id, card: null, source, dossier, d });
  return true;
}

// "@Mio DA escalate this" in a ticket thread (Brandon, 2026-11-26: "Most cases the agent will actually ping the DA to do
// an 'escalate' action because they can't see the Escalate to Success button because it's obscured by Show More").
// What agents wrote (server log, Sep-Nov 2026): "escalate to billing team for a refund request", "check billing and
// generate an escalation", "please generate an escalation for refund approval.", "draft escalation thread", "Draft an
// escalation I can take internally"; and NOT one: "make a response saying that it's has already been escalated",
// "status on SRCH-7686? is it worth escalating". So: "escalate" as a request, or making an escalation; not a question,
// not the past tense, not a reply to the customer, not engineering / Jira (those stay with the DA's normal answer).
function escalateIntent(text) {
  const t = String(text || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!/\bescalat(e|ion)\b/.test(t)) return false; // "escalated" / "escalating" alone: talking about one
  if (/\b(devs?|developers?|engineer\w*|jira|srch-\d+|bugs?|tech team|product team)\b/.test(t)) return false; // another destination
  if (/\b(already|been) escalated\b|\bworth (escalating|an escalation)\b|\bwhether\b/.test(t)) return false;
  if (/\b(do|does|did|should|shall|would|is|are|will|need) (we|i|they|it|this|there)\b[^.!]*\bescalat/.test(t)) return false; // a question about it
  if (/\b(draft|write|make|send|prepare)\s+(a |an |the )?(reply|response|email|message)\b/.test(t)) return false; // a reply to the customer
  return /(^|[.!?,;:] |\b(please|pls|can you|could you|would you|go ahead and|let's|lets|and)\s)escalate\b/.test(t)
    || /\b(draft|generate|create|make|prepare|start|raise|open|file|submit|send|post|write|do)\b(\s+[\w']+){0,3}\s+escalation\b/.test(t)
    || /\bsuccess escalation\b/.test(t);
}

// The root of the thread, when it's a ticket card with the 🚨 Escalate to Success button (its status line is kept).
async function cardOf(client, channel, ts) {
  try {
    const root = ((await client.conversations.replies({ channel, ts, limit: 1 })).messages || [])[0];
    return root && /"success_escalate"/.test(JSON.stringify([root.blocks || [], root.attachments || []])) ? { channel, ts } : null;
  } catch { return null; }
}

// Runs the escalation from a mention. `at` is the DA's "⏳ Requesting Mio DA…" reply, which becomes the preview (or the
// "already escalated" notice). false = not handled (escalations off): the DA answers as usual.
async function fromMention({ client, channel, rootTs, user, ask = "", at, hubspot, log = () => {}, overrides = {} }) {
  if (MODE() !== "on") return false;
  const d = Object.assign(makeDeps({ hubspot, log }), overrides);
  const source = { channel, ts: rootTs };
  const { ticketId, dossier } = await fromThread(client, channel, rootTs);
  if (!ticketId) {
    await replace(client, at, { text: "🚨 I can't find a HubSpot ticket in this thread, and a Success escalation needs one. Paste the ticket link here and ask me again." });
    return true;
  }
  const card = await cardOf(client, channel, rootTs);
  const existing = store().forTicket(ticketId, false);
  const note = String(ask || "").trim();
  if (existing) {
    // The agent's ask rides along to Update: it may name the account (an assistant or VA writing for an owner).
    const value = JSON.stringify({ t: String(ticketId), test: 0, e: existing.id, card, source, ...(note ? { n: note.slice(0, 600) } : {}) });
    await replace(client, at, draft.duplicateReply({ existing, value }));
    return true;
  }
  log(`success escalation asked by mention from ${user} on ${rootTs} (ticket ${ticketId})`);
  await replace(client, at, { text: `⏳ <@${user}> is escalating this to Success. ${LOADING}` });
  await threadPreview({ client, at, ticketId, test: false, user, card, source, mode: "new", dossier: [dossier, note ? `THE AGENT ASKED: ${note.slice(0, 600)}` : ""].filter(Boolean).join("\n\n"), d });
  return true;
}

// ---- CLI: test escalations in a DM ----
async function cli(argv) {
  require("./env");
  const [cmd, ticketId] = argv;
  const ui = argv.indexOf("--user");
  const user = ui >= 0 ? argv[ui + 1] : "U07EHN238HZ";
  const { WebClient } = require("@slack/web-api");
  // Mark the open escalations from the decider's thread replies, quietly (the first backfill): `--dry` only prints
  // what Grok reads, `--id ESC-…` does one.
  // Post the thread reply (agent ping, refund and cancel links) and the HubSpot note for a decision the backfill marked
  // quietly: node src/successEscalation.js announce --id ESC-… [--dry]
  if (cmd === "announce") {
    const client = new WebClient(process.env.SLACK_BOT_TOKEN, { timeout: 30000 });
    const ii = argv.indexOf("--id");
    const esc = ii >= 0 ? store().get(argv[ii + 1]) : null;
    const dec = esc && store().decisions(esc.id).slice(-1)[0];
    if (!dec || dec.via !== "thread") { console.error("usage: announce --id ESC-… (its latest decision must be one read from a thread reply)"); process.exit(2); }
    const linked = draft.withLinks(dec, esc);
    if (argv.includes("--dry")) { console.log(draft.decisionReply(linked, dec.action === "approve" || esc.initiator !== dec.actor ? esc.initiator : null, (id) => id)); process.exit(0); }
    const d = makeDeps({ hubspot: require("./hubspotClient").createHubspotClient(), log: (m) => console.log(m) });
    await afterDecision(client, esc, linked, d);
    console.log(`announced ${esc.id}`);
    process.exit(0);
  }
  if (cmd === "mark-replies") {
    const client = new WebClient(process.env.SLACK_BOT_TOKEN, { timeout: 30000 });
    const results = [];
    const ii = argv.indexOf("--id");
    await sweepChecks(client, { log: (m) => console.log(m), alert: () => {} }, Date.now(), { replies: true, quiet: true, dry: argv.includes("--dry"), results, only: ii >= 0 ? argv[ii + 1] : null });
    for (const r of results) {
      const v = r.verdict;
      console.log(`${r.id}: ${r.outcome}${v ? ` | ${v.decision} ${v.confidence}% | ${v.summary}` : ""}${r.dec ? ` | → ${r.dec.status_to}${r.dec.amount != null ? ` $${r.dec.amount}` : ""}${r.dec.amount_note ? ` (${r.dec.amount_note})` : ""}${r.dec.scope ? ` [${r.dec.scope}]` : ""}${r.dec.category ? ` {${r.dec.category}}` : ""}${r.dec.charge_ref ? ` <${r.dec.charge_ref}>` : ""}` : ""}${r.error ? ` | ${r.error}` : ""}`);
    }
    process.exit(0);
  }
  if (!["test-card", "test-post"].includes(cmd) || !ticketId) { console.error("usage: node src/successEscalation.js test-card|test-post <ticketId> [--user <slackId>] | mark-replies [--dry] [--id ESC-…] | announce --id ESC-… [--dry]"); process.exit(2); }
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
    const f = await facts.gatherFacts({ ticketId, hubspot, cb: d.cb, assess: d.assess, mio: d.mio, usage: d.usage, features: d.features, payer: d.payer, log: d.log });
    const nd = await d.narrate({ facts: f, dossier: "" });
    const { esc } = store().create({ id: newId(), draft_id: crypto.randomUUID(), ticket_id: ticketId, test: true, initiator: user, created_at: Date.now(), snapshot_at: f.at, customer_email: f.email, contact_id: f.contact && f.contact.id, matched_ids: f.matched, facts: f, draft: nd });
    const posted = await postEscalation(client, esc, d);
    console.log(posted ? `test escalation ${posted.id} posted in ${posted.target_channel}: ${posted.permalink}` : "post failed");
    if (f.warnings.length) console.log("warnings:", f.warnings);
  }
  process.exit(0);
}

if (require.main === module) cli(process.argv.slice(2)).catch((e) => { console.error("FAILED", e.data ? JSON.stringify(e.data) : e.message); process.exit(1); });

module.exports = { readReplies, sweepChecks, checkedBy, escalateIntent, fromMention, submitDraft, register, interceptOldEscalate, cardButton, parseValue, canDecide, canReopen, withStatusBlock, postEscalation, afterDecision, writeNote, retryNotes, flushNote, useStore, makeDeps, MODE, TARGET };
