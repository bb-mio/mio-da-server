const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { createPublisher, withStallLine, start } = require("./publisher");

const NOW = Date.parse("2026-10-07T15:00:00Z"); // 11:00 AM in Toronto
const CH = "C0C71HWMYP7";

// A temp ops home with status files, a fake Slack and a fake spawn.
function setup(t, { agent = "da", adopt = agent === "da", fail = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ops-pub-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const opsHome = path.join(home, ".mioda-ops");
  const clock = { t: NOW };
  const calls = [];
  const logs = [];
  const spawned = [];
  let ts = 100;
  // fail: { <method>: [error codes to throw, in turn] }
  const slack = async (method, args) => {
    calls.push({ method, args });
    const queue = fail[method];
    if (queue && queue.length) { const code = queue.shift(); const e = new Error(`${method}: ${code}`); e.error = code; throw e; }
    return { ok: true, ts: method === "chat.postMessage" ? `${(ts += 1)}.000` : args.ts };
  };
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.unref = () => { child.unrefd = true; };
    spawned.push({ cmd, args, opts, child });
    return child;
  };
  const writeStatus = (key, extra = {}) => {
    fs.mkdirSync(path.join(opsHome, "status"), { recursive: true });
    fs.writeFileSync(path.join(opsHome, "status", `${key}.json`), JSON.stringify({
      agent: key, channel: CH, text: `🟢 ${key}`, hash: "h1", level: "up", checkedAt: clock.t,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: `🟢 *${key}*\nline` } }, { type: "context", elements: [{ type: "mrkdwn", text: "checked 11:00 AM" }] }],
      allowed: ["U07EHN238HZ"], mentions: ["U07EHN238HZ"], repos: key === "tme" ? ["sales-advisor"] : ["mio-da-server", "nova-tools"],
      watcher: key === "da" ? "tme" : "da", ...extra,
    }));
  };
  const writeMessage = (key, msg) => {
    fs.mkdirSync(path.join(opsHome, "messages"), { recursive: true });
    fs.writeFileSync(path.join(opsHome, "messages", `${key}.json`), JSON.stringify(msg));
  };
  const readMessage = (key) => JSON.parse(fs.readFileSync(path.join(opsHome, "messages", `${key}.json`), "utf8"));
  const emitRaw = (event, n) => {
    fs.mkdirSync(path.join(opsHome, "events"), { recursive: true });
    fs.writeFileSync(path.join(opsHome, "events", `${NOW + n}-1-${String(n).padStart(9, "0")}-x.json`), JSON.stringify({ level: "info", ...event }));
  };
  const events = () => { try { return fs.readdirSync(path.join(opsHome, "events")).filter((n) => !n.startsWith(".")).sort(); } catch { return []; } };
  const label = agent === "da" ? "com.mioda.server" : "com.mioda.sales-advisor";
  const make = () => createPublisher({ agent, label, slack, opsHome, adopt, home, spawn, now: () => clock.t, uid: 502, log: (m) => logs.push(m) });
  writeStatus("da");
  writeStatus("tme");
  return { home, opsHome, clock, calls, logs, spawned, slack, spawn, writeStatus, writeMessage, readMessage, emitRaw, events, make, pub: make() };
}
const posts = (calls) => calls.filter((c) => c.method === "chat.postMessage");

test("publisher: posts once, then edits only on change or every 15 minutes", async (t) => {
  const { pub, calls, clock, readMessage, writeStatus } = setup(t);
  await pub.tick();
  assert.deepEqual(calls.map((c) => c.method), ["chat.postMessage"]);
  assert.equal(calls[0].args.channel, CH);
  assert.equal(calls[0].args.text, "🟢 da");
  assert.equal(calls[0].args.thread_ts, undefined);
  assert.equal(readMessage("da").ts, "101.000");

  clock.t += 60e3; writeStatus("da");
  await pub.tick();
  assert.equal(calls.length, 1, "same hash: no edit");

  writeStatus("da", { hash: "h2", text: "🟡 da" });
  await pub.tick();
  assert.deepEqual(calls[1], { method: "chat.update", args: { ...calls[1].args, ts: "101.000", text: "🟡 da" } });

  clock.t += 15 * 60e3; writeStatus("da", { hash: "h2" });
  await pub.tick();
  assert.equal(calls.length, 3, "edited after 15 minutes even unchanged");
  assert.equal(calls[2].method, "chat.update");
  assert.equal(posts(calls).length, 1, "never a second status message");
});

test("publisher: a status file older than 5 minutes gets the stalled line, once", async (t) => {
  const { pub, calls, clock } = setup(t);
  await pub.tick();
  clock.t += 6 * 60e3; // the engine wrote nothing since
  await pub.tick();
  assert.equal(calls[1].method, "chat.update");
  assert.match(calls[1].args.blocks[0].text.text, /\n⚠️ status engine stalled since 11:00 AM$/);
  clock.t += 60e3;
  await pub.tick();
  assert.equal(calls.length, 2, "not re-edited every minute while stalled");
  assert.deepEqual(withStallLine([{ type: "context", elements: [] }], NaN)[0].text.text, "⚠️ status engine stalled since ?");
});

test("publisher: a deleted status message is posted again", async (t) => {
  const { pub, calls, writeStatus, readMessage } = setup(t, { fail: { "chat.update": ["message_not_found"] } });
  await pub.tick();
  writeStatus("da", { hash: "h2" });
  await pub.tick();
  assert.deepEqual(calls.map((c) => c.method), ["chat.postMessage", "chat.update", "chat.postMessage"]);
  assert.equal(readMessage("da").ts, "102.000");
});

test("publisher: not_in_channel is logged once and retried every run", async (t) => {
  const { pub, calls, logs, readMessage } = setup(t, { fail: { "chat.postMessage": ["not_in_channel", "not_in_channel", "not_in_channel"] } });
  for (let i = 0; i < 3; i++) await pub.tick();
  assert.equal(calls.length, 3, "tried every run");
  assert.deepEqual(logs.filter((l) => /not_in_channel/.test(l)), ["status message: not_in_channel (invite this app's bot to the channel: /invite)"]);
  await pub.tick();
  assert.equal(readMessage("da").ts, "101.000", "posted once invited");
});

test("publisher: no status file yet is a logged wait, not a crash", async (t) => {
  const { pub, opsHome, calls, logs } = setup(t);
  fs.rmSync(path.join(opsHome, "status"), { recursive: true });
  await pub.tick();
  await pub.tick();
  assert.equal(calls.length, 0);
  assert.equal(logs.filter((l) => /no status file yet/.test(l)).length, 1);
});

test("publisher: drains its own events in order, peer alerts under the peer's message, others' left alone", async (t) => {
  const { pub, calls, emitRaw, events, writeMessage } = setup(t);
  emitRaw({ agent: "da", text: "nova-tools: already running" }, 1);
  emitRaw({ agent: "tme", text: "✅ Deployed to sales-advisor" }, 2); // TME's own: not ours
  emitRaw({ agent: "tme", publisher: "da", level: "fail", text: "🔴 TME Support Assistant is down" }, 3);
  emitRaw({ agent: "da", level: "fail", text: "⚠️ mio-da-server: push failed" }, 4);
  emitRaw({ agent: "success", text: "adopted" }, 5);
  await pub.tick();
  // No TME message yet: the peer alert waits; the rest posts in order.
  assert.deepEqual(posts(calls).slice(1).map((c) => [c.args.thread_ts, c.args.text]), [
    ["101.000", "nova-tools: already running"],
    ["101.000", "<@U07EHN238HZ> ⚠️ mio-da-server: push failed"],
    ["101.000", "adopted"],
  ]);
  assert.equal(events().length, 2, "TME's own event and the waiting peer alert stay");
  writeMessage("tme", { channel: CH, ts: "555.000" });
  await pub.tick();
  const alert = posts(calls).at(-1).args;
  assert.equal(alert.thread_ts, "555.000");
  assert.equal("reply_broadcast" in alert, false, "stays in the thread");
  assert.equal(alert.text, "<@U07EHN238HZ> 🔴 TME Support Assistant is down");
  assert.equal(events().length, 1);
});

test("publisher: TME doesn't adopt other agents' events", async (t) => {
  const { pub, calls, emitRaw, events } = setup(t, { agent: "tme" });
  emitRaw({ agent: "success", text: "not for TME" }, 1);
  emitRaw({ agent: "tme", text: "mine" }, 2);
  await pub.tick();
  assert.deepEqual(posts(calls).slice(1).map((c) => c.args.text), ["mine"]);
  assert.equal(events().length, 1);
});

test("publisher: a reply Slack refuses is set aside; a transient failure stops and keeps the order", async (t) => {
  const { pub, calls, emitRaw, events, opsHome } = setup(t, { fail: { "chat.postMessage": [] } });
  await pub.tick(); // status message posted
  emitRaw({ agent: "da", text: "too long" }, 1);
  emitRaw({ agent: "da", text: "second" }, 2);
  emitRaw({ agent: "da", text: "third" }, 3);
  const queue = [];
  const real = calls.length;
  const pub2 = createPublisher({
    agent: "da", label: "x", opsHome, now: () => NOW, log: () => {},
    slack: async (method, args) => {
      queue.push(args.text);
      if (args.text === "too long") { const e = new Error("x"); e.error = "msg_too_long"; throw e; }
      if (args.text === "third") { const e = new Error("x"); e.error = "ratelimited"; throw e; }
      return { ok: true, ts: "1.0" };
    },
  });
  await pub2.tick();
  assert.deepEqual(queue, ["too long", "second", "third"]);
  assert.deepEqual(events(), [`${NOW + 1}-1-000000001-x.json.bad`, `${NOW + 3}-1-000000003-x.json`]);
  assert.equal(calls.length, real);
});

test("publisher: a button from someone not allowed gets an ephemeral, nothing else", async (t) => {
  const { pub, calls, spawned, events } = setup(t);
  await pub.tick();
  const handled = await pub.handleAction({ actionId: "ops_restart", value: JSON.stringify({ agent: "da" }), user: { id: "U252RG108", name: "rashid" }, channel: CH });
  assert.equal(handled, true);
  assert.deepEqual(calls.at(-1), { method: "chat.postEphemeral", args: { channel: CH, user: "U252RG108", text: "Not allowed. These buttons only work for the people who look after this agent." } });
  assert.equal(spawned.length, 0);
  assert.equal(events().length, 0);
  // Another agent's button (never routed here, but refused all the same).
  await pub.handleAction({ actionId: "ops_restart", value: JSON.stringify({ agent: "tme" }), user: { id: "U07EHN238HZ" }, channel: CH });
  assert.equal(calls.at(-1).method, "chat.postEphemeral");
  assert.equal(spawned.length, 0);
  assert.equal(await pub.handleAction({ actionId: "something_else" }), false);
});

test("publisher: Restart posts the request, leaves a marker, and kickstarts its own job detached", async (t) => {
  const { pub, make, calls, spawned, clock, opsHome, home } = setup(t);
  await pub.tick();
  await pub.handleAction({ actionId: "ops_restart", value: JSON.stringify({ agent: "da" }), user: { id: "U07EHN238HZ", name: "brandon" }, channel: CH });
  assert.equal(posts(calls).at(-1).args.text, "🔄 Restart requested by brandon");
  assert.equal(posts(calls).at(-1).args.thread_ts, "101.000");
  assert.equal(spawned.length, 1);
  const s = spawned[0];
  assert.equal(s.cmd, "/bin/launchctl");
  assert.deepEqual(s.args, ["kickstart", "-k", "gui/502/com.mioda.server"]);
  assert.equal(s.opts.detached, true);
  assert.deepEqual(Object.keys(s.opts.env).sort(), ["HOME", "PATH", "USER"], "no tokens passed on");
  assert.equal(s.opts.env.HOME, home);
  assert.equal(s.child.unrefd, true);
  const marker = JSON.parse(fs.readFileSync(path.join(opsHome, "restart-da.json"), "utf8"));
  assert.equal(marker.by, "brandon");

  // The process dies; launchd starts it again 7 s later.
  clock.t += 7000;
  const again = make();
  await again.start({ intervalMs: 3600e3 }).first;
  assert.equal(posts(calls).at(-1).args.text, "🟢 back up in 7 s (restarted by brandon)");
  assert.ok(!fs.existsSync(path.join(opsHome, "restart-da.json")));
});

test("publisher: a kickstart that fails is reported and the marker removed", async (t) => {
  const { pub, calls, spawned, opsHome } = setup(t);
  await pub.tick();
  await pub.handleAction({ actionId: "ops_restart", value: JSON.stringify({ agent: "da" }), user: { id: "U07EHN238HZ", name: "brandon" }, channel: CH });
  spawned[0].child.emit("exit", 113, null);
  await pub.tick();
  const last = posts(calls).at(-1).args;
  assert.equal(last.text, "<@U07EHN238HZ> ⚠️ Restart requested by brandon didn't happen: launchctl kickstart exit 113");
  assert.equal("reply_broadcast" in last, false, "stays in the thread");
  assert.ok(!fs.existsSync(path.join(opsHome, "restart-da.json")));
});

test("publisher: Deploy latest runs ~/bin/deploy detached for the agent's own repos only", async (t) => {
  const { pub, calls, spawned, home, opsHome } = setup(t);
  await pub.tick();
  const targets = { "mio-da-server": "a".repeat(40), "nova-tools": "bbbbbbb", "sales-advisor": "c".repeat(40), "mio-unsubscribe": "not a sha; rm -rf" };
  await pub.handleAction({ actionId: "ops_deploy", value: JSON.stringify({ agent: "da", targets }), user: { id: "U07EHN238HZ", name: "brandon" }, channel: CH });
  assert.equal(spawned.length, 1);
  const s = spawned[0];
  assert.equal(s.cmd, path.join(home, "bin", "deploy"));
  assert.deepEqual(s.args, [`mio-da-server@${"a".repeat(40)}`, "nova-tools@bbbbbbb", "--by", "brandon", "--via", "button"]);
  assert.equal(s.opts.detached, true);
  assert.deepEqual(Object.keys(s.opts.env).sort(), ["HOME", "PATH", "USER"]);
  assert.equal(typeof s.opts.stdio[1], "number", "output goes to deploy.log");
  assert.ok(fs.existsSync(path.join(opsHome, "deploy.log")));
  assert.equal(posts(calls).at(-1).args.text, "🚀 Deploy requested by brandon");

  await pub.handleAction({ actionId: "ops_deploy", value: JSON.stringify({ agent: "da", targets: { "sales-advisor": "c".repeat(40) } }), user: { id: "U07EHN238HZ", name: "brandon" }, channel: CH });
  assert.equal(spawned.length, 1);
  assert.equal(posts(calls).at(-1).args.text, "Nothing to deploy (pressed by brandon)");

  // A deploy that can't start says so.
  await pub.handleAction({ actionId: "ops_deploy", value: JSON.stringify({ agent: "da", targets: { "nova-tools": "bbbbbbb" } }), user: { id: "U07EHN238HZ", name: "brandon" }, channel: CH });
  spawned[1].child.emit("error", new Error("spawn /x/bin/deploy ENOENT"));
  await pub.tick();
  assert.equal(posts(calls).at(-1).args.text, "<@U07EHN238HZ> ⚠️ Deploy requested by brandon didn't run (spawn /x/bin/deploy ENOENT); see ~/.mioda-ops/deploy.log on the Air");
});

test("publisher: names from Slack are escaped in replies", async (t) => {
  const { pub, calls } = setup(t);
  await pub.tick();
  await pub.handleAction({ actionId: "ops_deploy", value: JSON.stringify({ agent: "da", targets: {} }), user: { id: "U07EHN238HZ", name: "<!channel>" }, channel: CH });
  assert.equal(posts(calls).at(-1).args.text, "Nothing to deploy (pressed by &lt;!channel&gt;)");
});

test("publisher: start() wires the DA's Bolt app: one action listener that acks, then handles", async (t) => {
  const { opsHome, home, slack, spawn, calls } = setup(t);
  const listeners = [];
  const app = { client: { token: "unused" }, action: (re, fn) => listeners.push({ re, fn }) };
  const logs = [];
  const pub = start({ app, slack, opsHome, home, spawn, uid: 502, now: () => NOW, log: (m) => logs.push(m), intervalMs: 3600e3 });
  t.after(() => pub.stop());
  await pub.first;
  assert.equal(listeners.length, 1);
  assert.ok(listeners[0].re.test("ops_restart") && listeners[0].re.test("ops_deploy") && !listeners[0].re.test("ops_stop"));
  let acked = false;
  await listeners[0].fn({
    ack: async () => { acked = true; },
    body: { user: { id: "UNOPE" }, channel: { id: CH } },
    action: { action_id: "ops_restart", value: JSON.stringify({ agent: "da" }) },
  });
  assert.equal(acked, true);
  assert.equal(calls.at(-1).method, "chat.postEphemeral");
  assert.ok(logs.some((l) => /^\[ops\] /.test(l)));
});

// ---- Fix round: busy presses, deploy exits, a start that can't fail ----

const press = (pub, actionId, extra = {}) => pub.handleAction({ actionId, value: JSON.stringify({ agent: "da", ...extra }), user: { id: "U07EHN238HZ", name: "brandon" }, channel: CH });

test("publisher: a second Restart within 60 s is answered 'already in progress', not run", async (t) => {
  const { pub, calls, spawned, clock, opsHome } = setup(t);
  await pub.tick();
  await press(pub, "ops_restart");
  assert.equal(spawned.length, 1);
  clock.t += 20e3;
  await press(pub, "ops_restart");
  assert.equal(spawned.length, 1, "not kickstarted twice");
  assert.deepEqual(calls.at(-1), { method: "chat.postEphemeral", args: { channel: CH, user: "U07EHN238HZ", text: "Already in progress: a restart requested by brandon 20 s ago." } });
  // A marker over a minute old is a restart that never came back: pressing again works.
  clock.t += 45e3;
  await press(pub, "ops_restart");
  assert.equal(spawned.length, 2);
  assert.ok(fs.existsSync(path.join(opsHome, "restart-da.json")));
});

test("publisher: Deploy latest while a live deploy holds the lock is answered, a stale lock is ignored", async (t) => {
  const { pub, calls, spawned, opsHome } = setup(t);
  await pub.tick();
  const lock = path.join(opsHome, "deploy.lock");
  const targets = { "nova-tools": "bbbbbbb" };
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, what: "deploy nova-tools", at: new Date().toISOString() }));
  await press(pub, "ops_deploy", { targets });
  assert.equal(spawned.length, 0);
  assert.equal(calls.at(-1).method, "chat.postEphemeral");
  assert.equal(calls.at(-1).args.text, "Already in progress: a deploy is running (deploy nova-tools). Press again once it's done.");
  const { spawnSync } = require("child_process");
  const dead = Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
  fs.writeFileSync(lock, JSON.stringify({ pid: dead, what: "deploy nova-tools", at: new Date().toISOString() }));
  await press(pub, "ops_deploy", { targets });
  assert.equal(spawned.length, 1, "a dead holder's lock doesn't block");
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, what: "deploy nova-tools", at: new Date(Date.now() - (os.uptime() + 3600) * 1000).toISOString() }));
  await press(pub, "ops_deploy", { targets });
  assert.equal(spawned.length, 2, "a lock from before the Air booted doesn't block");
});

test("publisher: a deploy child that dies before deploy.js runs (126/127 or a signal) is reported; deploy.js's own exits aren't", async (t) => {
  const { pub, calls, spawned } = setup(t);
  await pub.tick();
  const targets = { "nova-tools": "bbbbbbb" };
  for (const [code, signal, text] of [[127, null, "exit 127"], [126, null, "exit 126"], [null, "SIGKILL", "killed by SIGKILL"]]) {
    await press(pub, "ops_deploy", { targets });
    spawned.at(-1).child.emit("exit", code, signal);
    await pub.tick();
    const last = posts(calls).at(-1).args;
    assert.equal(last.text, `<@U07EHN238HZ> ⚠️ Deploy requested by brandon didn't run (${text}); see ~/.mioda-ops/deploy.log on the Air`);
    assert.equal("reply_broadcast" in last, false, "stays in the thread");
  }
  const before = posts(calls).length;
  for (const code of [0, 1, 2]) {
    await press(pub, "ops_deploy", { targets });
    spawned.at(-1).child.emit("exit", code, null);
  }
  await pub.tick();
  assert.deepEqual(posts(calls).slice(before).map((c) => c.args.text), Array(3).fill("🚀 Deploy requested by brandon"), "deploy.js reports those itself");
});

test("publisher: start() always starts the timer, even when the restart notice can't be written", async (t) => {
  const { make, opsHome, calls } = setup(t);
  fs.writeFileSync(path.join(opsHome, "restart-da.json"), JSON.stringify({ by: "brandon", at: new Date(NOW).toISOString() }));
  fs.writeFileSync(path.join(opsHome, "events"), "not a directory"); // the spool can't be written
  const logs = [];
  const pub = createPublisher({ agent: "da", label: "com.mioda.server", slack: async (m, a) => { calls.push({ method: m, args: a }); return { ok: true, ts: "9.0" }; }, opsHome, now: () => NOW, log: (m) => logs.push(m) });
  let run;
  assert.doesNotThrow(() => { run = pub.start({ intervalMs: 3600e3 }); });
  t.after(() => run.stop());
  await run.first;
  assert.ok(logs.some((l) => /^restart marker: /.test(l)), logs.join("\n"));
  assert.equal(calls.filter((c) => c.method === "chat.postMessage").length, 1, "the status message still went out");
  assert.equal(typeof make, "function");
});

test("publisher: nothing is ever sent to the channel but the status message: no reply_broadcast, every other post is a thread reply", async (t) => {
  const { pub, calls, spawned, emitRaw, writeMessage, writeStatus } = setup(t);
  writeMessage("tme", { channel: CH, ts: "555.000" });
  emitRaw({ agent: "da", level: "fail", text: "⚠️ mio-da-server: push failed" }, 1);
  emitRaw({ agent: "da", level: "info", text: "nova-tools note" }, 2);
  emitRaw({ agent: "tme", publisher: "da", level: "fail", text: "🔴 TME Support Assistant is down" }, 3);
  emitRaw({ agent: "tme", publisher: "da", level: "info", text: "🟢 TME Support Assistant is back up (down 3m)" }, 4);
  emitRaw({ agent: "success", level: "fail", text: "adopted failure" }, 5);
  await pub.tick();
  await press(pub, "ops_restart");
  spawned.at(-1).child.emit("exit", 1, null); // the kickstart failed: a fail event
  await press(pub, "ops_deploy", { targets: { "nova-tools": "bbbbbbb" } });
  spawned.at(-1).child.emit("exit", 127, null); // the deploy didn't run: a fail event
  writeStatus("da", { hash: "h2" });
  await pub.tick();
  const sent = calls.filter((c) => c.method === "chat.postMessage");
  assert.ok(sent.length >= 9, String(sent.length));
  for (const c of calls) assert.equal("reply_broadcast" in c.args, false, JSON.stringify(c.args));
  const topLevel = sent.filter((c) => !c.args.thread_ts);
  assert.equal(topLevel.length, 1, "only the status message is top-level");
  assert.equal(topLevel[0].args.text, "🟢 da");
  assert.ok(sent.filter((c) => /^<@U07EHN238HZ> /.test(c.args.text)).length >= 4, "failures still ping, inside the thread");
});

test("publisher: a reply whose parent message is gone is set aside and the rest still drain; a rate limit still stops", async (t) => {
  for (const code of ["thread_not_found", "message_not_found", "invalid_thread_ts"]) {
    const { opsHome, emitRaw, events, writeMessage } = setup(t);
    writeMessage("tme", { channel: CH, ts: "555.000" }); // TME's message was deleted
    emitRaw({ agent: "tme", publisher: "da", level: "fail", text: "🔴 TME Support Assistant is down" }, 1);
    emitRaw({ agent: "da", text: "first own reply" }, 2);
    emitRaw({ agent: "da", text: "second own reply" }, 3);
    const posted = [];
    const logs = [];
    const pub = createPublisher({
      agent: "da", label: "x", opsHome, adopt: true, now: () => NOW, log: (m) => logs.push(m),
      slack: async (method, args) => {
        if (method === "chat.postMessage" && args.thread_ts === "555.000") { const e = new Error(code); e.error = code; throw e; }
        if (method === "chat.postMessage") posted.push([args.thread_ts || "top", args.text]);
        return { ok: true, ts: "101.000" };
      },
    });
    await pub.tick();
    assert.deepEqual(posted, [["top", "🟢 da"], ["101.000", "first own reply"], ["101.000", "second own reply"]], code);
    assert.deepEqual(events(), [`${NOW + 1}-1-000000001-x.json.bad`], code);
    assert.ok(logs.some((l) => l.includes(`has no thread to go in (tme message 555.000) (${code}); set aside as .bad`)), logs.join("\n"));
  }

  const { opsHome, emitRaw, events } = setup(t);
  emitRaw({ agent: "da", text: "one" }, 1);
  emitRaw({ agent: "da", text: "two" }, 2);
  let tries = 0;
  const pub = createPublisher({
    agent: "da", label: "x", opsHome, now: () => NOW, log: () => {},
    slack: async (method, args) => {
      if (args.thread_ts) { tries += 1; const e = new Error("ratelimited"); e.error = "ratelimited"; throw e; }
      return { ok: true, ts: "101.000" };
    },
  });
  await pub.tick();
  assert.equal(tries, 1, "stopped at the first rate-limited reply");
  assert.deepEqual(events(), [`${NOW + 1}-1-000000001-x.json`, `${NOW + 2}-1-000000002-x.json`], "both kept, in order, for the next run");
});
