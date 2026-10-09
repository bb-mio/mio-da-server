"use strict";
// Ops publisher: this app's status message in #mio-agent-logs, its thread
// replies, and its Restart / Deploy latest buttons. The status engine
// (src/ops/engine.js, launchd com.mioda.ops) writes ~/.mioda-ops/status/<agent>.json
// every minute; this posts it once, then edits it. Started by one line in
// src/index.js with the DA's Bolt app (see start() at the bottom).
// Design: docs/plans/2026-10-06-air-github-backup-design.md (Part 3, revised 2026-10-07)

// ---- Shared core: identical in mio-da-server src/ops/publisher.js and
// ---- sales-advisor lib/ops-publisher.js. Change both.
const fs = require("fs");
const os = require("os");
const path = require("path");
const childProcess = require("child_process");

const TICK_MS = 60 * 1000;
const EDIT_EVERY_MS = 15 * 60 * 1000; // an unchanged message is still edited this often
const STALL_MS = 5 * 60 * 1000; // a status file older than this: the engine has stalled
const GONE = new Set(["message_not_found", "cant_update_message"]); // someone deleted it: post a new one
// Slack refuses these for the event itself, however often it's retried: set it aside.
const REFUSED = new Set(["msg_too_long", "no_text", "invalid_blocks", "invalid_blocks_format", "invalid_attachments", "too_many_attachments", "invalid_arguments"]);
// The reply's parent message is gone or its ts is invalid: retrying can't help,
// and it must not hold up the replies queued behind it.
const PARENT_GONE = /^(thread_not_found|message_not_found|invalid_thread_ts|invalid_ts)$/;
const SHA = /^[0-9a-f]{7,40}$/;
const RESTART_BUSY_MS = 60 * 1000; // a Restart press this soon after the last is the same restart

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const hhmm = (t) => new Date(t).toLocaleTimeString("en-US", { timeZone: "America/Toronto", hour: "numeric", minute: "2-digit" });
// Adapters throw an Error carrying Slack's error code as .error.
const slackError = (e) => (e && (e.error || (e.data && e.data.error))) || null;

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The deploy lock (mio-da-server src/ops/lock.js) counts only while its process
// lives and it was taken since the Air last booted; otherwise it's stale.
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
function liveLock(file) {
  const held = readJson(file);
  if (!held || !pidAlive(held.pid)) return null;
  const bootedAt = Date.now() - os.uptime() * 1000;
  return Date.parse(held.at) < bootedAt - 60000 ? null : held;
}

// The status text plus a line saying the engine stopped refreshing it.
function withStallLine(blocks, checkedAt) {
  const line = `⚠️ status engine stalled since ${Number.isFinite(checkedAt) ? hhmm(checkedAt) : "?"}`;
  let added = false;
  const out = blocks.map((b) => {
    if (added || !b || b.type !== "section" || !b.text) return b;
    added = true;
    return { ...b, text: { ...b.text, text: `${b.text.text}\n${line}` } };
  });
  return added ? out : [{ type: "section", text: { type: "mrkdwn", text: line } }, ...out];
}

// agent: this app's key ("da", "tme"). label: its launchd job, for Restart.
// slack(method, args): a Web API call that resolves to Slack's reply or throws.
// known: the apps that publish; adopt: also post events for any other agent
// in this app's own thread (the DA, for agents that don't publish yet).
function createPublisher({
  agent, label, slack,
  opsHome = process.env.OPS_HOME || path.join(os.homedir(), ".mioda-ops"),
  // When the Success Assistant gets its own publisher, add "success" here in
  // BOTH copies (mio-da-server src/ops/publisher.js, sales-advisor lib/ops-publisher.js).
  known = ["da", "tme"], adopt = false,
  home = os.homedir(),
  spawn = childProcess.spawn,
  now = Date.now,
  uid = process.getuid(),
  log = console.log,
} = {}) {
  if (!agent || !label || typeof slack !== "function") throw new Error("createPublisher needs agent, label and slack");
  const file = {
    status: (a) => path.join(opsHome, "status", `${a}.json`),
    message: (a) => path.join(opsHome, "messages", `${a}.json`),
    restart: path.join(opsHome, `restart-${agent}.json`),
    events: path.join(opsHome, "events"),
    deployLog: path.join(opsHome, "deploy.log"),
    deployLock: path.join(opsHome, "deploy.lock"),
  };
  const shown = (f) => (f.startsWith(`${home}/`) ? `~${f.slice(home.length)}` : f);
  const startedAt = now();

  // Each problem is logged once until a refresh works again (a bot that isn't
  // in the channel would otherwise log every minute).
  const warned = new Set();
  const warn = (where, e) => {
    const code = slackError(e) || (e && e.message) || String(e);
    if (warned.has(`${where}:${code}`)) return;
    warned.add(`${where}:${code}`);
    log(`${where}: ${code}${code === "not_in_channel" ? " (invite this app's bot to the channel: /invite)" : ""}`);
  };

  // The event spool, in the format of mio-da-server src/ops/events.js.
  let seq = 0;
  function emit(event) {
    const t = now();
    const e = { at: new Date(t).toISOString(), level: "info", ...event };
    fs.mkdirSync(file.events, { recursive: true, mode: 0o700 });
    seq += 1;
    const name = `${t}-${process.pid}-${String(seq).padStart(9, "0")}-${Math.random().toString(36).slice(2, 8)}.json`;
    const tmp = path.join(file.events, `.${name}`);
    fs.writeFileSync(tmp, JSON.stringify(e), { mode: 0o600 });
    fs.renameSync(tmp, path.join(file.events, name));
  }
  const publisherOf = (e) => e.publisher || e.agent;
  const isMine = (e) => publisherOf(e) === agent || (adopt && !known.includes(publisherOf(e)));
  // The thread an event goes in: its agent's, or ours for one we adopted.
  const threadOf = (e) => (known.includes(e.agent) ? e.agent : agent);
  // Oldest first, only this app's. A file that won't parse is renamed *.bad.
  function pendingEvents() {
    let names;
    try { names = fs.readdirSync(file.events).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort(); } catch { return []; }
    const out = [];
    for (const name of names) {
      const f = path.join(file.events, name);
      let event;
      try { event = JSON.parse(fs.readFileSync(f, "utf8")); } catch { try { fs.renameSync(f, `${f}.bad`); } catch {} continue; }
      if (event && event.agent && event.text && isMine(event)) out.push({ file: f, event });
    }
    return out;
  }

  // Post the status message once, then edit it when it changes, at least every
  // 15 minutes, and with a warning line when the engine has stalled.
  async function refresh({ force = false } = {}) {
    const st = readJson(file.status(agent));
    if (!st || !Array.isArray(st.blocks) || !st.channel) throw new Error(`no status file yet (${file.status(agent)}); is com.mioda.ops running?`);
    const t = now();
    const checkedAt = Number(st.checkedAt);
    const stalled = !(t - checkedAt < STALL_MS);
    const blocks = stalled ? withStallLine(st.blocks, checkedAt) : st.blocks;
    const hash = stalled ? `${st.hash}|stalled since ${checkedAt}` : st.hash;
    let msg = readJson(file.message(agent));
    if (!msg || !msg.ts || msg.channel !== st.channel) msg = null; // first post, or a new channel
    if (msg && !force && msg.hash === hash && t - (Number(msg.at) || 0) < EDIT_EVERY_MS) return { st, msg };
    const body = { channel: st.channel, text: st.text, blocks };
    if (msg) {
      try { await slack("chat.update", { ...body, ts: msg.ts }); } catch (e) {
        if (!GONE.has(slackError(e))) throw e;
        log(`status message ${msg.ts} is gone (${slackError(e)}); posting a new one`);
        msg = null;
      }
    }
    if (!msg) {
      const res = await slack("chat.postMessage", body);
      msg = { channel: st.channel, ts: res.ts };
      log(`posted the ${agent} status message in ${st.channel} (ts ${res.ts})`);
    }
    msg = { channel: msg.channel, ts: msg.ts, hash, at: t };
    writeJson(file.message(agent), msg);
    return { st, msg };
  }

  // This app's events as thread replies: under its own message, or under the
  // other app's for a down/up alert about it. An event whose thread doesn't
  // exist yet stays in the spool for a later run. Failures ping the people
  // who look after the agent, inside the thread: a reply is never also sent to
  // the channel (no reply_broadcast), so the channel holds only the status
  // messages (Brandon, 2026-10-09).
  async function drain(st, msg) {
    for (const { file: f, event } of pendingEvents()) {
      const owner = threadOf(event);
      const parent = owner === agent ? msg : readJson(file.message(owner));
      if (!parent || !parent.ts || parent.channel !== st.channel) continue;
      const fail = event.level === "fail";
      const ownerStatus = owner === agent ? st : readJson(file.status(owner));
      const ping = fail ? ((ownerStatus && ownerStatus.mentions) || []).map((u) => `<@${u}>`).join(" ") : "";
      try {
        await slack("chat.postMessage", {
          channel: st.channel, thread_ts: parent.ts,
          text: ping ? `${ping} ${event.text}` : String(event.text),
          unfurl_links: false, unfurl_media: false,
          ...(event.blocks ? { blocks: event.blocks } : {}),
          ...(event.attachments ? { attachments: event.attachments } : {}),
        });
      } catch (e) {
        const code = slackError(e);
        // Anything else (rate limit, network): stop, and retry next run in order.
        if (!REFUSED.has(code) && !PARENT_GONE.test(code || "")) throw e;
        log(`event ${path.basename(f)} ${REFUSED.has(code) ? "refused by Slack" : `has no thread to go in (${owner} message ${parent.ts})`} (${code}); set aside as .bad`);
        try { fs.renameSync(f, `${f}.bad`); } catch {}
        continue;
      }
      try { fs.unlinkSync(f); } catch {}
    }
  }

  async function cycle({ force = false } = {}) {
    let r;
    try { r = await refresh({ force }); } catch (e) { warn("status message", e); return; }
    try { await drain(r.st, r.msg); warned.clear(); } catch (e) { warn("thread replies", e); }
  }
  // Runs never overlap: the timer, a button press and startup take turns.
  let chain = Promise.resolve();
  const serial = (fn) => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };
  const tick = (opts) => serial(() => cycle(opts));
  let queued = false; // a timer tick waiting behind a slow one is enough
  const timerTick = () => { if (queued) return; queued = true; tick().finally(() => { queued = false; }); };

  // Detached: its own process group, so a restart of this app (launchd kills
  // the whole job) doesn't take it along. Minimal env: this process holds the
  // app's Slack tokens, and a deploy runs other repos' code.
  function spawnDetached(cmd, args, { logFile = null, onError = () => {}, onExit = () => {} } = {}) {
    let fd = null;
    try {
      if (logFile) { fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 }); fd = fs.openSync(logFile, "a", 0o600); }
      const out = fd === null ? "ignore" : fd;
      const env = { HOME: home, USER: process.env.USER || os.userInfo().username, PATH: `${home}/.local/node/bin:${home}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin` };
      const child = spawn(cmd, args, { cwd: home, detached: true, stdio: ["ignore", out, out], env });
      child.on("error", (e) => onError(e));
      child.on("exit", (code, signal) => onExit(code, signal));
      child.unref();
    } catch (e) { onError(e); } finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
  }

  // A Restart or Deploy latest press. Only the people in the status file's
  // `allowed` may press; anyone else gets an ephemeral "Not allowed".
  async function handleAction({ actionId, value, user, channel }) {
    const kind = { ops_restart: "restart", ops_deploy: "deploy" }[actionId];
    if (!kind) return false;
    let v = {};
    try { v = JSON.parse(value || "{}") || {}; } catch { v = {}; }
    const st = readJson(file.status(agent)) || {};
    const id = user && user.id;
    const name = String((user && (user.name || user.username)) || id || "someone");
    const who = esc(name);
    if (v.agent !== agent || !Array.isArray(st.allowed) || !st.allowed.includes(id)) {
      log(`button ${kind} refused for ${id || "?"}`);
      try { await slack("chat.postEphemeral", { channel: channel || st.channel, user: id, text: "Not allowed. These buttons only work for the people who look after this agent." }); }
      catch (e) { warn("ephemeral", e); }
      return true;
    }
    // A second press while the first is still under way is answered, not run.
    const busy = async (text) => {
      log(`button ${kind} by ${name}: ${text}`);
      try { await slack("chat.postEphemeral", { channel: channel || st.channel, user: id, text }); } catch (e) { warn("ephemeral", e); }
      return true;
    };
    if (kind === "restart") {
      const m = readJson(file.restart);
      const at = m ? Date.parse(m.at) : NaN;
      if (now() - at < RESTART_BUSY_MS) return busy(`Already in progress: a restart requested by ${esc(m.by || "someone")} ${Math.max(0, Math.round((now() - at) / 1000))} s ago.`);
    } else {
      const held = liveLock(file.deployLock);
      if (held) return busy(`Already in progress: a deploy is running (${esc(held.what || "deploy")}). Press again once it's done.`);
    }
    log(`button ${kind} pressed by ${name} (${id})`);
    await serial(async () => {
      if (kind === "restart") {
        emit({ agent, level: "info", text: `🔄 Restart requested by ${who}` });
        await cycle(); // posted before this process goes away
        writeJson(file.restart, { by: name, at: new Date(now()).toISOString() });
        // Runs from a child process event, after this press returned: never throws.
        const failed = (why) => {
          try { fs.unlinkSync(file.restart); } catch {}
          try { emit({ agent, level: "fail", text: `⚠️ Restart requested by ${who} didn't happen: ${esc(why)}` }); } catch (e) { log(`restart failed (${why}); not reported: ${e.message}`); }
          tick();
        };
        spawnDetached("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/${label}`], {
          onError: (e) => failed(e.message),
          onExit: (code) => { if (code) failed(`launchctl kickstart exit ${code}`); },
        });
        return;
      }
      const targets = v.targets && typeof v.targets === "object" ? v.targets : {};
      const repos = Array.isArray(st.repos) ? st.repos : [];
      const args = Object.entries(targets).filter(([r, sha]) => repos.includes(r) && SHA.test(String(sha))).map(([r, sha]) => `${r}@${sha}`);
      if (!args.length) emit({ agent, level: "info", text: `Nothing to deploy (pressed by ${who})` });
      else {
        emit({ agent, level: "info", text: `🚀 Deploy requested by ${who}` });
        // deploy.js reports its result to the spool; it restarts this app,
        // so the restarted publisher usually posts it. What it can't report:
        // ~/bin/deploy failing to start, or dying before deploy.js runs
        // (126/127: not executable / not found; or a signal). Runs from a
        // child process event, after this press returned: never throws.
        const failed = (why) => {
          try { emit({ agent, level: "fail", text: `⚠️ Deploy requested by ${who} didn't run (${esc(why)}); see ${shown(file.deployLog)} on the Air` }); } catch (e) { log(`deploy didn't run (${why}); not reported: ${e.message}`); }
          tick();
        };
        spawnDetached(path.join(home, "bin", "deploy"), [...args, "--by", name, "--via", "button"], {
          logFile: file.deployLog,
          onError: (e) => failed(e.message),
          onExit: (code, signal) => {
            if (signal) failed(`killed by ${signal}`);
            else if (code === 126 || code === 127) failed(`exit ${code}`);
          },
        });
      }
      await cycle({ force: true });
    });
    return true;
  }

  // First run: a restart this app asked for is reported back up, then the
  // message is posted or edited and the spool drained, then every minute.
  function start({ intervalMs = TICK_MS } = {}) {
    // Never in the way of the timer: a spool that can't be written costs the notice only.
    try {
      const m = readJson(file.restart);
      if (m) {
        const at = Date.parse(m.at);
        const secs = Number.isFinite(at) ? Math.max(1, Math.round((startedAt - at) / 1000)) : NaN;
        const by = esc(m.by || "someone");
        emit({ agent, level: "info", text: secs <= 600 ? `🟢 back up in ${secs} s (restarted by ${by})` : `🟢 back up (restart requested by ${by})` });
        try { fs.unlinkSync(file.restart); } catch {}
      }
    } catch (e) { log(`restart marker: ${e.message}`); }
    const first = tick({ force: true });
    const timer = setInterval(timerTick, intervalMs);
    if (timer.unref) timer.unref();
    return { first, stop: () => clearInterval(timer) };
  }

  return { start, tick, handleAction, refresh, drain, emit, pendingEvents };
}
// ---- End of the shared core.

// The DA's side. src/index.js, right after `await boltApp.start();`:
//   require("./ops/publisher").start({ app: boltApp, log })
// Posts with its own Web API client: Bolt's retries a failed call for up to
// half an hour, which would hold up every later edit; this one fails fast and
// the next minute retries. Adopts events for agents that don't publish yet.
function start({ app, agent = "da", label = "com.mioda.server", log = console.log, slack = null, intervalMs, ...opts } = {}) {
  let call = slack;
  if (!call) {
    const { WebClient } = require("@slack/web-api");
    const web = new WebClient((app.client && app.client.token) || process.env.SLACK_BOT_TOKEN, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 20000 });
    call = async (method, args) => {
      try { return await web.apiCall(method, args); } catch (e) {
        const err = new Error(`${method}: ${slackError(e) || e.message}`);
        err.error = slackError(e);
        throw err;
      }
    };
  }
  const pub = createPublisher({ agent, label, slack: call, adopt: true, log: (m) => log(`[ops] ${m}`), ...opts });
  app.action(/^ops_(restart|deploy)$/, async ({ ack, body, action }) => {
    await ack();
    try { await pub.handleAction({ actionId: action.action_id, value: action.value, user: body.user, channel: body.channel && body.channel.id }); }
    catch (e) { log(`[ops] button failed: ${e.message}`); }
  });
  const run = pub.start({ intervalMs });
  log("[ops] publisher started: status message and thread replies for #mio-agent-logs");
  return { ...pub, ...run };
}

module.exports = { createPublisher, withStallLine, start };
