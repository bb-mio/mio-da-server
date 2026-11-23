"use strict";
// slackWatchdog: keeps the DA's Slack Socket Mode connections alive and makes sure no @mention
// of the DA goes unanswered. Brandon, 2026-11-23: "There needs to be a self healing thing when
// this happens, considering I have the Air running 24/7."
//
// What happened (2026-11-23, 19:13Z): a network blip left the DA's Socket Mode connection dead
// with nothing logged. @slack/socket-mode 2.0.7 treats a network error from apps.connections.open
// during a reconnect as unrecoverable and stops retrying, and Bolt logs only errors. The process
// stayed up, so launchd never restarted it, and two @mentions (19:33Z, 19:44Z) were lost.
//
// Two checks, in the server process:
// 1. Connection, every 30 s, for every Socket Mode bot: a socket that isn't OPEN for 90 s is
//    reconnected in-process. Still down after 10 min while Slack's API answers and no worker is
//    running: the server exits and launchd restarts it (at most once an hour).
// 2. Mentions, every 3 min, for the DA bot: read the channels people @mention it in. A human
//    @mention older than 2 min (and under 6 h) that the socket never delivered, with no DA reply
//    after it, means the connection is deaf even if it looks open: reconnect, then answer it
//    through the normal handler. A record of handled mentions, shared with the live handler,
//    means each one runs once. Posts go in the DA's thread in #mio-agent-logs.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const MIN = 60 * 1000;
const DEFAULTS = {
  checkMs: 30 * 1000,
  healAfterMs: 90 * 1000,
  escalateAfterMs: 10 * MIN,
  restartCooldownMs: 60 * MIN,
  auditEveryMs: 3 * MIN,
  graceMs: 2 * MIN,
  lookbackMs: 6 * 60 * MIN,
  parentDays: 10,
  deafHealCooldownMs: 5 * MIN,
};
// Where people @mention the DA (from the server log, 2026-07 to 2026-11); more are learned.
const SEED_CHANNELS = ["C0BER0XHD2S", "C0BSYL2K54Z", "C09RU3EAJCF", "C069EHJBV8W", "C0AV346L10V", "C0BTQP0RTSP"];
const HEALTH = () => process.env.SLACK_HEALTH_FILE || path.join(__dirname, "..", "data", "slack-health.json");

const fmtDur = (ms) => (ms < 2 * MIN ? `${Math.round(ms / 1000)}s` : ms < 120 * MIN ? `${Math.round(ms / MIN)} min` : `${(ms / 3600000).toFixed(1)} h`);
const etTime = (ts) => `${new Date(Number(ts) * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })} ET`;

function withTimeout(p, ms, what) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms); if (t.unref) t.unref(); });
  return Promise.race([Promise.resolve(p), timeout]).finally(() => clearTimeout(t));
}

const socketOf = (app) => (app && app.receiver && app.receiver.client) || null;
function isOpen(sock) {
  try { return Boolean(sock && sock.websocket && sock.websocket.isActive()); } catch { return false; }
}
function workersBusy() {
  try { execFileSync("pgrep", ["-f", "src/(draftWorker|askWorker|engineerWorker)\\.js"], { stdio: "ignore" }); return true; } catch { return false; }
}

// ---- mentions the DA has taken on (live or replayed), kept in the store's meta table ----
function mentionGuard({ store, now = Date.now, seed = SEED_CHANNELS } = {}) {
  const get = (k) => { try { return store && store.getMeta ? store.getMeta(k) : undefined; } catch { return undefined; } };
  const set = (k, v) => { try { if (store && store.setMeta) store.setMeta(k, v); } catch {} };
  const key = (ch, ts) => `mseen:${ch}:${ts}`;
  const mem = new Set();
  // Mentions from before the first start aren't checked (nothing was recorded for them).
  let since = Number(get("mseen_since"));
  if (!Number.isFinite(since) || since <= 0) { since = now() / 1000; set("mseen_since", String(since)); }
  const learned = new Set();
  try { for (const c of JSON.parse(get("mention_channels") || "[]")) learned.add(c); } catch {}
  const g = {
    since: () => since,
    seen: (ch, ts) => mem.has(key(ch, ts)) || Boolean(get(key(ch, ts))),
    mark(ch, ts) { mem.add(key(ch, ts)); set(key(ch, ts), String(Math.round(now() / 1000))); },
    learn(ch) {
      if (!ch || !/^[CG]/.test(ch) || learned.has(ch)) return;
      learned.add(ch);
      set("mention_channels", JSON.stringify([...learned]));
    },
    channels: () => [...new Set([...seed, ...learned])],
    // Wrap the Bolt app_mention handler: a mention that arrives twice (a Slack retry after a
    // replay, or a replay after a late delivery) runs once.
    wrap: (handler) => async (args) => {
      const e = args && args.event;
      if (e && e.channel && e.ts) {
        if (g.seen(e.channel, e.ts)) return undefined;
        g.mark(e.channel, e.ts);
        g.learn(e.channel);
      }
      return handler(args);
    },
  };
  return g;
}

// What daMention itself would act on: a person's message (not a bot's, not an edit) tagging the DA.
const isHumanMention = (m, tag) => Boolean(m && m.user && typeof m.text === "string" && m.text.includes(tag) && !m.bot_id && !m.subtype && !m.edited);

function mentionAudit({ web, bot, guard, replay, onMissed = async () => {}, log = () => {}, now = Date.now, opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  const threads = new Map(); // "channel:parentTs" -> { lr, done }: skip refetching an unchanged thread
  let me = null, running = false;

  async function history(ch, t) {
    const out = [];
    let cursor;
    do {
      const r = await web.conversations.history({ channel: ch, oldest: String(t - o.parentDays * 86400), limit: 200, cursor });
      out.push(...(r.messages || []));
      cursor = r.response_metadata && r.response_metadata.next_cursor;
    } while (cursor && out.length < 1000);
    return out;
  }

  async function run() {
    if (running) return { skipped: true };
    running = true;
    try {
      if (!me) me = await bot();
      const tag = `<@${me.user_id}>`;
      const byDa = (y) => y.user === me.user_id || (me.bot_id && y.bot_id === me.bot_id);
      const t = now() / 1000;
      const from = Math.max(t - o.lookbackMs / 1000, guard.since());
      const to = t - o.graceMs / 1000;
      const missed = [];
      for (const ch of guard.channels()) {
        let msgs;
        try { msgs = await history(ch, t); } catch (e) { log(`[slack-watch] mentions: can't read ${ch}: ${(e.data && e.data.error) || e.message}`); continue; }
        for (const m of msgs) {
          const k = `${ch}:${m.ts}`;
          const lr = m.latest_reply || null;
          const topCand = isHumanMention(m, tag) && Number(m.ts) >= from && Number(m.ts) <= to && !guard.seen(ch, m.ts);
          const active = Boolean(m.reply_count) && Number(lr) >= from;
          const c = threads.get(k);
          if (!topCand && !(active && (!c || c.lr !== lr || !c.done))) {
            if (c && Number(c.lr || m.ts) < from) threads.delete(k);
            continue;
          }
          let thread = [m];
          if (m.reply_count) {
            try {
              const r = await web.conversations.replies({ channel: ch, ts: m.ts, oldest: String(Math.floor(from) - 1), limit: 200 });
              thread = [m, ...(r.messages || []).filter((x) => x.ts !== m.ts)];
            } catch (e) { log(`[slack-watch] mentions: can't read thread ${k}: ${(e.data && e.data.error) || e.message}`); continue; }
          }
          let done = true;
          for (const x of thread) {
            const ts = Number(x.ts);
            if (!isHumanMention(x, tag) || ts < from || guard.seen(ch, x.ts)) continue;
            if (ts > to) { done = false; continue; } // too fresh: the socket may still deliver it
            if (thread.some((y) => Number(y.ts) > ts && byDa(y))) continue; // the DA already replied after it
            missed.push({ channel: ch, msg: x });
          }
          threads.set(k, { lr, done });
        }
      }
      if (missed.length) {
        missed.sort((a, b) => Number(a.msg.ts) - Number(b.msg.ts));
        try { await onMissed(missed); } catch (e) { log(`[slack-watch] mentions: onMissed failed: ${e.message}`); }
        for (const { channel, msg } of missed) {
          try { await replay(channel, msg); log(`[slack-watch] answered a missed @mention in ${channel} at ${msg.ts}`); } catch (e) { log(`[slack-watch] replay ${channel} ${msg.ts} failed: ${e.message}`); }
        }
      }
      return { missed: missed.length };
    } finally {
      running = false;
    }
  }
  return { run };
}

// ---- the connection watchdog ----
function createWatchdog({ log = () => {}, alert = () => {}, store = null, now = Date.now, busy = workersBusy, exit = (code) => process.exit(code), timers = true, opts = {} } = {}) {
  const o = { ...DEFAULTS, ...opts };
  const apps = [];
  const audits = [];
  let timer = null, ticking = false, lastAuditAt = 0;
  const getMeta = (k) => { try { return store && store.getMeta ? store.getMeta(k) : undefined; } catch { return undefined; } };
  const setMeta = (k, v) => { try { if (store && store.setMeta) store.setMeta(k, v); } catch {} };

  function add(name, app, { slackUp } = {}) {
    const sock = socketOf(app);
    if (!sock) { log(`[slack-watch] ${name}: no Socket Mode client, not watched`); return null; }
    const a = { name, sock, slackUp: slackUp || (async () => { await app.client.auth.test(); return true; }), downSince: null, healed: false, healing: false, lastHealAt: 0, heals: 0 };
    apps.push(a);
    if (timers && !timer) { timer = setInterval(() => { tick().catch((e) => log(`[slack-watch] tick failed: ${e.message}`)); }, o.checkMs); if (timer.unref) timer.unref(); }
    return a;
  }
  const get = (name) => apps.find((a) => a.name === name) || null;

  async function heal(a, why) {
    if (a.healing) return false;
    a.healing = true; a.lastHealAt = now(); a.heals++;
    try {
      try { await withTimeout(a.sock.disconnect(), 10000, "disconnect"); } catch (e) { log(`[slack-watch] ${a.name}: disconnect: ${e.message}`); }
      await withTimeout(a.sock.start(), 30000, "reconnect");
      a.healed = true;
      log(`[slack-watch] ${a.name}: reconnected (${why})`);
      return true;
    } catch (e) {
      log(`[slack-watch] ${a.name}: reconnect failed (${why}): ${e.message}`);
      return false;
    } finally {
      a.healing = false;
    }
  }

  async function escalate(a, down) {
    const last = Number(getMeta("slackwatch_restart_at")) || 0;
    if (now() - last < o.restartCooldownMs) return heal(a, `down ${fmtDur(down)}; restarted ${fmtDur(now() - last)} ago, so trying in-process`);
    let up = false;
    try { up = await withTimeout(a.slackUp(), 15000, "Slack API check"); } catch {}
    if (!up) return heal(a, `down ${fmtDur(down)}; Slack's API isn't answering either, so a restart wouldn't help`);
    if (busy()) return heal(a, `down ${fmtDur(down)}; waiting for running workers before restarting`);
    alert("fail", `[DA] Slack connection (${a.name}) has been down ${fmtDur(down)} and won't reconnect, so the DA server is restarting itself.`);
    setMeta("slackwatch_restart_at", String(now()));
    log(`[slack-watch] ${a.name}: down ${fmtDur(down)}, restarting the server`);
    exit(1);
    return false;
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      for (const a of apps) {
        const t = now();
        if (isOpen(a.sock)) {
          if (a.downSince && a.healed) {
            alert("info", `[DA] Slack connection (${a.name}) was down ${fmtDur(t - a.downSince)} and is reconnected.`);
            log(`[slack-watch] ${a.name}: back after ${fmtDur(t - a.downSince)}`);
          }
          a.downSince = null; a.healed = false;
          continue;
        }
        if (!a.downSince) { a.downSince = t; continue; }
        const down = t - a.downSince;
        if (down >= o.escalateAfterMs) await escalate(a, down);
        else if (down >= o.healAfterMs) await heal(a, `down ${fmtDur(down)}`);
      }
      if (audits.length && now() - lastAuditAt >= o.auditEveryMs) {
        lastAuditAt = now();
        for (const au of audits) { try { await au.run(); } catch (e) { log(`[slack-watch] mention check failed: ${e.message}`); } }
      }
      if (timers) writeHealth();
    } finally {
      ticking = false;
    }
  }

  function writeHealth() {
    try {
      const body = { at: new Date(now()).toISOString(), apps: apps.map((a) => ({ name: a.name, open: isOpen(a.sock), downSince: a.downSince ? new Date(a.downSince).toISOString() : null, heals: a.heals })) };
      fs.writeFileSync(`${HEALTH()}.tmp`, JSON.stringify(body, null, 2) + "\n");
      fs.renameSync(`${HEALTH()}.tmp`, HEALTH());
    } catch {}
  }

  // Missed mentions on bot `name`: reconnect its socket (once per 5 min) and say so.
  function onMissed(name) {
    return async (missed) => {
      const a = get(name);
      const reconnect = a && now() - a.lastHealAt >= o.deafHealCooldownMs;
      const ok = reconnect ? await heal(a, `${missed.length} @mention(s) never arrived`) : false;
      const n = missed.length, it = n === 1 ? "it" : "them";
      const where = missed.slice(0, 5).map((m) => `<#${m.channel}> ${etTime(m.msg.ts)}`).join(", ") + (n > 5 ? `, +${n - 5} more` : "");
      alert("info", `[DA] Slack didn't deliver ${n} @mention${n === 1 ? "" : "s"} to the DA (${where}). ${ok ? `Reconnected its Slack connection; answering ${it} now.` : `Its connection was already reconnected in the last few minutes; answering ${it} now.`}`);
    };
  }

  function audit({ name, web, bot, guard, replay }) {
    audits.push(mentionAudit({ web, bot, guard, replay, onMissed: onMissed(name), log, now, opts: o }));
  }

  return { add, get, heal, tick, audit, onMissed, stop: () => { if (timer) clearInterval(timer); timer = null; } };
}

module.exports = { createWatchdog, mentionGuard, mentionAudit, isHumanMention, SEED_CHANNELS, DEFAULTS };
