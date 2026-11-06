// escalationReplay — the escalation watch over the last N days, without posting (Brandon reviews the
// list before anything goes live). Same rules, value check, AI read and escalation search as the live
// watch, one client message at a time; searches only count what existed at that moment.
//   node src/escalationReplay.js [--days 60] [--no-ai] [--only tickets|slack] [--out data/escalation-replay.md]
// Writes nothing to Slack or HubSpot. The report holds customer text: it lives in data/ (not in git)
// and is deleted after the review.
const esc = require("./escalationWatch");
const turns = require("./turns");
const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const when = (ms) => `${ET.format(ms)} ET`;
const clip = (s, n) => { const t = String(s || "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

// Pure loop: replay one conversation. deps(message) → the decide deps as of that message.
async function replayConversation({ messages, resets = [], from = 0, deps }) {
  let state = {};
  const events = [], turn4 = new Set();
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.side !== "client" || msg.ts < from) continue;
    const d = await esc.decide({ messages: messages.slice(0, i + 1), state, resets: resets.filter((r) => r <= msg.ts), deps: deps(msg) });
    state = d.state;
    const episode = state.escEpisode;
    if (d.action) events.push({ type: "warning", at: msg.ts, action: d.action, episode });
    else if (d.why === "client turn 4" && state.escWarnedFor !== episode && !turn4.has(episode)) {
      turn4.add(episode); events.push({ type: "turn4", at: msg.ts, episode });
    } else if (!/^(client turn|no client turn|already handled|already read)/.test(d.why)) {
      // A burst re-reads turn 3 with the new message: keep only the latest verdict per episode.
      const old = events.findIndex((e) => e.type === "quiet" && e.episode === episode);
      if (old >= 0) events.splice(old, 1);
      events.push({ type: "quiet", at: msg.ts, why: d.why, episode });
    }
  }
  return { events, state };
}

function renderReport({ days, from, to, warnings, quiet, misses, cards, stats }) {
  const L = [`# Escalation watch: ${days}-day dry replay`, "",
    `${new Date(from).toISOString().slice(0, 10)} to ${new Date(to).toISOString().slice(0, 10)}. Nothing was posted. Value levels are today's, not as of each message.`, ""];
  L.push(`## Warnings it would have raised (${warnings.length})`, "");
  [...warnings].sort((a, b) => a.at - b.at).forEach((w, i) => {
    const a = w.action;
    const head = a.kind === "reminder"
      ? `📌 Already escalated in ${a.escalation.where}${a.escalation.link ? ` (${a.escalation.link})` : ""}: reminder to check it`
      : `🚨 Escalation suggested${a.unchecked ? " (escalation search failed)" : ""}`;
    L.push(`${i + 1}. **${when(w.at)}** · ${w.where} · owner ${w.owner || "unassigned"} · ${a.who.label}${a.who.valueBit ? `, ${a.who.valueBit}` : ""}`);
    L.push(`   ${head}${a.read ? ` · AI: ${a.read.label}${a.read.why ? ` ("${a.read.why}")` : ""}` : ""}`);
    if (a.quote) L.push(`   > ${clip(a.quote, 240)}`);
    L.push("");
  });
  L.push(`## Turn 3 reached, high-value client, no warning (${quiet.length})`, "", "| When | Where | Client | Why not |", "|---|---|---|---|");
  for (const q of [...quiet].sort((a, b) => a.at - b.at)) L.push(`| ${when(q.at)} | ${q.where} | ${q.who || ""} | ${q.why} |`);
  L.push("", `## Possible misses: a 4th turn after a turn 3 that didn't warn (${misses.length})`, "");
  for (const x of [...misses].sort((a, b) => a.at - b.at)) L.push(`- ${when(x.at)} · ${x.where} · ${x.who || ""} (turn 3 was: ${x.turn3 || "?"})`);
  const byClient = {};
  for (const c of cards) (byClient[c.client] = byClient[c.client] || []).push(c);
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  L.push("", `## Enterprise posts it would have made (${cards.filter((c) => !c.note).length} cards, ${cards.filter((c) => c.note).length} notes in card threads)`, "");
  for (const [client, list] of Object.entries(byClient)) {
    const cs = list.filter((c) => !c.note);
    L.push(`**${client}**: ${n(cs.length, "card", "cards")} (${n(cs.filter((c) => c.kind === "new").length, "new conversation", "new conversations")}, ${n(cs.filter((c) => c.kind === "followup").length, "follow-up", "follow-ups")}), ${n(list.length - cs.length, "note in the card's thread", "notes in the card's thread")}`);
    for (const c of [...list].sort((a, b) => a.at - b.at)) L.push(`- ${when(c.at)} · ${c.note ? "note" : c.kind === "new" ? "card: new" : "card: follow-up"} · ${clip(c.quote, 120)}`);
    L.push("");
  }
  L.push("## Numbers", "", ...Object.entries(stats).map(([k, v]) => `- ${k}: ${v}`));
  return L.join("\n").replace(/—/g, ",");
}

// ---- IO (the CLI) ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// At most perSec requests a second, with retries on 429 / 5xx / network errors.
function throttled(http, perSec) {
  let next = 0;
  const slot = async () => { const now = Date.now(), t = Math.max(now, next); next = t + 1000 / perSec; if (t > now) await sleep(t - now); };
  const wrap = (fn) => async (...a) => {
    for (let i = 0; ; i++) {
      await slot();
      try { return await fn(...a); } catch (e) {
        const s = e.response && e.response.status;
        if (i < 4 && (s === 429 || s >= 500 || !e.response)) { await sleep(2000 * (i + 1)); continue; }
        throw e;
      }
    }
  };
  return { get: wrap(http.get.bind(http)), post: wrap(http.post.bind(http)), patch: wrap(http.patch.bind(http)) };
}
// One call at a time, gapMs apart (Slack search is Tier 2; Haiku reads one by one).
function serial(fn, gapMs = 0) {
  let chain = Promise.resolve();
  return (...a) => { const p = chain.then(async () => { try { return await fn(...a); } finally { if (gapMs) await sleep(gapMs); } }); chain = p.catch(() => {}); return p; };
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}

async function main(argv) {
  const path = require("path"), fs = require("fs"), axios = require("axios");
  const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const days = Number(arg("--days", 60)), noAi = argv.includes("--no-ai"), only = arg("--only", "all");
  const out = arg("--out", path.join(__dirname, "..", "data", `escalation-replay-${new Date().toISOString().slice(0, 10)}.md`));
  const now = Date.now(), from = now - days * 864e5;
  const DA = process.env.SLACK_TICKET_CHANNEL || "C0BER0XHD2S";
  const stats = { "tickets scanned": 0, "tickets with 3+ client turns": 0, "Enterprise threads scanned": 0, "value checks": 0, "AI reads": 0, "Slack searches": 0, "turn 3, not high value": 0, errors: 0 };
  const errors = [];
  const progress = (s) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${s}\n`);

  const http = throttled(axios, 8);
  const hsTickets = require("./hubspotTickets").createHubspotTickets({ http });
  const { findEscalation, createSlackSearch } = require("./escalation");
  const rawSearch = createSlackSearch();
  const searchSlack = rawSearch ? serial((q, o) => { stats["Slack searches"]++; return rawSearch(q, o); }, 3100) : null;
  const channels = new Set(require("./escalate").escalateTargets().map((c) => c.id));
  const cr = require("./clientRegistry");
  const reg = await cr.ensureFresh({ log: progress });
  const ew = require("./enterpriseWatch");
  const slack = ew.guard(ew.slackCall(), { daChannel: DA, clientChannels: new Set(cr.clientChannelIds(reg)) });
  const slackRead = serial((...a) => slack(...a), 700);
  const people = ew.createPeople(slack, ew.OUR_TEAM);
  const store = require("./store").createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db")); // read only: get()
  const mapping = require("./ticketWatch").parseMapping(process.env.SLACK_USER_MAPPING);
  const read = noAi ? async () => ({ label: "unresolved", why: "(AI not run)" })
    : serial((input) => { stats["AI reads"]++; return require("./escalationRead").read(input, { log: progress }); });
  const valueCache = new Map();
  const valueCheck = serial((email) => esc.valueOfEmail(email).then(esc.highValueOf));
  const valueOf = (email) => {
    if (!valueCache.has(email)) { stats["value checks"]++; valueCache.set(email, valueCheck(email).catch(() => null)); }
    return valueCache.get(email);
  };
  const warnings = [], quiet = [], misses = [], cards = [];
  const collect = (events, { where, owner, whoOf }) => {
    const quietBy = new Map();
    for (const e of events) {
      if (e.type === "warning") warnings.push({ at: e.at, where, owner, action: e.action });
      if (e.type === "quiet") quietBy.set(e.episode, e);
    }
    return { quietBy, push: async () => {
      for (const e of quietBy.values()) {
        if (e.why === "not high value" || e.why === "value check failed") { stats["turn 3, not high value"]++; continue; }
        const who = await whoOf();
        if (!who || !who.high) { stats["turn 3, not high value"]++; continue; } // a thank-you from someone who isn't high value
        quiet.push({ at: e.at, where, who: who.label, why: e.why });
      }
      for (const e of events.filter((x) => x.type === "turn4")) {
        const q = quietBy.get(e.episode);
        if (q && ["resolved", "will_try", "thank-you"].includes(q.why) && ((await whoOf()) || {}).high) misses.push({ at: e.at, where, who: ((await whoOf()) || {}).label, turn3: q.why });
      }
    } };
  };

  // 1. HubSpot: Mio - Support tickets with a customer message in the window, mapped owners or unassigned.
  if (only !== "slack") {
    const tickets = [];
    let after;
    do {
      const r = await http.post("https://api.hubapi.com/crm/v3/objects/tickets/search", {
        filterGroups: [{ filters: [{ propertyName: "hs_pipeline", operator: "EQ", value: "26983269" }, { propertyName: "hs_last_message_received_at", operator: "GTE", value: String(from) }] }],
        properties: ["subject", "hubspot_owner_id", "hs_pipeline_stage", "createdate"], sorts: [{ propertyName: "createdate", direction: "ASCENDING" }], limit: 100, ...(after ? { after } : {}),
      }, { headers: { Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}` }, timeout: 20000 });
      tickets.push(...((r.data && r.data.results) || []));
      after = r.data && r.data.paging && r.data.paging.next && r.data.paging.next.after;
    } while (after && tickets.length < 2000);
    progress(`${tickets.length} Support tickets with a customer message in the last ${days} days`);
    await pool(tickets, 4, async (t, k) => {
      if (k && k % 100 === 0) progress(`tickets: ${k}/${tickets.length}, ${warnings.length} warnings so far`);
      try {
        const p = t.properties || {};
        const owner = p.hubspot_owner_id ? await hsTickets.owner(p.hubspot_owner_id) : null;
        if (owner && !mapping[String(owner.email || "").toLowerCase()]) return; // someone outside the six mapped owners
        stats["tickets scanned"]++;
        const emails = await hsTickets.emails(t.id, 60);
        const messages = emails.map((e) => ({ id: e.id, ts: e.ts, side: turns.sideOfEmail(e), text: e.text }));
        if (turns.toTurns(messages).filter((x) => x.side === "client").length < 3) return; // resets only lower the count
        stats["tickets with 3+ client turns"]++;
        const [closes, stages] = await Promise.all([hsTickets.closeTimes(t.id).catch(() => []), hsTickets.stageHistory(t.id).catch(() => [])]);
        const stageAt = (ms) => { let s = null; for (const x of stages) if (x.at <= ms) s = x.stageId; return s; };
        const threadTs = store.get("ticket", t.id);
        const daThread = threadTs ? ((await slackRead("bot", "conversations.replies", { channel: DA, ts: threadTs, limit: 200 }).catch(() => ({}))).messages || []) : [];
        const clientEmail = (emails.filter((e) => turns.sideOfEmail(e) === "client").pop() || {}).from || null;
        const url = `https://app.hubspot.com/contacts/${process.env.HUBSPOT_PORTAL_ID || "23365482"}/record/0-5/${t.id}`;
        const r = await replayConversation({ messages, resets: closes, from, deps: (msg) => ({
          valueOf: () => (clientEmail ? valueOf(clientEmail) : null),
          read,
          findEscalation: async (o) => findEscalation({
            ticket: { id: t.id, url, stageName: stageAt(msg.ts) === "70927720" ? "Waiting on Development Team Action" : "" },
            threadMessages: daThread, searchSlack, ownChannel: DA, channels,
            customer: { emails: clientEmail ? [clientEmail] : [], names: [((await valueOf(clientEmail)) || {}).name].filter(Boolean) }, before: msg.ts, ...o }),
        }) });
        const c = collect(r.events, { where: `HubSpot [${clip(p.subject || t.id, 60).replace(/[[\]]/g, "")}](${url})`, owner: owner ? owner.firstName : "", whoOf: () => (clientEmail ? valueOf(clientEmail) : null) });
        await c.push();
      } catch (e) { stats.errors++; errors.push(`ticket ${t.id}: ${e.message}`); }
    });
  }

  // 2. Enterprise channels: every thread with a message in the window (older messages are context).
  if (only !== "tickets") {
    for (const { channel, client } of cr.enterpriseChannels(reg)) {
      try {
        const roots = [];
        let cursor;
        do {
          const h = await slackRead("user", "conversations.history", { channel, oldest: String((from - 60 * 864e5) / 1000), limit: 200, ...(cursor ? { cursor } : {}) });
          roots.push(...(h.messages || []));
          cursor = h.response_metadata && h.response_metadata.next_cursor;
        } while (cursor);
        const threads = roots.filter((x) => (!x.thread_ts || x.thread_ts === x.ts) && Math.max(Number(x.ts), Number(x.latest_reply || 0)) * 1000 >= from);
        progress(`${client.name}: ${threads.length} threads with activity`);
        for (const root of threads.sort((a, b) => Number(a.ts) - Number(b.ts))) {
          stats["Enterprise threads scanned"]++;
          const raw = root.reply_count ? ((await slackRead("user", "conversations.replies", { channel, ts: root.ts, limit: 200 })).messages || [root]) : [root];
          const { msgs, resets, who } = await ew.threadSides(raw, { people });
          const all = turns.toTurns(msgs);
          let carded = false;
          for (const t of all) {
            if (t.side !== "client" || t.firstTs < from) continue;
            const quote = t.msgs.map((x) => x.text).join(" ");
            if (esc.thanksOnly(quote)) continue; // as enterpriseWatch: no card or note for a thank-you with nothing to answer
            const prev = all[all.indexOf(t) - 1];
            cards.push({ at: t.firstTs, client: client.name, kind: prev && prev.side === "us" ? "followup" : "new", quote, note: carded });
            carded = true;
          }
          const where = `<#${channel}> [thread](${ew.linkTo(channel, root.ts, root.ts)})`;
          const r = await replayConversation({ messages: msgs, resets, from, deps: (msg) => ({
            valueOf: async () => ({ high: true, label: `${client.name} (Enterprise)`, valueBit: "", name: client.name }),
            read: (input) => read({ ...input, slack: true }),
            findEscalation: (o) => findEscalation({ threadMessages: [], searchSlack, ownChannel: DA, channels,
              customer: { emails: (client.emails || []).map((e) => e.email), names: client.aliases && client.aliases.length ? client.aliases : [client.name] }, before: msg.ts, ...o }),
          }) });
          await collect(r.events, { where, owner: [...who.values()].filter((x) => x.staff).map((x) => x.name).slice(0, 2).join(", ") || "", whoOf: async () => ({ high: true, label: `${client.name} (Enterprise)` }) }).push();
        }
      } catch (e) { stats.errors++; errors.push(`${client.name}: ${e.message}`); }
    }
  }

  if (errors.length) stats["first errors"] = errors.slice(0, 5).join(" | ");
  stats.mode = noAi ? "rules only (--no-ai: every turn 3 treated as unresolved)" : "full (Haiku read at each high-value turn 3)";
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, renderReport({ days, from, to: now, warnings, quiet, misses, cards, stats }));
  store.close();
  console.log(`${warnings.length} warnings, ${quiet.length} quiet turn 3s, ${misses.length} possible misses, ${cards.filter((c) => !c.note).length} Enterprise cards + ${cards.filter((c) => c.note).length} notes. Report: ${out}`);
  console.log(JSON.stringify(stats));
}

module.exports = { replayConversation, renderReport, throttled, serial };

if (require.main === module) {
  require("./env");
  main(process.argv.slice(2)).then(() => process.exit(0)).catch((e) => { console.error("replay failed:", e.stack || e.message); process.exit(1); });
}
