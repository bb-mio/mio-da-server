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
  const connected = () => readHeartbeat(f).parts.da.connected;
  hb.watchBolt("da", { receiver: { client } });
  assert.equal(connected(), false);
  // Startup: authenticated (apps.connections.open) comes before the socket is up.
  client.emit("authenticated");
  assert.equal(connected(), false);
  client.emit("connected");
  assert.equal(connected(), true);
  // A drop: close at once, reconnecting only after the backoff.
  client.emit("close");
  assert.equal(connected(), false);
  client.emit("reconnecting");
  assert.equal(connected(), false);
  client.emit("authenticated");
  assert.equal(connected(), false);
  client.emit("connected");
  assert.equal(connected(), true);
  // reconnecting with no close before it, and authenticated after connected.
  client.emit("authenticated");
  assert.equal(connected(), true);
  client.emit("reconnecting");
  assert.equal(connected(), false);
  client.emit("connected");
  client.emit("disconnecting");
  assert.equal(connected(), false);
  client.emit("connected");
  client.emit("disconnected");
  assert.equal(connected(), false);
});

test("heartbeat: since marks the start of a disconnect and survives repeated disconnected writes", () => {
  const f = tmpFile("heartbeat.json");
  let t = 1000;
  const hb = createHeartbeat(f, { now: () => t });
  const part = () => readHeartbeat(f).parts.da;
  hb.set("da", { connected: true });
  assert.equal(part().since, undefined);
  t = 2000;
  hb.set("da", { connected: false, reason: "close" });
  assert.equal(part().since, new Date(2000).toISOString());
  t = 60000;
  hb.set("da", { connected: false, reason: "reconnecting" });
  assert.equal(part().since, new Date(2000).toISOString(), "a reconnect loop keeps the first since");
  assert.equal(part().at, new Date(60000).toISOString(), "at follows every write");
  t = 61000;
  hb.set("da", { extra: 1 });
  assert.equal(part().since, new Date(2000).toISOString(), "a write without connected leaves since alone");
  t = 70000;
  hb.set("da", { connected: true });
  assert.equal(part().since, undefined, "connected drops since");
  t = 80000;
  hb.set("da", { connected: false });
  assert.equal(part().since, new Date(80000).toISOString(), "the next drop starts a new since");
});

test("heartbeat: a failed write is logged once per error code and leaves no temp file", (t) => {
  const logged = [];
  t.mock.method(console, "error", (...a) => logged.push(a.join(" ")));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-hb-bad-"));
  const asDir = path.join(dir, "heartbeat.json"); // a directory: the rename fails
  fs.mkdirSync(asDir);
  fs.writeFileSync(path.join(asDir, "x"), "");
  const hb = createHeartbeat(asDir);
  hb.set("a", { ok: true });
  hb.set("a", { ok: false });
  assert.equal(logged.length, 1, JSON.stringify(logged));
  assert.match(logged[0], /^\[ops\] heartbeat not written \(heartbeat\.json\): E[A-Z]+$/);
  assert.deepEqual(fs.readdirSync(dir), ["heartbeat.json"], "the temp file is removed when the rename fails");

  const blocker = path.join(dir, "blocker"); // a file where a folder should be: mkdir fails
  fs.writeFileSync(blocker, "");
  const hb2 = createHeartbeat(path.join(blocker, "heartbeat.json"));
  hb2.set("a", { ok: true });
  hb2.set("a", { ok: true });
  assert.equal(logged.length, 2, JSON.stringify(logged));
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
