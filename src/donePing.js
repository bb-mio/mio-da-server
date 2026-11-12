// Ping whoever started a DA run once it's done (Brandon, 2026-11-12: "Can we have the Mio DA Finished
// messages ping the user who invoked it"). The status line ("✅ Mio DA finished") is edited in place,
// and Slack never notifies on an edit, so this is a short new message at the end of the thread, where
// the findings are. Not for automatic runs (no person), private answers, DMs (every message there
// notifies already), failed or cancelled runs.
function pingDone({ userId, channel, thread_ts, code, cancelled = null, ephemeral = false }, { post = null, log = () => {} } = {}) {
  if (!userId || !/^U[A-Z0-9]+$/.test(userId) || !channel || /^D/.test(channel) || !thread_ts || code !== 0 || cancelled || ephemeral) return Promise.resolve(false);
  const send = post || ((m) => require("./slackClient").createSlackClient({ channel: m.channel }).post({ thread_ts: m.thread_ts, text: m.text, unfurl: false }));
  return Promise.resolve()
    .then(() => send({ channel, thread_ts, text: `✅ <@${userId}> Mio DA finished: findings above.` }))
    .then(() => true)
    .catch((e) => { log(`done ping failed: ${(e.data && e.data.error) || e.message}`); return false; });
}

module.exports = { pingDone };
