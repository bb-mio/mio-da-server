"use strict";
// The four Air repos and how each deploys. Paths are the Air's layout.
const os = require("os");
const path = require("path");
const HOME = process.env.HOME || os.homedir();

// restart: launchd jobs to restart after a deploy. `when` limits a job to deploys
// that touched matching paths; `last` restarts after the result is reported
// (the status engine, which holds no Slack token, restarting onto new code).
const REPOS = {
  "mio-da-server": {
    path: path.join(HOME, "mio-da-server"), agent: "da", live: false,
    test: { cmd: "npm", args: ["test"] },
    restart: [
      { label: "com.mioda.server" },
      { label: "com.mioda.dashboard", when: /^dashboard\// },
      { label: "com.mioda.egress", when: /^egress-proxy\// },
      { label: "com.mioda.ops", when: /^src\/ops\//, last: true },
    ],
  },
  "sales-advisor": {
    path: path.join(HOME, "sales-advisor"), agent: "tme", live: true,
    test: { cmd: "npm", args: ["test"] },
    restart: [{ label: "com.mioda.sales-advisor" }],
  },
  "nova-tools": { path: path.join(HOME, "nova-tools"), agent: "da", live: false, test: null, restart: [] },
  "mio-unsubscribe": {
    path: path.join(HOME, "mio-unsubscribe"), agent: "da", live: false, test: null,
    restart: [{ label: "com.mioda.unsub-receiver" }, { label: "com.mioda.unsub-worker" }],
  },
};

const ids = (v, d) => String(v || d).split(",").map((s) => s.trim()).filter(Boolean);
// The status engine (com.mioda.ops) reads these from its own environment and
// writes them into each status file, so the apps carry no permission config.
// Rashid (U252RG108) joins later: add OPS_TME_IDS to launchd/com.mioda.ops.plist's
// EnvironmentVariables, copy it to ~/Library/LaunchAgents, then
// `launchctl bootout gui/502/com.mioda.ops` and
// `launchctl bootstrap gui/502 ~/Library/LaunchAgents/com.mioda.ops.plist`
// (kickstart does NOT re-read the plist).
const ADMINS = ids(process.env.OPS_ADMIN_IDS, "U07EHN238HZ"); // Brandon
const TME_USERS = ids(process.env.OPS_TME_IDS, "");
const DA_HB = path.join(HOME, "mio-da-server", "data", "heartbeat.json");

// One status message per agent in #mio-agent-logs, posted and edited by the
// agent's own app (src/ops/publisher.js, sales-advisor lib/ops-publisher.js)
// from the status file the engine writes (src/ops/engine.js).
// watcher: the app that posts this agent's down and back-up alerts, in this
// agent's thread (a down app can't post its own).
// detail "full" = log tails and test output in thread replies (TME only: Rashid
// is in the channel and DA logs can include ticket content).
const AGENTS = {
  da: {
    title: "Mio DA",
    repos: ["mio-da-server", "nova-tools", "mio-unsubscribe"],
    services: ["com.mioda.server", "com.mioda.dashboard", "com.mioda.egress", "com.mioda.ollama", "com.mioda.unsub-receiver", "com.mioda.unsub-worker"],
    // Only these make "Mio DA" down (and ping): the agent itself, its egress
    // proxy, and customers' unsubscribe links. The other services down is yellow.
    critical: ["com.mioda.server", "com.mioda.egress", "com.mioda.unsub-receiver"],
    scheduled: ["com.mioda.authwatch", "com.mioda.deploy-watch", "com.mioda.integration-watch", "com.mioda.usage-report", "com.mioda.weekly-collect", "com.mioda.weekly-draft"],
    // heartbeat: { file: DA_HB, part: "da" },  <- add back with Task 21 (later, with the Success Assistant)
    control: { restart: ["com.mioda.server"] },
    buttons: ["restart", "deploy"], allowed: ADMINS, detail: "minimal", watcher: "tme",
  },
  success: {
    title: "Success Assistant",
    heartbeat: { file: DA_HB, part: "success" },
    control: { restart: ["com.mioda.server"], flag: path.join(HOME, "mio-da-server", "data", "success.disabled") },
    buttons: ["restart"], allowed: ADMINS, detail: "minimal",
  },
  tme: {
    title: "TME Support Assistant",
    repos: ["sales-advisor"],
    services: ["com.mioda.sales-advisor"],
    heartbeat: { file: path.join(HOME, "sales-advisor", "logs", "heartbeat.json"), part: "slack" },
    control: { restart: ["com.mioda.sales-advisor"] },
    buttons: ["restart", "deploy"], allowed: [...ADMINS, ...TME_USERS], detail: "full", watcher: "da",
    log: path.join(HOME, "sales-advisor", "logs", "server.log"),
  },
};
// The Air's host lines are part of the DA's message. "success" goes between da and tme later.
const ORDER = ["da", "tme"];
const canPress = (userId, key) => !!AGENTS[key] && AGENTS[key].allowed.includes(userId);
const mentionsFor = (key) => (key === "tme" ? [...ADMINS, ...TME_USERS] : ADMINS);

module.exports = { REPOS, AGENTS, ORDER, canPress, mentionsFor };
