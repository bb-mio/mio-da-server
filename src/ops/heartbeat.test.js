const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { createHeartbeat, readHeartbeat, ageMs } = require("./heartbeat");
const flags = require("./flags");

const tmpFile = (n) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ops-hb-")), n);

test("heartbeat: start writes pid and ts; set adds a timestamped part", () => {
  const f = tmpFile("heartbeat.json");
  const hb = createHeartbeat(f, { intervalMs: 3600e3 });
  hb.start();
  let d = readHeartbeat(f);
  assert.equal(d.pid, process.pid);
  assert.ok(Date.parse(d.ts));
  hb.set("successPoll", { ok: true });
  d = readHeartbeat(f);
  assert.equal(d.parts.successPoll.ok, true);
  assert.ok(d.parts.successPoll.at);
  hb.stop();
});

test("heartbeat: watchBolt follows the Socket Mode client's events", () => {
  const f = tmpFile("heartbeat.json");
  const client = new EventEmitter();
  const hb = createHeartbeat(f);
  hb.watchBolt("da", { receiver: { client } });
  assert.equal(readHeartbeat(f).parts.da.connected, false);
  client.emit("connected");
  assert.equal(readHeartbeat(f).parts.da.connected, true);
  client.emit("reconnecting");
  assert.equal(readHeartbeat(f).parts.da.connected, false);
});

test("heartbeat: watchBolt without a socket client records null, doesn't throw", () => {
  const f = tmpFile("heartbeat.json");
  createHeartbeat(f).watchBolt("x", {});
  assert.equal(readHeartbeat(f).parts.x.connected, null);
});

test("heartbeat: ageMs", () => {
  assert.equal(ageMs(new Date(1000).toISOString(), 4000), 3000);
  assert.equal(ageMs(undefined), Infinity);
});

test("flags: set, isSet, clear", () => {
  const f = tmpFile("success.disabled");
  assert.equal(flags.isSet(f), false);
  flags.set(f, { by: "brandon" });
  assert.equal(flags.isSet(f), true);
  flags.clear(f);
  assert.equal(flags.isSet(f), false);
});
