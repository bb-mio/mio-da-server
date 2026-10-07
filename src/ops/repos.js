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

module.exports = { REPOS };
