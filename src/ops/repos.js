"use strict";
// The four Air repos and how each deploys. Paths are the Air's layout.
const os = require("os");
const path = require("path");
const HOME = process.env.HOME || os.homedir();

// restart: launchd jobs to restart after a deploy. `when` limits a job to deploys
// that touched matching paths; `last` restarts after the result is reported
// (the Ops bot restarting itself).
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
const ADMINS = ids(process.env.OPS_ADMIN_IDS, "U07EHN238HZ"); // Brandon
// Rashid (U252RG108) joins later: set OPS_TME_IDS=U252RG108 in the DA .env.
const TME_USERS = ids(process.env.OPS_TME_IDS, "");
const DA_HB = path.join(HOME, "mio-da-server", "data", "heartbeat.json");

// One status message per agent in #mio-agent-logs, in this order.
// detail "full" = log tails and test output in thread replies (TME only: Rashid
// is in the channel and DA logs can include ticket content).
const AGENTS = {
  air: { title: "Air", buttons: [], allowed: ADMINS, detail: "minimal" },
  da: {
    title: "Mio DA",
    repos: ["mio-da-server", "nova-tools", "mio-unsubscribe"],
    services: ["com.mioda.server", "com.mioda.dashboard", "com.mioda.egress", "com.mioda.ollama", "com.mioda.unsub-receiver", "com.mioda.unsub-worker"],
    // Only these make "Mio DA" down (and ping): the agent itself, its egress
    // proxy, and customers' unsubscribe links. The other services down is yellow.
    critical: ["com.mioda.server", "com.mioda.egress", "com.mioda.unsub-receiver"],
    scheduled: ["com.mioda.authwatch", "com.mioda.deploy-watch", "com.mioda.integration-watch", "com.mioda.usage-report", "com.mioda.weekly-collect", "com.mioda.weekly-draft"],
    // heartbeat: { file: DA_HB, part: "da" },  <- add back with Task 21 (later, with the Success Assistant)
    control: { restart: ["com.mioda.server"], stop: ["com.mioda.server"] },
    buttons: ["restart", "deploy", "stop"], allowed: ADMINS, detail: "minimal",
  },
  success: {
    title: "Success Assistant",
    heartbeat: { file: DA_HB, part: "success" },
    control: { restart: ["com.mioda.server"], flag: path.join(HOME, "mio-da-server", "data", "success.disabled") },
    buttons: ["restart", "stop"], allowed: ADMINS, detail: "minimal",
  },
  tme: {
    title: "TME Support Assistant",
    repos: ["sales-advisor"],
    services: ["com.mioda.sales-advisor"],
    heartbeat: { file: path.join(HOME, "sales-advisor", "logs", "heartbeat.json"), part: "slack" },
    control: { restart: ["com.mioda.sales-advisor"], stop: ["com.mioda.sales-advisor"] },
    buttons: ["restart", "deploy", "stop"], allowed: [...ADMINS, ...TME_USERS], detail: "full",
    log: path.join(HOME, "sales-advisor", "logs", "server.log"),
  },
};
const ORDER = ["air", "da", "tme"]; // "success" goes between da and tme later
const canPress = (userId, key) => !!AGENTS[key] && AGENTS[key].allowed.includes(userId);
const mentionsFor = (key) => (key === "tme" ? [...ADMINS, ...TME_USERS] : ADMINS);

module.exports = { REPOS, AGENTS, ORDER, canPress, mentionsFor };
