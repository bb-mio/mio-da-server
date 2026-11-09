// escalationWatch — the escalation warning for high-value clients (Brandon, 2026-11-05). On the
// client's 3rd turn after two of ours, still unresolved, the DA suggests escalating in the ticket's
// DA thread, or reminds the owner that it's already escalated. The same decision runs on the
// Enterprise clients' Slack threads (src/enterpriseWatch.js).
// Design: docs/plans/2026-11-05-escalation-watch-design.md.
const { escalateButton } = require("./escalate");

// ESCALATION_WATCH = off (default) | dry (log what it would post) | test (post everything to the
// DM of ESCALATION_TEST_USER instead; Brandon, 2026-11-09: "For testing, send all pings to my DMs")
// | on.
function mode(env = process.env) {
  const m = String(env.ESCALATION_WATCH || "off").toLowerCase();
  return ["off", "dry", "test", "on"].includes(m) ? m : "off";
}

// Test mode: a post as it would look, for the DM. A first line says where it would have gone; no
// @-mention reaches anyone (the owner is named instead), and the Escalate button is left off because
// it would escalate for real.
const deMention = (t, names = {}) => String(t || "").replace(/<@([UW][A-Z0-9_]+)(?:\|[^>]*)?>/g, (_, id) => `@${names[id] || "someone"}`);
function testCopy({ text, blocks }, where) {
  const t = `🧪 _Test: would post in ${where}_\n${deMention(text)}`.slice(0, 2900);
  return { text: t, blocks: blocks ? [{ type: "section", text: { type: "mrkdwn", text: t } }, ...blocks.slice(1)] : undefined };
}

// Pure: is this client in the ticket card's "check first" set (clientValue.assess)? Their value or
// who they work for; done-for-you alone doesn't count. null = couldn't check: never warn on a guess.
function highValueOf(a) {
  if (!a) return null;
  const s = a.self && a.self.found ? a.self : null;
  const lvl = s ? s.level : null;
  const mm = !!(s && s.mastermind && s.mastermind.state !== "former");
  const link = (a.links || []).find((l) => l.caution) || null;
  const name = s && s.name && !String(s.name).includes("@") ? s.name : "";
  const tier = link && link.client.tier ? ` (${link.client.tier})` : "";
  const label = !link ? name || a.email
    : (link.kinds || []).includes("account") ? `${link.client.name}${tier}`
    : `${name || a.email}, for ${link.client.name}${tier}`;
  const valueBit = [lvl === "very_high" ? "🔴 very high value" : lvl === "high" ? "🟠 high value" : null, mm ? "Mastermind member" : null].filter(Boolean).join(", ");
  return { high: lvl === "very_high" || lvl === "high" || mm || !!link, label, valueBit, name, email: a.email };
}

const quoteOf = (s, n = 400) => {
  const t = String(s || "").trim();
  return (t.length > n ? `${t.slice(0, n)}…` : t).split("\n").map((l) => `> ${l}`).join("\n");
};
const REASONS = [
  ["already", "Escalated already"],
  ["satisfied", "Client satisfied"],
  ["new_topic", "New topic, not a follow-up"],
  ["auto_reply", "Auto-reply or not the client"],
  ["handled", "Handled another way (call or meeting)"],
  ["other", "Other"],
];
// ref: "t:<ticketId>" (a HubSpot ticket) or "s:<channel>:<rootTs>" (an Enterprise Slack thread).
function whyNotNeeded(ref, episodeId) {
  return { type: "static_select", action_id: "esc_why", placeholder: { type: "plain_text", text: "Why not needed?" },
    options: REASONS.map(([v, label]) => ({ text: { type: "plain_text", text: label }, value: `${v}|${ref}|${episodeId}` })) };
}

// The post for a decision. ticket=false words it for a Slack conversation (no ticket to close).
function messageFor(action, { mention = "", threadTs = "", ref = "", ticket = true, escalate = true } = {}) {
  const who = `*${action.who.label}*`;
  const n = action.clientTurn || 3; // their turn: 3, or later when turn 3 didn't warn
  const nth = require("./turns").ordinal(n);
  if (action.kind === "reminder") {
    const e = action.escalation;
    const where = `${e.where}${e.link ? ` (<${e.link}|view>)` : ""}`;
    const after = ticket ? "Check that thread for updates, or close the ticket if it's resolved." : "Check that thread for updates.";
    return { text: `📌 ${mention ? `${mention}: ` : ""}${who} wrote a ${nth} time on a ${ticket ? "ticket" : "conversation"} that's already escalated in ${where}. ${after}` };
  }
  const value = action.who.valueBit ? `, ${action.who.valueBit}` : "";
  const caveat = action.unchecked ? " _(couldn't check for an existing escalation)_" : "";
  const text = `🚨 *Escalation suggested*${mention ? ` ${mention}` : ""}: ${who}${value}. We've replied ${n === 3 ? "twice" : `${n - 1} times`} and they've written a ${nth} time without saying it's resolved:${caveat}\n${quoteOf(action.quote)}`.slice(0, 2900);
  return { text, blocks: [
    { type: "section", text: { type: "mrkdwn", text } },
    { type: "actions", elements: [...(escalate ? [escalateButton(threadTs)] : []), whyNotNeeded(ref, action.episodeId)] },
  ] };
}

const turns = require("./turns");
const { isThankYouOnly, stripReply } = require("./thankYou");
const MAX_TRIES = 3;
// The watch's own fields in a conversation's state (watch:<id> or ent:<channel>:<ts>).
const ESC_KEYS = ["escCheckedAt", "escEpisode", "escWarnedFor", "escQuiet", "escRead", "escRestart", "escSkip", "escLastTurn", "escalation"];
const plain = (t) => stripReply(t) || String(t || "");
const lastN = (obj, n) => Object.fromEntries(Object.entries(obj).slice(-n));
// A thank-you with nothing to answer (no question or follow-up), Slack mentions and emoji codes
// aside: no warning, and no Enterprise card or note (Brandon, 2026-11-06).
const thanksOnly = (text) => isThankYouOnly(String(text || "").replace(/<[@#!][^>]*>/g, " ").replace(/:[a-z0-9_+-]+:/g, " ")).match;

// One decision for one conversation (a ticket's emails or a Slack thread), at most one warning
// per episode: on the client's 3rd turn, or a later one when turn 3 wasn't unresolved (Brandon,
// 2026-11-09). messages: [{ id, ts (ms), side, text }] oldest first. resets: close / ✅ times (ms).
// deps: valueOf() → highValueOf(...) or null; read(input) → { label } or null;
// findEscalation({ since, linked }) → { where, link } | null, throws when the search failed.
// Returns { action | null, state, why, retry }.
async function decide({ messages, state = {}, resets = [], deps, log = () => {} }) {
  const s = { ...state, escRead: { ...(state.escRead || {}) } };
  const skip = new Set(s.escSkip || []);
  const ep = turns.currentEpisode(turns.toTurns(messages.filter((m) => !skip.has(m.id))), { resets, restartIds: s.escRestart || [] });
  s.escEpisode = ep ? ep.id : null;
  if (!turns.fromTurnThree(ep)) return { action: null, state: s, why: ep ? `client turn ${ep.clientTurns}${ep.last.side === "us" ? ", answered" : ""}` : "no client turn" };
  if (s.escWarnedFor === ep.id || s.escQuiet === ep.id) return { action: null, state: s, why: "already handled this episode" };

  const last = ep.last, latest = last.msgs[last.msgs.length - 1], key = latest.id;
  const done = s.escRead[key];
  if (done && done.label) return { action: null, state: s, why: `already read: ${done.label}` };
  const fail = (why) => {
    const tries = ((done && done.tries) || 0) + 1;
    s.escRead = lastN({ ...s.escRead, [key]: tries >= MAX_TRIES ? { label: "failed", tries } : { tries } }, 20);
    return { action: null, state: s, why, retry: tries < MAX_TRIES };
  };
  const note = (label, extra = {}) => { s.escRead = lastN({ ...s.escRead, [key]: { label, ...extra } }, 20); };

  if (thanksOnly(latest.text)) { note("thanks"); return { action: null, state: s, why: "thank-you" }; }
  const who = await (async () => deps.valueOf())().catch(() => null);
  if (!who) return fail("value check failed");
  if (!who.high) { note("not high value"); return { action: null, state: s, why: "not high value" }; }

  const clientText = last.msgs.map((m) => plain(m.text)).join("\n\n");
  const ours = ep.turns[ep.turns.length - 2];
  const r = await deps.read({ first: plain(ep.turns[0].msgs[0].text), lastUs: plain(ours.msgs[ours.msgs.length - 1].text), lastClient: clientText, turn: ep.clientTurns });
  if (!r) return fail("AI read failed");
  note(r.label, { why: r.why });
  if (r.label === "new_topic") { s.escRestart = [...(s.escRestart || []), last.id].slice(-20); return { action: null, state: s, why: "new topic: the count restarts here" }; }
  if (r.label === "auto_reply") { s.escSkip = [...(s.escSkip || []), ...last.msgs.map((m) => m.id)].slice(-50); return { action: null, state: s, why: "auto-reply: skipped" }; }
  if (r.label !== "unresolved") return { action: null, state: s, why: r.label };

  let escalation = null, unchecked = false;
  try { escalation = await deps.findEscalation({ since: ep.startTs, linked: s.escalation || null }); }
  catch (e) { unchecked = true; log(`escalation search failed: ${e.message}`); }
  s.escWarnedFor = ep.id;
  s.escLastTurn = { id: last.id, msgIds: last.msgs.map((m) => m.id) };
  const action = escalation
    ? { kind: "reminder", who, escalation, episodeId: ep.id, clientTurn: ep.clientTurns, read: r }
    : { kind: "suggest", who, quote: clientText, episodeId: ep.id, clientTurn: ep.clientTurns, unchecked, read: r };
  return { action, state: s, why: action.kind };
}

const pipelinesOf = (env) => new Set(String(env.ESCALATION_PIPELINES || "26983269").split(",").map((x) => x.trim()).filter(Boolean));
const pickEsc = (s) => Object.fromEntries(ESC_KEYS.filter((k) => k in s).map((k) => [k, s[k]]));

// The value check for one email (clientValue.assess, capped like the ticket card's).
async function valueOfEmail(email, ticket, { timeoutMs = Number(process.env.ESCALATION_VALUE_TIMEOUT_MS || 45000) } = {}) {
  let timer;
  try {
    return await Promise.race([
      require("./clientValue").assess(email, { ticket }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("value check timed out")), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

// The HubSpot half, called at the end of each ticket-watch pass (same hours: Mon-Fri 8-6 ET).
// Mio - Support tickets of the six mapped owners (@-mentioned) and unassigned ones (no mention).
// A ticket is read only when a customer email arrived since the last check; the first pass after
// rollout only records where each ticket stands. Returns the number of posts.
async function ticketPass({ open, mapping = {}, mentionFor, store, slack, readThread, postCard = null, hsTickets, valueOf = valueOfEmail, read, findEscalation, dm = null, env = process.env, log = () => {} }) {
  const m = mode(env);
  if (m === "off") return 0;
  const pipes = pipelinesOf(env);
  let posts = 0;
  for (const t of open) {
    if (!pipes.has(String(t.pipelineId))) continue;
    const mention = mentionFor(t, mapping);
    if (!mention && t.ownerId) continue; // owned by someone outside the six mapped owners
    const key = `${m === "test" ? "esctest" : "watch"}:${t.id}`; // test mode keeps its own state
    let st = {};
    try { st = JSON.parse(store.getMeta(key) || "{}"); } catch {}
    const lastAt = Date.parse(t.lastCustomerResponseAt) || 0;
    if (st.escCheckedAt == null) { store.setMeta(key, JSON.stringify({ ...st, escCheckedAt: lastAt })); continue; } // rollout: record only
    if (lastAt <= st.escCheckedAt) continue;
    try {
      const emails = await hsTickets.emails(t.id, 30);
      const messages = emails.map((e) => ({ id: e.id, ts: e.ts, side: turns.sideOfEmail(e), text: e.text }));
      const clientEmail = (emails.filter((e) => turns.sideOfEmail(e) === "client").pop() || {}).from || null;
      const resets = await hsTickets.closeTimes(t.id).catch(() => []);
      let thread_ts = store.get("ticket", t.id) || null;
      let who = null;
      const d = await decide({ messages, state: st, resets, log, deps: {
        valueOf: async () => (who = clientEmail ? highValueOf(await valueOf(clientEmail, t)) : null),
        read: (input) => read(input, { log }),
        findEscalation: async (o) => findEscalation({ ticket: t, threadMessages: thread_ts ? await readThread(thread_ts) : [],
          customer: { emails: clientEmail ? [clientEmail] : [], names: who && who.name ? [who.name] : [] }, ...o }),
      } });
      if (!d.retry) d.state.escCheckedAt = lastAt;
      if (d.action && m === "dry") log(`[dry] escalation ${d.action.kind} on ticket ${t.id} (${who.label})`);
      else if (d.action && m === "test") {
        const owner = mention && t.ownerEmail ? `@${String(t.ownerEmail).split("@")[0]}` : "";
        const daThread = thread_ts ? ` (<https://northresults.slack.com/archives/${process.env.SLACK_TICKET_CHANNEL || "C0BER0XHD2S"}/p${String(thread_ts).replace(".", "")}|DA thread>)` : "";
        await dm.post(testCopy(messageFor(d.action, { mention: owner, threadTs: thread_ts, ref: `tt:${t.id}`, escalate: false }), `the DA thread of <${t.url}|ticket ${t.id}>${daThread}`));
        posts++;
        log(`escalation watch [test → DM]: ${d.action.kind} on ticket ${t.id} (${who.label})`);
      } else if (d.action) {
        if (!thread_ts && postCard) { await postCard(t); thread_ts = store.get("ticket", t.id) || null; }
        if (!thread_ts) { log(`escalation watch: no thread for ${t.id}, skipped`); continue; }
        await slack.post({ ...messageFor(d.action, { mention, threadTs: thread_ts, ref: `t:${t.id}` }), thread_ts, unfurl: false });
        posts++;
        log(`escalation watch: ${d.action.kind} on ticket ${t.id} (${who.label})`);
      } else if (!/^(client turn|no client turn)/.test(d.why)) log(`escalation watch: ticket ${t.id} at turn 3, no warning (${d.why})`);
      let cur = {};
      try { cur = JSON.parse(store.getMeta(key) || "{}"); } catch {}
      store.setMeta(key, JSON.stringify({ ...cur, ...pickEsc(d.state) })); // only after any post succeeded
    } catch (e) {
      log(`escalation watch: ${t.id} skipped (${e.message})`);
    }
  }
  return posts;
}

// ---- the "Why not needed?" dropdown ----
// Every pick is logged (escalation:feedback, the last 500), the warning shows who picked what, and
// the controls go. State: watch:<ticketId> for a ticket, ent:<channel>:<rootTs> for a Slack thread.
const LABEL = Object.fromEntries(REASONS);
// ref: t:<ticket> / s:<channel>:<ts>, or tt: / st: for test mode (its own state).
const REF = /^(tt|st|t|s):(.+)$/;
const stateKey = (ref) => { const [, k, rest] = String(ref).match(REF) || []; return `${{ t: "watch", tt: "esctest", s: "ent", st: "enttest" }[k]}:${rest}`; };
const ticketOf = (ref) => { const [, k, rest] = String(ref).match(REF) || []; return k === "t" || k === "tt" ? rest : null; };
const loadSt = (store, ref) => { try { return JSON.parse(store.getMeta(stateKey(ref)) || "{}"); } catch { return {}; } };
const saveSt = (store, ref, st) => store.setMeta(stateKey(ref), JSON.stringify(st));
const hubspotUrl = (id) => `https://app.hubspot.com/contacts/${process.env.HUBSPOT_PORTAL_ID || "23365482"}/record/0-5/${id}`;
function logFeedback(store, entry) {
  let list = [];
  try { list = JSON.parse(store.getMeta("escalation:feedback") || "[]"); } catch {}
  list.push({ at: new Date().toISOString(), ...entry });
  store.setMeta("escalation:feedback", JSON.stringify(list.slice(-500)));
}
// A Slack permalink's channel, for "Linked to the escalation in <#C…>".
const whereOf = (url) => { const m = String(url).match(/slack\.com\/archives\/([A-Z0-9]+)\//); return m ? `<#${m[1]}>` : "the linked thread"; };
function linkModal(meta) {
  return { type: "modal", callback_id: "esc_link_submit", title: { type: "plain_text", text: "Link the escalation" },
    submit: { type: "plain_text", text: "Save" }, close: { type: "plain_text", text: "Cancel" }, private_metadata: JSON.stringify(meta),
    blocks: [{ type: "input", block_id: "esc_link", label: { type: "plain_text", text: "Link to the escalation (Slack message or Jira)" },
      element: { type: "plain_text_input", action_id: "url", placeholder: { type: "plain_text", text: "https://northresults.slack.com/archives/…" } } }] };
}
function noteModal(meta) {
  return { type: "modal", callback_id: "esc_note_submit", title: { type: "plain_text", text: "Why not needed?" },
    submit: { type: "plain_text", text: "Save" }, close: { type: "plain_text", text: "Skip" }, private_metadata: JSON.stringify(meta),
    blocks: [{ type: "input", block_id: "esc_note", optional: true, label: { type: "plain_text", text: "Note (optional)" },
      element: { type: "plain_text_input", action_id: "note", multiline: true, max_length: 500 } }] };
}

// deps: store, daChannel, channels (where warnings can be: the DA channel, plus the test DM),
// findLinked(ref, state) → { where, link } | null, log. Replies go back to the warning's own channel.
function register(boltApp, { store, daChannel = process.env.SLACK_TICKET_CHANNEL, channels = null, findLinked = async () => null, log = () => {} }) {
  const allowed = new Set(channels || [daChannel]);
  const markWarning = async (client, { channel, ts, text, blocks }, reason, by) => {
    const note = `Marked *${LABEL[reason]}* by <@${by}>`;
    await client.chat.update({ channel, ts, text: text || "", blocks: [...(blocks || []).filter((b) => b.type !== "actions"), { type: "context", elements: [{ type: "mrkdwn", text: note }] }] });
  };
  const linked = async (client, meta, found, by) => {
    saveSt(store, meta.ref, { ...loadSt(store, meta.ref), escalation: { where: found.where, link: found.link, by } });
    await client.chat.postMessage({ channel: meta.channel, thread_ts: meta.thread, text: `🔗 Linked to the escalation in ${found.where}${found.link ? ` (<${found.link}|view>)` : ""}. Later replies get a reminder to check it.`, unfurl_links: false });
    await markWarning(client, meta, "already", by);
  };

  boltApp.action("esc_why", async ({ ack, body, client }) => {
    await ack();
    const channel = body.channel && body.channel.id, by = body.user && body.user.id, msg = body.message || {};
    if (!channel || !allowed.has(channel)) return; // only our own warnings: the DA channel (or the test DM)
    const [reason, ref, episodeId] = String((((body.actions || [])[0] || {}).selected_option || {}).value || "").split("|");
    if (!LABEL[reason] || !REF.test(ref || "")) return;
    try {
      logFeedback(store, { ref, reason, by, episodeId });
      log(`escalation feedback: ${reason} on ${ref} by ${by}`);
      const meta = { ref, episodeId, channel, ts: msg.ts, thread: msg.thread_ts || msg.ts, text: msg.text, blocks: msg.blocks };
      const st = loadSt(store, ref);
      if (reason === "already") {
        const found = await findLinked(ref, st).catch(() => null);
        if (found) return linked(client, meta, found, by);
        // The pop-up's submit doesn't carry the warning, so keep its text and blocks for markWarning.
        store.setMeta(`esc:pending:${ref}`, JSON.stringify({ text: msg.text, blocks: msg.blocks }));
        return client.views.open({ trigger_id: body.trigger_id, view: linkModal({ ref, channel, ts: meta.ts, thread: meta.thread }) });
      }
      if (reason === "new_topic" && st.escLastTurn) st.escRestart = [...(st.escRestart || []), st.escLastTurn.id].slice(-20);
      else if (reason === "auto_reply" && st.escLastTurn) { st.escSkip = [...(st.escSkip || []), ...st.escLastTurn.msgIds].slice(-50); st.escWarnedFor = null; }
      else st.escQuiet = episodeId; // satisfied, handled, other
      saveSt(store, ref, st);
      if (reason === "satisfied") {
        const text = ticketOf(ref) ? `Noted. If it's resolved, close the ticket in HubSpot (<${hubspotUrl(ticketOf(ref))}|open it>).` : "Noted.";
        await client.chat.postMessage({ channel, thread_ts: meta.thread, text, unfurl_links: false });
      }
      if (reason === "other") await client.views.open({ trigger_id: body.trigger_id, view: noteModal({ ref, episodeId }) }).catch(() => {});
      await markWarning(client, meta, reason, by);
    } catch (e) { log(`esc_why error: ${e.message}`); }
  });

  boltApp.view("esc_link_submit", async ({ ack, body, view, client }) => {
    const url = String(((((view.state || {}).values || {}).esc_link || {}).url || {}).value || "").trim();
    if (!/^https?:\/\/\S+$/.test(url)) return ack({ response_action: "errors", errors: { esc_link: "Paste a link (https://…)" } });
    await ack();
    try {
      const meta = JSON.parse(view.private_metadata || "{}");
      let pend = {};
      try { pend = JSON.parse(store.getMeta(`esc:pending:${meta.ref}`) || "{}"); } catch {}
      if (!allowed.has(meta.channel)) return;
      await linked(client, { channel: meta.channel, ts: meta.ts, thread: meta.thread, ref: meta.ref, text: pend.text, blocks: pend.blocks }, { where: whereOf(url), link: url }, body.user && body.user.id);
      store.setMeta(`esc:pending:${meta.ref}`, "");
    } catch (e) { log(`esc_link_submit error: ${e.message}`); }
  });

  boltApp.view("esc_note_submit", async ({ ack, body, view }) => {
    await ack();
    const note = String(((((view.state || {}).values || {}).esc_note || {}).note || {}).value || "").trim();
    try {
      const meta = JSON.parse(view.private_metadata || "{}");
      if (note) logFeedback(store, { ref: meta.ref, reason: "other-note", by: body.user && body.user.id, episodeId: meta.episodeId, note: note.slice(0, 500) });
    } catch (e) { log(`esc_note_submit error: ${e.message}`); }
  });
}

// Test mode's DM (ESCALATION_TEST_DM, the bot's DM with Brandon). Every post goes there, whatever
// channel the message names.
function createTestDm({ channel = process.env.ESCALATION_TEST_DM, token = process.env.SLACK_BOT_TOKEN, WebClient = require("@slack/web-api").WebClient } = {}) {
  const web = new WebClient(token);
  return {
    channel,
    async post(msg) {
      if (!channel) throw new Error("ESCALATION_TEST_DM is not set");
      if (!/^D[A-Z0-9]+$/.test(channel)) throw new Error(`ESCALATION_TEST_DM ${channel} is not a DM`);
      const r = await web.chat.postMessage(require("./slackClient").wellFormed({ ...msg, channel, unfurl_links: false, unfurl_media: false }));
      return { ts: r.ts };
    },
  };
}

// "Escalated already": search again for the escalation behind a warning. deps: search(o) (the
// escalation search with its Slack deps), fetchTicket, customerEmail, readDaThread(ticketId), reg.
async function findForRef(ref, st, { search, fetchTicket, customerEmail, readDaThread = async () => [], reg } = {}) {
  const id = ticketOf(ref);
  if (id) {
    const [ticket, email, threadMessages] = await Promise.all([fetchTicket(id), customerEmail(id).catch(() => null), readDaThread(id).catch(() => [])]);
    return search({ ticket, threadMessages, customer: { emails: email ? [email] : [], names: [] } });
  }
  const channel = (String(ref).match(REF) || [])[2].split(":")[0];
  const c = require("./clientRegistry").enterpriseChannels(reg || require("./clientRegistry").load()).find((x) => x.channel === channel);
  return c ? search({ customer: { emails: (c.client.emails || []).map((e) => e.email), names: c.client.aliases && c.client.aliases.length ? c.client.aliases : [c.client.name] } }) : null;
}

module.exports = { mode, highValueOf, messageFor, decide, ticketPass, valueOfEmail, quoteOf, thanksOnly, deMention, testCopy, register, stateKey, createTestDm, findForRef, ESC_KEYS, REASONS };
