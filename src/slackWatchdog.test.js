const test = require("node:test");
const assert = require("node:assert");
const sw = require("./slackWatchdog");

const MIN = 60 * 1000;
function clock(start = Date.parse("2026-11-23T19:00:00Z")) { let t = start; return { now: () => t, add: (ms) => { t += ms; } }; }
function memStore() { const m = new Map(); return { getMeta: (k) => m.get(k), setMeta: (k, v) => m.set(k, v), m }; }
// A fake Bolt app whose Socket Mode client is open or not, and records reconnects.
function fakeApp({ open = true, startWorks = true } = {}) {
  const sock = {
    calls: [],
    websocket: { isActive: () => sock.open },
    open,
    disconnect: async () => { sock.calls.push("disconnect"); },
    start: async () => { sock.calls.push("start"); if (!startWorks) throw new Error("apps.connections.open failed"); sock.open = true; },
  };
  return { receiver: { client: sock }, sock };
}
function harness(opts = {}) {
  const c = clock();
  const alerts = [], logs = [], exits = [];
  const store = memStore();
  const wd = sw.createWatchdog({ log: (m) => logs.push(m), alert: (level, text) => alerts.push([level, text]), store, now: c.now, busy: () => opts.busy || false, exit: (code) => exits.push(code), timers: false, ...opts.wd });
  return { c, alerts, logs, exits, store, wd };
}

test("an open connection is left alone", async () => {
  const h = harness();
  const app = fakeApp();
  h.wd.add("DA", app, { slackUp: async () => true });
  for (let i = 0; i < 10; i++) { await h.wd.tick(); h.c.add(30000); }
  assert.deepStrictEqual(app.sock.calls, []);
  assert.deepStrictEqual(h.alerts, []);
});

test("a connection down 90s is reconnected in-process, and the recovery is posted once", async () => {
  const h = harness();
  const app = fakeApp({ open: false });
  h.wd.add("DA", app, { slackUp: async () => true });
  await h.wd.tick(); h.c.add(60000); await h.wd.tick();
  assert.deepStrictEqual(app.sock.calls, [], "the library gets 90s to reconnect by itself");
  h.c.add(30000); await h.wd.tick();
  assert.deepStrictEqual(app.sock.calls, ["disconnect", "start"]);
  h.c.add(30000); await h.wd.tick(); await h.wd.tick();
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0][0], "info");
  assert.match(h.alerts[0][1], /Slack connection \(DA\) was down 2 min.*reconnected/);
  assert.deepStrictEqual(h.exits, []);
});

test("a short drop the library fixes itself makes no noise", async () => {
  const h = harness();
  const app = fakeApp({ open: false });
  h.wd.add("DA", app, { slackUp: async () => true });
  await h.wd.tick(); h.c.add(30000); app.sock.open = true; await h.wd.tick();
  assert.deepStrictEqual(app.sock.calls, []);
  assert.deepStrictEqual(h.alerts, []);
});

test("still down after 10 min with Slack reachable and no worker running: restart, at most once an hour", async () => {
  const h = harness();
  const app = fakeApp({ open: false, startWorks: false });
  h.wd.add("DA", app, { slackUp: async () => true });
  for (let i = 0; i <= 20; i++) { await h.wd.tick(); h.c.add(30000); }
  assert.deepStrictEqual(h.exits, [1]);
  assert.equal(h.alerts.filter((a) => a[0] === "fail").length, 1);
  assert.match(h.alerts.find((a) => a[0] === "fail")[1], /down 10 min.*restarting itself/);
  assert.ok(h.store.getMeta("slackwatch_restart_at"));
  // a restarted process within the hour keeps trying in-process but doesn't restart again
  const h2 = harness();
  h2.store.setMeta("slackwatch_restart_at", String(h2.c.now() - 5 * MIN));
  const app2 = fakeApp({ open: false, startWorks: false });
  h2.wd.add("DA", app2, { slackUp: async () => true });
  for (let i = 0; i <= 30; i++) { await h2.wd.tick(); h2.c.add(30000); }
  assert.deepStrictEqual(h2.exits, []);
  assert.ok(app2.sock.calls.filter((x) => x === "start").length > 5);
});

test("no restart while Slack's API is unreachable (the network is down) or a worker is running", async () => {
  for (const [opts, slackUp] of [[{}, async () => { throw new Error("ETIMEDOUT"); }], [{ busy: true }, async () => true]]) {
    const h = harness(opts);
    const app = fakeApp({ open: false, startWorks: false });
    h.wd.add("DA", app, { slackUp });
    for (let i = 0; i <= 24; i++) { await h.wd.tick(); h.c.add(30000); }
    assert.deepStrictEqual(h.exits, []);
    assert.ok(app.sock.calls.includes("start"), "keeps reconnecting in-process");
  }
});

test("an app without a Socket Mode client isn't watched", () => {
  const h = harness();
  h.wd.add("X", { receiver: {} });
  assert.match(h.logs.join("\n"), /X: no Socket Mode client/);
});

// ---- mentions ----

test("mentionGuard: each mention runs once, channels are learned (not DMs), mentions before the first start are ignored", async () => {
  const c = clock();
  const store = memStore();
  const g = sw.mentionGuard({ store, now: c.now, seed: ["C1"] });
  assert.equal(Number(store.getMeta("mseen_since")), c.now() / 1000);
  let runs = 0;
  const h = g.wrap(async () => { runs++; });
  await h({ event: { channel: "C9", ts: "100.1" } });
  await h({ event: { channel: "C9", ts: "100.1" } });
  await h({ event: { channel: "D5", ts: "100.2" } });
  assert.equal(runs, 2);
  assert.ok(g.seen("C9", "100.1"));
  assert.deepStrictEqual(g.channels(), ["C1", "C9"]);
  // survives a restart through the store
  c.add(MIN);
  const g2 = sw.mentionGuard({ store, now: c.now, seed: ["C1"] });
  assert.ok(g2.seen("C9", "100.1"));
  assert.equal(g2.since(), g.since());
  assert.deepStrictEqual(g2.channels(), ["C1", "C9"]);
});

const BOT = { user_id: "UDA", bot_id: "BDA" };
const ts = (iso) => (Date.parse(iso) / 1000).toFixed(6);
function fakeWeb(channels) {
  const calls = { history: 0, replies: 0 };
  return {
    calls,
    conversations: {
      history: async ({ channel }) => { calls.history++; return { messages: (channels[channel] || []).map((t) => t.parent) }; },
      replies: async ({ channel, ts: parent }) => { calls.replies++; const t = (channels[channel] || []).find((x) => x.parent.ts === parent); return { messages: [t.parent, ...(t.replies || [])] }; },
    },
  };
}
function auditHarness(channels, { since = "2026-11-23T12:00:00Z", now = "2026-11-23T19:48:00Z" } = {}) {
  const c = clock(Date.parse(now));
  const store = memStore();
  store.setMeta("mseen_since", String(Date.parse(since) / 1000));
  const guard = sw.mentionGuard({ store, now: c.now, seed: Object.keys(channels) });
  const web = fakeWeb(channels);
  const replayed = [], missedCalls = [];
  const audit = sw.mentionAudit({ web, bot: async () => BOT, guard, now: c.now, replay: async (ch, m) => { replayed.push([ch, m.ts]); await guard.wrap(async () => {})({ event: { channel: ch, ts: m.ts } }); }, onMissed: async (m) => missedCalls.push(m.length) });
  return { c, guard, web, replayed, missedCalls, audit };
}

test("audit: a thread @mention Slack never delivered, with no DA reply after it, is answered", async () => {
  const card = { ts: ts("2026-11-22T10:00:00Z"), user: "UDA", bot_id: "BDA", text: "ticket card", reply_count: 3, latest_reply: ts("2026-11-23T19:44:07Z") };
  const zyra = { ts: ts("2026-11-23T19:33:58Z"), thread_ts: card.ts, user: "UZY", text: "<@UDA> look into the customer’s most recent reply" };
  const brandon = { ts: ts("2026-11-23T19:44:07Z"), thread_ts: card.ts, user: "UBB", text: "<@UDA> See latest reply" };
  const earlier = { ts: ts("2026-11-23T19:02:08Z"), thread_ts: card.ts, user: "UZY", text: "<@UDA> what did they purchase?" };
  const daReply = { ts: ts("2026-11-23T19:02:10Z"), thread_ts: card.ts, user: "UDA", bot_id: "BDA", text: "⏳ Requesting Mio DA…" };
  const h = auditHarness({ C1: [{ parent: card, replies: [earlier, daReply, zyra, brandon] }] });
  const r = await h.audit.run();
  assert.equal(r.missed, 2);
  assert.deepStrictEqual(h.replayed, [["C1", zyra.ts], ["C1", brandon.ts]]);
  assert.deepStrictEqual(h.missedCalls, [2]);
  // the next run finds nothing (replayed = seen) and doesn't refetch an unchanged thread
  const before = h.web.calls.replies;
  assert.equal((await h.audit.run()).missed, 0);
  assert.equal(h.web.calls.replies, before);
  assert.equal(h.replayed.length, 2);
});

test("audit skips: delivered, answered, too fresh, bots, edits, before the first start, older than 6h", async () => {
  const card = { ts: ts("2026-11-22T10:00:00Z"), user: "UDA", bot_id: "BDA", text: "card", reply_count: 9, latest_reply: ts("2026-11-23T19:47:00Z") };
  const delivered = { ts: ts("2026-11-23T19:10:00Z"), user: "U1", text: "<@UDA> a" };
  const answered = { ts: ts("2026-11-23T19:20:00Z"), user: "U1", text: "<@UDA> b" };
  const reply = { ts: ts("2026-11-23T19:20:03Z"), user: "UDA", bot_id: "BDA", text: "⏳ Requesting Mio DA…" };
  const fresh = { ts: ts("2026-11-23T19:47:00Z"), user: "U1", text: "<@UDA> c" };
  const bot = { ts: ts("2026-11-23T19:30:00Z"), user: "U2", bot_id: "B2", text: "<@UDA> d" };
  const edited = { ts: ts("2026-11-23T19:31:00Z"), user: "U1", text: "<@UDA> e", edited: { ts: "1" } };
  const noMention = { ts: ts("2026-11-23T19:32:00Z"), user: "U1", text: "hello" };
  const h = auditHarness({ C1: [{ parent: card, replies: [delivered, answered, reply, bot, edited, noMention, fresh] }] }, { since: "2026-11-23T19:05:00Z" });
  h.guard.mark("C1", delivered.ts);
  assert.equal((await h.audit.run()).missed, 0);
  assert.deepStrictEqual(h.replayed, []);
  // before the first start / older than 6h
  const old = { ts: ts("2026-11-23T13:00:00Z"), user: "U1", text: "<@UDA> old" };
  const h2 = auditHarness({ C1: [{ parent: old }] }, { since: "2026-11-23T14:00:00Z" });
  assert.equal((await h2.audit.run()).missed, 0);
  const h3 = auditHarness({ C1: [{ parent: old }] }, { since: "2026-11-23T10:00:00Z" });
  assert.equal((await h3.audit.run()).missed, 0, "older than the 6h lookback");
});

test("audit: a top-level @mention with no DA reply in its thread is answered", async () => {
  const top = { ts: ts("2026-11-23T19:40:00Z"), user: "U1", text: "<@UDA> can you check this?" };
  const h = auditHarness({ C1: [{ parent: top }] });
  assert.equal((await h.audit.run()).missed, 1);
  assert.deepStrictEqual(h.replayed, [["C1", top.ts]]);
});

test("audit: a channel it can't read is skipped, the others still checked", async () => {
  const top = { ts: ts("2026-11-23T19:40:00Z"), user: "U1", text: "<@UDA> x" };
  const h = auditHarness({ C2: [{ parent: top }] });
  h.guard.learn("C1");
  const orig = h.web.conversations.history;
  h.web.conversations.history = async (a) => { if (a.channel === "C1") throw Object.assign(new Error("not_in_channel"), { data: { error: "not_in_channel" } }); return orig(a); };
  assert.equal((await h.audit.run()).missed, 1);
});

test("watchdog: missed mentions reconnect the DA socket (once per 5 min) and are posted", async () => {
  const h = harness();
  const app = fakeApp({ open: true });
  h.wd.add("DA", app, { slackUp: async () => true });
  const missed = [{ channel: "C0BER0XHD2S", msg: { ts: ts("2026-11-23T19:33:58Z") } }, { channel: "C0BER0XHD2S", msg: { ts: ts("2026-11-23T19:44:07Z") } }];
  await h.wd.onMissed("DA")(missed);
  assert.deepStrictEqual(app.sock.calls, ["disconnect", "start"]);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0][1], /Slack didn't deliver 2 @mentions to the DA \(<#C0BER0XHD2S> 2:33 PM ET, <#C0BER0XHD2S> 2:44 PM ET\)\. Reconnected .*answering them now/);
  await h.wd.onMissed("DA")(missed.slice(0, 1));
  assert.deepStrictEqual(app.sock.calls, ["disconnect", "start"], "no second reconnect within 5 min");
  assert.match(h.alerts[1][1], /1 @mention to the DA.*answering it now/);
});
