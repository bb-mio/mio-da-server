// Escalate — a mandatory button on every DA thread reply that hands a thread off
// to another Slack channel. Flow: click Escalate → modal lists the channels the DA
// (bot) is a member of → pick one → the DA posts a THREAD header in that channel
// and a full dossier (with any thread images) as a reply under it, then confirms
// back in the source thread. Read/relay only — it never changes an account.
const { spawn } = require("child_process");
const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { bodyBlocks } = require("./ticket");

const HAIKU_MODEL = process.env.MIOVA_HAIKU_MODEL || "haiku";
const CONFIG_DIR = process.env.MIOVA_CLAUDE_CONFIG_DIR;
const TITLE_TIMEOUT_MS = Number(process.env.ESCALATE_TITLE_TIMEOUT_MS || 45000);
const STAFF_DOMAINS = /@(membership\.io|searchie\.io)\s*$/i;
const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

// The button that rides on every DA reply. value = the root thread ts; the source
// channel is read from the action payload at click time.
function escalateButton(thread_ts) {
  return { type: "button", text: { type: "plain_text", text: "🚨 Escalate", emoji: true }, action_id: "escalate", value: String(thread_ts || ""), style: "danger" };
}

// ---- one-sentence title via Haiku (graceful fallback to a deterministic line) --
function oneLineTitle(threadText, fallback) {
  return new Promise((resolve) => {
    const fb = clip(fallback, 120) || "Support thread";
    let out = "", done = false;
    const finish = (v) => { if (!done) { done = true; resolve(clip(v, 140) || fb); } };
    let child;
    try {
      const env = { ...process.env, ...(CONFIG_DIR ? { CLAUDE_CONFIG_DIR: CONFIG_DIR } : {}) };
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      child = spawn("claude", ["-p", "--dangerously-skip-permissions", "--model", HAIKU_MODEL], { shell: true, env });
    } catch { return finish(fb); }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} finish(fb); }, TITLE_TIMEOUT_MS);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); finish(fb); });
    child.on("close", () => {
      clearTimeout(timer);
      // Take the first non-empty line; strip quotes / trailing period / "Title:".
      const line = String(out).split("\n").map((l) => l.trim()).find(Boolean) || "";
      const clean = line.replace(/^["'`]|["'`]$/g, "").replace(/^title:\s*/i, "").replace(/\.$/, "").trim();
      if (/usage limit reached|weekly limit/i.test(out)) return finish(fb);
      finish(clean || fb);
    });
    const prompt = [
      "Summarize this support thread as ONE short title sentence (max 12 words).",
      "No quotes, no trailing period, no preamble — reply with the title only.",
      "",
      clip(threadText, 4000),
    ].join("\n");
    try { child.stdin.write(prompt); child.stdin.end(); } catch { clearTimeout(timer); finish(fb); }
  });
}

// ---- channel picker: the channels THIS bot is a member of ---------------------
// Needs channels:read + groups:read. If the token lacks them, users.conversations
// throws missing_scope and we fall back to Slack's native picker (no scope needed).
async function botChannels(client) {
  const out = [];
  let cursor;
  do {
    const r = await client.users.conversations({ types: "public_channel,private_channel", exclude_archived: true, limit: 200, cursor });
    for (const c of (r.channels || [])) if (c.id && c.name && !c.is_archived) out.push({ id: c.id, name: c.name });
    cursor = r.response_metadata && r.response_metadata.next_cursor;
  } while (cursor);
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// ---- open the modal -----------------------------------------------------------
async function openModal({ client, trigger_id, sourceChannel, thread_ts, user, log }) {
  // Prefer a static list of the DA's OWN channels (exactly "channels the DA has
  // access to"). If that scope isn't granted, use the native conversations picker.
  let options = null;
  try {
    const chans = await botChannels(client);
    options = chans.filter((c) => c.id !== sourceChannel).slice(0, 100)
      .map((c) => ({ text: { type: "plain_text", text: `#${c.name}`.slice(0, 75) }, value: c.id }));
    if (!options.length) options = null; // only in the source channel → let them pick any
  } catch (e) {
    if (log) log("escalate: users.conversations unavailable (" + (e.data ? e.data.error : e.message) + ") — native picker");
    options = null;
  }

  const picker = options
    ? { type: "static_select", action_id: "esc_channel", placeholder: { type: "plain_text", text: "Pick a channel" }, options }
    : { type: "conversations_select", action_id: "esc_channel", placeholder: { type: "plain_text", text: "Pick a channel" }, filter: { include: ["public", "private"], exclude_bot_users: true } };

  const blocks = [
    { type: "section", text: { type: "mrkdwn", text: "*Escalate this thread* to another channel. The DA will post a header there and reply with the full dossier" + " + any screenshots, then confirm back here." } },
    { type: "input", block_id: "esc_channel_block", label: { type: "plain_text", text: "Escalate to channel" }, element: picker },
    { type: "input", block_id: "esc_note_block", optional: true, label: { type: "plain_text", text: "Add a note (optional)" },
      element: { type: "plain_text_input", action_id: "esc_note", multiline: true, max_length: 1500 } },
  ];
  if (!options) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Pick a channel the DA is a member of — if it isn't, I'll tell you to add it." }] });

  await client.views.open({ trigger_id, view: {
    type: "modal", callback_id: "escalate_submit",
    title: { type: "plain_text", text: "Escalate thread" },
    submit: { type: "plain_text", text: "Escalate" }, close: { type: "plain_text", text: "Cancel" },
    private_metadata: JSON.stringify({ sourceChannel, thread_ts, user }),
    blocks,
  } });
}

// ---- gather + post the escalation ---------------------------------------------
// Identify the DA's own bot identity so the dossier uses only its messages.
let _selfId = null;
async function selfId(client) {
  if (_selfId) return _selfId;
  try { const a = await client.auth.test(); _selfId = { userId: a.user_id, botId: a.bot_id }; } catch { _selfId = {}; }
  return _selfId;
}

const STATUS_NOISE = /^(⏳|🔎|📸|🚨|✅ \*Mio DA finished|Requesting Mio DA|Mio DA is investigating|Mio DA — findings|Capturing the live hub|Escalated to)/i;

function download(url, token, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    https.get(url, { headers: { Authorization: `Bearer ${token}` } }, (r) => {
      if (r.statusCode >= 400) { file.close(); fs.unlink(dest, () => {}); return reject(new Error("download " + r.statusCode)); }
      r.pipe(file);
      file.on("finish", () => file.close(() => resolve(dest)));
    }).on("error", (e) => { file.close(); fs.unlink(dest, () => {}); reject(e); });
  });
}

async function runEscalation({ client, view, hubspot, log }) {
  const meta = JSON.parse(view.private_metadata || "{}");
  const sourceChannel = meta.sourceChannel, thread_ts = meta.thread_ts, invoker = meta.user;
  const vals = (view.state && view.state.values) || {};
  const sel = vals.esc_channel_block && vals.esc_channel_block.esc_channel;
  // static_select → selected_option.value ; conversations_select → selected_conversation
  const target = sel ? (sel.selected_conversation || (sel.selected_option && sel.selected_option.value)) : null;
  const note = (vals.esc_note_block && vals.esc_note_block.esc_note && vals.esc_note_block.esc_note.value || "").trim();
  if (!target) throw new Error("no target channel selected");
  const say = (m) => { if (log) log("escalate: " + m); };

  // 1. Read the full source thread.
  const rep = await client.conversations.replies({ channel: sourceChannel, ts: thread_ts, limit: 200 });
  const msgs = rep.messages || [];
  const me = await selfId(client);

  // 2. Dossier = the DA's own substantive messages (skip status/button noise).
  const daMsgs = msgs.filter((m) => (me.botId && m.bot_id === me.botId) || (me.userId && m.user === me.userId));
  const dossierParts = daMsgs
    .map((m) => String(m.text || "").replace(/\s+\n/g, "\n").trim())
    .filter((t) => t && !STATUS_NOISE.test(t));
  const dossier = dossierParts.join("\n\n———\n\n").trim() || "_(No DA analysis captured in this thread yet.)_";

  // 3. Customer email + HubSpot ticket, resolved from the thread.
  const allText = msgs.map((m) => `${m.text || ""} ${(m.attachments || []).map((a) => `${a.title || ""} ${a.text || ""}`).join(" ")}`).join("\n");
  let email = null, ticketUrl = null, ticketSubject = null;
  const hsMatch = allText.match(/app\.hubspot\.com\/contacts\/(\d+)\/(?:ticket|record\/0-5)\/(\d+)/i);
  if (hsMatch && hubspot) {
    const id = hsMatch[2];
    try {
      const t = await hubspot.fetchTicket(id);
      ticketUrl = t.url || `https://app.hubspot.com/contacts/${hsMatch[1]}/record/0-5/${id}`;
      ticketSubject = t.subject || null;
    } catch (e) { say("fetchTicket failed: " + e.message); ticketUrl = `https://app.hubspot.com/contacts/${hsMatch[1]}/record/0-5/${id}`; }
    try {
      const emails = await hubspot.getTicketEmails(id, 8);
      const inbound = (emails || []).find((e) => e.from && !STAFF_DOMAINS.test(e.from));
      if (inbound) email = inbound.from;
    } catch (e) { say("getTicketEmails failed: " + e.message); }
  }
  if (!email) { // fall back to the first non-staff email anywhere in the thread
    const cand = allText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
    email = cand.find((e) => !STAFF_DOMAINS.test(e)) || null;
  }

  // 4. One-sentence title (AI, with a deterministic fallback).
  const fallbackTitle = ticketSubject || clip(dossierParts[0] || (msgs.find((m) => m.text) || {}).text, 90);
  const customerText = msgs.filter((m) => !((me.botId && m.bot_id === me.botId) || (me.userId && m.user === me.userId)))
    .map((m) => String(m.text || "").trim()).filter(Boolean).join("\n");
  const title = await oneLineTitle(`${customerText}\n\n${dossier}`, fallbackTitle);

  // 5. Permalink back to the source thread.
  let permalink = null;
  try { permalink = (await client.chat.getPermalink({ channel: sourceChannel, message_ts: thread_ts })).permalink; } catch {}

  // 6. Post the header to the target channel.
  const header = [
    `THREAD: ${title} - Escalated by <@${invoker}>`,
    email || "No customer email found",
    ticketUrl ? `<${ticketUrl}|HubSpot ticket>` : "No HubSpot ticket linked",
  ].join("\n");
  let posted;
  try {
    posted = await client.chat.postMessage({ channel: target, text: header });
  } catch (e) {
    const err = e.data ? e.data.error : e.message;
    if (err === "not_in_channel" || err === "channel_not_found" || err === "is_archived") {
      try { await client.chat.postMessage({ channel: sourceChannel, thread_ts, text: `🚨 Couldn't escalate — I'm not a member of <#${target}>. Add *@Membership.io Digital Assistant* to that channel, then Escalate again.` }); } catch {}
      throw new Error(`DA not in target channel ${target} (${err})`);
    }
    throw e;
  }
  const headerTs = posted.ts, headerChannel = posted.channel || target;
  say(`header posted to ${headerChannel} (${headerTs})`);

  // 7. Reply with the dossier (+ optional note + source link).
  const replyText = [
    note ? `📝 *Note from <@${invoker}>:* ${note}` : "",
    "*Dossier*",
    dossier,
    "",
    permalink ? `🔗 *Source thread:* <${permalink}|open in Slack>` : "",
  ].filter(Boolean).join("\n").trim();
  await client.chat.postMessage({ channel: headerChannel, thread_ts: headerTs, text: "Escalation details", blocks: bodyBlocks(replyText) });

  // 8. Re-upload any images from the SOURCE thread into the escalation reply.
  const token = process.env.SLACK_BOT_TOKEN;
  const imgFiles = [];
  for (const m of msgs) for (const f of (m.files || [])) {
    if (f && /^image\//i.test(f.mimetype || "") && (f.url_private_download || f.url_private)) imgFiles.push(f);
  }
  let uploaded = 0;
  for (const f of imgFiles.slice(0, 20)) {
    const dest = path.join(os.tmpdir(), `esc-${process.pid}-${uploaded}-${(f.name || "image").replace(/[^\w.]/g, "_")}`);
    try {
      await download(f.url_private_download || f.url_private, token, dest);
      await client.files.uploadV2({ channel_id: headerChannel, thread_ts: headerTs, file: fs.createReadStream(dest), filename: f.name || `image-${uploaded}.png`, title: f.title || f.name || "Screenshot" });
      uploaded++;
    } catch (e) { say(`image re-upload failed (${f.name}): ${e.message}`); }
    finally { fs.unlink(dest, () => {}); }
  }
  if (imgFiles.length) say(`re-uploaded ${uploaded}/${imgFiles.length} image(s)`);

  // 9. Confirm back in the source thread.
  const targetLink = `<#${headerChannel}>`;
  let headerPermalink = null;
  try { headerPermalink = (await client.chat.getPermalink({ channel: headerChannel, message_ts: headerTs })).permalink; } catch {}
  const skipped = imgFiles.length - uploaded;
  const shotNote = uploaded ? ` · ${uploaded} screenshot${uploaded === 1 ? "" : "s"} attached`
    : (skipped ? ` · ⚠️ ${skipped} screenshot${skipped === 1 ? "" : "s"} couldn't be moved (DA needs \`files:read\`)` : "");
  const confirm = `🚨 Escalated to ${targetLink}${headerPermalink ? ` — <${headerPermalink}|view the escalation>` : ""}${shotNote}.`;
  try { await client.chat.postMessage({ channel: sourceChannel, thread_ts, text: confirm }); } catch (e) { say("source confirm failed: " + e.message); }

  return { target: headerChannel, headerTs, uploaded, title };
}

module.exports = { escalateButton, openModal, runEscalation };
