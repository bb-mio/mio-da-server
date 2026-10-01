// escalationThreads — the Slack threads where a Jira issue was raised, for a deployed key
// that has no HubSpot ticket (Brandon, 2026-10-01). Enterprise clients report in their
// Slack Connect channel (#8-mio-<customer>), support talks it over in the support group
// DM (where Mio Radar posts VIP alerts) and escalates in the Escalate-button channels.
// None of that reaches HubSpot, so without this a fix for Wayne Stiles' SRCH-7693 would
// ship with nobody told.
//
// Search is the only map: Jira keeps no remote links or Slack URLs (checked SRCH-7665,
// 7691, 7693). Raw hits are mostly dev chatter, bot posts and deploy announcements, so
// only escalation places count, and a thread's raiser is its root author.

const WORKSPACE = "https://northresults.slack.com";
const SUPPORT_GROUP_DM = process.env.SUPPORT_GROUP_DM || "C0C0G02JUVD";
const MAX_THREADS = 3;
// Engineering's own "pushed to production" round-ups mention every key; they are not
// where an issue was raised.
const DEPLOY_NOTE = /\b(pushed|deployed|released|shipped)\b[^.\n]{0,40}\bproduction\b|\blive (in|on) production\b/i;

const threadUrl = (channel, ts) => `${WORKSPACE}/archives/${channel}/p${String(ts).replace(".", "")}`;

// Pure: search matches → escalation threads, earliest mention first.
//   escalationChannels: Set of internal channel ids (the Escalate-button targets)
//   isPerson(userId): true for a human (bots and the DA's own posts are skipped)
function pickThreads(matches, { escalationChannels, isPerson = () => true, max = MAX_THREADS } = {}) {
  const byThread = new Map();
  for (const m of matches || []) {
    const ch = m.channel || {};
    const kind = ch.is_ext_shared ? "client" : ch.id === SUPPORT_GROUP_DM ? "group" : escalationChannels.has(ch.id) ? "escalation" : null;
    if (!kind || !m.user || !isPerson(m.user) || DEPLOY_NOTE.test(m.text || "")) continue;
    const rootTs = (String(m.permalink || "").match(/thread_ts=([\d.]+)/) || [])[1] || m.ts;
    const k = `${ch.id}/${rootTs}`;
    const prev = byThread.get(k);
    if (!prev || Number(m.ts) < Number(prev.firstTs)) {
      byThread.set(k, { channel: ch.id, channelName: ch.name || "", kind, rootTs, firstTs: m.ts, mentioner: m.user, url: threadUrl(ch.id, rootTs) });
    }
  }
  return [...byThread.values()].sort((a, b) => Number(a.firstTs) - Number(b.firstTs)).slice(0, max);
}

// IO: search the key, pick the threads, and name each one's raiser (the root author
// when that's one of us, else whoever first mentioned the key).
function createEscalationFinder({ userToken = process.env.SLACK_USER_TOKEN, botToken = process.env.SLACK_BOT_TOKEN, http = require("axios"), log = () => {} } = {}) {
  const { escalateTargets } = require("./escalate");
  const escalationChannels = new Set(escalateTargets().map((c) => c.id));
  const U = { headers: { Authorization: `Bearer ${userToken}` }, timeout: 20000 };
  const B = { headers: { Authorization: `Bearer ${botToken}` }, timeout: 20000 };
  const people = new Map();
  let ourTeam = null;

  async function person(id) {
    if (!people.has(id)) {
      if (!ourTeam) ourTeam = (await http.get("https://slack.com/api/auth.test", B)).data.team_id;
      const u = ((await http.get("https://slack.com/api/users.info", { ...B, params: { user: id } })).data || {}).user || {};
      people.set(id, { human: !u.is_bot && id !== "USLACKBOT" && !u.deleted, staff: u.team_id === ourTeam && !u.is_stranger, name: (u.profile && (u.profile.first_name || u.profile.display_name)) || u.real_name || u.name || id });
    }
    return people.get(id);
  }

  async function threadsFor(key) {
    const r = await http.get("https://slack.com/api/search.messages", { ...U, params: { query: `"${key}"`, count: 50, sort: "timestamp", sort_dir: "asc" } });
    if (!r.data.ok) throw new Error(`Slack search: ${r.data.error}`);
    const matches = (r.data.messages && r.data.messages.matches) || [];
    for (const m of matches) if (m.user) await person(m.user).catch(() => null);
    const threads = pickThreads(matches, { escalationChannels, isPerson: (id) => !!(people.get(id) || {}).human });
    for (const t of threads) {
      const root = await http.get("https://slack.com/api/conversations.replies", { ...U, params: { channel: t.channel, ts: t.rootTs, limit: 1 } })
        .then((x) => ((x.data.messages || [])[0]) || null).catch(() => null);
      const rootAuthor = root && root.user ? await person(root.user).catch(() => null) : null;
      const raiserId = rootAuthor && rootAuthor.human && rootAuthor.staff ? root.user : t.mentioner;
      const raiser = await person(raiserId).catch(() => null);
      t.raiser = raiser && raiser.staff ? { id: raiserId, name: raiser.name } : null; // never tag a client
      t.raisedAt = root ? root.ts : t.firstTs;
    }
    return threads;
  }

  // Only the internal escalation channels get a reply, and only where the DA bot is a
  // member. Never a client's Slack Connect channel (internal Jira keys, customer-visible)
  // and never the group DM (the bot isn't in it).
  const membership = new Map();
  async function canReply(t) {
    if (t.kind !== "escalation") return false;
    if (!membership.has(t.channel)) {
      // The bot token has no channels:read, so conversations.info answers missing_scope;
      // a one-message history read succeeds exactly when the bot is in the channel.
      const h = await http.get("https://slack.com/api/conversations.history", { ...B, params: { channel: t.channel, limit: 1 } }).then((x) => x.data).catch(() => ({}));
      membership.set(t.channel, !!h.ok);
    }
    return membership.get(t.channel);
  }

  async function reply(t, text) {
    const r = await http.post("https://slack.com/api/chat.postMessage", { channel: t.channel, thread_ts: t.rootTs, text, unfurl_links: false, unfurl_media: false }, B);
    if (!r.data.ok) throw new Error(`Slack post: ${r.data.error}`);
    return r.data.ts;
  }

  return { threadsFor, canReply, reply };
}

module.exports = { pickThreads, createEscalationFinder, DEPLOY_NOTE, SUPPORT_GROUP_DM };
