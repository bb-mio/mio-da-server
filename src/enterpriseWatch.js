// enterpriseWatch — the Enterprise clients' own Slack Connect channels (Brandon, 2026-11-05: "I am NOT
// seeing enterprise level escalations being brought to the digital assistant channel"). Mio Radar
// alerts on top-level posts only and the DA saw nothing, so a client's follow-up in a thread went
// unseen (Wayne Stiles, September: 13 days). This reads each channel with the user token (the bot
// isn't a member, and shouldn't be) and posts a card per conversation in the DA channel, plus the
// escalation warnings (src/escalationWatch.js).
//
// It NEVER writes to a client channel. Every Slack call goes through guard(): the user token may
// only read, and the bot may only write to the DA channel.
// Design: docs/plans/2026-11-05-escalation-watch-design.md (B).
const READS = new Set(["conversations.history", "conversations.replies", "users.info", "search.messages", "auth.test"]);

function guard(call, { daChannel, clientChannels }) {
  if (!daChannel || clientChannels.has(daChannel)) throw new Error("enterpriseWatch: the DA channel can't be a client channel");
  return async (as, method, params = {}) => {
    if (!READS.has(method)) {
      const ch = params.channel || params.channel_id;
      if (as !== "bot" || ch !== daChannel || clientChannels.has(ch)) throw new Error(`enterpriseWatch: blocked ${method} to ${ch || "no channel"} as ${as}`);
    }
    return call(as, method, params);
  };
}

// The real Slack call: GET for reads, POST JSON for writes. as = "user" | "bot".
function slackCall({ userToken = process.env.SLACK_USER_TOKEN, botToken = process.env.SLACK_BOT_TOKEN, fetchImpl = fetch } = {}) {
  return async (as, method, params = {}) => {
    const token = as === "user" ? userToken : botToken;
    const read = READS.has(method);
    const qs = read ? `?${new URLSearchParams(Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]))}` : "";
    const r = await fetchImpl(`https://slack.com/api/${method}${qs}`, {
      method: read ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, ...(read ? {} : { "Content-Type": "application/json; charset=utf-8" }) },
      body: read ? undefined : JSON.stringify(require("./slackClient").wellFormed(params)),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json();
    if (!j.ok) { const e = new Error(`Slack ${method}: ${j.error}`); e.slackError = j.error; throw e; }
    return j;
  };
}

const turns = require("./turns");
const esc = require("./escalationWatch");
const { etDay } = require("./autoRun");
const OUR_TEAM = process.env.SLACK_TEAM_ID || "T0J5WJFQT";
const WORKSPACE = "https://northresults.slack.com";
const RESOLVED = /^(white_check_mark|heavy_check_mark|ballot_box_with_check|white_tick|done)$/;
const ms = (ts) => Math.round(Number(ts) * 1000);
const linkTo = (ch, ts, root) => `${WORKSPACE}/archives/${ch}/p${String(ts).replace(".", "")}${root && root !== ts ? `?thread_ts=${root}&cid=${ch}` : ""}`;

// Who's who, through users.info (bot token): staff = our team, not a guest, not a bot.
// null when the lookup failed (the thread waits for the next pass).
function createPeople(call, ourTeam) {
  const cache = new Map();
  return async (id) => {
    if (!cache.has(id)) {
      const u = await call("bot", "users.info", { user: id }).then((r) => r.user || null).catch(() => null);
      if (!u) return null;
      cache.set(id, { staff: u.team_id === ourTeam && !u.is_restricted && !u.is_ultra_restricted && !u.is_bot,
        name: (u.profile && (u.profile.display_name || u.profile.real_name)) || u.real_name || u.name || "" });
    }
    return cache.get(id);
  };
}

function cardFor({ client, channel, kind, lastOurs, quote, link, valueLine }) {
  const head = `🏢 *${client.name}* (Enterprise) in <#${channel}>: ${kind === "new" ? "new conversation" : `follow-up after ${lastOurs || "our"} replied`}`;
  const text = `${head}${valueLine ? `\n${valueLine}` : ""}\n${esc.quoteOf(quote)}`.slice(0, 2900);
  return { text, blocks: [
    { type: "section", text: { type: "mrkdwn", text } },
    { type: "actions", elements: [
      { type: "button", style: "primary", text: { type: "plain_text", text: "🤖 Run DA", emoji: true }, action_id: "ent_run_da", value: link },
      { type: "button", text: { type: "plain_text", text: "Open in Slack", emoji: true }, action_id: "ent_open", url: link },
    ] },
  ] };
}

// A thread's raw Slack messages → sided messages, the people in it, and ✅ resets from our staff
// (shared with src/escalationReplay.js). Throws when a lookup fails.
async function threadSides(raw, { people, ourTeam = OUR_TEAM }) {
  const ids = new Set(), mentioned = new Set();
  for (const m of raw) {
    if (m.user && !(m.user_team && m.user_team !== ourTeam)) ids.add(m.user);
    for (const r of m.reactions || []) for (const u of r.users || []) ids.add(u);
    for (const x of String(m.text || "").matchAll(/<@([UW][A-Z0-9_]+)/g)) mentioned.add(x[1]);
  }
  const who = new Map();
  for (const id of ids) { const p = await people(id); if (!p) throw new Error(`couldn't look up ${id}`); who.set(id, p); }
  const staff = (u) => !!(who.get(u) || {}).staff;
  // @-mentions in their text become plain names, so a quoted message never pings anyone (and the
  // AI read sees names, not ids). A mention we can't look up shows as "@someone".
  const names = {};
  for (const id of mentioned) { const p = who.get(id) || (await people(id)); if (p && p.name) names[id] = p.name; }
  const msgs = raw.map((m) => ({ id: m.ts, ts: ms(m.ts), side: turns.sideOfSlack(m, { ourTeam, isStaff: staff }), text: esc.deMention(m.text || "", names), user: m.user }));
  const resets = raw.filter((m) => (m.reactions || []).some((r) => RESOLVED.test(r.name) && (r.users || []).some(staff))).map((m) => ms(m.ts) + 1);
  return { msgs, resets, who };
}

// One thread: cards for new client turns, then the escalation decision. Returns the posts made.
async function scanThread({ call, post, people, channel, client, root, init, store, ourTeam, daChannel, read, findEscalation, valueLine, log, test = false }) {
  const P = test ? "enttest" : "ent";
  const key = `${P}:${channel}:${root.ts}`;
  let st = {};
  try { st = JSON.parse(store.getMeta(key) || "{}"); } catch {}
  const seen = Number(st.seen || init);
  const raw = root.reply_count ? ((await call("user", "conversations.replies", { channel, ts: root.ts, limit: 200 })).messages || [root]) : [root];
  const { msgs, resets, who } = await threadSides(raw, { people, ourTeam });
  const all = turns.toTurns(msgs);
  let posts = 0;
  // A client turn is new when its first message is (compare Slack ts strings as numbers: exact, no ms rounding).
  for (const t of all.filter((x) => x.side === "client" && Number(x.id) > seen)) {
    const quote = t.msgs.map((m) => m.text).join("\n");
    if (esc.thanksOnly(quote)) continue; // a thank-you with nothing to answer: no card, no note (Brandon, 2026-11-06)
    const prev = all[all.indexOf(t) - 1];
    const kind = prev && prev.side === "us" ? "followup" : "new";
    const lastOurs = prev ? (who.get(prev.msgs[prev.msgs.length - 1].user) || {}).name : "";
    const link = linkTo(channel, t.id, root.ts);
    if (!st.card) {
      const card = cardFor({ client, channel, kind, lastOurs, quote, link, valueLine: await valueLine(client).catch(() => "") });
      const r = await post(test ? esc.testCopy(card, "the DA channel") : card, "enterprise card");
      st.card = r.ts;
      store.setMeta(key, JSON.stringify(st)); // a later failure in this pass must not post the card twice
    } else {
      await post({ text: `💬 *${client.name}* wrote again in <#${channel}>${kind === "followup" ? ` after ${lastOurs || "our"} reply` : ""} (<${link}|open>):\n${esc.quoteOf(quote)}`, thread_ts: st.card }, "enterprise reply");
    }
    posts++;
  }
  const d = await esc.decide({ messages: msgs, state: st, resets, log, deps: {
    valueOf: async () => ({ high: true, label: `${client.name} (Enterprise)`, valueBit: "", name: client.name }),
    read: (input) => read({ ...input, slack: true }, { log }), // no auto-reply label on Slack
    findEscalation: async (o) => findEscalation({
      threadMessages: st.card && st.card !== "dry" && !test ? ((await call("bot", "conversations.replies", { channel: daChannel, ts: st.card, limit: 200 })).messages || []) : [],
      customer: { emails: (client.emails || []).map((e) => e.email), names: client.aliases && client.aliases.length ? client.aliases : [client.name] }, ...o }),
  } });
  if (d.action) {
    const warning = esc.messageFor(d.action, { threadTs: st.card, ref: `${test ? "st" : "s"}:${channel}:${root.ts}`, ticket: false, escalate: !test });
    await post({ ...(test ? esc.testCopy(warning, "the card's thread in the DA channel") : warning), thread_ts: st.card }, `escalation ${d.action.kind}`);
    posts++;
  }
  // seen moves on either way (no card or note twice); escRetry makes the next pass decide again
  // after a failed value check or AI read.
  store.setMeta(key, JSON.stringify({ ...st, ...d.state, seen: Math.max(seen, ...raw.map((m) => Number(m.ts))), escRetry: !!d.retry }));
  return posts;
}

// One pass over the Enterprise channels. deps: call (raw Slack, guarded here), store, read
// (escalationRead.read), findEscalation (escalation.findEscalation with search deps), valueLine.
async function tick({ call, store, reg = require("./clientRegistry").load(), daChannel = process.env.SLACK_TICKET_CHANNEL || "C0BER0XHD2S", ourTeam = OUR_TEAM,
  env = process.env, now = new Date(), log = () => {}, read, findEscalation, valueLine = async () => "" }) {
  const m = esc.mode(env);
  if (m === "off") return { posts: 0 };
  const cr = require("./clientRegistry");
  const safe = guard(call, { daChannel, clientChannels: new Set(cr.clientChannelIds(reg)) });
  const people = createPeople(safe, ourTeam);
  const post = async (msg, what) => {
    if (m === "dry") { log(`[dry] ${what}: ${String(msg.text).replace(/\s+/g, " ").slice(0, 200)}`); return { ts: "dry" }; }
    const r = await safe("bot", "chat.postMessage", { unfurl_links: false, unfurl_media: false, ...msg, channel: daChannel });
    return { ts: r.ts };
  };
  const nowSec = now.getTime() / 1000;
  const test = m === "test", P = test ? "enttest" : "ent"; // test mode (posts to the DM given as daChannel) keeps its own state
  let posts = 0;
  for (const { channel, client } of cr.enterpriseChannels(reg)) {
    const init = Number(store.getMeta(`${P}:init:${channel}`) || 0);
    if (!init) { store.setMeta(`${P}:init:${channel}`, String(nowSec)); continue; } // first pass: start from now
    let history;
    try {
      history = await safe("user", "conversations.history", { channel, oldest: String(nowSec - Number(env.ENTERPRISE_LOOKBACK_DAYS || 60) * 86400), limit: 200 });
    } catch (e) {
      const day = etDay(now);
      if (store.getMeta(`${P}:readfail:${channel}`) !== day) { log(`enterprise watch: can't read ${client.name} (${channel}): ${e.slackError || e.message}`); store.setMeta(`${P}:readfail:${channel}`, day); }
      if (!store.getMeta(`${P}:readfail-noted:${channel}`)) {
        await post({ text: `⚠️ The Enterprise watch can't read <#${channel}> (${client.name}): ${e.slackError || e.message}. Its threads aren't being watched.` }, "read failure").catch(() => {});
        store.setMeta(`${P}:readfail-noted:${channel}`, "1");
      }
      continue;
    }
    const roots = (history.messages || []).filter((x) => !x.thread_ts || x.thread_ts === x.ts).sort((a, b) => Number(a.ts) - Number(b.ts));
    for (const root of roots) {
      let st = {};
      try { st = JSON.parse(store.getMeta(`${P}:${channel}:${root.ts}`) || "{}"); } catch {}
      const latest = Math.max(Number(root.ts), Number(root.latest_reply || 0));
      if (latest <= Number(st.seen || init) && !st.escRetry) continue;
      try { posts += await scanThread({ call: safe, post, people, channel, client, root, init, store, ourTeam, daChannel, read, findEscalation, valueLine, log, test }); }
      catch (e) { log(`enterprise watch: ${client.name} thread ${root.ts} skipped (${e.message})`); }
    }
  }
  return { posts };
}

module.exports = { guard, slackCall, READS, tick, createPeople, cardFor, threadSides, linkTo, OUR_TEAM };
