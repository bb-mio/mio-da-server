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

module.exports = { guard, slackCall, READS };
