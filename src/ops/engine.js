"use strict";
// Status engine (launchd com.mioda.ops). Every minute it snapshots each agent
// in ORDER, renders its status message and writes ~/.mioda-ops/status/<agent>.json.
// Each app posts and edits its own message from that file (src/ops/publisher.js
// in the DA, lib/ops-publisher.js in sales-advisor), so this process holds no
// Slack token. It also raises the down and back-up alerts, which the down
// app's watcher posts in the down app's thread.
// Design: docs/plans/2026-10-06-air-github-backup-design.md (Part 3, revised 2026-10-07)
const path = require("path");
const events = require("./events");
const lcReal = require("./launchctl");
const { liveHolder } = require("./lock");
const { AGENTS, ORDER, mentionsFor } = require("./repos");
const { gather, snapshotAgent, renderAgent, renderHash, dur } = require("./status");
const { paths, readJson, writeJson } = require("./paths");

const CHANNEL = process.env.OPS_CHANNEL || "C0C71HWMYP7"; // #mio-agent-logs
const INTERVAL_MS = 60 * 1000;
const log = (m) => console.log(new Date().toISOString(), "[ops-engine]", m);

const freshState = () => ({ levels: {}, downRuns: {}, downSince: {} });

// Down must be seen on two checks in a row (a deploy restart takes a few
// seconds), and is never announced while a live deploy holds the lock. The
// outage is timed from the first failed check. Every notice goes in the
// agent's own thread, posted by its watcher: a down or stopped app can't post.
function noteTransition(state, key, snap, { deployRunning = false, emit = events.emit, now = Date.now() } = {}) {
  const a = AGENTS[key] || {};
  const say = (level, text) => {
    try { emit({ agent: key, publisher: a.watcher || key, level, text }); } catch (e) { log(`${key}: alert not written: ${e.message}`); }
  };
  const prev = state.levels[key];
  if (snap.level === "down") {
    state.downRuns[key] = (state.downRuns[key] || 0) + 1;
    if (!Number.isFinite(state.downSince[key])) state.downSince[key] = now;
    if (state.downRuns[key] >= 2 && prev !== "down" && !deployRunning) {
      state.levels[key] = "down";
      say("fail", `🔴 ${snap.title} is down: ${snap.reason || "see its status message"}`);
    }
    return;
  }
  state.downRuns[key] = 0;
  // Stopped = disabled in launchd: there's no Stop button, so someone did it over SSH.
  if (snap.level === "stopped") {
    if (prev !== undefined && prev !== "stopped") say("info", `⏸️ ${snap.title} was stopped (not via Slack); its status message is frozen until it starts again`);
  } else if (prev === "stopped") {
    say("info", `▶️ ${snap.title} is running again`);
  } else if (prev === "down") {
    const was = state.downSince[key];
    say("info", `🟢 ${snap.title} is back up${Number.isFinite(was) ? ` (down ${dur(now - was)})` : ""}`);
  }
  delete state.downSince[key];
  state.levels[key] = snap.level;
}

// A deploy holds the lock only while its process lives (lock.js's judgement:
// a dead pid, or a lock taken before the Air booted, is stale and doesn't count).
const deployLocked = () => Boolean(liveHolder(paths().DEPLOY_LOCK));

// One status file: everything an app's publisher needs, so the apps carry no
// permission or ping config of their own.
function statusDoc(key, snap, r, now) {
  const a = AGENTS[key];
  return {
    agent: key, title: snap.title, channel: CHANNEL,
    text: r.text, blocks: r.blocks, hash: renderHash(r),
    level: snap.level, reason: snap.reason, checkedAt: now,
    allowed: a.allowed, watcher: a.watcher || null, mentions: mentionsFor(key), repos: a.repos || [],
  };
}

// One pass over every agent. launchd's disabled list is read once; each agent
// is gathered, judged and written on its own, so one bad agent never blanks
// the others. Returns the agents whose status file was written.
function tick(state, { now = Date.now(), lc = lcReal, emit = events.emit, gatherFn = gather, deployRunning = deployLocked } = {}) {
  let disabled;
  try { disabled = lc.disabledSet(); } catch (e) { log(`launchd disabled list: ${e.message}`); disabled = new Set(); }
  const written = [];
  for (const key of ORDER) {
    try {
      const snap = snapshotAgent(key, gatherFn(key, { lc, disabled }), now);
      noteTransition(state, key, snap, { deployRunning: deployRunning(), emit, now });
      writeJson(path.join(paths().STATUS_DIR, `${key}.json`), statusDoc(key, snap, renderAgent(snap), now));
      written.push(key);
    } catch (e) { log(`${key}: ${e.stack || e.message}`); }
  }
  try { writeJson(paths().ENGINE_STATE, state); } catch (e) { log(`engine state not saved: ${e.message}`); }
  return written;
}

function loadState() {
  const saved = readJson(paths().ENGINE_STATE, {});
  const s = freshState();
  for (const k of Object.keys(s)) if (saved && saved[k] && typeof saved[k] === "object") s[k] = saved[k];
  return s;
}

module.exports = { noteTransition, statusDoc, tick, loadState, deployLocked, CHANNEL };

// launchd: node src/ops/engine.js
if (require.main === module) {
  const state = loadState();
  log(`started; writing ${paths().STATUS_DIR}/{${ORDER.join(",")}}.json every ${INTERVAL_MS / 1000} s for ${CHANNEL}`);
  const loop = () => { try { tick(state); } catch (e) { log(`tick: ${e.stack || e.message}`); } };
  loop();
  setInterval(loop, INTERVAL_MS);
}
