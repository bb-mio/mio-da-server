"use strict";
// Liveness file read by the Mio Agent Ops monitor (#mio-agent-logs):
// { pid, startedAt, ts, parts: { <name>: { ...fields, at } } }.
// ts is rewritten every 30 s, so a stale ts means a hung process. Parts are
// named pieces of one process, e.g. "da", "success", "successPoll".
const fs = require("fs");
const path = require("path");

function createHeartbeat(file, { intervalMs = 30000, now = Date.now } = {}) {
  const doc = { pid: process.pid, startedAt: new Date(now()).toISOString(), ts: null, parts: {} };
  let timer = null;
  const write = () => {
    doc.ts = new Date(now()).toISOString();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc));
      fs.renameSync(tmp, file);
    } catch {}
  };
  return {
    doc,
    set(part, fields) {
      doc.parts[part] = { ...(doc.parts[part] || {}), ...fields, at: new Date(now()).toISOString() };
      write();
    },
    start() {
      write();
      if (!timer) { timer = setInterval(write, intervalMs); if (timer.unref) timer.unref(); }
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
    // Track a Bolt app's Socket Mode connection under `part`.
    watchBolt(part, app) {
      const client = app && app.receiver && app.receiver.client;
      if (!client || typeof client.on !== "function") { this.set(part, { connected: null }); return; }
      this.set(part, { connected: false });
      for (const ev of ["connected", "authenticated"]) client.on(ev, () => this.set(part, { connected: true }));
      for (const ev of ["disconnecting", "disconnected", "reconnecting"]) client.on(ev, () => this.set(part, { connected: false }));
    },
  };
}

function readHeartbeat(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function ageMs(iso, now = Date.now()) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? now - t : Infinity;
}

module.exports = { createHeartbeat, readHeartbeat, ageMs };
